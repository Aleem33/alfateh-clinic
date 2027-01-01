import { auth, db } from '../firebase';
import { collection, doc, runTransaction } from './firestore';
import { currentYear, inYear } from './accountingYear';
import { trustedNowISO } from './trustedClock';

export const correctionFields: Record<string, string[]> = {
  expenses: ['description', 'amount'], bills: ['notes'], sales: ['customerName', 'customerPhone'],
  purchases: ['notes'], saleReturns: ['reason'], purchaseReturns: ['reason'], customerPayments: ['note'],
};

export async function correctPriorEntry(year: string, name: string, row: Record<string, any>, field: string, value: string, reason: string) {
  const user = auth.currentUser;
  if (!user || !correctionFields[name]?.includes(field) || !reason.trim() || !value.trim() || row._pendingUpload)
    throw new Error('Sign in as admin and provide a correction and reason for a synced record.');
  if (field === 'amount' && (!/^\d+(\.\d{1,2})?$/.test(value) || !(Number(value) > 0) || !Number.isFinite(Number(value))))
    throw new Error('Enter a positive amount with up to two decimals.');
  const next = field === 'amount' ? Number(value) : value.trim();
  const ref = doc(db, name, row.id);
  const audit = doc(collection(db, 'auditLogs'));
  const timestamp = trustedNowISO();
  await runTransaction(db, async tx => {
    const profile = (await tx.get(doc(db, 'users', user.uid))).data();
    if (profile?.role !== 'admin' || profile.disabled || profile.deleted || profile.active === false) throw new Error('Administrator required.');
    const live = (await tx.get(ref)).data();
    if (!live || live.deleted || year >= currentYear() || !inYear(live, year) ||
      live[field] !== row[field] || live.yearCorrectionId !== row.yearCorrectionId || next === live[field])
      throw new Error('Record changed or value unchanged. Reopen the record before correcting.');
    tx.update(ref, { [field]: next, yearCorrectionId: audit.id });
    tx.set(audit, { kind: 'year-correction', action: 'update', entity: name, entityId: row.id,
      year, field, before: live[field] ?? null, after: next, reason: reason.trim(), userId: user.uid,
      userEmail: user.email || user.uid, timestamp, createdAt: timestamp,
      detail: year + ' correction · ' + name + ' ' + row.id + ' · ' + field + ': ' + (live[field] ?? '—') + ' → ' + next + ' · ' + reason.trim() });
  });
}
