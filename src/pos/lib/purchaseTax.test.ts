import { expect, it } from 'vitest';
import { allocateTaxes, editTaxes, emptyTax, payable } from './purchaseTax';
import { groupPurchaseInvoices, purchaseReportLine, summarizePurchases } from './purchaseReporting';
import { resolvePurchaseUnitCost } from './purchaseReturnFinancials';
import { purchasePayload } from '../../lib/purchaseWriteGuard';

const lines = [
  { id: 'a', invoiceId: 'i', totalCost: 1000, paidUnits: 10, bonusUnits: 2, lineTaxValue: 5, lineTaxMode: 'percent' },
  { id: 'b', invoiceId: 'i', totalCost: 500, lineTaxValue: 20, lineTaxMode: 'rs' },
  { id: 'c', invoiceId: 'i', totalCost: 0, paidUnits: 0, bonusUnits: 10 },
];
it('adds line and bill tax once without changing medicine or refund costs', () => {
  const taxes = allocateTaxes(lines, { mode: 'percent', value: '10' });
  const rows = lines.map((r,i) => ({ ...r, ...taxes[i] }));
  expect(taxes.map(t => t.taxAmount)).toEqual([150,70,0]);
  expect(groupPurchaseInvoices(rows)[0].payable).toBe(1720);
  expect(summarizePurchases(rows.map(purchaseReportLine), 'invoice')[0]).toMatchObject({ tax: 220, payable: 1720 });
  expect(resolvePurchaseUnitCost(rows[0])).toBe(100);
  expect(purchasePayload(rows[0])).not.toBe(purchasePayload(lines[0]));
});
it('reconciles a fixed tax to the paisa and rebalances edits', () => {
  const bill = { mode: 'rs' as const, value: '10' };
  expect(allocateTaxes(lines, bill).map(t => t.billTaxAmount)).toEqual([6.67,3.33,0]);
  const edited = editTaxes(lines,lines[0],500,emptyTax(),bill);
  expect([...edited.values()].map(t => t.taxAmount)).toEqual([5,25,0]);
  expect(() => editTaxes(lines,{ ...lines[0], invoiceLineCount: 4 },500,emptyTax(),bill)).toThrow();
});
it('keeps legacy payables unchanged and rejects invalid amounts', () => {
  expect(payable({totalCost: 123.456})).toBe(123.456);
  for (const value of ['-1','101','0.001','NaN']) {
    expect(() => allocateTaxes(lines,{mode:'percent',value})).toThrow();
  }
  expect(() => allocateTaxes([lines[2]],{mode:'rs',value:'1'})).toThrow();
});
