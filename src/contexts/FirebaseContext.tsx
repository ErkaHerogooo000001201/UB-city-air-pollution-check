import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { OperationType, auth, db, googleProvider, handleFirestoreError } from '../firebase';
import type { ColorThemeId, MedicalConditionId } from '../data/airQuality';
import type { AlertPrefs } from '../components/Modals';

const ALLOWED_MEDICAL_IDS = new Set<string>([
  'none',
  'asthma',
  'heart',
  'respiratory',
  'allergy',
  'pregnancy',
  'sensitive_family',
]);

const ALLOWED_PROTECTION_IDS = new Set<string>(['mask', 'purifier', 'windows']);
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
const VALID_DATE_KEY_REGEX = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export interface CloudUserProfile {
  medicalConditions: MedicalConditionId[];
  savedStationIds: string[];
  colorTheme: ColorThemeId;
  alertPrefs: AlertPrefs;
  selectedStationId: string;
}

export interface CloudDailyHealthLog {
  checkedProtection: string[];
  selectedSymptoms: string[];
  outdoorMins: number;
}

export interface AirReadingPoint {
  id: string;
  avgAqi: number;
  level: string;
  stationCount: number;
  atMs: number;
  timeLabel: string;
}

function sanitizeMedicalConditions(items: unknown): MedicalConditionId[] {
  if (!Array.isArray(items)) return ['none'];
  const cleaned = items
    .filter((id): id is MedicalConditionId => typeof id === 'string' && ALLOWED_MEDICAL_IDS.has(id))
    .slice(0, 7);
  return cleaned.length > 0 ? cleaned : ['none'];
}

function sanitizeSavedStations(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter(
      (id): id is string =>
        typeof id === 'string' && id.length >= 1 && id.length <= 80 && VALID_ID_REGEX.test(id)
    )
    .slice(0, 25);
}

function sanitizeColorTheme(theme: unknown): ColorThemeId {
  return theme === 'dark' ? 'dark' : 'original';
}

function sanitizeStationId(stationId: unknown): string {
  if (
    typeof stationId === 'string' &&
    stationId.length >= 1 &&
    stationId.length <= 80 &&
    VALID_ID_REGEX.test(stationId)
  ) {
    return stationId;
  }
  return 'sukhbaatar_square';
}

function sanitizeAlertPrefs(prefs: unknown): AlertPrefs {
  if (prefs && typeof prefs === 'object') {
    const p = prefs as Record<string, unknown>;
    return {
      aqi150: typeof p.aqi150 === 'boolean' ? p.aqi150 : true,
      morning08: typeof p.morning08 === 'boolean' ? p.morning08 : true,
      windDrop: typeof p.windDrop === 'boolean' ? p.windDrop : false,
    };
  }
  return { aqi150: true, morning08: true, windDrop: false };
}

function sanitizeDisplayName(name: string | null | undefined): string {
  return (name ?? 'Хэрэглэгч').trim().slice(0, 100);
}

function sanitizeProtection(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((id): id is string => typeof id === 'string' && ALLOWED_PROTECTION_IDS.has(id))
    .slice(0, 5);
}

function sanitizeSymptoms(items: unknown): string[] {
  if (!Array.isArray(items)) return ['Хэвийн'];
  const cleaned = items
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim().slice(0, 40))
    .slice(0, 6);
  return cleaned.length > 0 ? cleaned : ['Хэвийн'];
}

function sanitizeOutdoorMins(mins: unknown): number {
  const num = typeof mins === 'number' && Number.isFinite(mins) ? Math.round(mins) : 45;
  return Math.max(0, Math.min(1440, num));
}

interface FirebaseContextValue {
  user: User | null;
  authReady: boolean;
  profileReadyUid: string | null;
  isSigningIn: boolean;
  authError: string | null;
  clearAuthError: () => void;
  signInWithGoogle: () => Promise<void>;
  signOutUser: () => Promise<void>;
  loadOrInitUserProfile: (
    targetUser: User,
    fallbackDefaults: CloudUserProfile
  ) => Promise<CloudUserProfile>;
  updateUserProfileFields: (
    uid: string,
    fields: Partial<CloudUserProfile> & { displayName?: string }
  ) => Promise<void>;
  loadDailyHealthLog: (uid: string, dateKey: string) => Promise<CloudDailyHealthLog | null>;
  saveDailyHealthLog: (
    uid: string,
    dateKey: string,
    payload: CloudDailyHealthLog
  ) => Promise<void>;
  loadRecentReadings24h: () => Promise<AirReadingPoint[]>;
}

