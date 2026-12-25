import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Layout } from './components/Layout';
import { Login } from './pages/Login';
import { Dashboard } from './pages/Dashboard';
import { Billing } from './pages/Billing';
import { Medicines } from './pages/Medicines';
import { ExpiryVerification } from './pages/ExpiryVerification';
import { Customers } from './pages/Customers';
import { Suppliers } from './pages/Suppliers';
import { Reports } from './pages/Reports';
import { Users } from './pages/Users';
import { SalesHistory } from './pages/SalesHistory';
import { Expenses } from './pages/Expenses';
import { Settings } from './pages/Settings';
import { Purchases } from './pages/Purchases';
import { SalesReturns } from './pages/SalesReturns';
import { PurchaseReturns } from './pages/PurchaseReturns';
import { PatientHistory } from './pages/PatientHistory';
import { SyncIssuesPage } from '../components/SyncIssuesPage';
import type { AuthSession } from '../lib/offlineAuth';
import { canAccessPage, roleHome } from '../lib/roleAccess';
import { RoleAccessDenied } from '../components/RoleAccessDenied';

interface Props {
  userRole: string | null;
  onSwitchApp: (mode: 'hms' | 'pos') => void;
  onLoginSuccess: (session: AuthSession) => void;
  onBack?: () => void;
  onLogout?: () => void;
}

export function POSApp({ userRole, onSwitchApp, onLoginSuccess, onBack, onLogout }: Props) {
  if (!userRole) return <Login onLoginSuccess={onLoginSuccess} onBack={onBack} />;

  const r = userRole;
  const isAdmin = r === 'admin';
  const allow = (path: string) => canAccessPage('pos', r, path);
  if (!roleHome('pos', r)) return <RoleAccessDenied onLogout={onLogout} />;

  return (
    <ErrorBoundary>
      <HashRouter>
        <Routes>
          <Route path="/" element={<Layout role={r} onSwitchApp={onSwitchApp} onLogout={onLogout} />}>
            {(isAdmin || r === 'pharmacist') && <Route index element={<Dashboard />} />}
            {allow('/billing') && <Route path="billing" element={<Billing />} />}
            {(isAdmin || r === 'pharmacist') && <Route path="medicines"        element={<Medicines canEdit={isAdmin} canArchive={isAdmin} />} />}
            {isAdmin && <Route path="expiry-verification" element={<ExpiryVerification />} />}
            {(isAdmin || r === 'pharmacist') && <Route path="purchases"        element={<Purchases canEdit={isAdmin} />} />}
            {(isAdmin || r === 'pharmacist') && <Route path="purchase-returns" element={<PurchaseReturns />} />}
            {allow('/sales') && <Route path="sales" element={<SalesHistory />} />}
            {allow('/sale-returns') && <Route path="sale-returns" element={<SalesReturns />} />}
            {isAdmin                         && <Route path="customers"        element={<Customers />} />}
            {(isAdmin || r === 'pharmacist') && <Route path="suppliers"        element={<Suppliers />} />}
            {isAdmin                         && <Route path="expenses"         element={<Expenses />} />}
            {isAdmin                         && <Route path="reports"          element={<Reports />} />}
            {isAdmin                         && <Route path="users"            element={<Users />} />}
            {isAdmin                         && <Route path="settings"         element={<Settings />} />}
            {isAdmin                         && <Route path="sync-issues"      element={<SyncIssuesPage />} />}
            {(isAdmin || r === 'pharmacist' || r === 'cashier') && <Route path="patient-history" element={<PatientHistory />} />}

            {r === 'cashier'    && <Route index element={<Navigate to="/billing" replace />} />}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </HashRouter>
    </ErrorBoundary>
  );
}
