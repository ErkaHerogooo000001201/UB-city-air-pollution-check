import {
  addDoc,
  collection,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import { db } from './_firebase.js';

const CACHE_TTL_MS = 10 * 60 * 1000;
const RULES_WRITE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const UB_BOUNDS = '47.80,106.70,48.00,107.10';

/**
 * @param {number} aqi
 * @returns {string}
 */
export function getAqiLevel(aqi) {
  if (aqi <= 50) return 'Сайн';
  if (aqi <= 100) return 'Дунд зэрэг';
  if (aqi <= 150) return 'Эмзэг бүлэгт сөрөг';
  if (aqi <= 200) return 'Эрүүл мэндэд сөрөг';
  if (aqi <= 300) return 'Маш сөрөг';
  return 'Аюултай';
}

/**
 * @param {unknown} ts
 * @returns {number}
 */
function toMillis(ts) {
  if (!ts || typeof ts !== 'object') {
    if (typeof ts === 'string') {
      const parsed = Date.parse(ts);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }
  const obj = /** @type {{ toMillis?: () => number; seconds?: number }} */ (ts);
  if (typeof obj.toMillis === 'function') return obj.toMillis();
  if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  return 0;
}

/**
 * @param {Array<{ uid: number; name: string; aqi: number; level: string; lat: number; lon: number; updatedAt: string }>} stations
 */
function summarizeStations(stations) {
  const sortedAsc = [...stations].sort((a, b) => a.aqi - b.aqi);
  const sortedDesc = [...stations].sort((a, b) => b.aqi - a.aqi);
  return {
    cleanest3: sortedAsc.slice(0, 3),
    dirtiest3: sortedDesc.slice(0, 3),
  };
}

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
export default async function handler(req, res) {
  if (req.method && req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    const cacheRef = doc(db, 'cache', 'latest');
    let cachedSnap = null;
    let cachedUpdatedAtMs = 0;

    try {
      cachedSnap = await getDoc(cacheRef);
      if (cachedSnap.exists()) {
        const cachedData = cachedSnap.data();
        cachedUpdatedAtMs = toMillis(cachedData.updatedAt);

        if (cachedUpdatedAtMs > 0 && Date.now() - cachedUpdatedAtMs < CACHE_TTL_MS) {
          const cachedStations = Array.isArray(cachedData.stations) ? cachedData.stations : [];
          const { cleanest3, dirtiest3 } = summarizeStations(cachedStations);
          res.status(200).json({
            stations: cachedStations,
            avgAqi: Number(cachedData.avgAqi ?? 0),
            level: String(cachedData.level ?? getAqiLevel(Number(cachedData.avgAqi ?? 0))),
            cleanest3,
            dirtiest3,
            stationCount: cachedStations.length,
            updatedAt: new Date(cachedUpdatedAtMs).toISOString(),
            cached: true,
          });
          return;
        }
      }
    } catch (cacheReadErr) {
      console.warn('Firestore cache/latest read warning:', cacheReadErr);
    }

    const token = process.env.WAQI_TOKEN;
    if (!token) {
      if (cachedSnap && cachedSnap.exists()) {
        const cachedData = cachedSnap.data();
        const cachedStations = Array.isArray(cachedData.stations) ? cachedData.stations : [];
        const { cleanest3, dirtiest3 } = summarizeStations(cachedStations);
        res.status(200).json({
          stations: cachedStations,
          avgAqi: Number(cachedData.avgAqi ?? 0),
          level: String(cachedData.level ?? getAqiLevel(Number(cachedData.avgAqi ?? 0))),
          cleanest3,
          dirtiest3,
          stationCount: cachedStations.length,
          updatedAt: cachedUpdatedAtMs
            ? new Date(cachedUpdatedAtMs).toISOString()
            : new Date().toISOString(),
          cached: true,
        });
        return;
      }

      res.status(503).json({
        code: 'WAQI_TOKEN_MISSING',
        error: 'WAQI_TOKEN тохируулаагүй байна.',
      });
      return;
    }

    const waqiUrl = `https://api.waqi.info/map/bounds/?latlng=${UB_BOUNDS}&token=${encodeURIComponent(
      token
    )}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let waqiJson;
    try {
      const waqiRes = await fetch(waqiUrl, { signal: controller.signal });
      if (!waqiRes.ok) {
        throw new Error(`WAQI HTTP ${waqiRes.status}`);
      }
      waqiJson = await waqiRes.json();
    } finally {
      clearTimeout(timer);
    }

    if (!waqiJson || waqiJson.status !== 'ok' || !Array.isArray(waqiJson.data)) {
      throw new Error('WAQI API буруу өгөгдөл буцаалаа.');
    }

    /** @type {Array<{ uid: number; name: string; aqi: number; level: string; lat: number; lon: number; updatedAt: string }>} */
    const stations = waqiJson.data
      .filter((/** @type {any} */ item) => item && item.aqi !== '-' && item.aqi !== '' && item.aqi != null)
      .map((/** @type {any} */ item) => {
        const aqiNum = Number(item.aqi);
        const lat = Number(item.lat);
        const lon = Number(item.lon);
        const uidNum = Number(item.uid);
        if (!Number.isFinite(aqiNum) || aqiNum < 0 || aqiNum > 1000) return null;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        if (!Number.isFinite(uidNum) || uidNum <= 0) return null;
        const roundedAqi = Math.round(aqiNum);
        return {
          uid: Math.round(uidNum),
          name: String(item.station?.name || 'Улаанбаатар станц').slice(0, 120),
          aqi: roundedAqi,
          level: getAqiLevel(roundedAqi),
          lat,
          lon,
          updatedAt: String(item.station?.time || ''),
        };
      })
      .filter((/** @type {any} */ item) => item !== null)
      .slice(0, 80);

    if (stations.length === 0) {
      if (cachedSnap && cachedSnap.exists()) {
        const cachedData = cachedSnap.data();
        const cachedStations = Array.isArray(cachedData.stations) ? cachedData.stations : [];
        const { cleanest3, dirtiest3 } = summarizeStations(cachedStations);
        res.status(200).json({
          stations: cachedStations,
          avgAqi: Number(cachedData.avgAqi ?? 0),
          level: String(cachedData.level ?? getAqiLevel(Number(cachedData.avgAqi ?? 0))),
          cleanest3,
          dirtiest3,
          stationCount: cachedStations.length,
          updatedAt: cachedUpdatedAtMs
            ? new Date(cachedUpdatedAtMs).toISOString()
            : new Date().toISOString(),
          cached: true,
        });
        return;
      }

      res.status(502).json({ error: 'WAQI станцын хүчинтэй мэдээлэл олдсонгүй.' });
      return;
    }

    const avgAqi = Math.max(
      0,
      Math.min(1000, Math.round(stations.reduce((/** @type {number} */ sum, s) => sum + s.aqi, 0) / stations.length))
    );
    const level = getAqiLevel(avgAqi);
    const { cleanest3, dirtiest3 } = summarizeStations(stations);

    const canWriteCache =
      !cachedUpdatedAtMs || Date.now() - cachedUpdatedAtMs > RULES_WRITE_MIN_INTERVAL_MS;

    if (canWriteCache) {
      try {
        await setDoc(cacheRef, {
          stations,
          avgAqi,
          level,
          updatedAt: serverTimestamp(),
        });
      } catch (cacheWriteErr) {
        console.warn('Firestore cache/latest write warning:', cacheWriteErr);
      }

      try {
        await addDoc(collection(db, 'readings'), {
          avgAqi,
          level,
          stationCount: stations.length,
          at: serverTimestamp(),
        });
      } catch (readingWriteErr) {
        console.warn('Firestore readings write warning:', readingWriteErr);
      }
    }

    res.status(200).json({
      stations,
      avgAqi,
      level,
      cleanest3,
      dirtiest3,
      stationCount: stations.length,
      updatedAt: new Date().toISOString(),
      cached: false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Агаарын чанарын мэдээлэл татахад алдаа гарлаа.';
    res.status(500).json({ error: message });
  }
}
