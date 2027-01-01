import { onAuthStateChanged } from 'firebase/auth';
import { collection, confirmRecoveredDocument, doc, getDocFromServer, getDocsFromServer, query, runTransaction, setDoc, updateDoc, waitForPendingWrites, where } from '@/lib/firestore';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { auth, db, storage } from '../firebase';
import { receiptDevice } from './accountingYear';
import { getOfflineDevice } from './offlineIdentity';
import { completeLanCloudSync, getLanStatus, subscribeLanStatus } from './lanCoordinator';
import { subscribeOfflineCache } from './offlineCache';
import { GLOBAL_DATA_COLLECTIONS } from './dataCollections';
import { getActiveAuthSession, isCloudAuthReady } from './offlineAuth';
import { countPendingPosSales, listPendingPosSales, removePendingPosSale, replayPendingPosSaleRecords } from '../pos/lib/offlineSalesOutbox';
import { SyncTimeoutError, waitForSyncStep } from './syncTiming';
import { trustedNowISO } from './trustedClock';
import { recoverPosSaleToCloud } from '../pos/lib/cloudSaleRecovery';
import { upsertLocalRecords } from './localMirror';
import {
  countPendingSaleReturns,
  listPendingSaleReturns,
  recoverPendingSaleReturnsFromMirror,
  removePendingSaleReturn,
  replayPendingSaleReturnRecords,
} from '../pos/lib/offlineSaleReturnsOutbox';
import {
  countPendingPurchaseReturns,
  listPendingPurchaseReturns,
  recoverPendingPurchaseReturnsFromMirror,
  removePendingPurchaseReturn,
  replayPendingPurchaseReturnRecords,
} from '../pos/lib/offlinePurchaseReturnsOutbox';
import { buildPurchaseReturnRecoveryPlan } from '../pos/lib/purchaseReturnRecovery';
import { getLocalCollectionOnce } from './collectionRepository';
import {
  findClearedStockIssueIds,
  isOperationalNegativeMedicine,
  shouldWriteNegativeStockIssue,
  type StockSyncIssue,
} from './stockSyncIssues';

export type SyncSnapshot = {
  online: boolean;
  syncing: boolean;
  pendingCount: number;
  issueCount: number;
  lastError: string;
  devicePrefix: string;
  pendingSales: number;
  pendingReturns: number;
  pendingLabReports: number;
  pendingCollections: string[];
};

type PendingLabReport = {
  id: string;
  orderId: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  storagePath: string;
  createdAt: string;
  blob: Blob;
  uploadedUrl?: string;
  uploadedAt?: string;
  lastError?: string;
};

const DB_NAME = 'alfateh-offline-sync';
const DB_VERSION = 1;
const LAB_STORE = 'pendingLabReports';
const PENDING_WRITE_COLLECTIONS = GLOBAL_DATA_COLLECTIONS;
const listeners = new Set<(snapshot: SyncSnapshot) => void>();
const pendingWriteCollections = new Set<string>();
const device = getOfflineDevice();
let online = typeof window === 'undefined' ? true : getLanStatus().online;
let syncing = false;
let labPendingCount = 0;
let posSalePendingCount = 0;
let saleReturnPendingCount = 0;
let purchaseReturnPendingCount = 0;
let pendingCount = 0;
let issueCount = 0;
let lastError = '';
let started = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleSafeRetry() {
  if (retryTimer || typeof window === 'undefined') return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (online) void runOfflineSyncNow();
  }, 15_000);
}

function currentSnapshot(): SyncSnapshot {
  return {
    online, syncing, pendingCount, issueCount, lastError, devicePrefix: device.prefix,
    pendingSales: posSalePendingCount,
    pendingReturns: saleReturnPendingCount + purchaseReturnPendingCount,
    pendingLabReports: labPendingCount,
    pendingCollections: [...pendingWriteCollections].sort(),
  };
}

