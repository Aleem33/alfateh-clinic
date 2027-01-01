import { YearContext } from '../src/lib/useYear';
import { currentYear } from '../src/lib/accountingYear';
import React from 'react';
import { increment } from 'firebase/firestore';
import { createRoot } from 'react-dom/client';
import { POSApp } from '../src/pos/POSApp';
import { Reports as HMSReports } from '../src/hms/pages/Reports';
import { db } from '../src/firebase';
import { addMonths, addDays, format, parseISO } from 'date-fns';
import { clinicDateKey } from '../src/lib/clinicDate';
import { trustedNow } from '../src/lib/trustedClock';
import { collection, doc, getDocFromServer, getDocsFromServer, disableNetwork, enableNetwork, waitForPendingWrites } from 'firebase/firestore';
import { getOfflineCacheStatus, startFullOfflineCache } from '../src/lib/offlineCache';
import { setActiveAuthSession } from '../src/lib/offlineAuth';
import { getLocalCollectionOnce } from '../src/lib/collectionRepository';
import { listPendingPosSales, replayPendingPosSaleRecords, removePendingPosSale, queuePendingPosSale, confirmPendingPosSale } from '../src/pos/lib/offlineSalesOutbox';
import { recoverPosSaleToCloud } from '../src/pos/lib/cloudSaleRecovery';
import { reconcileRecoveredSaleStock } from '../src/pos/lib/stockReconciliation';
import {
  listPendingSaleReturns,
  removePendingSaleReturn,
  replayPendingSaleReturnRecords,
} from '../src/pos/lib/offlineSaleReturnsOutbox';
import { getFirestoreReadDiagnostics } from '../src/lib/readDiagnostics';
import { setDoc as trackedSetDoc, updateDoc as trackedUpdateDoc, writeBatch as trackedBatch, serverTimestamp } from '../src/lib/firestore';
import '../src/index.css';

