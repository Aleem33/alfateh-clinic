import { useYear } from '../../lib/useYear';
import { inYear, currentYear } from '../../lib/accountingYear';
import React, { useState, useEffect } from 'react';
import { collection, doc, increment, writeBatch, writePurchaseEditBatch } from '@/lib/firestore';
import { PurchaseTax, usePurchaseTax } from '../../components/PurchaseTax';
import { allocateTaxes, editTaxes, payable } from '../../pos/lib/purchaseTax';
import { purchaseBatchOptions } from '../../lib/purchaseBatchDetails';
import { purchaseEditKey } from '../../lib/purchaseWriteGuard';
import { db, auth, handleFirestoreError, OperationType } from '../../firebase';
import { formatCurrency } from '../lib/utils';
import { Search, Truck, PackagePlus, X, ChevronDown, CheckCircle, Edit2, AlertCircle, Trash2 } from 'lucide-react';
import { format } from 'date-fns';
import { purchaseMedicineOptions } from '../lib/medicineAvailability';
import { subscribeToMedicines } from '../../lib/medicineStore';
import { ensureMedicinePurchaseBatch, findMedicinePurchaseBatch } from '../../lib/medicineOperations';
import { calculatePurchaseQuantities, getEditedBatchSellingPriceUpdate, hasDuplicatePurchaseInvoiceLine, validateExistingBatchPurchase } from '../lib/purchaseInvoice';
import { clinicDateKey } from '../../lib/clinicDate';
import { getTrustedClockReading, trustedNow } from '../../lib/trustedClock';
import { subscribeToLocalCollection } from '../../lib/collectionRepository';
import { MonthSelector } from '../../components/MonthSelector';
import { historyDateKey, matchesMonth } from '../../lib/monthFilter';
import { PurchaseReports } from '../components/PurchaseReports';
import { PurchaseInvoiceHistory } from '../components/PurchaseInvoiceHistory';
import { groupPurchaseInvoices, purchaseReportLine } from '../lib/purchaseReporting';
import { getNextPurchaseBillNo } from '../lib/purchaseBillNumbers';
import { subscribeToPurchaseReturns } from '../../lib/salesStore';
import { validatePurchaseEditAgainstReturns } from '../lib/purchaseReturnQuantities';

const today = () => clinicDateKey(trustedNow());
const emptyPurchaseForm = () => ({
  supplierId: '', boxesPurchased: '', looseUnitsPurchased: '0',
  bonusBoxes: '0', bonusLooseUnits: '0',
  unitsPerBox: '1', costPrice: '', retailPrice: '', unitPrice: '',
  batchNo: '', expiryDate: '', date: today(), invoiceNo: '', notes: '',
});


