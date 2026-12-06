import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  CloudSun,
  HeartPulse,
  LogIn,
  Map,
  MapPin,
  MessageCircle,
  Palette,
  Search,
  ShieldCheck,
  UserCheck,
  Wind,
} from 'lucide-react';
import { AdviceView } from './components/AdviceView';
import { AiChatView } from './components/AiChatView';
import { MapView } from './components/MapView';
import {
  AlertPrefs,
  ColorThemeModal,
  MedicalOnboardingModal,
  NotificationsModal,
  StationModal,
} from './components/Modals';
import { SearchOverlay } from './components/SearchOverlay';
import { TodayView } from './components/TodayView';
import { WeatherView } from './components/WeatherView';
import { type AirReadingPoint, useFirebase } from './contexts/FirebaseContext';
import {
  COLOR_THEMES,
  CityAirSummary,
  ColorThemeId,
  MEDICAL_CONDITIONS,
  MedicalConditionId,
  Station,
  TabId,
  buildDailyStations,
  evaluateForMedicalProfile,
  fetchAndMergeOfficialLiveStations,
  getLocalDateKey,
} from './data/airQuality';

const MEDICAL_STORAGE_KEY = 'ub_air_medical_conditions_v1';
const THEME_STORAGE_KEY = 'ub_air_color_theme_v1';
const LAST_DATE_STORAGE_KEY = 'ub_air_last_date_v1';
const SAVED_STATIONS_STORAGE_KEY = 'ub_air_saved_stations_v1';
const ALERT_PREFS_STORAGE_KEY = 'ub_air_alert_prefs_v1';

const DEFAULT_SAVED_STATIONS = ['sukhbaatar_duureg', 'zaisan_hill', 'bayanzurkh_duureg'];

const NAV_ITEMS: Array<{ id: TabId; label: string; mobileLabel: string }> = [
  { id: 'today', label: 'Өнөөдөр', mobileLabel: 'Өнөөдөр' },
  { id: 'map', label: 'Газрын зураг', mobileLabel: 'Газрын зураг' },
  { id: 'weather', label: 'Цаг агаар', mobileLabel: 'Урьдчилсан' },
  { id: 'advice', label: 'Зөвлөгөө', mobileLabel: 'Зөвлөгөө' },
  { id: 'ai', label: 'AI Туслах', mobileLabel: 'AI Туслах' },
];

function NavIcon({ id, active }: { id: TabId; active: boolean }) {
  const strokeWidth = active ? 2.25 : 1.75;
  switch (id) {
    case 'today':
      return <Wind className="w-5 h-5" strokeWidth={strokeWidth} aria-hidden="true" />;
    case 'map':
      return <Map className="w-5 h-5" strokeWidth={strokeWidth} aria-hidden="true" />;
    case 'weather':
      return <CloudSun className="w-5 h-5" strokeWidth={strokeWidth} aria-hidden="true" />;
    case 'advice':
      return <ShieldCheck className="w-5 h-5" strokeWidth={strokeWidth} aria-hidden="true" />;
    case 'ai':
      return <MessageCircle className="w-5 h-5" strokeWidth={strokeWidth} aria-hidden="true" />;
  }
}

