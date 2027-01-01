import { useEffect, useMemo, useState } from 'react';
import { canAccessPage } from '../lib/roleAccess';
import { subscribeToLocalCollection, type CollectionRecord } from '../lib/collectionRepository';
import { subscribeToSales, subscribeToSaleReturns, subscribeToPurchaseReturns } from '../lib/salesStore';
import { inYear, transactionDay } from '../lib/accountingYear';
import { useYear } from '../lib/useYear';
import { correctPriorEntry, correctionFields } from '../lib/yearCorrection';
import { isExpenseInScope } from '../lib/expenseScope';
import { payable } from '../pos/lib/purchaseTax';
import { getPurchaseBillNo } from '../pos/lib/purchaseBillNumbers';
import { getSaleReceiptNo } from '../pos/lib/receiptNumbers';
import { formatCurrency } from '../pos/lib/utils';
import { filterDoctorRecords, findCurrentDoctorStaff } from '../hms/lib/doctorAccess';
import { getActiveAuthSession } from '../lib/offlineAuth';
import { subscribeToAllMedicines } from '../lib/medicineStore';
import { findPurchaseReturnMedicine, resolvePurchaseReturnFinancials } from '../pos/lib/purchaseReturnFinancials';

const menus = {
  pos: [
    ['/sales','sales','Sales'], ['/purchases','purchases','Purchases'], ['/sale-returns','saleReturns','Sale returns'],
    ['/purchase-returns','purchaseReturns','Purchase returns'], ['/expenses','expenses','Expenses'],
    ['/customers','customerPayments','Customer payments'],
  ],
  hms: [
    ['/billing','bills','Hospital bills'], ['/expenses','expenses','Expenses'], ['/pharmacy','purchases','Purchases'],
    ['/appointments','appointments','Appointments'], ['/opd','consultations','Consultations'],
    ['/ipd','admissions','Admissions'], ['/lab','labOrders','Lab orders'], ['/audit','auditLogs','Audit log'],
  ],
};

function amount(name: string, row: CollectionRecord) {
  if (name === 'purchases') return payable(row);
  if (name === 'bills' && ['cancelled','no-show'].includes(row.paymentStatus)) return 0;
  const key = ({ sales:'total', bills:'total', expenses:'amount', saleReturns:'totalRefund',
    purchaseReturns:'refundAmount', customerPayments:'amount' } as Record<string,string>)[name];
  return key && row[key] != null ? Number(row[key]) : null;
}

export function YearArchive({ app, role, path }: { app: 'pos' | 'hms'; role: string; path: string }) {
  const year = useYear();
  const menu = menus[app].filter(([route]) => canAccessPage(app, role, route));
  const [name, setName] = useState((menu.find(([route]) => route === path) || menu[0])?.[1]);
  if (!menu.some(item => item[1] === name)) return <p>No permitted history.</p>;
  return <section className="space-y-4">
    <h1 className="font-bold text-2xl">{year} · {app === 'pos' ? 'Pharmacy' : 'Hospital'} history</h1>
    <p className="text-sm text-gray-600">Historical records are read-only. Return to the current year for live operations and full patient or inventory records.</p>
    <div className="flex flex-wrap gap-2">{menu.map(([,key,label]) =>
      <button key={key} className={'border rounded-lg p-2 ' + (name === key ? 'bg-blue-600 text-white' : 'bg-white')}
        onClick={() => setName(key)}>{label}</button>)}</div>
    <HistoryList key={name} name={name} app={app} role={role} />
  </section>;
}

