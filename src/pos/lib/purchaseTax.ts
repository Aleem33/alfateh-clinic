type Row = Record<string, any>;
export type TaxInput = { mode: 'rs' | 'percent'; value: string };
export const emptyTax = (): TaxInput => ({ mode: 'rs', value: '' });
export function taxInput(row: Row, kind: 'line' | 'bill'): TaxInput {
  return { mode: row[kind + 'TaxMode'] === 'percent' ? 'percent' : 'rs',
    value: String(row[kind + 'TaxValue'] || '') };
}

function cents(base: number, input: TaxInput) {
  const value = Number(input.value);
  if (!Number.isFinite(value) || value < 0 || (input.mode === 'percent' && value > 100)
    || (input.value && !/^\d*(?:\.\d{0,2})?$/.test(input.value))) {
    throw new Error('Enter a non-negative tax with up to two decimals (maximum 100%).');
  }
  if (!base && value && input.mode === 'rs') throw new Error('A fixed tax requires a positive paid subtotal.');
  const amount = Math.round((input.mode === 'percent' ? base * value : value * 100) + 1e-8);
  if (!Number.isSafeInteger(amount)) throw new Error('Check the purchase amount and tax.');
  return amount;
}

// Preserve totalCost as the untaxed merchandise cost used by returns and stock.
export function payable(row: Row) {
  return Number(row.totalCost || 0) + Number(row.taxAmount || 0);
}

export function allocateTaxes(lines: Row[], bill: TaxInput) {
  const subtotal = lines.reduce((s, l) => s + Number(l.totalCost || 0), 0);
  const billCents = cents(subtotal, bill);
  let cumulative = 0, assigned = 0;
  return lines.map(l => {
    const base = Number(l.totalCost || 0);
    const line = taxInput(l, 'line');
    const individual = cents(base, line);
    cumulative += base;
    // Round cumulative shares, not each independent share, so the last paisa reconciles.
    const through = subtotal ? Math.round(billCents * (cumulative / subtotal)) : 0;
    const share = through - assigned;
    assigned = through;
    return {
      lineTaxMode: line.mode, lineTaxValue: Number(line.value), lineTaxAmount: individual / 100,
      billTaxMode: bill.mode, billTaxValue: Number(bill.value), billTaxAmount: share / 100,
      taxAmount: (individual + share) / 100,
    };
  });
}

export function editTaxes(records: Row[], original: Row, base: number, line: TaxInput, bill: TaxInput) {
  const rows = original.invoiceId ? records.filter(r => r.invoiceId === original.invoiceId) : [original];
  if (rows.length < Number(original.invoiceLineCount || 1) || !rows.some(r => r.id === original.id))
    throw new Error('Load the complete bill before changing tax.');
  rows.sort((a,b) => Number(a.invoiceLineNumber || 0) - Number(b.invoiceLineNumber || 0));
  const updated = rows.map(r => r.id === original.id
    ? { ...r, totalCost: base, lineTaxMode: line.mode, lineTaxValue: line.value } : r);
  const shares = allocateTaxes(updated, bill);
  return new Map(rows.map((r,i) => [r.id, shares[i]]));
}
