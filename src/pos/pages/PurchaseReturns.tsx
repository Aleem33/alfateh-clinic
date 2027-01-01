import { useYear } from '../../lib/useYear';
import { inYear, currentYear } from '../../lib/accountingYear';
import React, { useState, useEffect, useRef } from 'react';
import { collection, doc, increment, writeBatch } from '@/lib/firestore';
import { printOrShare } from '../lib/nativeUtils';
import { db, auth, handleFirestoreError, OperationType, getNextPosPurchaseReturnNo } from '../../firebase';
import { formatCurrency } from '../lib/utils';
import { getReturnNo } from '../lib/receiptNumbers';
import { Search, RotateCcw, X, CheckCircle, AlertTriangle, Printer } from 'lucide-react';
import { format } from 'date-fns';
import { subscribeToAllMedicines } from '../../lib/medicineStore';
import { PHARMACY_RECEIPT_NAME, receiptPolicyHtml } from '../lib/receiptBrand';
import { getTrustedClockReading } from '../../lib/trustedClock';
import { subscribeToLocalCollection } from '../../lib/collectionRepository';
import { subscribeToPurchaseReturns } from '../../lib/salesStore';
import { findPurchaseReturnMedicine, resolvePurchaseReturnFinancials, resolvePurchaseUnitCost } from '../lib/purchaseReturnFinancials';
import { ensureLanWriteAccess } from '../../lib/lanCoordinator';
import { getActiveAuthSession } from '../../lib/offlineAuth';
import { submitDurableReturn } from '../lib/submitDurableReturn';
import { purchaseUnitBuckets, returnedPurchaseBuckets, purchaseReturnBlockReason } from '../lib/purchaseReturnQuantities';
import {
  createPendingPurchaseReturn,
  queuePendingPurchaseReturn,
  removePendingPurchaseReturn,
} from '../lib/offlinePurchaseReturnsOutbox';

// ── Print via hidden iframe ───────────────────────────────────────────────────
function printSlip(slipHtml: string) {
  printOrShare(slipHtml, 'purchase-return-slip.html');
}

function buildPurchaseReturnSlip(data: any, upb: number) {
  const formatUnitsInline = (units: number, u: number) => {
    if (!u || u <= 1) return `${units} units`;
    const b = Math.floor(units / u);
    const l = units % u;
    if (b > 0 && l > 0) return `${b} box, ${l} loose`;
    if (b > 0) return `${b} box`;
    return `${l} loose`;
  };

  return `
    <div class="thermal-receipt">
      <div style="text-align:center;margin-bottom:10px">
        <div style="font-size:16px;font-weight:bold">${PHARMACY_RECEIPT_NAME}</div>
        <div style="font-weight:bold;letter-spacing:2px;margin-top:2px">PURCHASE RETURN</div>
        <div>${format(new Date(data.date), 'dd/MM/yyyy HH:mm')}</div>
        <div style="font-size:10px;margin-top:2px">Return No: ${getReturnNo(data)}</div>
      </div>
      <div style="font-size:10px;margin-bottom:5px">Supplier: <strong>${data.supplierName || 'N/A'}</strong></div>
      <div style="border-top:1px dashed #000;padding:6px 0;border-bottom:1px dashed #000;margin-bottom:6px">
        <table style="width:100%;table-layout:fixed;font-size:10px;border-collapse:collapse">
          <colgroup><col style="width:36%"><col style="width:20%"><col style="width:16%"><col style="width:28%"></colgroup>
          <thead><tr>
            <th style="text-align:left;padding-bottom:4px">Item</th>
            <th style="text-align:right;padding-bottom:4px">Price</th>
            <th style="text-align:center;padding-bottom:4px">Qty</th>
            <th style="text-align:right;padding-bottom:4px">Refund</th>
          </tr></thead>
          <tbody><tr>
            <td style="padding:3px 2px 3px 0;font-weight:bold;overflow-wrap:anywhere">${data.medicineName}</td>
            <td style="text-align:right;padding-top:3px;white-space:nowrap">${formatCurrency(data.costPricePerUnit)}</td>
            <td style="text-align:center;padding-top:3px">${data.totalUnitsReturned}</td>
            <td style="text-align:right;padding-top:3px">${formatCurrency(data.refundAmount)}</td>
          </tr></tbody>
        </table>
        <div style="font-size:9px;margin-top:3px">Returned: ${formatUnitsInline(data.totalUnitsReturned, upb)}</div>
        <div style="font-size:9px;margin-top:2px">Paid: ${data.paidUnitsReturned ?? data.totalUnitsReturned} · Bonus: ${data.bonusUnitsReturned || 0}</div>
      </div>
      ${data.reason ? `<div style="font-size:10px;margin-bottom:6px">Reason: ${data.reason}</div>` : ''}
      <div style="border-top:1px dashed #000;padding-top:6px;break-inside:avoid">
        <div style="display:grid;grid-template-columns:1fr auto;gap:6px;font-weight:bold;font-size:13px">
          <span>Refund Value:</span>
          <span>${formatCurrency(data.refundAmount)}</span>
        </div>
      </div>
      <div style="text-align:center;font-size:10px;margin-top:16px">Supplier acknowledgment required</div>
      <div style="text-align:center;font-size:10px">${PHARMACY_RECEIPT_NAME}</div>
      ${receiptPolicyHtml()}
    </div>
  `;
}

