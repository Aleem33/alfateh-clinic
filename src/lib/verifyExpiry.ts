import { auth, db } from '../firebase';
import { collection, doc, runTransaction } from './firestore';
import { expiryExceptions, expiryIdentity, expiryInput } from './purchaseBatchDetails';
import { trustedNowISO } from './trustedClock';
import type { MedicineRecord } from './medicineIndex';

export async function verifyExpiry(medicine: MedicineRecord, purchases: Record<string, any>[], date: string) {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in online as an admin to verify expiry.');
  if (!date || expiryInput(date) !== date) throw new Error('Enter the exact expiry date on the packaging.');
  const ref = doc(db, 'medicines', medicine.id);
  const audit = doc(collection(db, 'auditLogs'));
  const timestamp = trustedNowISO();
  const identity = expiryIdentity(medicine);
  const exceptions = expiryExceptions(medicine, purchases, date);
  await runTransaction(db, async tx => {
    const snap = await tx.get(ref);
    const current = snap.data();
    if (!current || current.deleted || expiryIdentity({ ...current, id: snap.id }) !== identity ||
        (current.expiryDate ?? '') !== (medicine.recordedExpiry ?? medicine.expiryDate ?? '') ||
        current.expiryVerification?.auditId !== medicine.expiryVerification?.auditId) {
      throw new Error('This batch changed. Reopen it and check the packaging again.');
    }
    const previous = current.expiryDate ?? '';
    tx.update(ref, { expiryDate: date, updatedAt: timestamp,
      expiryVerification: { date, identity, exceptions, auditId: audit.id, verifiedAt: timestamp, verifiedBy: user.uid } });
    tx.set(audit, {
      kind: 'expiry-verification', action: 'update', entity: 'medicine', entityId: snap.id,
      userId: user.uid, userEmail: user.email || user.uid, timestamp, createdAt: timestamp,
      previousExpiry: previous, verifiedExpiry: date, exceptions, previousAuditId: current.expiryVerification?.auditId || null,
      detail: 'Verified packaging expiry: ' + current.name + ' · Batch ' + (current.batchNo || 'not recorded') +
        ' · ' + (previous || 'not recorded') + ' → ' + date + ' · ' + exceptions.length + ' historical exceptions',
    });
  });
}