export default function App() {
  const {
    user,
    authReady,
    isSigningIn,
    signInWithGoogle,
    loadOrInitUserProfile,
    updateUserProfileFields,
    loadRecentReadings24h,
  } = useFirebase();

  const [activeTab, setActiveTab] = useState<TabId>('today');

  // Daily auto-reset key (YYYY-MM-DD) & manual refresh counter
  const [dateKey, setDateKey] = useState<string>(() => getLocalDateKey());
  const [refreshNonce, setRefreshNonce] = useState<number>(0);

  const fallbackStations = useMemo(
    () => buildDailyStations(dateKey, refreshNonce),
    [dateKey, refreshNonce]
  );

  const [liveStations, setLiveStations] = useState<Station[] | null>(null);
  const [citySummary, setCitySummary] = useState<CityAirSummary | null>(null);
  const [readings24h, setReadings24h] = useState<AirReadingPoint[]>([]);
  const stations = liveStations ?? fallbackStations;

  // Hydrate /api/air (Firestore cache + WAQI) + Open-Meteo Weather & 24h Firestore readings history
  useEffect(() => {
    let cancelled = false;
    fetchAndMergeOfficialLiveStations(fallbackStations, refreshNonce > 0)
      .then((res) => {
        if (cancelled) return;
        if (res.sourceLabel) {
          setLiveStations(res.stations);
        }
        if (res.citySummary) {
          setCitySummary(res.citySummary);
        }
      })
      .finally(() => {
        if (cancelled) return;
        loadRecentReadings24h()
          .then((pts) => {
            if (!cancelled) {
              setReadings24h(pts);
            }
          })
          .catch((err) => {
            console.warn('Could not load 24h readings history:', err);
          });
      });
    return () => {
      cancelled = true;
    };
  }, [fallbackStations, refreshNonce, loadRecentReadings24h]);

  const [selectedStationId, setSelectedStationId] = useState<string>('sukhbaatar_square');
  const [predictedStation, setPredictedStation] = useState<Station | null>(null);

  const selectedStation = useMemo(() => {
    if (predictedStation) return predictedStation;
    return stations.find((s) => s.id === selectedStationId) ?? stations[0];
  }, [stations, selectedStationId, predictedStation]);

  const [isStationModalOpen, setIsStationModalOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [isColorModalOpen, setIsColorModalOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState('');

  const [savedStationIds, setSavedStationIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(SAVED_STATIONS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.filter((id): id is string => typeof id === 'string');
        }
      }
    } catch {
      // ignore
    }
    return DEFAULT_SAVED_STATIONS;
  });

  const [alertPrefs, setAlertPrefs] = useState<AlertPrefs>(() => {
    try {
      const saved = localStorage.getItem(ALERT_PREFS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') {
          return {
            aqi150: parsed.aqi150 !== false,
            morning08: parsed.morning08 !== false,
            windDrop: Boolean(parsed.windDrop),
          };
        }
      }
    } catch {
      // ignore
    }
    return { aqi150: true, morning08: true, windDrop: false };
  });

  const [colorTheme, setColorTheme] = useState<ColorThemeId>(() => {
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (saved === 'dark') {
        return 'dark';
      }
      if (saved && COLOR_THEMES.some((t) => t.id === saved)) {
        return saved as ColorThemeId;
      }
    } catch {
      // ignore storage access errors
    }
    return 'original';
  });

  const [medicalConditions, setMedicalConditions] = useState<MedicalConditionId[]>(() => {
    try {
      const saved = localStorage.getItem(MEDICAL_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const validIds = new Set(MEDICAL_CONDITIONS.map((m) => m.id));
          const cleaned = parsed.filter(
            (id): id is MedicalConditionId =>
              typeof id === 'string' && validIds.has(id as MedicalConditionId)
          );
          if (cleaned.length > 0) {
            return cleaned;
          }
        }
      }
    } catch {
      // ignore storage access errors
    }
    return ['none'];
  });

  const [hasCompletedMedicalSetup, setHasCompletedMedicalSetup] = useState<boolean>(() => {
    try {
      return Boolean(localStorage.getItem(MEDICAL_STORAGE_KEY));
    } catch {
      return true;
    }
  });

  const [isMedicalModalOpen, setIsMedicalModalOpen] = useState<boolean>(() => {
    try {
      return !localStorage.getItem(MEDICAL_STORAGE_KEY);
    } catch {
      return false;
    }
  });

  // Hydrate cloud preferences once per authenticated user session
  const hydratedUidRef = useRef<string | null>(null);
  const localProfileRef = useRef({
    medicalConditions,
    savedStationIds,
    colorTheme,
    alertPrefs,
    selectedStationId,
  });
  localProfileRef.current = {
    medicalConditions,
    savedStationIds,
    colorTheme,
    alertPrefs,
    selectedStationId,
  };

  useEffect(() => {
    if (!authReady) return;
    if (!user) {
      hydratedUidRef.current = null;
      return;
    }
    if (hydratedUidRef.current === user.uid) return;
    hydratedUidRef.current = user.uid;

    let cancelled = false;
    loadOrInitUserProfile(user, localProfileRef.current)
      .then((cloudProfile) => {
        if (cancelled) return;
        setMedicalConditions(cloudProfile.medicalConditions);
        setSavedStationIds(cloudProfile.savedStationIds);
        setColorTheme(cloudProfile.colorTheme);
        setAlertPrefs(cloudProfile.alertPrefs);
        setSelectedStationId(cloudProfile.selectedStationId);
        setHasCompletedMedicalSetup(true);
        try {
          localStorage.setItem(
            MEDICAL_STORAGE_KEY,
            JSON.stringify(cloudProfile.medicalConditions)
          );
          localStorage.setItem(
            SAVED_STATIONS_STORAGE_KEY,
            JSON.stringify(cloudProfile.savedStationIds)
          );
          localStorage.setItem(THEME_STORAGE_KEY, cloudProfile.colorTheme);
          localStorage.setItem(ALERT_PREFS_STORAGE_KEY, JSON.stringify(cloudProfile.alertPrefs));
        } catch {
          // ignore
        }
      })
      .catch((err) => {
        console.error('Failed to sync Firebase profile:', err);
      });

    return () => {
      cancelled = true;
    };
  }, [authReady, user, loadOrInitUserProfile]);

  const handleSelectStation = (station: Station) => {
    if (station.isPredicted) {
      setPredictedStation(station);
    } else {
      setPredictedStation(null);
      setSelectedStationId(station.id);
      if (user && station.id !== selectedStationId) {
        void updateUserProfileFields(user.uid, { selectedStationId: station.id });
      }
    }
  };

  const toggleSavedStation = (stationId: string) => {
    const next = savedStationIds.includes(stationId)
      ? savedStationIds.filter((id) => id !== stationId)
      : [...savedStationIds, stationId].slice(0, 25);
    setSavedStationIds(next);
    try {
      localStorage.setItem(SAVED_STATIONS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    if (user) {
      void updateUserProfileFields(user.uid, { savedStationIds: next });
    }
  };

  const toggleAlertPref = (key: keyof AlertPrefs) => {
    const next = { ...alertPrefs, [key]: !alertPrefs[key] };
    setAlertPrefs(next);
    try {
      localStorage.setItem(ALERT_PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    if (user) {
      void updateUserProfileFields(user.uid, { alertPrefs: next });
    }
  };

  const handleSelectTheme = (nextTheme: ColorThemeId) => {
    setColorTheme(nextTheme);
    if (user && nextTheme !== colorTheme) {
      void updateUserProfileFields(user.uid, { colorTheme: nextTheme });
    }
  };

  const openSearchOverlay = (initialQuery = '') => {
    setSearchInitialQuery(initialQuery);
    setIsSearchOpen(true);
  };

  // Daily midnight/calendar check: automatically resets pollution data every new calendar day
  useEffect(() => {
    const syncDate = () => {
      const todayKey = getLocalDateKey();
      try {
        const storedDate = localStorage.getItem(LAST_DATE_STORAGE_KEY);
        if (storedDate !== todayKey) {
          localStorage.setItem(LAST_DATE_STORAGE_KEY, todayKey);
          setPredictedStation(null);
        }
      } catch {
        // ignore storage access errors
      }
      setDateKey((prev) => (prev !== todayKey ? todayKey : prev));
    };

    syncDate();
    const intervalId = window.setInterval(syncDate, 60_000);
    window.addEventListener('focus', syncDate);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', syncDate);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-color-theme', colorTheme);
    if (colorTheme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, colorTheme);
    } catch {
      // ignore storage access errors
    }
  }, [colorTheme]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsSearchOpen(false);
        setIsStationModalOpen(false);
        setIsNotificationsOpen(false);
        setIsColorModalOpen(false);
        if (hasCompletedMedicalSetup) {
          setIsMedicalModalOpen(false);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasCompletedMedicalSetup]);

  const handleSaveMedicalConditions = (conditions: MedicalConditionId[]) => {
    setMedicalConditions(conditions);
    setHasCompletedMedicalSetup(true);
    setIsMedicalModalOpen(false);
    try {
      localStorage.setItem(MEDICAL_STORAGE_KEY, JSON.stringify(conditions));
    } catch {
      // ignore storage access errors
    }
    if (user) {
      void updateUserProfileFields(user.uid, { medicalConditions: conditions });
    }
  };

  const handleRefreshDaily = () => {
    setDateKey(getLocalDateKey());
    setRefreshNonce((n) => n + 1);
  };

  const hasDangerAlerts = useMemo(() => {
    const sample = evaluateForMedicalProfile(stations[0], medicalConditions);
    return stations.some((s) => s.aqi > sample.dangerLimit);
  }, [stations, medicalConditions]);

  return (
    <div className="min-h-dvh flex flex-col bg-surface neon-canvas-bg transition-colors duration-300">
      {/* TopAppBar */}
      <header className="sticky top-0 z-40 w-full bg-surface-container-low/90 backdrop-blur-md border-b border-outline-variant/45">
        <div className="max-w-[1280px] mx-auto flex justify-between items-center w-full px-4 md:px-5 py-2.5 gap-3 md:gap-6">
          {/* Left: Location & Saved Stations button + City wordmark */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              aria-label="Байршил ба тохиргоо"
              onClick={() => setIsStationModalOpen(true)}
              className="flex items-center justify-center w-9 h-9 rounded-lg bg-electric-cyan/15 border border-electric-cyan/35 text-electric-cyan-text hover:bg-electric-cyan/25 active:scale-95 transition-all duration-150 cursor-pointer"
            >
              <MapPin className="w-4 h-4" aria-hidden="true" />
            </button>
            <span className="hidden md:inline text-lg font-bold tracking-tight text-on-surface whitespace-nowrap">
              Улаанбаатар
            </span>
          </div>

          {/* Mobile Centered Wordmark */}
          <span className="md:hidden text-base font-bold tracking-tight text-on-surface whitespace-nowrap">
            Улаанбаатар
          </span>

          {/* Desktop Navigation Cluster (5 single-line tabs) */}
          <nav aria-label="Үндсэн цэс" className="hidden md:flex items-center gap-1.5 lg:gap-2.5">
            {NAV_ITEMS.map((item) => {
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`text-sm font-medium px-3 py-1.5 rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer border ${
                    isActive
                      ? 'bg-electric-cyan/15 text-electric-cyan-text border-electric-cyan/45 neon-glow-cyan font-semibold'
                      : 'border-transparent text-on-surface-variant hover:bg-surface-container hover:text-on-surface'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Right Action Controls */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label="Бүх дүүрэг ба газар хайх"
              title="Бүтэн дэлгэцийн хайлт"
              onClick={() => openSearchOverlay()}
              className="flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:bg-surface-container hover:text-electric-cyan-text active:scale-95 transition-all duration-150 cursor-pointer"
            >
              <Search className="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Эрүүл мэндийн мэдээлэл"
              title="Эрүүл мэндийн мэдээлэл"
              onClick={() => setIsMedicalModalOpen(true)}
              className="flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:bg-surface-container hover:text-neon-magenta-text active:scale-95 transition-all duration-150 cursor-pointer"
            >
              <HeartPulse className="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Өнгөний сонголт"
              title="Өнгөний сонголт"
              onClick={() => setIsColorModalOpen(true)}
              className="flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:bg-surface-container hover:text-electric-cyan-text active:scale-95 transition-all duration-150 cursor-pointer"
            >
              <Palette className="w-5 h-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label="Сэрэмжлүүлэг ба Мэдээ"
              title="Сэрэмжлүүлэг ба Мэдээ"
              onClick={() => setIsNotificationsOpen(true)}
              className="relative flex items-center justify-center w-9 h-9 rounded-lg text-on-surface-variant hover:bg-surface-container hover:text-neon-magenta-text active:scale-95 transition-all duration-150 cursor-pointer"
            >
              <Bell className="w-5 h-5" aria-hidden="true" />
              {hasDangerAlerts && alertPrefs.aqi150 && (
                <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-neon-magenta shadow-[0_0_8px_#ff007f]" />
              )}
            </button>

            {user ? (
              <button
                type="button"
                aria-label="Хэрэглэгчийн бүртгэл ба үүлэн синк"
                title={`${user.displayName ?? user.email ?? 'Хэрэглэгч'} · Үүлэн синк идэвхтэй`}
                onClick={() => setIsStationModalOpen(true)}
                className="relative flex items-center gap-1.5 h-9 px-2.5 rounded-lg bg-vivid-lime/15 border border-vivid-lime/45 text-vivid-lime-text text-xs font-bold hover:bg-vivid-lime/25 active:scale-95 transition-all cursor-pointer ml-0.5"
              >
                <UserCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="hidden lg:inline max-w-[90px] truncate">
                  {user.displayName?.split(' ')[0] ?? 'Синк'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isSigningIn}
                aria-label="Google-ээр нэвтрэх"
                title="Google-ээр нэвтэрч үүлэнд хадгалах"
                onClick={() => void signInWithGoogle()}
                className="flex items-center gap-1.5 h-9 px-2.5 rounded-lg bg-electric-cyan/15 border border-electric-cyan/45 text-electric-cyan-text text-xs font-bold hover:bg-electric-cyan/25 active:scale-95 transition-all cursor-pointer disabled:opacity-50 ml-0.5 whitespace-nowrap"
              >
                <LogIn className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">
                  {isSigningIn ? 'Нэвтэрч...' : 'Нэвтрэх'}
                </span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Active View Content */}
      <main className="flex-1 flex flex-col">
        {activeTab === 'today' && (
          <TodayView
            stations={stations}
            selectedStation={selectedStation}
            medicalConditions={medicalConditions}
            dateKey={dateKey}
            readings24h={readings24h}
            citySummary={citySummary}
            onRefreshDaily={handleRefreshDaily}
            onSelectStation={handleSelectStation}
            onNavigateTab={setActiveTab}
            onOpenMedicalModal={() => setIsMedicalModalOpen(true)}
            onOpenSearch={openSearchOverlay}
          />
        )}
        {activeTab === 'map' && (
          <MapView
            stations={stations}
            selectedStation={selectedStation}
            medicalConditions={medicalConditions}
            onSelectStation={handleSelectStation}
            onNavigateTab={setActiveTab}
            onOpenSearch={openSearchOverlay}
          />
        )}
        {activeTab === 'weather' && (
          <WeatherView stations={stations} selectedStation={selectedStation} />
        )}
        {activeTab === 'advice' && (
          <AdviceView
            selectedStation={selectedStation}
            medicalConditions={medicalConditions}
            onOpenMedicalModal={() => setIsMedicalModalOpen(true)}
          />
        )}
        {activeTab === 'ai' && (
          <AiChatView
            stations={stations}
            selectedStation={selectedStation}
            medicalConditions={medicalConditions}
          />
        )}
      </main>

      {/* Mobile BottomNavBar */}
      <nav
        aria-label="Гар утасны цэс"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-surface-container-low/95 backdrop-blur-md border-t border-outline-variant/45 grid grid-cols-5 items-center px-1 py-1.5"
      >
        {NAV_ITEMS.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex flex-col items-center justify-center min-h-[44px] px-1 py-1.5 rounded-xl border active:scale-95 transition-all duration-150 cursor-pointer ${
                isActive
                  ? 'bg-electric-cyan/15 text-electric-cyan-text border-electric-cyan/40'
                  : 'border-transparent text-on-surface-variant hover:bg-surface-container'
              }`}
            >
              <NavIcon id={item.id} active={isActive} />
              <span className="text-[10px] font-medium mt-0.5 whitespace-nowrap truncate max-w-full">
                {item.mobileLabel}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Full-Screen Search Overlay */}
      <SearchOverlay
        isOpen={isSearchOpen}
        stations={stations}
        selectedStation={selectedStation}
        medicalConditions={medicalConditions}
        initialQuery={searchInitialQuery}
        onSelectStation={handleSelectStation}
        onClose={() => setIsSearchOpen(false)}
      />

      {/* Interactive Modals */}
      <StationModal
        isOpen={isStationModalOpen}
        stations={stations}
        selectedStation={selectedStation}
        medicalConditions={medicalConditions}
        savedStationIds={savedStationIds}
        colorTheme={colorTheme}
        onToggleSaveStation={toggleSavedStation}
        onSelectTheme={handleSelectTheme}
        onSelectStation={handleSelectStation}
        onClose={() => setIsStationModalOpen(false)}
      />

      <NotificationsModal
        isOpen={isNotificationsOpen}
        stations={stations}
        alertPrefs={alertPrefs}
        medicalConditions={medicalConditions}
        onToggleAlertPref={toggleAlertPref}
        onSelectStation={handleSelectStation}
        onClose={() => setIsNotificationsOpen(false)}
      />

      <MedicalOnboardingModal
        isOpen={isMedicalModalOpen}
        initialConditions={medicalConditions}
        isFirstTime={!hasCompletedMedicalSetup}
        onSave={handleSaveMedicalConditions}
        onClose={() => setIsMedicalModalOpen(false)}
      />

      <ColorThemeModal
        isOpen={isColorModalOpen}
        activeTheme={colorTheme}
        onSelectTheme={handleSelectTheme}
        onClose={() => setIsColorModalOpen(false)}
      />
    </div>
  );
}