export function Purchases({ canEdit = false }: { canEdit?: boolean }) {
  const year = useYear();
  const historical = year !== currentYear();
  canEdit = canEdit && !historical;
  const tax = usePurchaseTax();
  const purchaseWriteLock=React.useRef(false);
  const [medicines, setMedicines] = useState<any[]>([]);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [purchaseReturns, setPurchaseReturns] = useState<any[]>([]);
  const [returnsReady, setReturnsReady] = useState(false);
  const [search, setSearch] = useState('');
  const [month, setMonth] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('');
  const [medicineFilter, setMedicineFilter] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [successMsg, setSuccessMsg] = useState('');
  const [formError, setFormError] = useState('');
  const [editingPurchase, setEditingPurchase] = useState<any | null>(null);
  const [purchaseBatchMode, setPurchaseBatchMode] = useState<'existing' | 'new'>('existing');

  const [invoiceLines, setInvoiceLines] = useState<any[]>([]);
  const [savingInvoice, setSavingInvoice] = useState(false);
  const [selectedMedicine, setSelectedMedicine] = useState<any>(null);
  const [medSearch, setMedSearch] = useState('');
  const [medDropdownOpen, setMedDropdownOpen] = useState(false);
  const [showOutOfStockBatches, setShowOutOfStockBatches] = useState(false);
  const [formData, setFormData] = useState(emptyPurchaseForm);

  useEffect(() => {
    const u1 = subscribeToMedicines(setMedicines,
      e => handleFirestoreError(e, OperationType.GET, 'medicines'));
    const u2 = subscribeToLocalCollection('suppliers', setSuppliers,
      e => handleFirestoreError(e, OperationType.GET, 'suppliers'));
    const u3 = subscribeToLocalCollection('purchases', records => {
      const list = [...records];
      list.sort((a: any, b: any) => historyDateKey(b).localeCompare(historyDateKey(a)));
      setPurchases(list);
    }, e => handleFirestoreError(e, OperationType.GET, 'purchases'));
    const u4 = canEdit ? subscribeToPurchaseReturns(records => {
      setPurchaseReturns(records);
      setReturnsReady(true);
    }, e => { setReturnsReady(false); handleFirestoreError(e, OperationType.GET, 'purchaseReturns'); }) : () => {};
    return () => { u1(); u2(); u3(); u4(); };
  }, [canEdit]);

  const purchaseOptions = purchases.filter(p => inYear(p, year)).map(purchaseReportLine);
  const scopedPurchases = purchases.filter(p => inYear(p, year) && matchesMonth(p, month)
    && (!supplierFilter || purchaseReportLine(p).supplierKey === supplierFilter)
    && (!medicineFilter || purchaseReportLine(p).medicineKey === medicineFilter));
  const filteredPurchases = scopedPurchases.filter(p => !search.trim() || [
    p.medicineName, p.batchNo, p.supplierName, p.purchaseBillNo, p.invoiceNo, p.supplierInvoiceNo, p.invoiceId,
  ].some(value => String(value || '').toLowerCase().includes(search.trim().toLowerCase())));

  const todayPurchases = historical ? scopedPurchases : purchases.filter(purchase => historyDateKey(purchase) === today());
  const todayInvoices = groupPurchaseInvoices(todayPurchases);
  const todaySummary = todayPurchases.reduce((summary, purchase) => ({
    lines: summary.lines + 1,
    units: summary.units + Number(purchase.totalUnitsAdded ?? purchase.unitsAdded ?? 0),
    payable: summary.payable + payable(purchase),
  }), { lines: 0, units: 0, payable: 0 });

  const batches = React.useMemo(() => purchaseBatchOptions(medicines, purchases), [medicines, purchases]);
  // The local purchase history can finish loading after the medicine list.
  useEffect(() => {
    if (!selectedMedicine || editingPurchase || purchaseBatchMode !== 'existing') return;
    const match = batches.find(m => m.id === selectedMedicine.id);
    if (!match || (selectedMedicine.batchNo && selectedMedicine.batchNo !== match.batchNo)) return;
    setFormData(prev => ({ ...prev, batchNo: prev.batchNo || match.batchNo,
      expiryDate: prev.expiryDate || match.expiryDate }));
  }, [batches, selectedMedicine, editingPurchase, purchaseBatchMode]);
  const medicineOptions = purchaseMedicineOptions(batches, medSearch, showOutOfStockBatches);
  const filteredMeds = medicineOptions.visible;

  const handleSelectMedicine = (med: any) => {
    setSelectedMedicine(med);
    setMedSearch(med.name);
    setMedDropdownOpen(false);
    setPurchaseBatchMode('existing');
    setFormData(prev => ({
      ...prev,
      unitsPerBox: String(med.unitsPerBox || 1),
      costPrice: (med.costPrice || 0).toString(),
      retailPrice: (med.retailPrice || med.price || 0).toString(),
      unitPrice: (med.unitPrice || (med.unitsPerBox > 0 ? (Number(med.retailPrice || med.price || 0) / med.unitsPerBox) : med.price) || 0).toString(),
      batchNo: med.batchNo || '',
      expiryDate: med.expiryDate || '',
      supplierId: prev.supplierId || med.supplierId || '',
    }));
  };

  const updateRetailAndUnits = (retail: string, unitsPerBoxValue: string) => {
    const rPrice = parseFloat(retail);
    const units = parseInt(unitsPerBoxValue || '1');
    if (!isNaN(rPrice) && units > 0) {
      setFormData(prev => ({ ...prev, retailPrice: retail, unitsPerBox: unitsPerBoxValue, unitPrice: (rPrice / units).toFixed(2) }));
    } else {
      setFormData(prev => ({ ...prev, retailPrice: retail, unitsPerBox: unitsPerBoxValue }));
    }
  };

  const buildPurchaseLine = (skipBatchValidation = false) => {
    if (!selectedMedicine) throw new Error('Select a medicine first.');
    const quantities = calculatePurchaseQuantities(
      formData.boxesPurchased,
      formData.looseUnitsPurchased,
      formData.unitsPerBox,
      formData.costPrice,
      formData.bonusBoxes,
      formData.bonusLooseUnits,
    );
    if (quantities.totalUnits <= 0) throw new Error('Enter at least one box or loose unit.');

    const supplier = suppliers.find(item => item.id === formData.supplierId);
    const supplierName = formData.supplierId ? (supplier?.name || selectedMedicine.supplierName || '') : '';
    const batchNo = purchaseBatchMode === 'new'
      ? formData.batchNo.trim()
      : (formData.batchNo.trim() || selectedMedicine.batchNo || '');
    const retailPrice = formData.retailPrice.trim()
      ? Number(formData.retailPrice)
      : Number(selectedMedicine.retailPrice || selectedMedicine.price || 0);
    const unitPrice = formData.unitPrice.trim()
      ? Number(formData.unitPrice)
      : Number(selectedMedicine.unitPrice || 0);

    if (!skipBatchValidation && purchaseBatchMode === 'new' && !batchNo) {
      throw new Error('Enter a batch number for the new batch. Existing batches will not be changed.');
    }
    if (!skipBatchValidation && purchaseBatchMode === 'new' && findMedicinePurchaseBatch(selectedMedicine, {
      batchNo,
      supplierId: formData.supplierId || '',
      supplierName,
    }, medicines)) {
      throw new Error(`Batch ${batchNo} already exists for this medicine and supplier. Select Existing Batch or enter a different batch number.`);
    }
    if (!skipBatchValidation && purchaseBatchMode === 'existing') {
      const validationError = validateExistingBatchPurchase({ unitsPerBox: quantities.unitsPerBox, retailPrice }, selectedMedicine);
      if (validationError) throw new Error(validationError);
    }

    const line = {
      id: doc(collection(db, 'purchases')).id,
      medicineId: selectedMedicine.id,
      medicineName: selectedMedicine.name,
      sourceMedicine: selectedMedicine,
      batchMode: purchaseBatchMode,
      batchNo,
      expiryDate: formData.expiryDate || (purchaseBatchMode === 'existing' ? selectedMedicine.expiryDate : '') || '',
      supplierId: formData.supplierId || '',
      supplierName,
      retailPrice: Number.isFinite(retailPrice) ? retailPrice : 0,
      unitPrice: Number.isFinite(unitPrice) ? unitPrice : 0,
      ...quantities,
      ...allocateTaxes([{ totalCost: quantities.totalCost, lineTaxMode: tax.line.mode, lineTaxValue: tax.line.value }], { mode: 'rs', value: '' })[0],
    };
    if (!skipBatchValidation && hasDuplicatePurchaseInvoiceLine(invoiceLines, line)) {
      throw new Error('This medicine batch is already in the purchase bill. Remove that line first if you need to replace it.');
    }
    return line;
  };

  const resetCurrentLine = () => {
    setSelectedMedicine(null);
    setMedSearch('');
    setMedDropdownOpen(false);
    setPurchaseBatchMode('existing');
    setFormData(previous => ({
      ...emptyPurchaseForm(),
      supplierId: previous.supplierId,
      date: previous.date,
      notes: previous.notes,
      invoiceNo: previous.invoiceNo,
    }));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError('');
    if (!editingPurchase) {
      try {
        const line = buildPurchaseLine();
        setInvoiceLines(previous => hasDuplicatePurchaseInvoiceLine(previous,line) ? previous : [...previous, line]);
        tax.setLine({ mode: 'rs', value: '' });
        resetCurrentLine();
      } catch (error) {
        setFormError(error instanceof Error ? error.message : 'Unable to add this purchase line.');
      }
      return;
    }

    if (!canEdit || purchaseWriteLock.current || !inYear(editingPurchase, currentYear())) return;
    purchaseWriteLock.current=true;
    try {
      if (!returnsReady) throw new Error('Purchase return history is still loading. Wait before editing this purchase; existing entries are preserved.');
      if (formData.date && !formData.date.startsWith(currentYear() + '-')) { setFormError('Select a date in the current year.'); return; }
      const line = buildPurchaseLine(true);
      const shares = editTaxes(purchases, editingPurchase, line.totalCost, tax.line, tax.bill);
      const returnError = validatePurchaseEditAgainstReturns(editingPurchase, line, purchaseReturns);
      if (returnError) { setFormError(returnError); return; }
      if (line.unitsPerBox !== Math.max(1, Number(selectedMedicine.unitsPerBox || 1))) {
        setFormError('Units per box cannot be changed while editing an existing batch purchase.');
        return;
      }
      const sellingPriceUpdate = getEditedBatchSellingPriceUpdate(line, {
        retailPrice: editingPurchase.retailPrice ?? selectedMedicine.retailPrice ?? selectedMedicine.price ?? 0,
        unitPrice: editingPurchase.unitPrice ?? selectedMedicine.unitPrice ?? 0,
      });
      const oldUnits = Number(editingPurchase.totalUnitsAdded || editingPurchase.unitsAdded || 0);
      const oldBonusUnits = Number(editingPurchase.bonusUnits || 0);
      const stockDelta = line.totalUnits - oldUnits;
      const bonusDelta = line.bonusUnits - oldBonusUnits;
      const nextStock = Number(selectedMedicine.stock || 0) + stockDelta;
      const nextBonusStock = Number(selectedMedicine.bonusStockUnits || 0) + bonusDelta;
      if (nextStock < 0 || nextBonusStock < 0 || nextBonusStock > nextStock) {
        setFormError('This change would make the batch stock negative. Reduce the adjustment or correct current stock first.');
        return;
      }
      const timestamp = (await getTrustedClockReading()).nowIso;
      const batch = writePurchaseEditBatch(db,purchaseEditKey(editingPurchase));
      const sharedInvoiceUpdate = {
        invoiceNo: formData.invoiceNo.trim(),
        supplierInvoiceNo: formData.invoiceNo.trim(),
        date: formData.date || today(),
        notes: formData.notes,
        updatedAt: timestamp,
        updatedBy: auth.currentUser?.uid || 'unknown',
      };
      batch.update(doc(db, 'purchases', editingPurchase.id), {
        medicineId: editingPurchase.medicineId || line.medicineId,
        medicineName: line.medicineName,
        supplierId: line.supplierId || null,
        supplierName: line.supplierName || 'N/A',
        boxesPurchased: line.boxesPurchased,
        looseUnitsPurchased: line.looseUnitsPurchased,
        paidBoxesPurchased: line.paidBoxesPurchased,
        paidLooseUnitsPurchased: line.paidLooseUnitsPurchased,
        bonusBoxes: line.bonusBoxes,
        bonusLooseUnits: line.bonusLooseUnits,
        paidUnits: line.paidUnits,
        bonusUnits: line.bonusUnits,
        totalUnitsAdded: line.totalUnits,
        unitsPerBox: line.unitsPerBox,
        costPrice: line.costPrice,
        costPricePerUnit: line.costPricePerUnit,
        retailPrice: line.retailPrice,
        unitPrice: line.unitPrice,
        batchNo: line.batchNo,
        expiryDate: line.expiryDate,
        ...sharedInvoiceUpdate,
        ...shares.get(editingPurchase.id),
        totalCost: line.totalCost,
      });
      if (editingPurchase.invoiceId) {
        purchases.filter(purchase => purchase.id !== editingPurchase.id
          && purchase.invoiceId === editingPurchase.invoiceId).forEach(purchase => {
          batch.update(doc(db, 'purchases', purchase.id), { ...sharedInvoiceUpdate, ...shares.get(purchase.id) });
        });
      }
      batch.update(doc(db, 'medicines', line.medicineId), {
        stock: increment(stockDelta),
        bonusStockUnits: increment(bonusDelta),
        costPrice: line.costPrice,
        ...sellingPriceUpdate,
        updatedAt: timestamp,
      });
      await batch.commit();
      setSuccessMsg(`Updated purchase for "${line.medicineName}"`);
      closeModal();
      setTimeout(() => setSuccessMsg(''), 4000);
    } catch (error) {
      setFormError(handleFirestoreError(error, OperationType.UPDATE, 'purchases'));
    } finally {
      purchaseWriteLock.current=false;
    }
  };

  const handleSaveInvoice = async () => {
    if (historical || (formData.date && !formData.date.startsWith(currentYear() + '-'))) { setFormError('Select a date in the current year.'); return; }
    if (invoiceLines.length === 0 || savingInvoice || purchaseWriteLock.current) return;
    purchaseWriteLock.current=true;
    setSavingInvoice(true);
    setFormError('');
    try {
      const timestamp = (await getTrustedClockReading()).nowIso;
      const taxes = allocateTaxes(invoiceLines, tax.bill);
      const invoiceId = doc(collection(db, 'purchases')).id;
      const purchaseBillNo = getNextPurchaseBillNo(formData.date || timestamp);
      const batch = writeBatch(db);

      for (let index = 0; index < invoiceLines.length; index += 1) {
        const line = invoiceLines[index];
        const batchTarget = line.batchMode === 'existing'
          ? { medicineId: line.medicineId, created: false }
          : await ensureMedicinePurchaseBatch(line.sourceMedicine, {
              batchNo: line.batchNo,
              expiryDate: line.expiryDate,
              stock: line.totalUnits,
              bonusStockUnits: line.bonusUnits,
              unitsPerBox: line.unitsPerBox,
              costPrice: line.costPrice,
              retailPrice: line.retailPrice,
              unitPrice: line.unitPrice,
              supplierId: line.supplierId,
              supplierName: line.supplierName,
            }, medicines, batch);
        const purchaseRef = doc(db, 'purchases', line.id);
        batch.set(purchaseRef, {
          invoiceId,
          purchaseBillNo,
          invoiceLineNumber: index + 1,
          invoiceLineCount: invoiceLines.length,
          medicineId: batchTarget.medicineId,
          medicineName: line.medicineName,
          supplierId: line.supplierId || null,
          supplierName: line.supplierName || 'N/A',
          boxesPurchased: line.boxesPurchased,
          looseUnitsPurchased: line.looseUnitsPurchased,
          paidBoxesPurchased: line.paidBoxesPurchased,
          paidLooseUnitsPurchased: line.paidLooseUnitsPurchased,
          bonusBoxes: line.bonusBoxes,
          bonusLooseUnits: line.bonusLooseUnits,
          paidUnits: line.paidUnits,
          bonusUnits: line.bonusUnits,
          totalUnitsAdded: line.totalUnits,
          unitsPerBox: line.unitsPerBox,
          costPrice: line.costPrice,
          costPricePerUnit: line.costPricePerUnit,
          retailPrice: line.retailPrice,
          unitPrice: line.unitPrice,
          batchNo: line.batchNo,
          expiryDate: line.expiryDate,
          notes: formData.notes,
          invoiceNo: formData.invoiceNo.trim(),
          supplierInvoiceNo: formData.invoiceNo.trim(),
          totalCost: line.totalCost,
          ...taxes[index],
          date: formData.date || today(),
          addedBy: auth.currentUser?.uid || 'unknown',
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        if (!batchTarget.created) {
          batch.update(doc(db, 'medicines', batchTarget.medicineId), {
            stock: increment(line.totalUnits),
            bonusStockUnits: increment(line.bonusUnits),
            costPrice: line.costPrice,
            updatedAt: timestamp,
          });
        }
      }

      await batch.commit();
      setSuccessMsg(`Recorded purchase bill with ${invoiceLines.length} medicine${invoiceLines.length === 1 ? '' : 's'}.`);
      closeModal();
      setTimeout(() => setSuccessMsg(''), 4000);
    } catch (error) {
      setFormError(handleFirestoreError(error, OperationType.CREATE, 'purchases'));
    } finally {
      purchaseWriteLock.current=false;
      setSavingInvoice(false);
    }
  };

  const openEditPurchase = (purchase: any) => {
    if (!canEdit) return;
    const medicine = batches.find(item => item.id === purchase.medicineId);
    if (!medicine) {
      setFormError('The medicine batch linked to this purchase is not available.');
      return;
    }
    const unitsPerBox = Math.max(1, Number(purchase.unitsPerBox || medicine.unitsPerBox || 1));
    tax.reset(purchase);
    setEditingPurchase(purchase);
    setPurchaseBatchMode('existing');
    setSelectedMedicine(medicine);
    setMedSearch(medicine.name);
    setFormData({
      supplierId: purchase.supplierId || medicine.supplierId || '',
      boxesPurchased: String(purchase.boxesPurchased ?? purchase.boxes ?? 0),
      looseUnitsPurchased: String(purchase.looseUnitsPurchased ?? purchase.looseUnits ?? 0),
      bonusBoxes: String(purchase.bonusBoxes ?? 0),
      bonusLooseUnits: String(purchase.bonusLooseUnits ?? 0),
      unitsPerBox: String(unitsPerBox),
      costPrice: String(purchase.costPrice ?? purchase.costPerBox ?? medicine.costPrice ?? ''),
      retailPrice: String(purchase.retailPrice ?? medicine.retailPrice ?? medicine.price ?? ''),
      unitPrice: String(purchase.unitPrice ?? medicine.unitPrice ?? ''),
      batchNo: purchase.batchNo || medicine.batchNo || '',
      expiryDate: purchase.expiryDate || medicine.expiryDate || '',
      date: historyDateKey(purchase) || today(),
      notes: purchase.notes || '',
      invoiceNo: purchase.invoiceNo || purchase.supplierInvoiceNo || '',
    });
    setFormError('');
    setIsModalOpen(true);
  };

  const formatStock = (stock: number, unitsPerBox: number) => {
    if (!unitsPerBox || unitsPerBox <= 1) return `${stock} units`;
    const boxes = Math.floor(stock / unitsPerBox);
    const loose = stock % unitsPerBox;
    if (boxes > 0 && loose > 0) return `${boxes} box, ${loose} loose`;
    if (boxes > 0) return `${boxes} box`;
    return `${loose} loose`;
  };

  const closeModal = () => {
    setIsModalOpen(false);
    setSelectedMedicine(null);
    setEditingPurchase(null);
    setPurchaseBatchMode('existing');
    setMedSearch('');
    setFormError('');
    setMedDropdownOpen(false);
    setShowOutOfStockBatches(false);
    setInvoiceLines([]);
    setSavingInvoice(false);
    setFormData(emptyPurchaseForm());
  };

  return (
    <div className="space-y-4 md:space-y-6">
      {successMsg && (
        <div className="fixed top-4 right-4 bg-green-600 text-white px-5 py-3 rounded-lg shadow-lg z-50 flex items-center gap-2">
          <CheckCircle className="w-5 h-5 shrink-0" /> {successMsg}
        </div>
      )}

      {/* Header */}
      <div className="flex justify-between items-center gap-3">
        <h1 className="text-xl md:text-2xl font-bold text-gray-900">Purchases</h1>
        <button disabled={historical} style={historical ? {display:"none"} : undefined} onClick={() => { tax.reset(); setEditingPurchase(null); setInvoiceLines([]); setFormData(emptyPurchaseForm()); setPurchaseBatchMode('existing'); setFormError(''); setIsModalOpen(true); }}
          className="bg-blue-600 text-white px-3 py-2 md:px-4 rounded-lg flex items-center gap-2 hover:bg-blue-700 text-sm font-medium shrink-0">
          <PackagePlus className="w-4 h-4" />
          <span className="hidden sm:inline">Record Purchase</span>
          <span className="sm:hidden">Record</span>
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          [historical ? "Purchases" : "Today's Purchase", formatCurrency(todaySummary.payable)],
          [historical ? "Bills" : "Today's Bills", todayInvoices.length],
          ['Medicine Items', todaySummary.lines],
          ['Units Received', todaySummary.units],
        ].map(([label, value]) => <div key={label} className="bg-white border border-gray-100 rounded-xl p-4 shadow-sm">
          <p className="text-sm text-gray-500">{label}</p><p className="text-xl md:text-2xl font-bold text-gray-900 mt-1">{value}</p>
        </div>)}
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <MonthSelector value={month} onChange={setMonth} />
        <select aria-label="Purchase supplier" value={supplierFilter} onChange={event => setSupplierFilter(event.target.value)} className="border rounded-lg px-3 py-2 text-sm max-w-full">
          <option value="">All suppliers</option>
          {[...new Map(purchaseOptions.map(line => [line.supplierKey, line.supplier])).entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label="Purchase medicine batch" value={medicineFilter} onChange={event => setMedicineFilter(event.target.value)} className="border rounded-lg px-3 py-2 text-sm max-w-full">
          <option value="">All medicine batches</option>
          {[...new Map(purchaseOptions.map(line => [line.medicineKey, `${line.medicine} · Batch ${line.batch} · ${line.supplier}`])).entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        {(month || supplierFilter || medicineFilter || search) && <button type="button" onClick={() => { setMonth(''); setSupplierFilter(''); setMedicineFilter(''); setSearch(''); }} className="text-sm text-blue-600">Clear all filters</button>}
      </div>
      <PurchaseReports records={filteredPurchases} period={month} />
      <PurchaseInvoiceHistory records={scopedPurchases} canEdit={canEdit} onEdit={openEditPurchase} />
      {/* List */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="p-4 border-b border-gray-100">
          <div className="relative">
            <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input type="text" placeholder="Search individual lines by medicine, batch, supplier, or bill number..."
              value={search} onChange={e => setSearch(e.target.value)}
              className="w-full pl-10 pr-4 py-2 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
        </div>

        {/* ── Mobile: cards ── */}
        <div className="md:hidden divide-y divide-gray-100">
          {filteredPurchases.map(p => (
            <div key={p.id} className="p-4 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-gray-900">{p.medicineName}</p>
                  <p className="text-xs text-gray-400">{historyDateKey(p) || 'N/A'}</p>
                </div>
                <span className="text-sm font-bold text-gray-900 shrink-0">{formatCurrency(payable(p))}</span>
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="flex items-center gap-1 text-gray-500">
                  <Truck className="w-3 h-3" /> {p.supplierName || 'N/A'}
                </span>
                {p.batchNo && <span className="font-mono text-gray-500">#{p.batchNo}</span>}
                <span className="bg-green-100 text-green-800 font-semibold px-2 py-0.5 rounded-full">
                  +{p.totalUnitsAdded} units
                </span>
                <span className="text-gray-500">Paid {p.paidUnits ?? p.totalUnitsAdded} · Bonus {p.bonusUnits || 0}</span>
                <span className="text-gray-500">Cost/box: {formatCurrency(p.costPrice)}</span>
                {p.expiryDate && <span className="text-gray-400">Exp: {format(new Date(p.expiryDate), 'MMM yyyy')}</span>}
              </div>
              {canEdit && (
                <button type="button" onClick={() => openEditPurchase(p)} className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-800">
                  <Edit2 className="w-3.5 h-3.5" /> Edit Purchase
                </button>
              )}
            </div>
          ))}
          {filteredPurchases.length === 0 && (
            <div className="p-8 text-center text-gray-500">
              <PackagePlus className="w-10 h-10 text-gray-300 mx-auto mb-2" />
              No purchases match these filters.
            </div>
          )}
        </div>

        {/* ── Desktop: table ── */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50 text-gray-500 text-sm border-b border-gray-100">
                <th className="p-4 font-medium">Date</th>
                <th className="p-4 font-medium">Medicine</th>
                <th className="p-4 font-medium">Supplier</th>
                <th className="p-4 font-medium">Batch No</th>
                <th className="p-4 font-medium">Paid + Bonus</th>
                <th className="p-4 font-medium">Cost/Box</th>
                <th className="p-4 font-medium">Supplier Payable</th>
                {canEdit && <th className="p-4 font-medium text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filteredPurchases.map(p => (
                <tr key={p.id} className="hover:bg-gray-50">
                  <td className="p-4 text-gray-600 text-sm">{historyDateKey(p) || 'N/A'}</td>
                  <td className="p-4">
                    <p className="font-medium text-gray-900">{p.medicineName}</p>
                    {p.expiryDate && <p className="text-xs text-gray-400">Exp: {format(new Date(p.expiryDate), 'MMM yyyy')}</p>}
                  </td>
                  <td className="p-4 text-gray-600"><div className="flex items-center gap-1"><Truck className="w-3.5 h-3.5 text-gray-400" />{p.supplierName || 'N/A'}</div></td>
                  <td className="p-4 text-gray-600 font-mono text-sm">{p.batchNo || '-'}</td>
                  <td className="p-4">
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800">+{p.totalUnitsAdded} units</span>
                    <p className="text-xs text-gray-500 mt-0.5">Paid {p.paidUnits ?? p.totalUnitsAdded} · Bonus {p.bonusUnits || 0}</p>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {p.boxesPurchased > 0 ? `${p.boxesPurchased} box` : ''}
                      {p.looseUnitsPurchased > 0 ? ` ${p.looseUnitsPurchased} loose` : ''}
                    </p>
                  </td>
                  <td className="p-4 text-gray-600">{formatCurrency(p.costPrice)}</td>
                  <td className="p-4 font-medium text-gray-900">{formatCurrency(payable(p))}</td>
                  {canEdit && (
                    <td className="p-4 text-right">
                      <button type="button" onClick={() => openEditPurchase(p)} title="Edit purchase" className="p-2 text-blue-600 hover:bg-blue-50 rounded-lg">
                        <Edit2 className="w-4 h-4" />
                      </button>
                    </td>
                  )}
                </tr>
              ))}
              {filteredPurchases.length === 0 && (
                <tr><td colSpan={canEdit ? 8 : 7} className="p-8 text-center text-gray-500">
                  <PackagePlus className="w-10 h-10 text-gray-300 mx-auto mb-2" />No purchases match these filters.
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Record Purchase Modal (slides up on mobile) ── */}
      {isModalOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-end sm:items-center justify-center p-0 sm:p-4 z-50">
          <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl w-full sm:max-w-3xl overflow-hidden flex flex-col max-h-[95vh] sm:max-h-[90vh]">
            <div className="p-5 border-b border-gray-100 flex justify-between items-center shrink-0">
              <div>
                <h2 className="text-xl font-bold text-gray-900">{editingPurchase ? 'Edit Purchase' : 'Record Supplier Bill'}</h2>
                {!editingPurchase && <p className="text-xs text-gray-500 mt-0.5">Add every medicine from the supplier invoice, then save once.</p>}
              </div>
              <button onClick={closeModal} className="p-1 text-gray-400 hover:text-gray-600"><X className="w-5 h-5" /></button>
            </div>

            <form onSubmit={handleSubmit} className="p-5 space-y-4 overflow-y-auto flex-1">

              {formError && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-3 py-2.5 text-sm">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" /> {formError}
                </div>
              )}

              {/* Medicine search */}
              {!editingPurchase && invoiceLines.length > 0 && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50 overflow-hidden">
                  <div className="px-3 py-2.5 flex items-center justify-between border-b border-indigo-200">
                    <div>
                      <p className="text-sm font-bold text-indigo-900">Purchase Bill - {invoiceLines.length} medicine{invoiceLines.length === 1 ? '' : 's'}</p>
                      <p className="text-xs text-indigo-600">Supplier and date apply to every line.</p>
                    </div>
                    <strong className="text-indigo-900">Subtotal {formatCurrency(invoiceLines.reduce((sum, line) => sum + line.totalCost, 0))}</strong>
                  </div>
                  <div className="divide-y divide-indigo-100 max-h-52 overflow-y-auto bg-white/70">
                    {invoiceLines.map(line => (
                      <div key={line.id} className="px-3 py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-gray-900 truncate">{line.medicineName}</p>
                          <p className="text-xs text-gray-500">Batch {line.batchNo || 'N/A'} · Paid {line.paidUnits} + Bonus {line.bonusUnits} = {line.totalUnits} units · Subtotal {formatCurrency(line.totalCost)} · Line tax {formatCurrency(line.lineTaxAmount)}</p>
                        </div>
                        <button type="button" onClick={() => setInvoiceLines(previous => previous.filter(item => item.id !== line.id))}
                          className="p-1.5 text-red-500 hover:bg-red-50 rounded-lg" title="Remove from purchase bill">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Medicine <span className="text-red-500">*</span></label>
                {!editingPurchase && <label className="flex items-center gap-2 text-sm text-gray-600 mb-2">
                  <input type="checkbox" checked={showOutOfStockBatches} onChange={event => { setShowOutOfStockBatches(event.target.checked); setMedDropdownOpen(true); }} />
                  Show out-of-stock batches (for restocking or adding a new batch)
                </label>}
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                  <input type="text" placeholder="Search medicine by name..."
                    value={medSearch}
                    disabled={Boolean(editingPurchase)}
                    onChange={e => { setMedSearch(e.target.value); setMedDropdownOpen(true); setSelectedMedicine(null); }}
                    onFocus={() => setMedDropdownOpen(true)}
                    className="w-full pl-9 pr-4 py-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100 disabled:text-gray-500" />
                  {!editingPurchase && medDropdownOpen && medSearch && (
                    <div className="absolute z-10 w-full bg-white border border-gray-200 rounded-lg shadow-lg mt-1 max-h-48 overflow-auto">
                      <div className="px-4 py-1.5 text-xs text-gray-500 bg-gray-50 border-b">Showing {filteredMeds.length} of {medicineOptions.total} matching batch records</div>
                      {medicineOptions.hidden > 0 && <button type="button" onClick={() => setShowOutOfStockBatches(true)} className="w-full px-4 py-2 text-left text-xs text-blue-700 bg-blue-50 hover:bg-blue-100">
                        Show {medicineOptions.hidden} out-of-stock batch{medicineOptions.hidden === 1 ? '' : 'es'} to restock or use for a new batch
                      </button>}
                      {filteredMeds.length === 0 && <p className="px-4 py-3 text-sm text-gray-500">{medicineOptions.hidden > 0 ? 'No matching batches currently have stock. Show out-of-stock batches above to continue.' : 'No matching medicines found.'}</p>}
                      {filteredMeds.map(med => (
                        <button key={med.id} type="button" onClick={() => handleSelectMedicine(med)}
                          className="w-full text-left px-4 py-2.5 hover:bg-blue-50 border-b border-gray-100 last:border-0">
                          <p className="font-medium text-gray-900">{med.name}</p>
                          <p className="text-xs text-gray-500">{med.form} • {med.supplierName || 'No supplier'} • Stock: {formatStock(med.stock, med.unitsPerBox)} • Batch: {med.batchNo || 'Not recorded'} • Expiry: {med.expiryReview ? 'Verify: ' + med.expiryReview : med.expiryDate || 'Check packaging'}</p>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {selectedMedicine && (
                  <div className="mt-2 p-2 bg-blue-50 rounded-lg border border-blue-100 flex justify-between items-center">
                    <div>
                      <span className="text-sm font-medium text-blue-800">{selectedMedicine.name}</span>
                      <span className="text-xs text-blue-600 ml-2">Stock: {formatStock(selectedMedicine.stock, selectedMedicine.unitsPerBox)}</span>
                    </div>
                    <CheckCircle className="w-4 h-4 text-blue-500" />
                  </div>
                )}
              </div>

              {selectedMedicine && !editingPurchase && (
                <div className="rounded-xl border border-gray-200 p-1 bg-gray-50 grid grid-cols-2 gap-1">
                  <button type="button" onClick={() => handleSelectMedicine(selectedMedicine)} className={`rounded-lg px-3 py-2 text-sm font-medium ${purchaseBatchMode === 'existing' ? 'bg-white text-blue-700 shadow-sm border border-blue-200' : 'text-gray-500'}`}>
                    Existing Batch
                  </button>
                  <button type="button" onClick={() => {
                    setPurchaseBatchMode('new');
                    setFormData(previous => ({ ...previous, batchNo: '', expiryDate: '', costPrice: '', retailPrice: '', unitPrice: '' }));
                  }} className={`rounded-lg px-3 py-2 text-sm font-medium ${purchaseBatchMode === 'new' ? 'bg-white text-emerald-700 shadow-sm border border-emerald-200' : 'text-gray-500'}`}>
                    New Batch
                  </button>
                </div>
              )}

              {/* Supplier */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Supplier</label>
                <div className="relative">
                  <select value={formData.supplierId} onChange={e => setFormData({ ...formData, supplierId: e.target.value })}
                    disabled={!editingPurchase && invoiceLines.length > 0}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 appearance-none disabled:bg-gray-100 disabled:text-gray-500">
                    <option value="">— Select Supplier (optional) —</option>
                    {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  <ChevronDown className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                </div>
              </div>

              {/* Purchase Date */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Purchase Date</label>
                  <input type="date" value={formData.date}
                    onChange={e => setFormData({ ...formData, date: e.target.value })}
                    disabled={!editingPurchase && invoiceLines.length > 0}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Supplier Bill / Invoice No.</label>
                  <input type="text" value={formData.invoiceNo}
                    onChange={e => setFormData({ ...formData, invoiceNo: e.target.value })}
                    disabled={!editingPurchase && invoiceLines.length > 0}
                    placeholder="e.g. CASE-1234"
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100" />
                </div>
              </div>

              {/* Quantity */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Paid Boxes</label>
                  <input type="number" min="0" value={formData.boxesPurchased}
                    onChange={e => setFormData({ ...formData, boxesPurchased: e.target.value })}
                    placeholder="e.g. 10"
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                  {parseInt(formData.unitsPerBox || '1') > 1 && <p className="text-xs text-gray-400 mt-1">{formData.unitsPerBox} units/box</p>}
                </div>
                {parseInt(formData.unitsPerBox || '1') > 1 && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Paid Loose Units</label>
                    <input type="number" min="0" value={formData.looseUnitsPurchased}
                      onChange={e => setFormData({ ...formData, looseUnitsPurchased: e.target.value })}
                      className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                <p className="text-xs font-bold uppercase tracking-wide text-emerald-700 mb-3">Free bonus quantity</p>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">Bonus Boxes</label>
                    <input type="number" min="0" value={formData.bonusBoxes}
                      onChange={e => setFormData({ ...formData, bonusBoxes: e.target.value })}
                      className="w-full p-2.5 border border-emerald-200 rounded-lg focus:ring-emerald-500 focus:border-emerald-500" />
                  </div>
                  {parseInt(formData.unitsPerBox || '1') > 1 && (
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">Bonus Loose Units</label>
                      <input type="number" min="0" value={formData.bonusLooseUnits}
                        onChange={e => setFormData({ ...formData, bonusLooseUnits: e.target.value })}
                        className="w-full p-2.5 border border-emerald-200 rounded-lg focus:ring-emerald-500 focus:border-emerald-500" />
                    </div>
                  )}
                </div>
                <p className="text-xs text-emerald-700 mt-2">Bonus stock is added at zero cost and does not increase the supplier payable.</p>
              </div>

              {/* Prices */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Units/Box</label>
                  <input type="number" min="1" value={formData.unitsPerBox}
                    onChange={e => updateRetailAndUnits(formData.retailPrice, e.target.value)}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Cost Price/Box</label>
                  <input type="number" step="0.01" min="0" value={formData.costPrice}
                    onChange={e => setFormData({ ...formData, costPrice: e.target.value })}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Retail Price/Box</label>
                  <input type="number" step="0.01" min="0" value={formData.retailPrice}
                    onChange={e => updateRetailAndUnits(e.target.value, formData.unitsPerBox)}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                </div>
              </div>

              {parseInt(formData.unitsPerBox || '1') > 1 && (
                <div className="bg-blue-50 p-3 rounded-lg border border-blue-100 flex justify-between items-center">
                  <span className="text-sm text-blue-800 font-medium">Unit Price (auto)</span>
                  <div className="flex items-center gap-1">
                    <span className="text-gray-500 text-sm">Rs.</span>
                    <input type="number" step="0.01" value={formData.unitPrice}
                      onChange={e => setFormData({ ...formData, unitPrice: e.target.value })}
                      className="w-24 p-1.5 text-right border border-blue-200 rounded focus:outline-none focus:border-blue-500 bg-white" />
                  </div>
                </div>
              )}

              {/* Batch & Expiry */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Batch No</label>
                  <input type="text" placeholder="Not recorded" value={formData.batchNo}
                    onChange={e => setFormData({ ...formData, batchNo: e.target.value })}
                    disabled={Boolean(editingPurchase) || purchaseBatchMode === 'existing'}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500 disabled:bg-gray-100 disabled:text-gray-500" />
                  {(editingPurchase || purchaseBatchMode === 'existing') && <p className="text-xs text-gray-400 mt-1">The selected batch is fixed; choose New Batch to create another batch.</p>}
                  {!editingPurchase && purchaseBatchMode === 'new' && <p className="text-xs text-emerald-600 mt-1">Required. A separate medicine record and separate prices will be created.</p>}
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Expiry Date</label>
                  <input type="date" value={formData.expiryDate}
                    onChange={e => setFormData({ ...formData, expiryDate: e.target.value })}
                    className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
                </div>
              </div>

              <PurchaseTax tax={tax} showLine={Boolean(selectedMedicine)}
                base={calculatePurchaseQuantities(formData.boxesPurchased, formData.looseUnitsPurchased, formData.unitsPerBox, formData.costPrice).totalCost}
                others={editingPurchase ? purchases.filter(p => editingPurchase.invoiceId && p.invoiceId === editingPurchase.invoiceId && p.id !== editingPurchase.id) : invoiceLines} />
              {/* Notes */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Notes (optional)</label>
                <textarea value={formData.notes} onChange={e => setFormData({ ...formData, notes: e.target.value })}
                  rows={2} placeholder="e.g. Invoice #1234..."
                  className="w-full p-2.5 border border-gray-300 rounded-lg focus:ring-blue-500 focus:border-blue-500" />
              </div>

              {/* Preview */}
              {selectedMedicine && (Number(formData.boxesPurchased) > 0 || Number(formData.looseUnitsPurchased) > 0 || Number(formData.bonusBoxes) > 0 || Number(formData.bonusLooseUnits) > 0) && (
                <div className={`${purchaseBatchMode === 'new' ? 'bg-emerald-50 border-emerald-200' : 'bg-blue-50 border-blue-200'} border rounded-lg p-3`}>
                  <p className="text-sm font-medium text-green-800">Preview:</p>
                  <p className="text-sm text-green-700 mt-1">
                    {editingPurchase ? 'Corrected purchase quantity' : purchaseBatchMode === 'new' ? 'Separate new batch stock' : 'Stock added to selected batch'}: <strong>{((parseInt(formData.boxesPurchased || '0') + parseInt(formData.bonusBoxes || '0')) * (parseInt(formData.unitsPerBox || '1') || 1)) + parseInt(formData.looseUnitsPurchased || '0') + parseInt(formData.bonusLooseUnits || '0')} units</strong>
                  </p>
                  <p className="text-xs mt-1 text-emerald-700">Bonus: {(parseInt(formData.bonusBoxes || '0') * (parseInt(formData.unitsPerBox || '1') || 1)) + parseInt(formData.bonusLooseUnits || '0')} units · Payable excludes bonus stock.</p>
                  {!editingPurchase && <p className="text-xs mt-1 text-gray-600">{purchaseBatchMode === 'new' ? 'Existing batch prices will remain unchanged.' : 'The cost price will be saved on this exact batch; pack size and retail price stay unchanged.'}</p>}
                </div>
              )}

              {editingPurchase ? (
                <div className="flex gap-3 pt-2">
                  <button type="button" onClick={closeModal} className="flex-1 py-2.5 text-gray-700 border border-gray-200 rounded-lg font-medium hover:bg-gray-50">Cancel</button>
                  <button type="submit" disabled={!selectedMedicine}
                    className="flex-1 py-2.5 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-2">
                    <Edit2 className="w-4 h-4" /> Save Changes
                  </button>
                </div>
              ) : (
                <div className="space-y-2 pt-2">
                  <button type="submit" disabled={!selectedMedicine}
                    className="w-full py-2.5 border-2 border-blue-600 text-blue-700 rounded-lg font-bold hover:bg-blue-50 disabled:opacity-40 flex items-center justify-center gap-2">
                    <PackagePlus className="w-4 h-4" /> Add Medicine to Bill
                  </button>
                  <div className="flex gap-3">
                    <button type="button" onClick={closeModal} className="flex-1 py-2.5 text-gray-700 border border-gray-200 rounded-lg font-medium hover:bg-gray-50">Cancel</button>
                    <button type="button" onClick={handleSaveInvoice} disabled={invoiceLines.length === 0 || savingInvoice || Boolean(selectedMedicine)}
                      title={selectedMedicine ? 'Add the current medicine to the bill before saving.' : 'Save all purchase lines'}
                      className="flex-[2] py-2.5 bg-emerald-600 text-white rounded-lg font-bold hover:bg-emerald-700 disabled:opacity-40 flex items-center justify-center gap-2">
                      <CheckCircle className="w-4 h-4" /> {savingInvoice ? 'Saving Bill...' : `Save Entire Bill (${invoiceLines.length})`}
                    </button>
                  </div>
                </div>
              )}
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
