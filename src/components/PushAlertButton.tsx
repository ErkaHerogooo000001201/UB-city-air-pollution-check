import { useEffect, useState } from 'react';
import { BellOff, BellRing, Check, Loader2, MapPin } from 'lucide-react';
import { deleteDoc, doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { haversineKm, type AirApiStationSummary } from '../data/airQuality';

interface PushAlertButtonProps {
  waqiStations: AirApiStationSummary[];
  activeInsightUid: string | null;
}

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as { standalone?: boolean }).standalone === true
  );
}

function isIosDevice(): boolean {
  if (typeof window === 'undefined') return false;
  return /iphone|ipad|ipod/i.test(window.navigator.userAgent);
}

function isPushSupported(): boolean {
  if (typeof window === 'undefined') return false;
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

async function sha256Hex(text: string): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  const digest = await window.crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function getNearestStationUid(
  waqiStations: AirApiStationSummary[],
  fallbackUid: string | null
): Promise<{ uid: string | null; name: string | null; fromGps: boolean }> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    const fb = fallbackUid
      ? waqiStations.find((s) => String(s.uid) === fallbackUid)
      : undefined;
    return { uid: fb ? String(fb.uid) : fallbackUid, name: fb?.name ?? null, fromGps: false };
  }

  let coords: { lat: number; lon: number } | null = null;
  try {
    const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: false,
        timeout: 8000,
        maximumAge: 60000,
      });
    });
    coords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
  } catch {
    coords = null;
  }

  let candidates = waqiStations;
  if (coords && candidates.length === 0) {
    try {
      const res = await fetch('/api/air');
      if (res.ok) {
        const json = (await res.json()) as { stations?: AirApiStationSummary[] };
        if (Array.isArray(json.stations)) {
          candidates = json.stations;
        }
      }
    } catch {
      candidates = [];
    }
  }

  if (coords && candidates.length > 0) {
    let best: AirApiStationSummary | null = null;
    let bestDist = Infinity;
    for (const st of candidates) {
      if (!Number.isFinite(st.lat) || !Number.isFinite(st.lon) || !Number.isFinite(st.uid)) {
        continue;
      }
      const d = haversineKm(coords.lat, coords.lon, st.lat, st.lon);
      if (d < bestDist) {
        bestDist = d;
        best = st;
      }
    }
    if (best) {
      return { uid: String(best.uid), name: best.name, fromGps: true };
    }
  }

  const fb = fallbackUid
    ? candidates.find((s) => String(s.uid) === fallbackUid)
    : undefined;
  return { uid: fb ? String(fb.uid) : fallbackUid, name: fb?.name ?? null, fromGps: false };
}

