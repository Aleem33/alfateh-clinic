import type { Unsubscribe } from 'firebase/firestore';
import { withExpiryHistory } from './purchaseBatchDetails';
import { subscribeToLocalCollection } from './collectionRepository';
import { indexMedicine, partitionMedicines, type MedicineRecord } from './medicineIndex';

type Subscriber = {
  onData: (medicines: MedicineRecord[]) => void;
  onError?: (error: unknown) => void;
  select: 'active' | 'archived' | 'all';
};

export type MedicineStoreSnapshot = {
  all: MedicineRecord[];
  active: MedicineRecord[];
  archived: MedicineRecord[];
  hasLoaded: boolean;
  fromCache: boolean;
};

const subscribers = new Set<Subscriber>();
let cachedAllMedicines: MedicineRecord[] = [];
let hasLoaded = false;
let fromCache = true;
let localUnsubscribe: Unsubscribe | null = null;

function currentSnapshot(): MedicineStoreSnapshot {
  const { active, archived } = partitionMedicines(cachedAllMedicines);
  return { all: cachedAllMedicines, active, archived, hasLoaded, fromCache };
}

function notifySubscribers() {
  const snapshot = currentSnapshot();
  for (const subscriber of subscribers) subscriber.onData(snapshot[subscriber.select]);
}

function startListener() {
  if (localUnsubscribe) return;
  // The complete mirror is the operational source in both rollout stages.
  // Firestore's own cache can evict documents and is not a complete inventory.
  let inventory: MedicineRecord[] | undefined;
  let history: Record<string, any>[] = [];
  const publish = () => {
    if (!inventory) return;
    cachedAllMedicines = withExpiryHistory(inventory, history);
    hasLoaded = true;
    fromCache = true;
    notifySubscribers();
  };
  const stopPurchases = subscribeToLocalCollection('purchases', records => {
    history = records;
    publish();
  }, error => {
    history = [];
    publish();
    for (const subscriber of subscribers) subscriber.onError?.(error);
  });
  const stopMedicines = subscribeToLocalCollection(
    'medicines',
    records => {
      inventory = records.map(item => indexMedicine(item));
      publish();
    },
    error => {
      for (const subscriber of subscribers) subscriber.onError?.(error);
    },
    { includeDeleted: false },
  );
  localUnsubscribe = () => { stopMedicines(); stopPurchases(); };
}

function stopListenerWhenIdle() {
  if (subscribers.size > 0) return;
  localUnsubscribe?.();
  localUnsubscribe = null;
  cachedAllMedicines = [];
  hasLoaded = false;
  fromCache = true;
}

export function subscribeToMedicines(
  onData: (medicines: MedicineRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const subscriber: Subscriber = { onData, onError, select: 'active' };
  subscribers.add(subscriber);
  if (hasLoaded) onData(currentSnapshot().active);
  startListener();

  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) stopListenerWhenIdle();
  };
}

export function subscribeToArchivedMedicines(
  onData: (medicines: MedicineRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const subscriber: Subscriber = { onData, onError, select: 'archived' };
  subscribers.add(subscriber);
  if (hasLoaded) onData(currentSnapshot().archived);
  startListener();

  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) stopListenerWhenIdle();
  };
}

/**
 * Subscribe to every non-deleted medicine batch, including archived batches.
 * Historical/accounting screens need this view so an archived batch does not
 * lose its supplier, cost, or batch context. Operational selectors should keep
 * using subscribeToMedicines(), which intentionally exposes active stock only.
 */
export function subscribeToAllMedicines(
  onData: (medicines: MedicineRecord[]) => void,
  onError?: (error: unknown) => void,
): Unsubscribe {
  const subscriber: Subscriber = { onData, onError, select: 'all' };
  subscribers.add(subscriber);
  if (hasLoaded) onData(currentSnapshot().all);
  startListener();

  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) stopListenerWhenIdle();
  };
}

export function getMedicineStoreSnapshot(): MedicineStoreSnapshot {
  return currentSnapshot();
}

export function getMedicinesOnce(): Promise<MedicineRecord[]> {
  return new Promise((resolve, reject) => {
    let unsubscribe: Unsubscribe | undefined;
    unsubscribe = subscribeToMedicines(
      medicines => {
        resolve(medicines);
        queueMicrotask(() => unsubscribe?.());
      },
      error => {
        reject(error);
        queueMicrotask(() => unsubscribe?.());
      },
    );
  });
}
