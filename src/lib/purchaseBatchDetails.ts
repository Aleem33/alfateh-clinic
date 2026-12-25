import { indexMedicine, type MedicineRecord } from './medicineIndex';

type Row = Record<string, any>;
const batch = (value: unknown) => String(value ?? '').trim();

export function expiryIdentity(m: Row) {
  return JSON.stringify([m.id, m.name, m.batchNo, m.supplierId, m.supplierName, m.archived === true]);
}

// A verification acknowledges only the specific historical exceptions reviewed.
// A new conflicting receipt (even with a previously seen date) must be reviewed.
export function expiryExceptions(m: Row, rows: Row[], date: string) {
  return rows.filter(p => !p.deleted && p.medicineId === m.id && p.expiryDate &&
    (expiryInput(p.expiryDate) !== date ||
      (p.supplierId && m.supplierId && p.supplierId !== m.supplierId) ||
      batch(p.batchNo).toLowerCase() !== batch(m.batchNo).toLowerCase()))
    .map(p => JSON.stringify([p.id, p.batchNo, p.supplierId, p.expiryDate])).sort();
}

export function verificationStatus(m: Row, rows: Row[]) {
  const v = m.expiryVerification;
  if (!v?.auditId || !expiryInput(v.date) || v.date !== m.expiryDate ||
      v.identity !== expiryIdentity(m) || !Array.isArray(v.exceptions)) return 'unverified';
  const reviewed = new Set(v.exceptions);
  return expiryExceptions(m, rows, v.date).every(key => reviewed.has(key)) ? 'verified' : 'changed';
}

export function expiryInput(value: unknown): string {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(String(value ?? '').trim())?.[1];
  if (!day || day.startsWith('0000')) return '';
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? day : '';
}

// Join on document identity, never a medicine name.
export function purchaseBatchOptions(medicines: MedicineRecord[], purchases: Row[]) {
  const history = new Map<string, Row[]>();
  for (const p of purchases) {
    if (!p.medicineId || p.deleted) continue;
    const rows = history.get(p.medicineId) ?? [];
    rows.push(p);
    history.set(p.medicineId, rows);
  }
  return medicines.map(m => {
    const status = verificationStatus(m, history.get(m.id) || []);
    if (status === 'verified') return m;
    const saved = batch(m.batchNo);
    const savedDate = expiryInput(m.expiryDate);
    const rows = (history.get(m.id) ?? []).filter(p =>
      (!m.supplierId || !p.supplierId || m.supplierId === p.supplierId) &&
      (!saved || batch(p.batchNo).toLowerCase() === saved.toLowerCase()));
    const numbers = new Set(rows.map(p => batch(p.batchNo).toLowerCase()).filter(Boolean));
    const batchNo = saved || (numbers.size === 1 ? batch(rows.find(p => batch(p.batchNo))?.batchNo) : '');
    const matching = rows.filter(p => batch(p.batchNo).toLowerCase() === batchNo.toLowerCase());
    const dates = new Set(matching.map(p => expiryInput(p.expiryDate)).filter(Boolean));
    if (savedDate) dates.add(savedDate);
    const invalid = [m, ...matching].some(p => p.expiryDate && !expiryInput(p.expiryDate));
    const supplierMismatch = !savedDate && !dates.size && history.get(m.id)?.some(p =>
      p.expiryDate && m.supplierId && p.supplierId && m.supplierId !== p.supplierId &&
      saved.toLowerCase() === batch(p.batchNo).toLowerCase());
    const warning = status === 'changed' ? 'New conflicting purchase since verification'
      : supplierMismatch ? 'Supplier differs from purchase history'
      : numbers.size > 1 ? 'Multiple batch numbers'
      : dates.size > 1 || invalid ? [...dates, ...(invalid ? ['Invalid date'] : [])].sort().join(' / ') : '';
    const expiryDate = savedDate || (!warning && dates.size === 1
      ? [...dates][0] : '');
    if (warning) return { ...m, batchNo, expiryDate, expiryReview: warning };
    if (batchNo === m.batchNo) return expiryDate === m.expiryDate ? m : { ...m, expiryDate };
    return indexMedicine({ ...m, batchNo, expiryDate, __searchText: undefined, __medicineKey: undefined });
  });
}

// Do not change inventory identity or persist projected fields in medicine edits.
export function withExpiryHistory(medicines: MedicineRecord[], purchases: Row[]) {
  return purchaseBatchOptions(medicines, purchases).map((view, i) => {
    const original = medicines[i];
    if (original.expiryDate === view.expiryDate && !view.expiryReview) return original;
    return { ...original, expiryDate: view.expiryDate, expiryReview: view.expiryReview || '',
      recordedExpiry: original.expiryDate ?? '' };
  });
}
