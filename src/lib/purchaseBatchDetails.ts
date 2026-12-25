import { indexMedicine, type MedicineRecord } from './medicineIndex';

type Row = Record<string, any>;
const batch = (value: unknown) => String(value ?? '').trim();

export function expiryInput(value: unknown): string {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(String(value ?? '').trim())?.[1];
  if (!day || day.startsWith('0000')) return '';
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(day) ? day : '';
}

// Purchase-only projection. Never amend inventory or use a name to infer a batch.
export function purchaseBatchOptions(medicines: MedicineRecord[], purchases: Row[]) {
  const history = new Map<string, Row[]>();
  for (const p of purchases) {
    if (!p.medicineId || p.deleted) continue;
    const rows = history.get(p.medicineId) ?? [];
    rows.push(p);
    history.set(p.medicineId, rows);
  }
  return medicines.map(m => {
    const saved = batch(m.batchNo);
    const savedDate = expiryInput(m.expiryDate);
    if (saved && savedDate && saved === m.batchNo && savedDate === m.expiryDate) return m;
    const rows = (history.get(m.id) ?? []).filter(p =>
      (!m.supplierId || !p.supplierId || m.supplierId === p.supplierId) &&
      (!saved || batch(p.batchNo).toLowerCase() === saved.toLowerCase()));
    const numbers = new Set(rows.map(p => batch(p.batchNo).toLowerCase()).filter(Boolean));
    const batchNo = saved || (numbers.size === 1 ? batch(rows.find(p => batch(p.batchNo))?.batchNo) : '');
    const dates = new Set(rows.filter(p => batch(p.batchNo).toLowerCase() === batchNo.toLowerCase())
      .map(p => expiryInput(p.expiryDate)).filter(Boolean));
    const expiryDate = savedDate || (!m.expiryDate && numbers.size <= 1 && dates.size === 1
      ? [...dates][0] : '');
    if (batchNo === m.batchNo) return expiryDate === m.expiryDate ? m : { ...m, expiryDate };
    return indexMedicine({ ...m, batchNo, expiryDate, __searchText: undefined, __medicineKey: undefined });
  });
}