function HistoryList({ name, app, role }: {name:string; app:'pos'|'hms'; role:string}) {
  const year = useYear();
  const [rows, setRows] = useState<CollectionRecord[]>();
  const [originals, setOriginals] = useState<CollectionRecord[]>();
  const [medicines, setMedicines] = useState<CollectionRecord[]>();
  const [staff, setStaff] = useState<CollectionRecord[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(100);
  const [edit, setEdit] = useState<CollectionRecord>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const doctor = role === 'doctor' && ['appointments','consultations'].includes(name);
  useEffect(() => {
    const fail = (e: unknown) => setError(String(e));
    const stop = name === 'sales' ? subscribeToSales(setRows, fail)
      : name === 'saleReturns' ? subscribeToSaleReturns(setRows, fail)
      : name === 'purchaseReturns' ? subscribeToPurchaseReturns(setRows, fail)
      : subscribeToLocalCollection(name, setRows, fail);
    const stopStaff = doctor ? subscribeToLocalCollection('staff', setStaff, fail) : undefined;
    const stopPurchases = name === 'purchaseReturns' ? subscribeToLocalCollection('purchases', setOriginals, fail) : undefined;
    const stopMedicines = name === 'purchaseReturns' ? subscribeToAllMedicines(setMedicines, fail) : undefined;
    return () => { stop(); stopStaff?.(); stopPurchases?.(); stopMedicines?.(); };
  }, [name, doctor]);
  const data = useMemo(() => {
    const purchases = new Map(originals?.map(p => [p.id,p]));
    function value(row: CollectionRecord) {
      if (name !== 'purchaseReturns') return amount(name,row);
      const original = purchases.get(row.originalPurchaseId);
      return resolvePurchaseReturnFinancials(row,original,findPurchaseReturnMedicine(row,original,medicines || [])).refundAmount;
    }
    const profile = getActiveAuthSession()?.profile;
    const permitted = doctor ? filterDoctorRecords(rows || [], !!profile, role,
      findCurrentDoctorStaff(staff || [], profile || null, profile)?.id || null) : rows || [];
    return permitted.filter(r => inYear(r, year) && (name !== 'expenses' || isExpenseInScope(r, app === 'pos' ? 'pharmacy' : 'hms')))
      .map(r => ({ r, date: transactionDay(r), value: value(r),
        label: [name === 'sales' ? getSaleReceiptNo(r) : name === 'purchases' ? getPurchaseBillNo(r) : r.billNo || r.returnNo || r.patientMRN,
          r.patientName, r.customerName, r.medicineName, r.supplierName, r.batchNo, r.invoiceNo, r.description,
          r.reason, r.note, r.notes, r.detail, r.paymentStatus || r.status].filter(Boolean).join(' · ') || r.id }))
      .sort((a,b) => b.date.localeCompare(a.date));
  }, [rows, originals, medicines, staff, year, name, app, doctor, role]);
  const filtered = data.filter(x => (x.date + ' ' + x.label + ' ' + x.r.id).toLowerCase().includes(query.trim().toLowerCase()));
  if (error) return <p role="alert">{error}</p>;
  if (!rows || (name === 'purchaseReturns' && (!originals || !medicines)) || (doctor && !staff)) return <p>Loading history…</p>;
  return <div className="space-y-3">
    <input className="p-2 border rounded-lg w-full" value={query} placeholder="Search history or date" onChange={e => setQuery(e.target.value)} />
    <p>{filtered.length} records {filtered.some(x => x.value !== null) && ' · ' + formatCurrency(filtered.reduce((sum,x) => sum + (x.value || 0),0))}</p>
    {notice && <p role="status">{notice}</p>}
    {edit && <form data-year-draft className="p-4 rounded bg-amber-50 space-y-2" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      const values = new FormData(e.currentTarget);
      setBusy(true);
      try {
        await correctPriorEntry(year,name,edit,String(values.get('field')),String(values.get('value')),String(values.get('reason')));
        setEdit(undefined); setNotice('Correction and audit saved.');
      } catch (e) { setNotice(String(e)); } finally { setBusy(false); }
    }}>
      <p>Admin correction · {edit.id} · Online only</p>
      <select name="field" className="p-2">{correctionFields[name].map(f => <option key={f} value={f}>{f}: {String(edit[f] ?? '—')}</option>)}</select>
      <input name="value" required className="p-2 border" placeholder="Corrected value" />
      <input name="reason" required className="p-2 border" placeholder="Reason for audit" />
      <button disabled={busy} className="p-2 bg-blue-700 text-white">Save with audit</button>
      <button type="button" disabled={busy} className="p-2" onClick={() => setEdit(undefined)}>Cancel</button>
    </form>}
    <div className="divide-y bg-white rounded-lg">{filtered.slice(0,limit).map(({r,date,label,value}) =>
      <div key={r.id} className="p-3 text-sm">
        <strong>{date}</strong> · {label} {value !== null && <strong>{formatCurrency(value)}</strong>}
        {r._pendingUpload && ' · Pending upload'}
        {role === 'admin' && correctionFields[name] && !edit && !r._pendingUpload &&
          <button className="ml-3 text-blue-700" onClick={() => {setEdit(r); setNotice('');}}>Correct</button>}
        {Array.isArray(r.items) && <details><summary>Items ({r.items.length})</summary>{r.items.map((i:any,index:number) =>
          <p key={index}>{i.name || i.description || i.medicineName} · {i.quantity ?? i.unitsReturned} · {i.total ?? i.amount ?? i.refundAmount}</p>)}</details>}
      </div>)}</div>
    {filtered.length > limit && <button onClick={() => setLimit(v => v + 100)}>Show more</button>}
  </div>;
}