function recomputePendingCount() {
  pendingCount = labPendingCount + posSalePendingCount + saleReturnPendingCount
    + purchaseReturnPendingCount + pendingWriteCollections.size;
}

function notify() {
  recomputePendingCount();
  const snapshot = currentSnapshot();
  listeners.forEach(listener => listener(snapshot));
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(LAB_STORE)) {
        database.createObjectStore(LAB_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await openOfflineDb();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(LAB_STORE, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' });
    const request = run(transaction.objectStore(LAB_STORE));
    let result: T;
    request.onsuccess = () => { result = request.result; };
    transaction.oncomplete = () => { database.close(); resolve(result); };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error || request.error || new Error('Could not save the offline upload.'));
    };
    transaction.onabort = transaction.onerror;
  });
}

async function refreshPendingCount() {
  try {
    const records = await withStore<PendingLabReport[]>('readonly', store => store.getAll());
    labPendingCount = records.length;
    posSalePendingCount = await countPendingPosSales();
    saleReturnPendingCount = await countPendingSaleReturns();
    purchaseReturnPendingCount = await countPendingPurchaseReturns();
  } catch (error: any) {
    // Never turn a local queue read failure into a false "0 pending" state.
    // Keeping the last known counts and surfacing the error ensures LAN
    // coordination remains locked until the durable queues can be verified.
    lastError = error?.message
      ? `Could not verify the pending upload queue: ${error.message}`
      : 'Could not verify the pending upload queue.';
  }
  notify();
}

export async function queueLabReportUpload(input: {
  orderId: string;
  file: File;
  storagePath: string;
}) {
  const record: PendingLabReport = {
    id: `${input.orderId}-${Date.now()}`,
    orderId: input.orderId,
    fileName: input.file.name,
    fileType: input.file.type || 'application/pdf',
    fileSize: input.file.size,
    storagePath: input.storagePath,
    createdAt: trustedNowISO(),
    blob: input.file,
  };

  await withStore('readwrite', store => store.put(record));
  await refreshPendingCount();
  return record;
}

async function deleteQueuedLabReport(id: string) {
  await withStore('readwrite', store => store.delete(id));
}

async function saveQueuedLabReport(record: PendingLabReport) {
  await withStore('readwrite', store => store.put(record));
}

async function processLabReportQueue() {
  const records = await withStore<PendingLabReport[]>('readonly', store => store.getAll());
  labPendingCount = records.length;
  notify();

  const errors: string[] = [];
  for (const record of records) {
    try {
      let url = record.uploadedUrl || '';
      let uploadedAt = record.uploadedAt || '';
      if (!url) {
        const storageRef = ref(storage, record.storagePath);
        await uploadBytes(storageRef, record.blob, { contentType: record.fileType || 'application/pdf' });
        url = await getDownloadURL(storageRef);
        uploadedAt = trustedNowISO();
        await saveQueuedLabReport({ ...record, uploadedUrl: url, uploadedAt, lastError: '' });
      }
      await updateDoc(doc(db, 'labOrders', record.orderId), {
        reportPdf: {
          name: record.fileName,
          size: record.fileSize,
          type: record.fileType || 'application/pdf',
          storagePath: record.storagePath,
          url,
          uploadedAt,
          pendingUpload: false,
        },
        updatedAt: trustedNowISO(),
      });
      await deleteQueuedLabReport(record.id);
    } catch (error: any) {
      const message = error?.message || `Could not sync ${record.fileName}.`;
      errors.push(message);
      await saveQueuedLabReport({ ...record, lastError: message });
    }
  }

  await refreshPendingCount();
  if (errors.length > 0) throw new Error(errors[0]);
}

async function replayPendingPosSales() {
  const records = await listPendingPosSales();
  await replayPendingPosSaleRecords(records, {
    saleExists: async saleId => {
      const snapshot = await getDocFromServer(doc(db, 'sales', saleId));
      if (snapshot.metadata.hasPendingWrites) throw new Error(`Sale ${saleId} still has a queued cloud write; recovery will retry after acknowledgement.`);
      if (!snapshot.exists()) return false;
      await upsertLocalRecords('sales', [{ id: saleId, data: snapshot.data(), pending: false }]);
      confirmRecoveredDocument(doc(db, 'sales', saleId), snapshot.data());
      return true;
    },
    replay: recoverPosSaleToCloud,
    remove: removePendingPosSale,
  });
}