export function PurchaseReturns() {
  const [purchases, setPurchases] = useState<any[]>([]);
  const [medicines, setMedicines] = useState<Record<string, {
    [key: string]: any;
    id: string;
    name: string;
    batchNo?: string;
    supplierId?: string;
    supplierName?: string;
    archived: boolean;
    stock: number;
    bonusStockUnits: number;
    costPrice: number;
    unitsPerBox: number;
  }>>({});
  const year = useYear();
  const [returns, setReturns] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [selectedPurchase, setSelectedPurchase] = useState<any>(null);
  const [returnBoxes, setReturnBoxes] = useState('');
  const [returnLoose, setReturnLoose] = useState('0');
  const [bonusReturnBoxes, setBonusReturnBoxes] = useState('');
  const [bonusReturnLoose, setBonusReturnLoose] = useState('0');
  const [returnReason, setReturnReason] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    const unsubMedicines = subscribeToAllMedicines((medicineList) => {
      const stockMap: typeof medicines = {};
      medicineList.forEach(medicine => {
        stockMap[medicine.id] = {
          ...medicine,
          id: medicine.id,
          name: String(medicine.name || ''),
          batchNo: medicine.batchNo,
          supplierId: medicine.supplierId,
          supplierName: medicine.supplierName,
          archived: medicine.archived === true,
          stock: Number(medicine.stock || 0),
          bonusStockUnits: Math.min(Number(medicine.stock || 0), Math.max(0, Number(medicine.bonusStockUnits || 0))),
          costPrice: Number(medicine.costPrice || 0),
          unitsPerBox: Math.max(1, Number(medicine.unitsPerBox || 1)),
        };
      });
      setMedicines(stockMap);
    }, (e) => handleFirestoreError(e, OperationType.GET, 'medicines'));

    const unsubPurchases = subscribeToLocalCollection('purchases', records => {
      const list = [...records];
      list.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setPurchases(list);
    }, (e) => handleFirestoreError(e, OperationType.GET, 'purchases'));

    const unsubReturns = subscribeToPurchaseReturns(records => {
      const list = [...records];
      list.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setReturns(list);
    }, (e) => handleFirestoreError(e, OperationType.GET, 'purchaseReturns'));

    return () => { unsubMedicines(); unsubPurchases(); unsubReturns(); };
  }, []);

  const yearReturns = returns.filter(row => inYear(row,year));
  const filteredPurchases = purchases.filter(row => search.trim() || inYear(row,year)).filter(p =>
    p.medicineName?.toLowerCase().includes(search.toLowerCase()) ||
    p.batchNo?.toLowerCase().includes(search.toLowerCase()) ||
    p.supplierName?.toLowerCase().includes(search.toLowerCase())
  );

  const getAlreadyReturnedUnits = (purchaseId: string, bucket?: 'paid' | 'bonus') => {
    return returnedPurchaseBuckets(purchaseId, returns)[bucket || 'total'];
  };

  const openReturn = (purchase: any) => {
    setSelectedPurchase(purchase);
    setReturnBoxes('');
    setReturnLoose('0');
    setBonusReturnBoxes('');
    setBonusReturnLoose('0');
    setReturnReason('');
  };

  const unitsPerBox = selectedPurchase?.unitsPerBox || 1;
  const medicineList = Object.values(medicines);
  const selectedMedicine = selectedPurchase
    ? findPurchaseReturnMedicine(selectedPurchase, selectedPurchase, medicineList)
    : undefined;
  const blockReason = selectedPurchase ? purchaseReturnBlockReason(selectedPurchase, selectedMedicine, returns) : '';
  const costPricePerUnit = resolvePurchaseUnitCost(selectedPurchase)
    || resolvePurchaseUnitCost(selectedMedicine);
  const boxes = parseInt(returnBoxes || '0');
  const loose = parseInt(returnLoose || '0');
  const bonusBoxes = parseInt(bonusReturnBoxes || '0');
  const bonusLoose = parseInt(bonusReturnLoose || '0');
  const paidUnitsToReturn = boxes * unitsPerBox + loose;
  const bonusUnitsToReturn = bonusBoxes * unitsPerBox + bonusLoose;
  const totalUnitsToReturn = paidUnitsToReturn + bonusUnitsToReturn;
  const alreadyReturned = selectedPurchase ? getAlreadyReturnedUnits(selectedPurchase.id) : 0;
  const alreadyPaidReturned = selectedPurchase ? getAlreadyReturnedUnits(selectedPurchase.id, 'paid') : 0;
  const alreadyBonusReturned = selectedPurchase ? getAlreadyReturnedUnits(selectedPurchase.id, 'bonus') : 0;
  // Archived batches are loaded only for historical financial reconstruction;
  // they remain unavailable for a new operational supplier return.
  const currentBuckets = selectedMedicine?.archived ? undefined : selectedMedicine;
  const currentStock = currentBuckets?.stock || 0;
  const currentBonusStock = currentBuckets?.bonusStockUnits || 0;
  const currentPaidStock = Math.max(0, currentStock - currentBonusStock);
  const purchasedBuckets = selectedPurchase ? purchaseUnitBuckets(selectedPurchase) : { paid: 0, bonus: 0, total: 0 };
  const purchasedPaidUnits = purchasedBuckets.paid;
  const purchasedBonusUnits = purchasedBuckets.bonus;
  const maxPaidReturnable = Math.min(Math.max(0, purchasedPaidUnits - alreadyPaidReturned), currentPaidStock);
  const maxBonusReturnable = Math.min(Math.max(0, purchasedBonusUnits - alreadyBonusReturned), currentBonusStock);
  const maxReturnable = maxPaidReturnable + maxBonusReturnable;
  const hasPaidRefundRate = paidUnitsToReturn === 0 || costPricePerUnit > 0;
  const validQuantityInputs = [returnBoxes, returnLoose, bonusReturnBoxes, bonusReturnLoose]
    .every(value => value.trim() === '' || (Number.isSafeInteger(Number(value)) && Number(value) >= 0));
  const isValid = !blockReason && validQuantityInputs && totalUnitsToReturn > 0 && paidUnitsToReturn <= maxPaidReturnable
    && bonusUnitsToReturn <= maxBonusReturnable && hasPaidRefundRate;
  const refundAmount = paidUnitsToReturn * costPricePerUnit;

  const formatUnits = (units: number, upb: number) => {
    if (!upb || upb <= 1) return `${units} units`;
    const b = Math.floor(units / upb);
    const l = units % upb;
    if (b > 0 && l > 0) return `${b} box, ${l} loose`;
    if (b > 0) return `${b} box`;
    return `${l} loose`;
  };

  const handleSubmit = async () => {
    if (!isValid || !selectedPurchase || !selectedMedicine || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {

      const returnTimestamp = (await getTrustedClockReading()).nowIso;
      const returnNo = await getNextPosPurchaseReturnNo(returnTimestamp);
      const returnDoc = {
        returnNo,
        originalPurchaseId: selectedPurchase.id,
        medicineId: selectedMedicine.id,
        batchNo: selectedMedicine.batchNo || selectedPurchase.batchNo || '',
        medicineName: selectedPurchase.medicineName,
        supplierId: selectedPurchase.supplierId || null,
        supplierName: selectedPurchase.supplierName || 'N/A',
        boxesReturned: boxes,
        looseUnitsReturned: loose,
        paidBoxesReturned: boxes,
        paidLooseUnitsReturned: loose,
        bonusBoxesReturned: bonusBoxes,
        bonusLooseUnitsReturned: bonusLoose,
        paidUnitsReturned: paidUnitsToReturn,
        bonusUnitsReturned: bonusUnitsToReturn,
        totalUnitsReturned: totalUnitsToReturn,
        costPrice: costPricePerUnit * unitsPerBox,
        costPricePerUnit,
        refundAmount,
        reason: returnReason,
        date: returnTimestamp,
        processedBy: getActiveAuthSession()?.profile.uid || auth.currentUser?.uid || '',
        unitsPerBox,
      };

      const batch = writeBatch(db);
      const docRef = doc(collection(db, 'purchaseReturns'));
      const recoveryRecord = createPendingPurchaseReturn(docRef.id, returnDoc);
      // Save the complete operation before committing. If Firestore rejects an
      // offline batch later, the exact return can be replayed without duplicate
      // stock deductions or loss of the supplier return entry.
      batch.set(docRef, returnDoc);
      batch.update(doc(db, 'medicines', selectedMedicine.id), {
        stock: increment(-totalUnitsToReturn),
        ...(bonusUnitsToReturn > 0 ? { bonusStockUnits: increment(-bonusUnitsToReturn) } : {}),
      });
      await ensureLanWriteAccess();
      const confirmed = await submitDurableReturn({
        collection: 'purchaseReturns', id: docRef.id,
        queue: () => queuePendingPurchaseReturn(recoveryRecord),
        commit: () => batch.commit(),
        remove: () => removePendingPurchaseReturn(docRef.id),
        onError: error => handleFirestoreError(error, OperationType.CREATE, `purchaseReturns/${docRef.id}`),
      });

      const dataWithId = { ...returnDoc, id: docRef.id };
      setSelectedPurchase(null);
      setSuccessMsg(confirmed
        ? `Return to supplier processed — ${totalUnitsToReturn} units deducted`
        : `Return saved on this PC — ${totalUnitsToReturn} units; upload will retry automatically`);
      setTimeout(() => setSuccessMsg(''), 5000);
      setTimeout(() => printSlip(buildPurchaseReturnSlip(dataWithId, unitsPerBox)), 400);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'purchaseReturns');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      {successMsg && (
        <div className="fixed top-4 right-4 bg-green-600 text-white px-5 py-3 rounded-lg shadow-lg z-50 flex items-center gap-2">
          <CheckCircle className="w-5 h-5" /> {successMsg}
        </div>
      )}

      <h1 className="text-2xl font-bold text-gray-900">Purchase Returns</h1>
      <p className="text-sm text-gray-600">Use this page only for goods actually returned to a supplier. For a physical stock mismatch, ask an admin to verify the count and edit that batch in Medicines instead. Purchase quantities are not the current stock balance.</p>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">

        {/* Left – find purchase */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden flex flex-col">
          <div className="p-4 border-b border-gray-100">
            <p className="text-sm font-medium text-gray-600 mb-2">Search all years for the original purchase</p>
            <div className="relative">
              <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Search by medicine, batch, or supplier..."
                title="Search across all years for the original transaction" value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full pl-10 pr-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
          <div className="flex-1 overflow-auto divide-y divide-gray-100">
            {filteredPurchases.map(p => {
              const returned = returnedPurchaseBuckets(p.id, returns);
              const alreadyRet = returned.total;
              const purchased = purchaseUnitBuckets(p);
              const remaining = purchased.total - alreadyRet;
              const warning = returned.paid > purchased.paid || returned.bonus > purchased.bonus;
              return (
                <div key={p.id} className="p-4 hover:bg-gray-50 flex justify-between items-center gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-gray-900 text-sm truncate">{p.medicineName}</p>
                    <p className="text-xs text-gray-500">{p.supplierName} • {p.batchNo}</p>
                    <p className="text-xs text-gray-500">
                      {p.date ? format(new Date(p.date), 'MMM dd, yyyy') : ''} • +{formatUnits(purchased.total, p.unitsPerBox || 1)}
                    </p>
                    {alreadyRet > 0 && (
                      <span className="inline-block mt-1 text-[10px] bg-orange-100 text-orange-700 font-semibold px-1.5 py-0.5 rounded">
                        {formatUnits(alreadyRet, p.unitsPerBox || 1)} already returned
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => openReturn(p)}
                    disabled={remaining <= 0 && !warning}
                    className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 bg-orange-50 text-orange-700 rounded-lg text-xs font-semibold hover:bg-orange-100 border border-orange-200 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> {warning ? 'Review' : 'Return'}
                  </button>
                </div>
              );
            })}
            {filteredPurchases.length === 0 && (
              <div className="p-8 text-center text-gray-400 text-sm">No purchases found.</div>
            )}
          </div>
        </div>

        {/* Right – return history with reprint */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden flex flex-col">
          <div className="p-4 border-b border-gray-100">
            <h2 className="font-semibold text-gray-900">Return History</h2>
          </div>
          <div className="flex-1 overflow-auto divide-y divide-gray-100">
            {yearReturns.map(r => {
              const originalPurchase = purchases.find(purchase => purchase.id === r.originalPurchaseId);
              const linkedMedicine = findPurchaseReturnMedicine(r, originalPurchase, medicineList);
              const financials = resolvePurchaseReturnFinancials(r, originalPurchase, linkedMedicine);
              const printableReturn = { ...r, ...financials };
              return (
              <div key={r.id} className="p-4">
                <div className="flex justify-between items-start gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-gray-900">{r.medicineName}</p>
                    <p className="text-xs text-gray-500">{r.supplierName}</p>
                    <p className="text-xs text-gray-400 font-mono">Return #{getReturnNo(r)}</p>
                    <p className="text-xs text-gray-400">{r.date ? format(new Date(r.date), 'MMM dd, yyyy HH:mm') : ''}</p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {r.boxesReturned > 0 ? `${r.boxesReturned} box` : ''}
                      {r.looseUnitsReturned > 0 ? ` ${r.looseUnitsReturned} loose` : ''}
                      {' '}({r.totalUnitsReturned} units)
                    </p>
                    <p className="text-xs text-gray-500">Paid {r.paidUnitsReturned ?? r.totalUnitsReturned} · Bonus {r.bonusUnitsReturned || 0}</p>
                    {r._pendingUpload && <p className="text-xs text-blue-700">Saved on this PC · upload pending</p>}
                    {r.stockReconciliation?.some((entry: any) => entry.status === 'pending') && (
                      <p className="text-xs text-amber-700 font-medium">Return saved · stock review required</p>
                    )}
                    {r.reason && <p className="text-xs italic text-gray-400">"{r.reason}"</p>}
                  </div>
                  <div className="flex flex-col items-end gap-2 shrink-0">
                    <span className="text-orange-600 font-bold text-sm">{formatCurrency(financials.refundAmount)}</span>
                    <button
                      onClick={() => printSlip(buildPurchaseReturnSlip(printableReturn, r.unitsPerBox || originalPurchase?.unitsPerBox || 1))}
                      className="flex items-center gap-1 text-xs text-gray-500 hover:text-orange-600 border border-gray-200 hover:border-orange-300 px-2 py-1 rounded-md transition-colors"
                      title="Reprint receipt"
                    >
                      <Printer className="w-3.5 h-3.5" /> Print
                    </button>
                  </div>
                </div>
              </div>
            );})}
            {yearReturns.length === 0 && (
              <div className="p-8 text-center text-gray-400 text-sm">No purchase returns yet.</div>
            )}
          </div>
        </div>
      </div>

      {/* Process Return Modal */}
      {selectedPurchase && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md my-8">
            <div className="p-6 border-b border-gray-100 flex justify-between items-center">
              <div>
                <h2 className="text-xl font-bold text-gray-900">Return to Supplier</h2>
                <p className="text-sm text-gray-500 mt-0.5">{selectedPurchase.medicineName} • {selectedPurchase.supplierName}</p>
              </div>
              <button onClick={() => setSelectedPurchase(null)} className="p-1 text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {blockReason && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">{blockReason}</p>}
              <div className="bg-gray-50 rounded-lg p-3 text-sm space-y-1">
                <div className="flex justify-between text-gray-600">
                  <span>Purchase quantity (current record):</span>
                  <span className="font-medium">{formatUnits(purchasedBuckets.total, unitsPerBox)}</span>
                </div>
                <div className="flex justify-between text-gray-600">
                  <span>Already returned:</span>
                  <span className="font-medium text-orange-600">{formatUnits(alreadyReturned, unitsPerBox)}</span>
                </div>
                <div className="flex justify-between text-gray-600">
                  <span>Current stock:</span>
                  <span className="font-medium text-blue-600">{formatUnits(currentStock, unitsPerBox)} ({currentStock} individual units)</span>
                </div>
                <div className="flex justify-between font-semibold text-gray-900 pt-1 border-t border-gray-200">
                  <span>Available to return:</span>
                  <span>{formatUnits(maxReturnable, unitsPerBox)}</span>
                </div>
                <div className="flex justify-between text-xs text-gray-500">
                  <span>Paid / Bonus available:</span>
                  <span>{maxPaidReturnable} / {maxBonusReturnable} units</span>
                </div>
                <div className="flex justify-between text-gray-500 text-xs pt-1">
                  <span>Refund rate:</span>
                  <span>{formatCurrency(costPricePerUnit)} per unit {unitsPerBox > 1 ? `(box price ${formatCurrency(costPricePerUnit * unitsPerBox)} ÷ ${unitsPerBox})` : ''}</span>
                </div>
              </div>

              {unitsPerBox > 1 ? (
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Paid Boxes to Return</label>
                    <input
                      type="number" min="0" value={returnBoxes} placeholder="0"
                      onChange={e => setReturnBoxes(e.target.value)}
                      className="w-full p-2 border border-gray-300 rounded-md focus:ring-blue-500 focus:border-blue-500"
                    />
                    <p className="text-xs text-gray-400 mt-1">{unitsPerBox} units/box</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Paid Loose Units</label>
                    <input
                      type="number" min="0" value={returnLoose} placeholder="0"
                      onChange={e => setReturnLoose(e.target.value)}
                      className="w-full p-2 border border-gray-300 rounded-md focus:ring-blue-500 focus:border-blue-500"
                    />
                    <p className="text-xs text-gray-400 mt-1">individual units</p>
                  </div>
                </div>
              ) : (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Paid Units to Return</label>
                  <input
                    type="number" min="0" value={returnLoose} placeholder="0"
                    onChange={e => setReturnLoose(e.target.value)}
                    className="w-full p-2 border border-gray-300 rounded-md focus:ring-blue-500 focus:border-blue-500"
                  />
                </div>
              )}

              {purchasedBonusUnits > 0 && (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                  <p className="text-sm font-semibold text-emerald-800 mb-2">Free bonus return (zero refund)</p>
                  {unitsPerBox > 1 ? (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-medium text-gray-600 mb-1">Bonus Boxes</label>
                        <input type="number" min="0" value={bonusReturnBoxes} onChange={e => setBonusReturnBoxes(e.target.value)}
                          className="w-full p-2 border border-emerald-200 rounded-md" />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-gray-600 mb-1">Bonus Loose Units</label>
                        <input type="number" min="0" value={bonusReturnLoose} onChange={e => setBonusReturnLoose(e.target.value)}
                          className="w-full p-2 border border-emerald-200 rounded-md" />
                      </div>
                    </div>
                  ) : (
                    <input type="number" min="0" value={bonusReturnLoose} onChange={e => setBonusReturnLoose(e.target.value)}
                      className="w-full p-2 border border-emerald-200 rounded-md" />
                  )}
                </div>
              )}

              {!isValid && totalUnitsToReturn > 0 && (
                <div className="flex items-center gap-2 text-red-600 text-sm bg-red-50 p-2 rounded-lg">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  {blockReason || (!validQuantityInputs ? 'Enter non-negative whole numbers for paid and bonus quantities.' : !hasPaidRefundRate
                    ? 'This purchase has no cost price. Ask an admin to edit the original purchase cost before returning paid stock.'
                    : 'Paid and bonus returns cannot exceed their separate available quantities.')}
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Reason (optional)</label>
                <input
                  type="text" value={returnReason}
                  onChange={e => setReturnReason(e.target.value)}
                  placeholder="e.g. Expired, damaged, over-ordered..."
                  className="w-full p-2 border border-gray-300 rounded-md focus:ring-blue-500 focus:border-blue-500 text-sm"
                />
              </div>

              {isValid && (
                <div className="bg-orange-50 border border-orange-100 rounded-lg p-3 space-y-1">
                  <div className="flex justify-between text-sm text-orange-800">
                    <span>Units returning:</span>
                    <span className="font-semibold">{totalUnitsToReturn} units</span>
                  </div>
                  <div className="flex justify-between text-xs text-orange-700">
                    <span>Paid / Bonus:</span>
                    <span>{paidUnitsToReturn} / {bonusUnitsToReturn}</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-orange-900">
                    <span>Estimated Refund Value:</span>
                    <span>{formatCurrency(refundAmount)}</span>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button onClick={() => setSelectedPurchase(null)} className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-md font-medium text-sm">
                  Cancel
                </button>
                <button
                  onClick={handleSubmit}
                  disabled={!isValid || submitting}
                  className="px-4 py-2 bg-orange-600 text-white rounded-md font-medium text-sm hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2"
                >
                  <Printer className="w-4 h-4" />
                  {submitting ? 'Processing...' : 'Confirm Return & Print Slip'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
