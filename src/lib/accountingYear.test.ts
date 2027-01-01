import { describe, expect, it } from 'vitest';
import { annualNumber, inYear, receiptDevice, transactionDay } from './accountingYear';
import { summarizeSalesFinancials } from '../pos/lib/salesFinancials';

const before = '2026-12-31T18:59:59.999Z';
const after = '2026-12-31T19:00:00Z';

describe('Pakistan accounting year', () => {
  it('keeps delayed uploads in their original year', () => {
    expect(transactionDay({ date: before, createdAt: after })).toBe('2026-12-31');
    expect(transactionDay({ date: after })).toBe('2027-01-01');
    expect(inYear({ businessDate: '2026-12-31', date: after }, '2026')).toBe(true);
    expect(inYear({ createdAt: { seconds: Date.parse(after)/1000 } }, '2027')).toBe(true);
    expect(inYear({ admissionDate: before, createdAt: after }, '2026')).toBe(true);
    expect(inYear({}, '2027')).toBe(false);
  });
  it('separates device sequences and reads both receipt formats', () => {
    const counts = new Map<string, number>();
    const next = (key: string) => {
      const n = (counts.get(key) || 0) + 1;
      counts.set(key,n);
      return 'R0N2-' + String(n).padStart(6,'0');
    };
    expect(annualNumber('SALE','posReceipt',before,next)).toBe('SALE-2026-R0N2-000001');
    expect(annualNumber('SALE','posReceipt',after,next)).toBe('SALE-2027-R0N2-000001');
    expect(annualNumber('SALE','posReceipt',before,next)).toBe('SALE-2026-R0N2-000002');
    expect(annualNumber('BILL','bill',after,next)).toBe('BILL-2027-R0N2-000001');
    expect(receiptDevice('SALE-2027-R0N2-000001')).toBe('R0N2');
    expect(receiptDevice('SALE-R0N2-000001')).toBe('R0N2');
    expect(() => annualNumber('SALE','posReceipt','',next)).toThrow();
  });
  it('accounts for a previous year receipt refund in the year returned', () => {
    const sale = Object.freeze({ date: before, total: 100, items: [{costTotal: 60}] });
    const refund = Object.freeze({ date: after, totalRefund: 30, items: [{costTotal: 18}] });
    const report = (y:string) => summarizeSalesFinancials([sale].filter(r => inYear(r,y)), [refund].filter(r => inYear(r,y)));
    expect(report('2026').netRevenue).toBe(100);
    expect(report('2027').netRevenue).toBe(-30);
    expect(report('2027').netCost).toBe(-18);
  });
});
