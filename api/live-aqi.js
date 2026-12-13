/**
 * @typedef {{ fetchedAt: number; payload: Record<string, unknown> }} LiveAqiCache
 */

/** @type {LiveAqiCache | null} */
let liveCache = null;
const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function toFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * @template T
 * @param {string} url
 * @param {number} [timeoutMs]
 * @returns {Promise<T | null>}
 */
async function fetchJsonWithTimeout(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return /** @type {T} */ (await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
    const rawForce = Array.isArray(req.query?.force) ? req.query.force[0] : req.query?.force;
    const force = rawForce === '1';

    if (!force && liveCache && Date.now() - liveCache.fetchedAt < LIVE_CACHE_TTL_MS) {
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
      res.status(200).json(liveCache.payload);
      return;
    }

    // Coordinates: UB Center, Bayankhoshuu/SKhD, Bayanzurkh East, Zaisan/Khan-Uul, Nalaikh, Baganuur, Bagakhangai
    const aqUrl =
      'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=47.9188,47.9598,47.9167,47.8842,47.7681,47.7819,47.3490&longitude=106.9176,106.8050,106.9700,106.9154,107.2606,108.3522,107.4840&current=us_aqi,pm2_5,pm10,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,ozone&hourly=us_aqi,pm2_5&timezone=Asia%2FUlaanbaatar&forecast_days=1';
    const weatherUrl =
      'https://api.open-meteo.com/v1/forecast?latitude=47.9188&longitude=106.9176&current=temperature_2m,apparent_temperature,relative_humidity_2m,surface_pressure,wind_speed_10m,wind_direction_10m,weather_code&hourly=temperature_2m,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max&timezone=Asia%2FUlaanbaatar&forecast_days=7';

    /**
     * @typedef {{
     *   latitude: number;
     *   longitude: number;
     *   current?: {
     *     time?: string;
     *     us_aqi?: number | null;
     *     pm2_5?: number | null;
     *     pm10?: number | null;
     *     nitrogen_dioxide?: number | null;
     *     sulphur_dioxide?: number | null;
     *     carbon_monoxide?: number | null;
     *     ozone?: number | null;
     *   };
     *   hourly?: { time?: string[]; us_aqi?: Array<number | null>; pm2_5?: Array<number | null> };
     * }} OpenMeteoAqEntry
     */

    const [aqRaw, weatherRaw] = await Promise.all([
      fetchJsonWithTimeout(aqUrl),
      fetchJsonWithTimeout(weatherUrl),
    ]);

    /** @type {OpenMeteoAqEntry[]} */
    const aqList = Array.isArray(aqRaw) ? aqRaw : aqRaw ? [aqRaw] : [];
    const openMeteoAq = aqList.map((entry) => {
      const aqi = toFiniteNum(entry.current?.us_aqi);
      const pm25 = toFiniteNum(entry.current?.pm2_5);
      const pm10 = toFiniteNum(entry.current?.pm10);
      const no2 = toFiniteNum(entry.current?.nitrogen_dioxide);
      const so2 = toFiniteNum(entry.current?.sulphur_dioxide);
      const co = toFiniteNum(entry.current?.carbon_monoxide);
      const o3 = toFiniteNum(entry.current?.ozone);
      return {
        lat: entry.latitude,
        lon: entry.longitude,
        aqi: Math.round(aqi ?? 0),
        pm25: Math.round(pm25 ?? 0),
        pm10: Math.round(pm10 ?? 0),
        no2: Math.round(no2 ?? 0),
        so2: Math.round(so2 ?? 0),
        co: Number((co ?? 0).toFixed(1)),
        o3: Math.round(o3 ?? 0),
        time: entry.current?.time ?? '',
      };
    });

    const centerAq = aqList[0];

    const payload = {
      sourceLabel: 'Open-Meteo бодит цагийн мэдээлэл',
      fetchedAtIso: new Date().toISOString(),
      officialStations: [],
      openMeteoAq,
      hourlyAir: centerAq?.hourly ?? null,
      weather: weatherRaw ?? null,
    };

    if (openMeteoAq.length > 0 || weatherRaw) {
      liveCache = { fetchedAt: Date.now(), payload };
      res.setHeader(
        'Cache-Control',
        force ? 'no-store' : 'public, s-maxage=300, stale-while-revalidate=600'
      );
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.status(200).json(payload);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Цаг агаарын мэдээлэл татахад алдаа гарлаа.';
    res.status(500).json({ error: message });
  }
}
