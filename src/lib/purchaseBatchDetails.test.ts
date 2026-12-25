import { describe, expect, it } from 'vitest';
import { purchaseBatchOptions, expiryInput, expiryExceptions, expiryIdentity, withExpiryHistory } from './purchaseBatchDetails';
import { searchMedicines } from './medicineIndex';

const med = { id: 'one', name: 'Example', batchNo: '', expiryDate: '', supplierId: 's', stock: 9 };
const line = { medicineId: 'one', batchNo: '001A', expiryDate: '2028-04-12', supplierId: 's' };

describe('existing purchase batches', () => {
  it('resolves only reviewed exceptions including at zero stock and reopens for new evidence', () => {
    const m = { ...med, batchNo: '001A', stock: 0, expiryDate: '2029-01-01' };
    const rows = [{ ...line, id: 'old' }];
    const verified = { ...m, expiryVerification: { date: m.expiryDate, auditId: 'audit', identity: expiryIdentity(m),
      exceptions: expiryExceptions(m, rows, m.expiryDate) } };
    expect(withExpiryHistory([verified], rows)[0]).toEqual(verified);
    expect(withExpiryHistory([verified], [...rows, { ...line, id: 'new', expiryDate: m.expiryDate }])[0]).toEqual(verified);
    expect(withExpiryHistory([verified], [...rows, { ...line, id: 'new' }])[0].expiryReview).toBeTruthy();
    expect(withExpiryHistory([verified], [{ ...line, id: 'old', expiryDate: '2030-01-01' }])[0].expiryReview).toBeTruthy();
    expect(withExpiryHistory([{ ...verified, expiryDate: '2031-01-01' }], rows)[0].expiryReview).toBeTruthy();
  });
  it('recovers unique details and supports searching without mutating inventory', () => {
    const options = purchaseBatchOptions([{ ...med, __searchText: 'example' }], [line, line]);
    expect(searchMedicines(options, '001A')[0]).toMatchObject({ ...med, batchNo: '001A', expiryDate: line.expiryDate });
    expect(med.batchNo).toBe('');
  });
  it('ignores another record, supplier, deleted purchase and unrelated batch', () => {
    const saved = { ...med, batchNo: '001A' };
    expect(purchaseBatchOptions([saved], [
      { ...line, medicineId: 'two' }, { ...line, supplierId: 't' },
      { ...line, deleted: true }, { ...line, batchNo: '001B' }
    ])).toEqual([{ ...saved, expiryReview: 'Supplier differs from purchase history' }]);
  });
  it('never guesses between conflicting dates or batches', () => {
    expect(purchaseBatchOptions([med], [line, { ...line, expiryDate: '2029-04-12' }])[0].expiryDate).toBe('');
    expect(purchaseBatchOptions([med], [line, { ...line, batchNo: '002' }])[0]).toMatchObject({ ...med, expiryReview: 'Multiple batch numbers' });
  });
  it('keeps recorded expiry and date-only semantics', () => {
    const saved = { ...med, batchNo: '001A', expiryDate: '2029-03-01T00:00:00+05:00' };
    expect(purchaseBatchOptions([saved], [line])[0].expiryDate).toBe('2029-03-01');
    expect(expiryInput('2026-02-29')).toBe('');
    expect(expiryInput('22027-01-01')).toBe('');
  });
  it('remembers expiry entered for an unnumbered record without inventing a batch', () => {
    expect(purchaseBatchOptions([med], [{ ...line, batchNo: '' }])[0])
      .toEqual({ ...med, expiryDate: line.expiryDate });
  });
});