async function replayPendingSaleReturns() {
  await recoverPendingSaleReturnsFromMirror();
  const records = await listPendingSaleReturns();
  await replayPendingSaleReturnRecords(records, {
    returnExists: async returnId => {
      const snapshot = await getDocFromServer(doc(db, 'saleReturns', returnId));
      if (snapshot.metadata.hasPendingWrites) throw new Error(`Sales return ${returnId} still has a queued cloud write; recovery will retry after acknowledgement.`);
      if (!snapshot.exists()) return false;
      await upsertLocalRecords('saleReturns', [{ id: returnId, data: snapshot.data(), pending: false }]);
      confirmRecoveredDocument(doc(db, 'saleReturns', returnId), snapshot.data());
      return true;
    },
    replay: async record => {
      await runTransaction(db, async transaction => {
        const returnRef = doc(db, 'saleReturns', record.returnId);
        const uniqueMedicineIds = [...new Set(record.stockAdjustments.map(adjustment => adjustment.medicineId))];
        const medicineRefs = uniqueMedicineIds.map(medicineId => doc(db, 'medicines', medicineId));
        const [returnSnapshot, ...medicineSnapshots] = await Promise.all([
          transaction.get(returnRef),
          ...medicineRefs.map(reference => transaction.get(reference)),
        ]);
        if (returnSnapshot.exists()) return;

        const medicines = new Map<string, { stock: number; bonusStockUnits: number }>();
        medicineSnapshots.forEach((snapshot, index) => {
          if (!snapshot.exists()) {
            throw new Error(`Sales return ${record.returnData.returnNo || record.returnId} references a medicine batch that no longer exists.`);
          }
          const data = snapshot.data();
          medicines.set(uniqueMedicineIds[index], {
            stock: Number(data.stock || 0),
            bonusStockUnits: Number(data.bonusStockUnits || 0),
          });
        });

        transaction.set(returnRef, record.returnData);
        record.movements.forEach(movement => {
          transaction.set(doc(db, 'stockMovements', movement.id), movement.data);
        });
        record.stockAdjustments.forEach(adjustment => {
          const medicine = medicines.get(adjustment.medicineId)!;
          transaction.update(doc(db, 'medicines', adjustment.medicineId), {
            stock: medicine.stock + Math.max(0, Number(adjustment.units) || 0),
            bonusStockUnits: medicine.bonusStockUnits + Math.max(0, Number(adjustment.bonusUnits) || 0),
          });
        });
      });
    },
    remove: removePendingSaleReturn,
  });
}

