import { useEffect, useState } from 'react';
import { handleFirestoreError, OperationType } from '../../firebase';
import { formatCurrency } from '../lib/utils';
import { DollarSign, AlertTriangle, Package, Clock, ShoppingCart, X } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { format, subDays, parseISO } from 'date-fns';
import { subscribeToMedicines } from '../../lib/medicineStore';
import { clinicDateKey, recordClinicDateKey } from '../../lib/clinicDate';
import { useClinicTodayKey } from '../../lib/useClinicTodayKey';
import { subscribeToSaleReturns, subscribeToSales } from '../../lib/salesStore';
import { netSalesByDate } from '../lib/salesFinancials';
import { getBonusAwareStockValue } from '../lib/bonusInventory';
import { expiringStockWithinSixMonths } from '../lib/medicineAvailability';

export function Dashboard() {
  const todayStr = useClinicTodayKey();
  const [stats, setStats] = useState({
    todaySales: 0,
    lowStock: 0,
    expiringSoon: 0,
    totalMedicines: 0,
    totalStockValue: 0,
  });
  const [salesData, setSalesData] = useState<any[]>([]);
  const [sales, setSales] = useState<any[]>([]);
  const [saleReturns, setSaleReturns] = useState<any[]>([]);
  const [review, setReview] = useState<any[]>([]);
  const [expiringMedicines, setExpiringMedicines] = useState<any[]>([]);
  const [showExpiryList, setShowExpiryList] = useState(false);

  useEffect(() => {
    const unsubMedicines = subscribeToMedicines((medicines) => {
      let lowStockCount = 0;
      let inStockCount = 0;
      let stockValue = 0;
      const expiring = expiringStockWithinSixMonths(medicines.filter(m => !m.expiryReview), todayStr);
      medicines.forEach(data => {
        const stock = Number(data.stock || 0);
        if (stock > 0) inStockCount++;
        if (stock <= (data.unitsPerBox || 1) * 2) lowStockCount++;
        stockValue += getBonusAwareStockValue(data);
      });

      setStats(prev => ({ ...prev, lowStock: lowStockCount, expiringSoon: expiring.length, totalMedicines: inStockCount, totalStockValue: stockValue }));
      setExpiringMedicines(expiring);
      setReview(medicines.filter(m => m.stock > 0 && m.expiryReview));
    }, (error) => handleFirestoreError(error, OperationType.GET, 'medicines'));

    const unsubSales = subscribeToSales(setSales, error => handleFirestoreError(error, OperationType.GET, 'sales'));
    const unsubReturns = subscribeToSaleReturns(setSaleReturns, error => handleFirestoreError(error, OperationType.GET, 'saleReturns'));

    return () => { unsubMedicines(); unsubSales(); unsubReturns(); };
  }, [todayStr]);

  useEffect(() => {
    const dailyNetSales = netSalesByDate(sales, saleReturns, recordClinicDateKey);
    const last7Days = Array.from({ length: 7 }).map((_, i) => {
      const d = subDays(parseISO(todayStr), i);
      const fullDate = clinicDateKey(d);
      return { date: format(d, 'MMM dd'), fullDate, total: dailyNetSales.get(fullDate) || 0 };
    }).filter(d => d.fullDate.slice(0,4) === todayStr.slice(0,4)).reverse();

    setStats(prev => ({ ...prev, todaySales: dailyNetSales.get(todayStr) || 0 }));
    setSalesData(last7Days);
  }, [sales, saleReturns, todayStr]);


  const statCards = [
    {
      label: "Today's Sales",
      value: formatCurrency(stats.todaySales),
      icon: DollarSign,
      iconBg: 'bg-green-100',
      iconColor: 'text-green-600',
      valueColor: 'text-gray-900',
    },
    {
      label: 'Low Stock Items',
      value: stats.lowStock.toString(),
      icon: AlertTriangle,
      iconBg: 'bg-red-100',
      iconColor: 'text-red-600',
      valueColor: 'text-gray-900',
    },
    {
      label: 'Expiring Soon',
      value: stats.expiringSoon.toString(),
      icon: Clock,
      iconBg: 'bg-orange-100',
      iconColor: 'text-orange-600',
      valueColor: 'text-gray-900',
      onClick: () => setShowExpiryList(true),
    },
    {
      label: 'Total Medicines',
      value: stats.totalMedicines.toString(),
      icon: Package,
      iconBg: 'bg-blue-100',
      iconColor: 'text-blue-600',
      valueColor: 'text-gray-900',
    },
    {
      label: 'Stock Purchase Value',
      value: formatCurrency(stats.totalStockValue),
      icon: ShoppingCart,
      iconBg: 'bg-indigo-100',
      iconColor: 'text-indigo-600',
      valueColor: 'text-indigo-700',
    },
  ];

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>

      {review.length > 0 && <details className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
        <summary className="cursor-pointer font-semibold text-amber-900">Verify expiry on packaging · {review.length} in-stock batches</summary>
        <div className="max-h-60 overflow-auto">{review.map(m => <p key={m.id} className="py-1">{m.name} · {m.supplierName || 'No supplier'} · Batch {m.batchNo || 'not recorded'} — {m.expiryReview}</p>)}</div>
      </details>}
      {/* Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        {statCards.map((card) => (
          <button type="button" key={card.label} onClick={card.onClick}
            className={`bg-white p-4 rounded-xl shadow-sm border border-gray-100 flex flex-col gap-3 min-w-0 text-left ${card.onClick ? 'hover:border-orange-300 hover:shadow-md cursor-pointer' : 'cursor-default'}`}>
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium text-gray-500 leading-tight">{card.label}</p>
              <div className={`p-2 rounded-lg shrink-0 ${card.iconBg} ${card.iconColor}`}>
                <card.icon className="w-4 h-4" />
              </div>
            </div>
            <p className={`text-xl font-bold truncate ${card.valueColor}`} title={card.value}>
              {card.value}
            </p>
          </button>
        ))}
      </div>

      {showExpiryList && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h2 className="text-lg font-bold text-gray-900">Expiring Medicines</h2>
                <p className="text-sm text-gray-500">{expiringMedicines.length} in-stock batch record{expiringMedicines.length === 1 ? '' : 's'} expiring within 6 months or already expired. Out-of-stock batches are excluded.</p>
              </div>
              <button type="button" onClick={() => setShowExpiryList(false)} className="p-2 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-lg"><X className="w-5 h-5" /></button>
            </div>
            <div className="overflow-auto">
              <table className="w-full text-left">
                <thead className="sticky top-0 bg-gray-50 text-xs uppercase text-gray-500 border-b border-gray-100">
                  <tr>
                    <th className="px-4 py-3">Medicine</th>
                    <th className="px-4 py-3">Supplier</th>
                    <th className="px-4 py-3">Batch</th>
                    <th className="px-4 py-3">Stock</th>
                    <th className="px-4 py-3">Expiry</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {expiringMedicines.length === 0 ? (
                    <tr><td colSpan={5} className="px-4 py-10 text-center text-gray-400">No medicines are expiring soon.</td></tr>
                  ) : expiringMedicines.map(medicine => (
                    <tr key={medicine.id}>
                      <td className="px-4 py-3 font-medium text-gray-900">{medicine.name}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{medicine.supplierName || 'No supplier'}</td>
                      <td className="px-4 py-3 text-sm font-mono text-gray-600">{medicine.batchNo || 'N/A'}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">{medicine.stock || 0}</td>
                      <td className="px-4 py-3 text-sm font-semibold text-red-600">{format(new Date(medicine.expiryDate), 'MMM dd, yyyy')}{medicine.expiryReview && ' · Verify expiry'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Chart */}
      <div className="bg-white p-6 rounded-xl shadow-sm border border-gray-100">
        <h2 className="text-lg font-bold text-gray-900 mb-6">Sales Last 7 Days</h2>
        <div className="h-80">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={salesData}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E5E7EB" />
              <XAxis dataKey="date" axisLine={false} tickLine={false} tick={{ fill: '#6B7280', fontSize: 12 }} dy={10} />
              <YAxis
                axisLine={false}
                tickLine={false}
                tick={{ fill: '#6B7280', fontSize: 12 }}
                tickFormatter={(value) => `Rs. ${value}`}
                width={80}
              />
              <Tooltip
                cursor={{ fill: '#F3F4F6' }}
                contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                formatter={(value: number) => [formatCurrency(value), 'Sales']}
              />
              <Bar dataKey="total" fill="#3B82F6" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