const waitFor = async (check: () => any, label: string) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}. UI: ${document.body.innerText.slice(-1800)}`);
};
const chooseYear = async (year: string) => {
  await waitFor(() => document.querySelector('select[aria-label="Accounting year"]'), 'accounting year');
  const select = document.querySelector('select[aria-label="Accounting year"]') as HTMLSelectElement;
  select.value = year;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => select.value === year && document.body.innerText.includes('History · ' + year), 'selected history year');
};
const click = (label: string) => {
  const button = [...document.querySelectorAll('button')].find(node => node.textContent?.includes(label));
  if (!button || button.disabled) throw new Error(`Button unavailable: ${label}`);
  button.click();
};
const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
};
let online = !new URLSearchParams(location.search).has('offline');
Object.defineProperty(navigator, 'onLine', { get: () => online });
if (!online) await disableNetwork(db);
window.print = () => undefined;
window.alert = message => { throw new Error(String(message)); };
const role = new URLSearchParams(location.search).get('role') || 'admin';
setActiveAuthSession({ mode: 'online', profile: {
  uid: `smoke-${role}`, username: 'smoke', email: 'smoke@example.invalid', name: `Smoke ${role}`,
  role, app: 'pos', permissions: [], active: true, profileUpdatedAt: new Date().toISOString(),
} });
startFullOfflineCache(role);
location.hash = '/billing';
const smokeRoot = createRoot(document.getElementById('root')!);
smokeRoot.render(<POSApp userRole={role} onSwitchApp={() => {}} onLoginSuccess={() => {}} />);

const ready = async () => {
  await waitFor(() => { const status = getOfflineCacheStatus(); return status.totalCollections > 0 && status.readyCollections === status.totalCollections; }, 'complete mirror');
  const expectedMode = new URLSearchParams(location.search).get('mode') || 'legacy';
  if (getOfflineCacheStatus().mode !== expectedMode) throw new Error(`Expected ${expectedMode} sync mode`);
  await waitFor(() => document.body.innerText.includes('Smoke Medicine'), 'billing medicine');
};
const checkout = async (expectedCount: number, rapidPresses = 1) => {
  click('Add -');
  await waitFor(() => [...document.querySelectorAll('button')].some(node => node.textContent?.includes('Checkout & Print') && !node.disabled), 'cart ready');
  const checkoutButton = [...document.querySelectorAll('button')].find(node => node.textContent?.includes('Checkout & Print')) as HTMLButtonElement;
  for (let press = 0; press < rapidPresses; press += 1) checkoutButton.click();
  await waitFor(async () => (await getLocalCollectionOnce('sales')).length === expectedCount, 'sale mirrored');
};
(window as any).smoke = {
  ready,
  async verifyPurchaseWriteGuards() {
    await ready();
    const medicine=doc(db,'medicines','duplicate-guard-test');
    await trackedSetDoc(medicine,{name:'Synthetic Grasil',stock:0,bonusStockUnits:0,unitsPerBox:5});
    const apply=async(id:string,units:number)=>{
      const batch=trackedBatch(db);
      batch.set(doc(db,'purchases',id),{medicineId:'duplicate-guard-test',medicineName:'Synthetic Grasil',totalUnitsAdded:units,paidUnits:units,bonusUnits:0,unitsPerBox:5,totalCost:5630.5,createdAt:new Date().toISOString()});
      batch.update(medicine,{stock:increment(units)});
      await batch.commit();
    };
    await apply('guard-online',125);await apply('guard-online',125);
    if((await getDocFromServer(medicine)).data()?.stock!==125)throw Error('Repeated online purchase applied stock twice.');
    let rejected=false;try { await apply('guard-online',250); } catch { rejected=true; }
    if(!rejected || (await getDocFromServer(medicine)).data()?.stock!==125)throw Error('Conflicting retry was not rejected safely.');
    online=false;await disableNetwork(db);
    await apply('guard-offline',50);await apply('guard-offline',50);
    online=true;await enableNetwork(db);
    await waitForPendingWrites(db).catch(()=>undefined);
    await waitFor(async()=>(await getDocFromServer(medicine)).data()?.stock===175,'offline duplicate rollback and cloud confirmation');
    const receipt=(await getDocFromServer(doc(db,'purchases','guard-online'))).data();
    if(receipt?.totalCost!==5630.5 || receipt?.totalUnitsAdded!==125)throw Error('Original purchase accounting changed.');
    return {onlineStock:125,finalStock:175,conflictingRetryRejected:rejected,purchaseAmountUnchanged:receipt.totalCost};
  },
  async verifyBillingViewport(desktop: boolean) {
    if (role !== 'admin') return { skipped: 'admin performance fixture setup' };
    location.hash = '/billing';
    const selector = 'input[placeholder="Search medicines by name or batch..."]';
    await waitFor(() => window.matchMedia('(min-width: 768px)').matches === desktop
      && document.querySelector(`[data-billing-layout="${desktop ? 'desktop' : 'mobile'}"]`)
      && document.querySelectorAll(selector).length === 1, 'one billing tree at viewport breakpoint');
    const input = document.querySelector(selector) as HTMLInputElement;
    if (!input.value) setInputValue(input, 'Performance Medicine 2499');
    await waitFor(() => (document.querySelector(selector) as HTMLInputElement)?.value === 'Performance Medicine 2499', 'search state survives viewport layout');
    return { desktop, billingInputs: 1, queryRetained: true };
  },
  async verifyLargeInventoryResponsiveness() {
    if (role !== 'admin') return { skipped: 'admin performance fixture setup' };
    for (let offset = 0; offset < 2500; offset += 250) {
      const batch = trackedBatch(db);
      for (let index = offset; index < offset + 250; index++) {
        batch.set(doc(db, 'medicines', `perf-${index}`), {
          name: `Performance Medicine ${String(index).padStart(4, '0')}`, category: 'Tablet',
          stock: 10, unitsPerBox: 1, costPrice: 5, retailPrice: 8, batchNo: `PERF-${index}`,
        });
      }
      await batch.commit();
    }
    await waitFor(async () => (await getLocalCollectionOnce('medicines')).filter(row => row.id.startsWith('perf-')).length === 2500, 'large inventory mirrored');
    const timings: number[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      const started = performance.now();
      location.hash = '/billing';
      const selector = 'input[placeholder="Search medicines by name or batch..."]';
      await waitFor(() => document.querySelector(selector), 'billing search mounted');
      if (document.querySelectorAll(selector).length !== 1) throw new Error('Hidden duplicate billing input is still mounted');
      const input = document.querySelector(selector) as HTMLInputElement;
      input.focus();
      setInputValue(input, 'Performance Medicine 2499');
      await waitFor(() => [...document.querySelectorAll('h3')].some(node => node.textContent === 'Performance Medicine 2499'), 'large inventory search result');
      if (document.activeElement !== input || document.querySelector(selector) !== input) throw new Error('Typing replaced or unfocused the billing search');
      if (document.querySelectorAll('h3').length > 120) throw new Error('Billing rendered unbounded medicine rows');
      timings.push(Math.round(performance.now() - started));
      location.hash = '/medicines';
      await waitFor(() => document.body.innerText.includes('Add Medicine'), 'inventory page switch');
      await waitFor(() => document.querySelectorAll('tbody tr').length === 100, 'inventory renders first 100 records');
      click('Show 100 more medicine records');
      await waitFor(() => document.querySelectorAll('tbody tr').length === 200, 'inventory next records remain accessible');
      const inventorySearch = document.querySelector('input[placeholder="Search by name or batch no..."]') as HTMLInputElement;
      setInputValue(inventorySearch, 'Performance Medicine 2499');
      await waitFor(() => document.querySelector('tbody')?.textContent?.includes('Performance Medicine 2499') && document.querySelectorAll('tbody tr').length === 1, 'inventory searches beyond initial page');
    }
    return { medicines: 2500, billingInputs: 1, searchAndPageSwitchMs: timings, focusPreserved: true, allRecordsRetained: true };
  },
  async verifyExpiryAndPurchaseAvailability() {
    if (role !== 'admin') return { skipped: 'admin fixture setup' };
    const cutoff = addMonths(parseISO(clinicDateKey(trustedNow())), 6);
    const fixtures = [
      { id: 'availability-in', name: 'Availability Fixture Stocked', stock: 2, expiryDate: format(cutoff, 'yyyy-MM-dd') },
      { id: 'availability-empty', name: 'Availability Fixture Empty', stock: 0, expiryDate: format(cutoff, 'yyyy-MM-dd') },
      { id: 'availability-later', name: 'Availability Fixture Later', stock: 2, expiryDate: format(addDays(cutoff, 1), 'yyyy-MM-dd') },
    ];
    for (const fixture of fixtures) await trackedSetDoc(doc(db, 'medicines', fixture.id), {
      ...fixture, category: 'Syrup', unitsPerBox: 1, costPrice: 5, retailPrice: 8, batchNo: fixture.id,
    });
    const before = await Promise.all(fixtures.map(async fixture => (await getDocFromServer(doc(db, 'medicines', fixture.id))).data()));
    smokeRoot.render(<POSApp userRole={role} onSwitchApp={() => {}} onLoginSuccess={() => {}} />);
    location.hash = '/';
    await waitFor(() => document.body.innerText.includes('Expiring Soon'), 'expiry dashboard');
    click('Expiring Soon');
    await waitFor(() => document.body.innerText.includes('Availability Fixture Stocked'), 'six month boundary expiry');
    if (document.body.innerText.includes('Availability Fixture Empty') || document.body.innerText.includes('Availability Fixture Later')) throw new Error('Expiry shows an empty or outside-window batch');
    location.hash = '/purchases';
    await waitFor(() => document.body.innerText.includes('Record Purchase'), 'purchase availability page');
    click('Record Purchase');
    const search = () => document.querySelector('input[placeholder="Search medicine by name..."]') as HTMLInputElement;
    await waitFor(search, 'medicine purchase search');
    setInputValue(search(), 'Availability Fixture');
    const options = () => [...document.querySelectorAll('button')].filter(button => button.querySelector('p')?.textContent?.startsWith('Availability Fixture'));
    await waitFor(() => options().length === 2 && document.body.innerText.includes('Showing 2 of 3'), 'empty purchase batches hidden');
    if (options().some(button => button.textContent?.includes('Fixture Empty'))) throw new Error('Empty batch visible by default');
    click('Show 1 out-of-stock batch');
    await waitFor(() => options().length === 3, 'reveal all purchase batches');
    options().find(button => button.textContent?.includes('Fixture Empty'))!.click();
    await waitFor(() => document.body.innerText.includes('Stock: 0 units'), 'empty batch independently selectable');
    const after = await Promise.all(fixtures.map(async fixture => (await getDocFromServer(doc(db, 'medicines', fixture.id))).data()));
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Availability filters changed medicine records');
    return { sixMonthBoundary: true, emptyExpiryExcluded: true, defaultPurchaseOptions: 2, allPurchaseOptions: 3, emptyBatchSelectable: true, recordsUnchanged: true };
  },
  async verifyPurchaseReturnSafety() {
    if (role !== 'admin') return { skipped: 'admin purchase edit controls' };
    const medicineId = 'return-safety-batch';
    const purchaseId = 'return-safety-purchase';
    await trackedSetDoc(doc(db, 'medicines', medicineId), {
      name: 'Return Safety Rose Water', stock: 333, bonusStockUnits: 1, unitsPerBox: 30,
      batchNo: 'AGU-TEST', costPrice: 34, retailPrice: 40, unitPrice: 40 / 30,
    });
    await trackedSetDoc(doc(db, 'purchases', purchaseId), {
      medicineId, medicineName: 'Return Safety Rose Water', unitsPerBox: 30, batchNo: 'AGU-TEST',
      paidUnits: 360, bonusUnits: 0, totalUnitsAdded: 360, boxesPurchased: 12,
      looseUnitsPurchased: 0, costPrice: 34, totalCost: 408, date: currentYear() + '-08-18',
    });
    for (const quantity of [10, 2]) await trackedSetDoc(doc(db, 'purchaseReturns', `return-safety-${quantity}`), {
      originalPurchaseId: purchaseId, medicineId, medicineName: 'Return Safety Rose Water',
      paidUnitsReturned: quantity, bonusUnitsReturned: 0, totalUnitsReturned: quantity,
      refundAmount: quantity * 34 / 30, date: currentYear() + '-10-12',
    });
    smokeRoot.render(<POSApp userRole={role} onSwitchApp={() => {}} onLoginSuccess={() => {}} />);
    location.hash = '/purchases';
    const row = () => [...document.querySelectorAll('tr')].find(node => node.textContent?.includes('Return Safety Rose Water'));
    await waitFor(() => row()?.querySelector('button[title="Edit purchase"]'), 'purchase safety fixture');
    const edit = row()!.querySelector('button[title="Edit purchase"]') as HTMLButtonElement;
    edit.click();
    await waitFor(() => document.body.innerText.includes('Save Changes'), 'purchase edit dialog');
    const paidBoxes = [...document.querySelectorAll('label')].find(node => node.textContent === 'Paid Boxes')?.parentElement?.querySelector('input');
    if (!paidBoxes) throw new Error('Paid boxes edit control missing');
    setInputValue(paidBoxes, '0');
    await waitFor(() => paidBoxes.value === '0', 'purchase edit quantity');
    // Keep the proposed quantity positive so this exercises the existing-return
    // guard, not the empty-purchase guard.
    const loose = [...document.querySelectorAll('label')].find(node => node.textContent === 'Paid Loose Units')?.parentElement?.querySelector('input');
    if (!loose) throw new Error('Paid loose edit control missing');
    setInputValue(loose, '1');
    await waitFor(() => loose.value === '1', 'purchase edit loose quantity');
    click('Save Changes');
    await waitFor(() => document.body.innerText.includes('cannot be reduced below those returns'), 'purchase edit blocked below existing returns');
    click('Cancel');
    if ((await getDocFromServer(doc(db, 'purchases', purchaseId))).data()?.paidUnits !== 360
      || (await getDocFromServer(doc(db, 'medicines', medicineId))).data()?.stock !== 333) throw new Error('Blocked edit changed records');
    await trackedUpdateDoc(doc(db, 'purchases', purchaseId), { paidUnits: 0, bonusUnits: 1, totalUnitsAdded: 1, boxesPurchased: 0, bonusLooseUnits: 1 });
    location.hash = '/purchase-returns';
    const card = () => [...document.querySelectorAll('p')].find(node => node.textContent === 'Return Safety Rose Water')?.parentElement?.parentElement;
    await waitFor(() => card()?.querySelector('button')?.textContent?.includes('Review'), 'inconsistent purchase review');
    (card()!.querySelector('button') as HTMLButtonElement).click();
    await waitFor(() => document.body.innerText.includes('12 paid and 0 bonus units were already returned'), 'explicit return conflict reason');
    if (!document.body.innerText.includes('333 individual units')) throw new Error('Stock unit conversion is unclear');
    const confirm = [...document.querySelectorAll('button')].find(node => node.textContent?.includes('Confirm Return & Print Slip'));
    if (!confirm?.disabled) throw new Error('Conflicting purchase return was allowed');
    if ((await getDocFromServer(doc(db, 'medicines', medicineId))).data()?.stock !== 333) throw new Error('Return review changed stock');
    click('Cancel');
    await trackedSetDoc(doc(db, 'medicines', 'legacy-return-batch'), {
      name: 'Legacy Return Safety', batchNo: 'LEGACY-TEST', stock: 20, unitsPerBox: 1, costPrice: 5, retailPrice: 8,
    });
    await trackedSetDoc(doc(db, 'purchases', 'legacy-return-purchase'), {
      medicineName: 'Legacy Return Safety', medicineId: 'old-missing-id', batchNo: 'LEGACY-TEST',
      totalUnitsAdded: 20, unitsPerBox: 1, costPrice: 5, date: currentYear() + '-08-18',
    });
    const legacyCard = () => [...document.querySelectorAll('p')].find(node => node.textContent === 'Legacy Return Safety')?.parentElement?.parentElement;
    await waitFor(() => legacyCard()?.querySelector('button'), 'legacy purchase return fixture');
    (legacyCard()!.querySelector('button') as HTMLButtonElement).click();
    await waitFor(() => document.body.innerText.includes('Paid Units to Return'), 'legacy return dialog');
    const quantity = [...document.querySelectorAll('label')].find(node => node.textContent === 'Paid Units to Return')?.parentElement?.querySelector('input');
    if (!quantity) throw new Error('Purchase return quantity missing');
    setInputValue(quantity, '1');
    await waitFor(() => [...document.querySelectorAll('button')].some(node => node.textContent?.includes('Confirm Return & Print Slip') && !node.disabled), 'legacy return ready');
    click('Confirm Return & Print Slip');
    await waitFor(async () => (await getDocFromServer(doc(db, 'medicines', 'legacy-return-batch'))).data()?.stock === 19, 'correct linked batch deducted');
    const persisted = (await getDocsFromServer(collection(db, 'purchaseReturns'))).docs.map(row => row.data());
    if (!persisted.some(row => row.originalPurchaseId === 'legacy-return-purchase' && row.medicineId === 'legacy-return-batch' && row.refundAmount === 5)) throw new Error('Legacy return did not preserve the resolved batch and refund');
    if ((await getDocFromServer(doc(db, 'medicines', medicineId))).data()?.stock !== 333) throw new Error('Unrelated stock was changed');
    return { reducingPurchaseBlocked: true, explicitConflict: true, stockUnchanged: 333, historicalReturnsPreserved: true, legacyReturnStock: 19 };
  },
  async verifyMonthReporting() {
    if (role !== 'admin') return { skipped: 'admin-only report controls' };
    const fixtures = [
      { id: 'report-jan', date: '2001-01-31T18:59:59Z', medicineName: 'January Report Medicine', supplierName: 'Report Supplier', supplierId: 'report-supplier', medicineId: 'report-batch-jan', totalCost: 100, paidUnits: 10, bonusUnits: 2, totalUnitsAdded: 12, invoiceId: 'report-invoice-jan', purchaseBillNo: 'PUR-RSMK-000001', invoiceNo: 'CASE-2001' },
      { id: 'report-feb', date: '2001-01-31T19:00:00Z', medicineName: 'February Report Medicine', supplierName: 'Report Supplier', supplierId: 'report-supplier', medicineId: 'report-batch-feb', totalCost: 200, paidUnits: 20, bonusUnits: 0, totalUnitsAdded: 20, invoiceId: 'report-invoice-feb' },
    ];
    for (const fixture of fixtures) {
      await trackedSetDoc(doc(db, 'purchases', fixture.id), fixture);
      await trackedSetDoc(doc(db, 'sales', fixture.id), {
        receiptNo: fixture.id, date: fixture.date, total: fixture.totalCost, amountPaid: fixture.totalCost,
        items: [{ medicineId: fixture.medicineId, name: fixture.medicineName, quantity: 1, price: fixture.totalCost, total: fixture.totalCost }],
      });
      await trackedSetDoc(doc(db, 'bills', fixture.id), { billNo: fixture.id, patientName: fixture.medicineName, date: fixture.date, total: fixture.totalCost, paid: fixture.totalCost, paymentStatus: 'paid' });
    }
    await trackedSetDoc(doc(db, 'purchases', 'report-jan-second'), {
      id: 'report-jan-second', date: '2001-01-31T18:59:59Z', medicineName: 'Second January Medicine',
      supplierName: 'Report Supplier', supplierId: 'report-supplier', medicineId: 'report-batch-jan-second',
      totalCost: 50, paidUnits: 5, bonusUnits: 0, totalUnitsAdded: 5,
      invoiceId: 'report-invoice-jan', purchaseBillNo: 'PUR-RSMK-000001', invoiceNo: 'CASE-2001', invoiceLineNumber: 2,
    });
    const before = (await getDocsFromServer(collection(db, 'sales'))).docs.map(record => ({ id: record.id, data: record.data() }));
    const purchasesBeforeViewing = (await getDocsFromServer(collection(db, 'purchases'))).docs.map(record => ({ id: record.id, data: record.data() }));
    const selectMonth = async (month: string) => {
      const input = document.querySelector('input[type="month"]') as HTMLInputElement;
      if (!input) throw new Error('Month selector unavailable');
      setInputValue(input, month);
      await waitFor(() => input.value === month, 'month selected');
    };
    location.hash = '/purchases';
    await waitFor(() => document.querySelector('main h1')?.textContent === 'Purchases', 'current purchases');
    if (document.body.innerText.includes('January Report Medicine')) throw new Error('Previous year leaked into current purchases');
    await chooseYear('2001');
    await waitFor(() => document.body.innerText.includes('January Report Medicine') && document.body.innerText.includes('February Report Medicine'), 'purchase fixtures');
    await selectMonth('2001-01');
    await waitFor(() => [...document.querySelectorAll('tbody')].some(body => body.innerText.includes('January Report Medicine') && !body.innerText.includes('February Report Medicine')), 'January purchases');
    click('By supplier');
    await waitFor(() => [...document.querySelectorAll('tbody')].some(body => body.innerText.includes('Report Supplier') && body.innerText.includes('100')), 'supplier report totals');
    click('By medicine');
    await waitFor(() => document.body.innerText.includes('By medicine'), 'medicine report');
    click('By invoice');
    await waitFor(() => document.body.innerText.includes('CASE-2001'), 'invoice report');
    const billSearch = document.querySelector('input[aria-label="Find purchase bill"]') as HTMLInputElement;
    setInputValue(billSearch, 'CASE-2001');
    await waitFor(() => document.body.innerText.includes('Bill PUR-RSMK-000001'), 'purchase bill search');
    click('Bill PUR-RSMK-000001');
    await waitFor(() => document.body.innerText.includes('January Report Medicine')
      && document.body.innerText.includes('Second January Medicine')
      && document.body.innerText.includes('Supplier invoice CASE-2001'), 'complete purchase bill');
    const purchasesAfterViewing = (await getDocsFromServer(collection(db, 'purchases'))).docs.map(record => ({ id: record.id, data: record.data() }));
    if (JSON.stringify(purchasesBeforeViewing) !== JSON.stringify(purchasesAfterViewing)) throw new Error('Viewing a purchase bill changed purchase records');
    (document.querySelector('button[aria-label="Close purchase bill"]') as HTMLButtonElement).click();
    click('Clear all filters');
    await waitFor(() => document.body.innerText.includes('February Report Medicine'), 'purchase month cleared');
    location.hash = '/sales';
    await waitFor(() => document.body.innerText.includes('report-jan') && document.body.innerText.includes('report-feb'), 'sales fixtures');
    await selectMonth('2001-02');
    await waitFor(() => document.body.innerText.includes('report-feb') && !document.body.innerText.includes('report-jan'), 'Pakistan February sales');
    click('Export');
    await waitFor(() => document.querySelector('input[type="date"]')?.getAttribute('value') === '2001-02-01', 'export month range inherited');
    click('Cancel');
    location.hash = '/reports';
    await waitFor(() => document.body.innerText.includes('Revenue Trend'), 'POS analytics');
    await selectMonth('2001-02');
    await waitFor(() => document.body.innerText.includes('1 transactions'), 'POS monthly analytics');
    smokeRoot.render(<YearContext.Provider value="2001"><HMSReports /></YearContext.Provider>);
    await waitFor(() => document.body.innerText.includes('OPD REVENUE') && document.body.innerText.includes('Reports & Analytics'), 'HMS analytics');
    await selectMonth('2001-02');
    await waitFor(() => document.body.innerText.includes('1 bills') && document.body.innerText.includes('2001-02'), 'HMS monthly totals');
    click('Advanced Generator');
    await waitFor(() => document.body.innerText.includes('report-feb') && !document.body.innerText.includes('report-jan'), 'HMS advanced monthly report');
    const after = (await getDocsFromServer(collection(db, 'sales'))).docs.map(record => ({ id: record.id, data: record.data() }));
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Report filters changed sale documents');
    return { purchaseBreakdowns: 3, completePurchaseBill: true, pakistanMonthBoundary: true, exportRange: '2001-02-01 to 2001-02-28', posAndHmsAnalytics: true, recordsUnchanged: true };
  },
  async primary() {
    await ready();
    await checkout(1, 5);
    await waitForPendingWrites(db);
    await disableNetwork(db);
    online = false; window.dispatchEvent(new Event('offline'));
    await checkout(2);
    if ((await listPendingPosSales()).length !== 1) throw new Error('Offline sale not durably queued');
    location.hash = '/sale-returns';
    await waitFor(() => document.body.innerText.includes('Return History'), 'sales return page offline');
    await waitFor(() => [...document.querySelectorAll('button')].some(node => node.textContent?.trim() === 'Return'), 'offline sale return row ready');
    const returnButton = [...document.querySelectorAll('button')]
      .find(node => node.textContent?.trim() === 'Return') as HTMLButtonElement | undefined;
    if (!returnButton) throw new Error('Offline sale return action unavailable');
    returnButton.click();
    await waitFor(() => document.body.innerText.includes('Process Sale Return'), 'return dialog');
    const quantityInput = [...document.querySelectorAll('input[type="number"]')]
      .find(node => (node as HTMLInputElement).max !== '') as HTMLInputElement | undefined;
    if (!quantityInput) throw new Error('Return quantity input unavailable');
    setInputValue(quantityInput, '1');
    await waitFor(() => [...document.querySelectorAll('button')]
      .some(node => node.textContent?.includes('Confirm Return & Print Slip') && !node.disabled), 'return ready');
    click('Confirm Return & Print Slip');
    await waitFor(async () => (await getLocalCollectionOnce('saleReturns')).length === 1, 'return mirrored offline');
    if ((await listPendingSaleReturns()).length !== 1) throw new Error('Offline sales return not durably queued');
    if (role !== 'cashier') {
      location.hash = '/suppliers';
      await waitFor(() => document.body.innerText.includes('Smoke Supplier'), 'supplier mirror offline');
    }
    location.hash = '/billing';
    await waitFor(() => document.body.innerText.includes('Smoke Medicine'), 'billing reopen offline');
    window.dispatchEvent(new Event('focus'));
    return {
      offlineSales: (await getLocalCollectionOnce('sales')).length,
      saleReturns: (await getLocalCollectionOnce('saleReturns')).length,
      outbox: (await listPendingPosSales()).length,
      returnOutbox: (await listPendingSaleReturns()).length,
    };
  },
  async reconnectAfterOfflineRestart() {
    await ready();
    if (online) throw new Error('Restart must begin offline');
    if ((await getLocalCollectionOnce('sales')).length !== 2) throw new Error('Offline history lost after restart');
    if ((await listPendingPosSales()).length !== 1) throw new Error('Offline outbox lost after restart');
    if ((await getLocalCollectionOnce('saleReturns')).length !== 1) throw new Error('Offline sales-return history lost after restart');
    if ((await listPendingSaleReturns()).length !== 1) throw new Error('Offline sales-return outbox lost after restart');
    online = true; window.dispatchEvent(new Event('online'));
    await enableNetwork(db);
    await waitForPendingWrites(db);
    await replayPendingPosSaleRecords(await listPendingPosSales(), {
      saleExists: async id => (await getDocFromServer(doc(db, 'sales', id))).exists(),
      replay: async () => { throw new Error('An acknowledged offline sale must not deduct stock twice'); },
      remove: removePendingPosSale,
    });
    await replayPendingSaleReturnRecords(await listPendingSaleReturns(), {
      returnExists: async id => (await getDocFromServer(doc(db, 'saleReturns', id))).exists(),
      replay: async () => { throw new Error('An acknowledged offline return must not restore stock twice'); },
      remove: removePendingSaleReturn,
    });
    const sales = await getDocsFromServer(collection(db, 'sales'));
    const returns = await getDocsFromServer(collection(db, 'saleReturns'));
    const stock = (await getDocFromServer(doc(db, 'medicines', 'smoke-med'))).data()?.stock;
    await waitFor(async () => (await listPendingSaleReturns()).length === 0, 'sales-return outbox confirmed');
    if (sales.size !== 2 || returns.size !== 1 || stock !== 19) {
      throw new Error(`Reconciliation mismatch: ${sales.size} sales, ${returns.size} returns, ${stock} stock`);
    }
    await waitFor(async () => (await getLocalCollectionOnce('medicines'))[0]?.stock === 19, 'confirmed stock persisted');
    await new Promise(resolve => setTimeout(resolve, 200));
    const beforeFocus = getFirestoreReadDiagnostics().total.operations;
    window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 300));
    if (getFirestoreReadDiagnostics().total.operations !== beforeFocus) throw new Error('Focus started additional Firestore reads');
    return { sales: sales.size, returns: returns.size, stock, outbox: (await listPendingPosSales()).length,
      returnOutbox: (await listPendingSaleReturns()).length };
  },
  async verifyReplica() {
    await ready();
    await waitFor(async () => (await getLocalCollectionOnce('sales')).length === 2, 'second PC sees both sales');
    await waitFor(async () => (await getLocalCollectionOnce('saleReturns')).length === 1, 'second PC sees sales return');
    const medicines = await getLocalCollectionOnce('medicines');
    if (medicines[0]?.stock !== 19) throw new Error('Replica stock differs');
    return { mirroredSales: 2, mirroredReturns: 1, stock: medicines[0].stock };
  },
  async verifyTransitions() {
    if (role !== 'admin') return { skipped: 'admin-only sync controls' };
    if (getOfflineCacheStatus().mode !== 'incremental') return { mode: 'legacy' };
    const temporary = doc(db, 'suppliers', 'smoke-transient');
    await trackedSetDoc(temporary, { name: 'Temporary supplier' });
    await waitFor(async () => (await getLocalCollectionOnce('suppliers')).some(item => item.id === 'smoke-transient'), 'new delta record');
    await trackedUpdateDoc(temporary, { deleted: true, deletedBy: 'smoke-admin' });
    await waitFor(async () => !(await getLocalCollectionOnce('suppliers')).some(item => item.id === 'smoke-transient'), 'tombstone hidden');
    await trackedUpdateDoc(temporary, { deleted: false });
    await waitFor(async () => (await getLocalCollectionOnce('suppliers')).some(item => item.id === 'smoke-transient'), 'tombstone restored');
    const reference = doc(db, 'syncControl', 'current');
    await trackedUpdateDoc(reference, { incrementalEnabled: false, rollbackToLegacy: true });
    await waitFor(() => {
      const status = getOfflineCacheStatus();
      return status.mode === 'legacy' && status.readyCollections === status.totalCollections;
    }, 'rollback without clearing local data');
    const previous = (await getDocFromServer(reference)).data()!;
    await trackedUpdateDoc(reference, { incrementalEnabled: true, rollbackToLegacy: false,
      datasetGeneration: previous.datasetGeneration + 1, activationVerifiedAt: serverTimestamp(),
      confirmedDeviceIds: ['smoke-primary', 'smoke-replica'] });
    await waitFor(() => {
      const status = getOfflineCacheStatus();
      return status.mode === 'incremental' && status.readyCollections === status.totalCollections;
    }, 'fresh baseline after generation change');
    if ((await getLocalCollectionOnce('sales')).length !== 2 ||
      (await getLocalCollectionOnce('saleReturns')).length !== 1 ||
      (await getLocalCollectionOnce('medicines'))[0]?.stock !== 19) {
      throw new Error('Generation/rollback changed sales or stock');
    }
    return { tombstoneRestored: true, generation: previous.datasetGeneration + 1, sales: 2, returns: 1, stock: 19 };
  },
  async verifyShortageRecovery() {
    if (role !== 'admin') return { skipped: 'admin-only stock reconciliation controls' };
    online = true; window.dispatchEvent(new Event('online'));
    await enableNetwork(db);
    await waitForPendingWrites(db);
    // A completed receipt may survive only in its outbox after a rejected SDK
    // batch. It must stay visible and upload even when current stock is lower.
    await trackedUpdateDoc(doc(db, 'medicines', 'smoke-med'), { stock: 4, bonusStockUnits: 0 });
    const record = {
      saleId: 'shortage-sale', createdAt: '2026-09-28T04:51:00Z',
      saleData: { receiptNo: 'SALE-R1W4-002483', date: '2026-09-28T04:51:00Z', businessDate: '2026-09-28', total: 500,
        items: [{ medicineId: 'smoke-med', name: 'Smoke Medicine', quantity: 5, sellType: 'unit', unitsPerBox: 1,
          price: 100, total: 500, costPrice: 60, paidUnitsSold: 5, bonusUnitsSold: 0, costTotal: 300 }] },
      stockAdjustments: [{ medicineId: 'smoke-med', units: 5 }],
      movements: [{ id: 'shortage-movement', data: { medicineId: 'smoke-med', quantity: -5, type: 'sale', saleId: 'shortage-sale' } }],
    };
    await queuePendingPosSale(record);
    location.hash = '/sales';
    if (currentYear() !== '2026') await chooseYear('2026');
    await waitFor(() => document.body.innerText.includes('SALE-R1W4-002483')
      && document.body.innerText.includes('Saved on this PC'), 'queued receipt visible in Sales History');
    await Promise.all([recoverPosSaleToCloud(record), recoverPosSaleToCloud(record)]);
    const sale = await getDocFromServer(doc(db, 'sales', record.saleId));
    const medicine = await getDocFromServer(doc(db, 'medicines', 'smoke-med'));
    if (medicine.data()?.stock !== 0 || sale.data()?.total !== 500 || sale.data()?.businessDate !== '2026-09-28'
      || sale.data()?.items[0].costTotal !== 300 || sale.data()?.stockReconciliation[0].unappliedUnits !== 1) {
      throw new Error('Shortage recovery changed the original bill or lost the stock discrepancy');
    }
    await confirmPendingPosSale(record.saleId, sale.data()!);
    await waitFor(() => document.body.innerText.includes('Sale saved · stock review required')
      && !document.body.innerText.includes('Saved on this PC'), 'confirmed sale remains visible after outbox removal');
    const issueId = 'sale-stock-shortage-sale-shortage-movement';
    await reconcileRecoveredSaleStock(issueId, 0, 0, 'Smoke test physical count verified');
    await recoverPosSaleToCloud(record);
    if ((await getDocFromServer(doc(db, 'syncIssues', issueId))).data()?.status !== 'resolved'
      || (await getDocFromServer(doc(db, 'medicines', 'smoke-med'))).data()?.stock !== 0) {
      throw new Error('Retry changed reconciled stock or reopened the same issue');
    }
    return { preservedReceipt: record.saleData.receiptNo, cloudSales: (await getDocsFromServer(collection(db, 'sales'))).size,
      preservedCost: sale.data()?.items[0].costTotal, stock: 0, auditedShortfall: 1, reconciliation: 'resolved' };
  },
};