const FirebaseContext = createContext<FirebaseContextValue | null>(null);

export function FirebaseProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profileReadyUid, setProfileReadyUid] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      if (!firebaseUser) {
        setProfileReadyUid(null);
      }
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  const signInWithGoogle = useCallback(async () => {
    setIsSigningIn(true);
    setAuthError(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Нэвтрэхэд алдаа гарлаа.';
      if (!msg.includes('popup-closed-by-user')) {
        setAuthError('Google бүртгэлээр нэвтэрч чадсангүй. Попап цонхыг зөвшөөрөөд дахин оролдоно уу.');
      }
    } finally {
      setIsSigningIn(false);
    }
  }, []);

  const signOutUser = useCallback(async () => {
    setAuthError(null);
    try {
      await signOut(auth);
    } catch {
      setAuthError('Гарах үед алдаа гарлаа.');
    }
  }, []);

  const loadOrInitUserProfile = useCallback(
    async (targetUser: User, fallbackDefaults: CloudUserProfile): Promise<CloudUserProfile> => {
      const uid = targetUser.uid;
      if (!VALID_ID_REGEX.test(uid)) {
        return fallbackDefaults;
      }
      const userPath = `users/${uid}`;
      const userRef = doc(db, 'users', uid);

      let snap;
      try {
        snap = await getDoc(userRef);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, userPath);
      }

      if (snap.exists()) {
        const raw = snap.data();
        setProfileReadyUid(uid);
        return {
          medicalConditions: sanitizeMedicalConditions(raw.medicalConditions),
          savedStationIds: sanitizeSavedStations(raw.savedStationIds),
          colorTheme: sanitizeColorTheme(raw.colorTheme),
          alertPrefs: sanitizeAlertPrefs(raw.alertPrefs),
          selectedStationId: sanitizeStationId(raw.selectedStationId),
        };
      }

      const initialPayload: CloudUserProfile = {
        medicalConditions: sanitizeMedicalConditions(fallbackDefaults.medicalConditions),
        savedStationIds: sanitizeSavedStations(fallbackDefaults.savedStationIds),
        colorTheme: sanitizeColorTheme(fallbackDefaults.colorTheme),
        alertPrefs: sanitizeAlertPrefs(fallbackDefaults.alertPrefs),
        selectedStationId: sanitizeStationId(fallbackDefaults.selectedStationId),
      };

      try {
        await setDoc(userRef, {
          uid,
          displayName: sanitizeDisplayName(targetUser.displayName),
          ...initialPayload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, userPath);
      }

      setProfileReadyUid(uid);
      return initialPayload;
    },
    []
  );

  const updateUserProfileFields = useCallback(
    async (
      uid: string,
      fields: Partial<CloudUserProfile> & { displayName?: string }
    ): Promise<void> => {
      if (!auth.currentUser || auth.currentUser.uid !== uid || !VALID_ID_REGEX.test(uid)) {
        return;
      }
      const userPath = `users/${uid}`;
      const userRef = doc(db, 'users', uid);

      const updateData: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };

      if (fields.displayName !== undefined) {
        updateData.displayName = sanitizeDisplayName(fields.displayName);
      }
      if (fields.medicalConditions !== undefined) {
        updateData.medicalConditions = sanitizeMedicalConditions(fields.medicalConditions);
      }
      if (fields.savedStationIds !== undefined) {
        updateData.savedStationIds = sanitizeSavedStations(fields.savedStationIds);
      }
      if (fields.colorTheme !== undefined) {
        updateData.colorTheme = sanitizeColorTheme(fields.colorTheme);
      }
      if (fields.alertPrefs !== undefined) {
        updateData.alertPrefs = sanitizeAlertPrefs(fields.alertPrefs);
      }
      if (fields.selectedStationId !== undefined) {
        updateData.selectedStationId = sanitizeStationId(fields.selectedStationId);
      }

      try {
        await updateDoc(userRef, updateData);
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, userPath);
      }
    },
    []
  );

  const loadDailyHealthLog = useCallback(
    async (uid: string, dateKey: string): Promise<CloudDailyHealthLog | null> => {
      if (
        !auth.currentUser ||
        auth.currentUser.uid !== uid ||
        !VALID_ID_REGEX.test(uid) ||
        !VALID_DATE_KEY_REGEX.test(dateKey)
      ) {
        return null;
      }
      const logPath = `users/${uid}/dailyLogs/${dateKey}`;
      const logRef = doc(db, 'users', uid, 'dailyLogs', dateKey);
      try {
        const snap = await getDoc(logRef);
        if (!snap.exists()) return null;
        const raw = snap.data();
        return {
          checkedProtection: sanitizeProtection(raw.checkedProtection),
          selectedSymptoms: sanitizeSymptoms(raw.selectedSymptoms),
          outdoorMins: sanitizeOutdoorMins(raw.outdoorMins),
        };
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, logPath);
      }
    },
    []
  );

  const saveDailyHealthLog = useCallback(
    async (uid: string, dateKey: string, payload: CloudDailyHealthLog): Promise<void> => {
      if (
        !auth.currentUser ||
        auth.currentUser.uid !== uid ||
        !VALID_ID_REGEX.test(uid) ||
        !VALID_DATE_KEY_REGEX.test(dateKey)
      ) {
        return;
      }
      const logPath = `users/${uid}/dailyLogs/${dateKey}`;
      const logRef = doc(db, 'users', uid, 'dailyLogs', dateKey);

      const cleanPayload = {
        checkedProtection: sanitizeProtection(payload.checkedProtection),
        selectedSymptoms: sanitizeSymptoms(payload.selectedSymptoms),
        outdoorMins: sanitizeOutdoorMins(payload.outdoorMins),
      };

      let existsAlready = false;
      try {
        const existingSnap = await getDoc(logRef);
        existsAlready = existingSnap.exists();
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, logPath);
      }

      if (existsAlready) {
        try {
          await updateDoc(logRef, {
            ...cleanPayload,
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, logPath);
        }
      } else {
        try {
          await setDoc(logRef, {
            uid,
            dateKey,
            ...cleanPayload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, logPath);
        }
      }
    },
    []
  );

  const loadRecentReadings24h = useCallback(async (): Promise<AirReadingPoint[]> => {
    const sinceTs = Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000);
    const readingsQuery = query(
      collection(db, 'readings'),
      where('at', '>=', sinceTs),
      orderBy('at', 'asc'),
      limit(48)
    );

    try {
      const snap = await getDocs(readingsQuery);
      const timeFormatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ulaanbaatar',
        hour: '2-digit',
        minute: '2-digit',
      });

      const points: AirReadingPoint[] = [];
      snap.forEach((docSnap) => {
        const raw = docSnap.data();
        const avgAqi = typeof raw.avgAqi === 'number' && Number.isFinite(raw.avgAqi)
          ? Math.max(0, Math.min(1000, Math.round(raw.avgAqi)))
          : null;
        if (avgAqi === null) return;

        const ts = raw.at;
        const atMs =
          ts && typeof ts.toMillis === 'function'
            ? ts.toMillis()
            : ts && typeof ts.seconds === 'number'
            ? ts.seconds * 1000
            : Date.now();

        points.push({
          id: docSnap.id,
          avgAqi,
          level: typeof raw.level === 'string' ? raw.level : '',
          stationCount: typeof raw.stationCount === 'number' ? raw.stationCount : 0,
          atMs,
          timeLabel: timeFormatter.format(new Date(atMs)),
        });
      });

      return points;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, 'readings');
    }
  }, []);

  return (
    <FirebaseContext.Provider
      value={{
        user,
        authReady,
        profileReadyUid,
        isSigningIn,
        authError,
        clearAuthError: () => setAuthError(null),
        signInWithGoogle,
        signOutUser,
        loadOrInitUserProfile,
        updateUserProfileFields,
        loadDailyHealthLog,
        saveDailyHealthLog,
        loadRecentReadings24h,
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
}

export function useFirebase(): FirebaseContextValue {
  const ctx = useContext(FirebaseContext);
  if (!ctx) {
    throw new Error('useFirebase must be used within a FirebaseProvider');
  }
  return ctx;
}
