import { useEffect, useMemo, useRef, useState } from 'react';
import { subscribeToLocalCollection, type CollectionRecord } from '../../lib/collectionRepository';
import { verificationStatus, withExpiryHistory } from '../../lib/purchaseBatchDetails';
import { verifyExpiry } from '../../lib/verifyExpiry';
import { getPurchaseBillNo } from '../lib/purchaseBillNumbers';

type Selection = { medicine: CollectionRecord; history: CollectionRecord[] };

export function ExpiryVerification() {
  const [meds, setMeds] = useState<CollectionRecord[]>();
  const [purchases, setPurchases] = useState<CollectionRecord[]>();
  const [filter, setFilter] = useState('Review');
  const [search, setSearch] = useState('');
  const [selection, select] = useState<Selection>();
  const [date, setDate] = useState('');
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const lock = useRef(false);
  useEffect(() => {
    const fail = (e: Error) => setError(e.message);
    const a = subscribeToLocalCollection('medicines', setMeds, fail);
    const b = subscribeToLocalCollection('purchases', setPurchases, fail);
    return () => { a(); b(); };
  }, []);

  const rows = useMemo(() => {
    if (!meds || !purchases) return [];
    const byId = new Map<string, CollectionRecord[]>();
    for (const p of purchases) {
      if (p.deleted) continue;
      const list = byId.get(p.medicineId) || [];
      list.push(p);
      byId.set(p.medicineId, list);
    }
    return withExpiryHistory(meds.filter(m => !m.deleted), purchases).map((medicine: CollectionRecord) => {
      const history = byId.get(medicine.id) || [];
      const status = medicine.expiryReview ? 'Review'
        : verificationStatus(medicine, history) === 'verified' ? 'Verified'
        : !medicine.expiryDate ? 'Missing' : 'Recorded';
      return { medicine, history, status };
    }).sort((a,b) => String(a.medicine.name).localeCompare(String(b.medicine.name)));
  }, [meds, purchases]);
  const visible = rows.filter(({ medicine: m, status }) => (filter === 'All' || status === filter) &&
    [m.name, m.supplierName, m.batchNo, m.id].some(v => String(v || '').toLowerCase().includes(search.trim().toLowerCase())));

  const save = async () => {
    if (!selection || lock.current || !checked || !date) return;
    lock.current = true;
    setSaving(true);
    setError('');
    try {
      await verifyExpiry(selection.medicine, selection.history, date);
      setSuccess(selection.medicine.name + ' · Verified ' + date + '. Audit saved.');
      select(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Verification could not be confirmed. Check sync before retrying.');
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };
  const m = selection?.medicine;
  return <div className="space-y-4">
    <h1 className="text-2xl font-bold">Expiry Verification</h1>
    <p className="text-sm text-gray-600">Includes out-of-stock and archived batches. Check the physical pack before saving. An online connection is required to save.</p>
    {success && <p role="status" className="text-green-800">{success}</p>}
    {!selection && error && <p role="alert" className="text-red-700">{error}</p>}
    <div className="flex flex-wrap gap-2">
      {['Review','Missing','Verified','All'].map(key => <button key={key} onClick={() => setFilter(key)}
        className={filter === key ? 'rounded-lg bg-blue-600 text-white px-3 py-2' : 'rounded-lg bg-white border px-3 py-2'}>
        {key} ({key === 'All' ? rows.length : rows.filter(r => r.status === key).length})
      </button>)}
      <input className="rounded-lg p-2 border flex-1" placeholder="Search medicine, supplier or batch" value={search} onChange={e => setSearch(e.target.value)} />
    </div>
    {!meds || !purchases ? <p>Loading inventory and purchase history…</p> :
      <div className="bg-white rounded-xl divide-y">
        {!visible.length && <p className="p-5">No matching batches.</p>}
        {visible.map(row => {
          const item = row.medicine;
          return <button key={item.id} className="block text-left w-full p-4 hover:bg-blue-50" onClick={() => {
            select(row); setDate(''); setChecked(false); setError(''); setSuccess('');
          }}>
            <strong>{item.name} · Batch {item.batchNo || 'not recorded'}</strong>
            <span className="float-right text-blue-700">Review batch →</span>
            <p className="text-sm">{item.supplierName || 'No supplier'} · {item.stock} units {item.archived && ' · Archived'} · {item.expiryDate || 'No confirmed date'}</p>
            <p className="text-sm text-amber-800">{item.expiryReview || row.status}</p>
          </button>;
        })}
      </div>}
    {selection && m && <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div role="dialog" aria-modal="true" aria-label="Review batch" className="rounded-xl bg-white p-5 w-full max-w-2xl max-h-[90vh] overflow-auto space-y-4">
        <h2 className="text-xl font-bold">{m.name} · Batch {m.batchNo || 'not recorded'}</h2>
        <p>{m.supplierName || 'No supplier'} · {m.stock} units {m.archived && ' · Archived'}<br/>
          Record: {m.id} · Stored expiry: {(m.recordedExpiry ?? m.expiryDate) || 'None'}</p>
        {m.expiryReview && <p className="text-amber-800">{m.expiryReview}</p>}
        {m.expiryVerification && <p className="text-sm">Last verification: {m.expiryVerification.date} · {m.expiryVerification.verifiedAt} · Audit {m.expiryVerification.auditId}</p>}
        <h3 className="font-semibold">Linked purchases ({selection.history.length})</h3>
        <div className="max-h-48 overflow-auto divide-y text-sm">
          {selection.history.map(p => <div key={p.id} className="py-2">
            {p.date || 'Undated'} · {getPurchaseBillNo(p)} · {p.supplierName || 'No supplier'} · Batch {p.batchNo || 'None'} · <strong>Expiry {String(p.expiryDate || 'None')}</strong>
          </div>)}
        </div>
        <label className="block">Verified expiry on packaging
          <input type="date" className="block border p-2 rounded" value={date} disabled={saving}
            onChange={e => { setDate(e.target.value); setChecked(false); }} />
        </label>
        <label className="block"><input type="checkbox" disabled={saving || !date} checked={checked} onChange={e => setChecked(e.target.checked)} /> I checked this exact batch and expiry on the physical packaging.</label>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <div className="flex justify-end gap-3">
          <button disabled={saving} onClick={() => { select(undefined); setError(''); }}>Cancel</button>
          <button className="px-4 py-2 bg-blue-600 text-white rounded-lg disabled:opacity-50" disabled={!checked || !date || saving} onClick={save}>
            {saving ? 'Saving…' : 'Verify & Save'}
          </button>
        </div>
      </div>
    </div>}
  </div>;
}