async function replayPendingPurchaseReturns() {
  await recoverPendingPurchaseReturnsFromMirror();
  const records = await listPendingPurchaseReturns();
  await replayPendingPurchaseReturnRecords(records, {
    returnExists: async returnId => {
      const snapshot = await getDocFromServer(doc(db, 'purchaseReturns', returnId));
      if (snapshot.metadata.hasPendingWrites) throw new Error(`Purchase return ${returnId} still has a queued cloud write; recovery will retry after acknowledgement.`);
      if (!snapshot.exists()) return false;
      await upsertLocalRecords('purchaseReturns', [{ id: returnId, data: snapshot.data(), pending: false }]);
      confirmRecoveredDocument(doc(db, 'purchaseReturns', returnId), snapshot.data());
      return true;
    },
    replay: async record => {
      await runTransaction(db, async transaction => {
        const returnRef = doc(db, 'purchaseReturns', record.returnId);
        const medicineRef = doc(db, 'medicines', record.medicineId);
        const [returnSnapshot, medicineSnapshot] = await Promise.all([
          transaction.get(returnRef),
          transaction.get(medicineRef),
        ]);
        if (returnSnapshot.exists()) return;
        const recoveredAt = trustedNowISO();
        const plan = buildPurchaseReturnRecoveryPlan(record, medicineSnapshot.exists()
          ? { id: record.medicineId, ...medicineSnapshot.data() } : null, recoveredAt);
        transaction.set(returnRef, plan.returnData);
        if (plan.medicineUpdate) transaction.update(medicineRef, plan.medicineUpdate);
        if (plan.discrepancy) {
          transaction.set(doc(db, 'syncIssues', `purchase-return-stock-${record.returnId}`), {
            ...plan.discrepancy,
            type: 'purchase-return-stock-reconciliation',
            status: 'open',
            purchaseReturnId: record.returnId,
            returnNo: record.returnData.returnNo || record.returnId,
            devicePrefix: receiptDevice(String(record.returnData.returnNo || '')),
            message: `Purchase return ${record.returnData.returnNo || record.returnId} was uploaded without loss. `
              + `${plan.discrepancy.unappliedUnits} unit(s) could not be deducted because the cloud batch stock changed. `
              + 'Verify the physical count for this batch.',
            createdAt: recoveredAt,
            updatedAt: recoveredAt,
          });
        }
      });
    },
    remove: removePendingPurchaseReturn,
  });
}

async function checkStockConflicts() {
  // Only admins can read/reconcile syncIssues. Running this scan on every staff
  // device previously multiplied reads and let cached negative results revive a
  // warning after the medicine had already been corrected to zero.
  if (getActiveAuthSession()?.profile.role !== 'admin') {
    issueCount = 0;
    notify();
    return;
  }

  const medicines = await getDocsFromServer(query(collection(db, 'medicines'), where('stock', '<', 0)));
  const activeMedicines = medicines.docs.filter(medicine => isOperationalNegativeMedicine(medicine.data()));
  const negativeMedicineIds = new Set(activeMedicines.map(medicine => medicine.id));
  let existingIssues: StockSyncIssue[] = [];
  try {
    existingIssues = await getLocalCollectionOnce<StockSyncIssue>('syncIssues');
  } catch {
    // The initial mirror can still be finishing during startup. The confirmed
    // server scan remains safe; stale-warning cleanup will run on the next pass.
  }

  const issuesByMedicineId = new Map(
    existingIssues
      .filter(issue => issue.type === 'stock-negative' && issue.medicineId)
      .map(issue => [String(issue.medicineId), issue]),
  );

  const resolvedAt = trustedNowISO();
  for (const issueId of findClearedStockIssueIds(existingIssues, negativeMedicineIds)) {
    await updateDoc(doc(db, 'syncIssues', issueId), {
      status: 'resolved',
      resolvedAt,
      resolvedReason: 'stock-nonnegative',
    });
  }

  issueCount = activeMedicines.length + existingIssues.filter(issue => (
    ['sale-stock-reconciliation', 'purchase-return-stock-reconciliation'].includes(String(issue.type))
    && issue.status !== 'resolved'
  )).length;
  for (const medicine of activeMedicines) {
    const data = medicine.data();
    const stock = Number(data.stock || 0);
    const existing = issuesByMedicineId.get(medicine.id);
    if (!shouldWriteNegativeStockIssue(existing, stock)) continue;
    const now = trustedNowISO();
    await setDoc(doc(db, 'syncIssues', `stock-${medicine.id}`), {
      type: 'stock-negative',
      status: 'open',
      medicineId: medicine.id,
      medicineName: data.name || 'Medicine',
      stock,
      message: `${data.name || 'Medicine'} stock is negative after offline sync.`,
      devicePrefix: device.prefix,
      updatedAt: now,
      ...(existing ? { reopenedAt: now } : { createdAt: now }),
    }, { merge: true });
  }
  notify();
}