export function PushAlertButton({ waqiStations, activeInsightUid }: PushAlertButtonProps) {
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'info' | 'success' | 'error'>('info');
  const [stationLabel, setStationLabel] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function syncSubscriptionState() {
      if (!isPushSupported()) return;
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (!reg) return;
        const sub = await reg.pushManager.getSubscription();
        if (!cancelled) {
          setIsSubscribed(Boolean(sub));
        }
        if (sub && !cancelled) {
          const id = await sha256Hex(sub.endpoint);
          const snap = await getDoc(doc(db, 'pushSubs', id));
          if (snap.exists() && !cancelled) {
            const stUid = snap.data().station;
            if (typeof stUid === 'string' && stUid) {
              const matched = waqiStations.find((s) => String(s.uid) === stUid);
              setStationLabel(matched ? matched.name : `Станц #${stUid}`);
            }
          }
        }
      } catch {
        // Keep default UI state if SW isn't registered in preview mode
      }
    }
    void syncSubscriptionState();
    return () => {
      cancelled = true;
    };
  }, [waqiStations]);

  const handleTogglePush = async () => {
    setStatusMessage(null);
    setStatusTone('info');

    // 1. iPhone must be installed to Home Screen (standalone) for Web Push
    if (isIosDevice() && !isStandaloneMode()) {
      setStatusMessage('Эхлээд апп-аа нүүрэндээ нэм');
      setStatusTone('error');
      return;
    }

    // 2. Device/browser support check
    if (!isPushSupported()) {
      setStatusMessage('Энэ төхөөрөмж мэдэгдэл дэмжихгүй');
      setStatusTone('error');
      return;
    }

    setIsBusy(true);
    try {
      const reg =
        (await navigator.serviceWorker.getRegistration()) ||
        (import.meta.env.PROD
          ? await navigator.serviceWorker.register('/sw.js')
          : null);

      if (!reg) {
        setStatusMessage('Push мэдэгдэл зөвхөн production (Vercel) хувилбар дээр ажиллана.');
        setStatusTone('info');
        return;
      }

      const existingSub = await reg.pushManager.getSubscription();

      // Unsubscribe flow
      if (existingSub && isSubscribed) {
        const subId = await sha256Hex(existingSub.endpoint);
        await existingSub.unsubscribe();
        try {
          await deleteDoc(doc(db, 'pushSubs', subId));
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, `pushSubs/${subId}`);
        }
        setIsSubscribed(false);
        setStationLabel(null);
        setStatusMessage('Мэдэгдэл унтраалаа.');
        setStatusTone('info');
        return;
      }

      // Subscribe flow — request permission directly inside click handler
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setStatusMessage('Мэдэгдлийн зөвшөөрөл өгөөгүй байна.');
        setStatusTone('error');
        return;
      }

      const vapidPublicKey = String(import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
      if (!vapidPublicKey) {
        setStatusMessage('VAPID public key тохируулаагүй байна (VITE_VAPID_PUBLIC_KEY).');
        setStatusTone('error');
        return;
      }

      const readyReg = await navigator.serviceWorker.ready;
      const activeSub =
        existingSub ||
        (await readyReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        }));

      const subJson = activeSub.toJSON();
      const endpoint = subJson.endpoint || activeSub.endpoint;
      const p256dh = subJson.keys?.p256dh;
      const auth = subJson.keys?.auth;

      if (!endpoint || !p256dh || !auth) {
        setStatusMessage('Мэдэгдлийн түлхүүр үүсгэж чадсангүй.');
        setStatusTone('error');
        return;
      }

      // Locate nearest station via GPS (coordinates stay in memory and are NEVER saved)
      const nearest = await getNearestStationUid(waqiStations, activeInsightUid);
      const validStation =
        nearest.uid && /^[a-zA-Z0-9_-]{1,64}$/.test(nearest.uid) ? nearest.uid : null;

      const subId = await sha256Hex(endpoint);
      const subRef = doc(db, 'pushSubs', subId);

      // Remove existing record first so re-subscribing stays a strict Firestore create
      try {
        const existingSnap = await getDoc(subRef);
        if (existingSnap.exists()) {
          await deleteDoc(subRef);
        }
      } catch {
        // Proceed to create
      }

      const payload: {
        endpoint: string;
        keys: { p256dh: string; auth: string };
        createdAt: ReturnType<typeof serverTimestamp>;
        station?: string;
      } = {
        endpoint,
        keys: {
          p256dh,
          auth,
        },
        createdAt: serverTimestamp(),
      };
      if (validStation) {
        payload.station = validStation;
      }

      try {
        await setDoc(subRef, payload);
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `pushSubs/${subId}`);
      }

      setIsSubscribed(true);
      setStationLabel(nearest.name ?? (validStation ? `Станц #${validStation}` : null));
      setStatusTone('success');
      if (nearest.fromGps && nearest.name) {
        setStatusMessage(`GPS-ээр хамгийн ойр станц: ${nearest.name}`);
      } else if (nearest.name) {
        setStatusMessage(`Сонгосон станцаар бүртгэлээ: ${nearest.name}`);
      } else {
        setStatusMessage('Агаарын чанарын мэдэгдэл идэвхтэй боллоо.');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Мэдэгдэл идэвхжүүлэхэд алдаа гарлаа.';
      setStatusMessage(msg);
      setStatusTone('error');
    } finally {
      setIsBusy(false);
    }
  };

  const toneClass =
    statusTone === 'error'
      ? 'text-hot-coral-text'
      : statusTone === 'success'
        ? 'text-vivid-lime-text'
        : 'text-on-surface-variant';

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        disabled={isBusy}
        onClick={() => void handleTogglePush()}
        className={`w-full py-2.5 px-3.5 rounded-xl text-xs font-bold flex items-center justify-center gap-2 active:scale-[0.98] transition-all cursor-pointer disabled:opacity-60 border ${
          isSubscribed
            ? 'bg-vivid-lime/15 border-vivid-lime/55 text-vivid-lime-text hover:bg-vivid-lime/25'
            : 'bg-electric-cyan text-[#0f172a] border-electric-cyan hover:opacity-90'
        }`}
      >
        {isBusy ? (
          <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
        ) : isSubscribed ? (
          <Check className="w-4 h-4 shrink-0" aria-hidden="true" />
        ) : (
          <BellRing className="w-4 h-4 shrink-0" aria-hidden="true" />
        )}
        <span>{isSubscribed ? 'Мэдэгдэл асаалттай ✓' : 'Мэдэгдэл авах'}</span>
        {isSubscribed && !isBusy && (
          <BellOff className="w-3.5 h-3.5 opacity-70 ml-0.5 shrink-0" aria-hidden="true" />
        )}
      </button>

      {stationLabel && isSubscribed && (
        <p className="text-[11px] text-on-surface-variant flex items-center gap-1 px-0.5">
          <MapPin className="w-3 h-3 text-electric-cyan-text shrink-0" aria-hidden="true" />
          <span className="truncate">Станц: {stationLabel}</span>
        </p>
      )}

      {statusMessage && (
        <p role="status" className={`text-[11px] leading-snug px-0.5 ${toneClass}`}>
          {statusMessage}
        </p>
      )}
    </div>
  );
}
