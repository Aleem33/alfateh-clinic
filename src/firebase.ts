/**
 * Al-Fateh Clinic — Firebase (Auth + Firestore)
 *
 * USERNAME LOGIN:
 *   Users type a username — converted internally to username@alfateh-clinic.internal
 *   No one ever sees or types an email address.
 */
import { initializeApp } from 'firebase/app';
import {
  getAuth, signInWithEmailAndPassword, signOut,
  setPersistence, browserLocalPersistence,
  createUserWithEmailAndPassword,
} from 'firebase/auth';
import {
  initializeFirestore, doc, getDoc, getDocFromServer, setDoc, updateDoc, enableNetwork,
  increment, persistentLocalCache, persistentMultipleTabManager, runTransaction,
} from '@/lib/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../firebase-applet-config.json';
import { annualNumber } from './lib/accountingYear';
import { getNextLocalNumber } from './lib/offlineIdentity';
import { isCloudOnline } from './lib/lanCoordinator';
import {
  enrollOfflineCredential,
  profileFromUserDocument,
  setActiveAuthSession,
  verifyOfflineCredential,
  type AuthSession,
  getActiveAuthSession,
} from './lib/offlineAuth';
import { trustedNowISO } from './lib/trustedClock';
import { isSupportedRole } from './lib/roleAccess';

// ── App instances ─────────────────────────────────────────────────────────────
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db   = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
  }),
});
export const storage = getStorage(app);

// Keep user logged in across sessions
setPersistence(auth, browserLocalPersistence).catch(console.error);

// Secondary app — creates new users without logging out the current admin
const secondaryApp = initializeApp(firebaseConfig, 'SecondaryApp');
export const secondaryAuth = getAuth(secondaryApp);

// ── Username → email conversion ───────────────────────────────────────────────
const DOMAIN = 'alfateh-clinic.internal';
export function usernameToEmail(username: string): string {
  return `${username.trim().toLowerCase().replace(/\s+/g, '.')}@${DOMAIN}`;
}

// ── Auth helpers ──────────────────────────────────────────────────────────────
export async function loginWithUsername(username: string, password: string): Promise<AuthSession> {
  const normalizedUsername = username.trim().toLowerCase().replace(/\s+/g, '.');
  if (!isCloudOnline() && window.electronAPI) {
    const result = await verifyOfflineCredential(normalizedUsername, password);
    if (!result.ok || !result.profile) {
      const message = result.reason === 'not-enrolled'
        ? 'This account has not been enabled for offline login on this computer. Sign in once while online.'
        : result.reason === 'disabled'
          ? 'This account is disabled and cannot be used offline.'
          : result.reason === 'locked'
            ? `Too many incorrect attempts. Try again in ${result.retryAfterSeconds || 30} seconds.`
          : 'Invalid username or password.';
      throw new Error(message);
    }
    if (!result.profile.active || !isSupportedRole(result.profile.role)) {
      throw new Error('This cached account does not have a valid active role. Sign in online or contact an administrator.');
    }
    const session: AuthSession = { mode: 'offline', profile: result.profile };
    setActiveAuthSession(session);
    return session;
  }

  const credential = await signInWithEmailAndPassword(auth, usernameToEmail(normalizedUsername), password);
  await enableNetwork(db);
  // Never enroll a stale admin role from a previous cached login.
  const profileSnapshot = await getDocFromServer(doc(db, 'users', credential.user.uid));
  if (!profileSnapshot.exists()) {
    await signOut(auth);
    throw new Error('Your account has not been configured. Please contact an administrator.');
  }
  const profile = profileFromUserDocument(
    credential.user.uid,
    credential.user.email || usernameToEmail(normalizedUsername),
    profileSnapshot.data(),
  );
  if (!profile.active) {
    await signOut(auth);
    throw new Error('This account has been disabled. Please contact an administrator.');
  }
  try {
    await enrollOfflineCredential(normalizedUsername, password, profile);
  } catch (error) {
    console.warn('Offline login enrollment was unavailable:', error);
  }
  const session: AuthSession = { mode: 'online', profile };
  setActiveAuthSession(session);
  return session;
}

export const loginWithEmail = loginWithUsername;
export const logout = () => signOut(auth);