export async function runOfflineSyncNow() {
  if (!online || syncing) return;
  if (!isCloudAuthReady()) return;
  if (getLanStatus().role === 'sync-wait') return;
  if (!auth.currentUser) {
    lastError = '';
    notify();
    return;
  }
  const session = getActiveAuthSession();
  if (!session || session.profile.uid !== auth.currentUser.uid) return;
  syncing = true;
  lastError = '';
  notify();
  try {
    // Capture legacy pending/rejected returns before Firestore drains its SDK
    // queue or an authoritative snapshot replaces operational mirror records.
    await Promise.all([
      recoverPendingSaleReturnsFromMirror(),
      recoverPendingPurchaseReturnsFromMirror(),
    ]);
    try {
      await waitForSyncStep(waitForPendingWrites(db), 30_000, 'Queued cloud writes');
    } catch (error: any) {
      console.warn('Queued Firestore writes are still unresolved; durable sales remain in the outbox and will be verified on the next pass:', error);
      // Never replay the durable sale outbox while the SDK's original offline
      // batch may still commit. Both batches contain stock increments, so racing
      // them could deduct the same stock twice. Keeping the outbox is lossless;
      // a later pass first drains/rejects the SDK queue, then checks saleId.
      scheduleSafeRetry();
      if (error instanceof SyncTimeoutError) return;
      lastError = error?.message || 'Queued cloud writes could not be confirmed yet.';
      throw error;
    }
    const errors: string[] = [];
    // A failure in one durable queue must not starve other completed entries.
    for (const step of [replayPendingPosSales, replayPendingSaleReturns, replayPendingPurchaseReturns, processLabReportQueue, checkStockConflicts]) {
      try { await step(); }
      catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
    if (errors.length) throw new Error(errors.join(' | '));
  } catch (error: any) {
    lastError = error?.message || 'Offline sync failed.';
  } finally {
    syncing = false;
    await refreshPendingCount();
    if (!lastError && pendingCount === 0) await completeLanCloudSync();
    if (pendingCount > 0) scheduleSafeRetry();
    notify();
  }
}

function stopPendingWriteWatchers() {
  pendingWriteCollections.clear();
  notify();
}

function startPendingWriteWatchers() {
  // Full-cache listeners provide pending-write metadata for every module.
}

export function startOfflineSyncService() {
  if (started || typeof window === 'undefined') return;
  started = true;

  const updateOnline = (nextOnline = navigator.onLine) => {
    const wasOnline = online;
    online = nextOnline;
    notify();
    if (online && !wasOnline) void runOfflineSyncNow();
  };

  if (!window.electronAPI) {
    window.addEventListener('online', () => updateOnline(true));
    window.addEventListener('offline', () => updateOnline(false));
  }
  window.addEventListener('alfateh:auth-sync-ready', () => void runOfflineSyncNow());
  const onOutboxChanged = () => {
    void refreshPendingCount();
    if (online) scheduleSafeRetry();
  };
  window.addEventListener('alfateh:pos-outbox-changed', onOutboxChanged);
  window.addEventListener('alfateh:return-outbox-changed', onOutboxChanged);
  window.addEventListener('alfateh:purchase-return-outbox-changed', onOutboxChanged);
  subscribeLanStatus(lanStatus => updateOnline(lanStatus.online));
  subscribeOfflineCache(cacheStatus => {
    pendingWriteCollections.clear();
    cacheStatus.pendingCollections
      .filter(collectionName => PENDING_WRITE_COLLECTIONS.includes(collectionName))
      .forEach(collectionName => pendingWriteCollections.add(collectionName));
    notify();
  });
  onAuthStateChanged(auth, user => {
    lastError = '';
    if (user) {
      startPendingWriteWatchers();
      if (online) void runOfflineSyncNow();
    } else {
      stopPendingWriteWatchers();
    }
    notify();
  });
  void refreshPendingCount();
}

export function subscribeSyncStatus(listener: (snapshot: SyncSnapshot) => void) {
  listeners.add(listener);
  listener(currentSnapshot());
  return () => {
    listeners.delete(listener);
  };
}
