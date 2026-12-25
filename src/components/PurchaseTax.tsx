import { useState } from 'react';
import { allocateTaxes, emptyTax, taxInput, type TaxInput } from '../pos/lib/purchaseTax';

export function usePurchaseTax() {
  const [line, setLine] = useState(emptyTax);
  const [bill, setBill] = useState(emptyTax);
  const reset = (row: Record<string, any> = {}) => {
    setLine(taxInput(row, 'line'));
    setBill(taxInput(row, 'bill'));
  };
  return { line, bill, setLine, setBill, reset };
}

export function PurchaseTax({ tax, base, others = [], showLine = true }: {
  tax: ReturnType<typeof usePurchaseTax>; base: number; others?: Record<string, any>[]; showLine?: boolean;
}) {
  const field = (label: string, input: TaxInput, change: (next: TaxInput) => void) =>
    <label className="text-xs font-medium text-slate-700">{label}
      <div className="flex mt-1">
        <input type="number" min="0" step="0.01" placeholder="0" value={input.value}
          className="w-full min-w-0 rounded-l border bg-white p-2"
          onChange={e => change({ ...input, value: e.target.value })} />
        <select aria-label={label + ' unit'} value={input.mode} className="rounded-r border bg-white px-2"
          onChange={e => change({ ...input, mode: e.target.value === 'percent' ? 'percent' : 'rs' })}>
          <option value="rs">Rs</option><option value="percent">%</option>
        </select>
      </div>
    </label>;
  const rows = showLine ? [...others, { totalCost: base, lineTaxMode: tax.line.mode, lineTaxValue: tax.line.value }] : others;
  const subtotal = rows.reduce((s,r) => s + Number(r.totalCost || 0), 0);
  let summary;
  try {
    const amounts = allocateTaxes(rows, tax.bill);
    const total = amounts.reduce((s,r) => s + r.taxAmount, 0);
    summary = 'Subtotal Rs ' + subtotal.toFixed(2) + ' · Tax Rs ' + total.toFixed(2) + ' · Bill payable Rs ' + (subtotal + total).toFixed(2);
  } catch (error) { summary = (error as Error).message; }
  return <div className="col-span-full space-y-2 rounded-lg bg-slate-50 p-3">
    <div className="grid grid-cols-2 gap-3">
      {showLine && field('Medicine line tax', tax.line, tax.setLine)}
      {field('Entire bill tax', tax.bill, tax.setBill)}
    </div>
    <p className="text-xs text-gray-600">Optional. Both taxes apply separately to paid items before tax.</p>
    <p className="text-sm font-semibold">{summary}</p>
  </div>;
}