/** Create a new user account (admin stays logged in) */
export const createUser = async (username: string, password: string) => {
  const session = getActiveAuthSession();
  if (session?.profile.role !== 'admin' || session.profile.uid !== auth.currentUser?.uid || !isCloudOnline()) {
    throw new Error('User accounts must be created online by a signed-in administrator.');
  }
  const current = await getDocFromServer(doc(db, 'users', session.profile.uid));
  if (!current.exists() || !profileFromUserDocument(session.profile.uid, session.profile.email, current.data()).active || current.data().role !== 'admin') {
    throw new Error('Administrator access could not be verified. Sign in again before creating users.');
  }
  try {
    return await createUserWithEmailAndPassword(secondaryAuth, usernameToEmail(username), password);
  } finally {
    await signOut(secondaryAuth).catch(console.warn);
  }
};

export const registerUser          = createUser;
export const registerWithEmail     = createUser;
export const registerSecondaryUser = createUser;

// ── Auto-incrementing counters (MRN, Bill numbers) ────────────────────────────
export async function getNextMRN(): Promise<string> {
  return `MRN-${getNextLocalNumber('mrn', 5)}`;
}

export async function getNextServerMRN(): Promise<string> {
  const ref = doc(db, 'counters', 'mrn');
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    await setDoc(ref, { value: 1 });
    return 'MRN-00001';
  }
  await updateDoc(ref, { value: increment(1) });
  const next = (snap.data().value as number) + 1;
  return `MRN-${String(next).padStart(5, '0')}`;
}

export async function getNextBillNo(when = trustedNowISO()): Promise<string> {
  return annualNumber('BILL', 'bill', when, getNextLocalNumber);
}

export async function getNextServerBillNo(): Promise<string> {
  const ref = doc(db, 'counters', 'bill');
  const snap = await getDoc(ref);
  if (!snap.exists()) {
    await setDoc(ref, { value: 1 });
    return 'BILL-00001';
  }
  await updateDoc(ref, { value: increment(1) });
  const next = (snap.data().value as number) + 1;
  return `BILL-${String(next).padStart(5, '0')}`;
}

// ── POS counter helpers ───────────────────────────────────────────────────────
async function getNextCounterNumber(counterId: string): Promise<string> {
  const ref = doc(db, 'counters', counterId);
  const next = await runTransaction(db, async transaction => {
    const snap = await transaction.get(ref);
    const current = snap.exists() ? Number(snap.data().value || 0) : 0;
    const value = current + 1;
    transaction.set(ref, { value }, { merge: true });
    return value;
  });
  return String(next).padStart(6, '0');
}

export async function getNextPosReceiptNo(when = trustedNowISO()): Promise<string> {
  return annualNumber('SALE', 'posReceipt', when, getNextLocalNumber);
}

export async function getNextPosSaleReturnNo(when = trustedNowISO()): Promise<string> {
  return annualNumber('SR', 'posSaleReturn', when, getNextLocalNumber);
}

export async function getNextPosPurchaseReturnNo(when = trustedNowISO()): Promise<string> {
  return annualNumber('PR', 'posPurchaseReturn', when, getNextLocalNumber);
}

// ── Firestore error handler ───────────────────────────────────────────────────
export type OperationType = 'read' | 'write' | 'delete';
export const OperationType = {
  GET:    'read'   as OperationType,
  CREATE: 'write'  as OperationType,
  UPDATE: 'write'  as OperationType,
  SET:    'write'  as OperationType,
  READ:   'read'   as OperationType,
  WRITE:  'write'  as OperationType,
  DELETE: 'delete' as OperationType,
};

export function handleFirestoreError(err: unknown, operation: OperationType = 'read', _context?: string): string {
  const e = err as { code?: string; message?: string };
  switch (e.code) {
    case 'permission-denied': return 'You do not have permission to perform this action.';
    case 'not-found':         return 'The requested record was not found.';
    case 'unavailable':       return 'Service temporarily unavailable. Please try again.';
    case 'unauthenticated':   return 'Session expired. Please log in again.';
    default:
      console.error(`Firestore ${operation} error:`, err);
      return e.message || 'An unexpected error occurred.';
  }
}

export const nowISO = trustedNowISO;
