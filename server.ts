import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Request, Response } from 'express';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import airHandler from './api/air.js';
import insightHandler from './api/insight.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface ChatMessageInput {
  role: 'user' | 'assistant';
  text: string;
}

interface StationSnapshot {
  name: string;
  fullDistrict: string;
  aqi: number;
  pm25: number;
  temp: number;
  wind: number;
  crowdLevel?: string;
  isPredicted?: boolean;
}

interface OfficialStationFeed {
  name: string;
  aqi: number;
  lat: number;
  lon: number;
  updatedAt: string;
}

interface LiveAqiCache {
  fetchedAt: number;
  payload: Record<string, unknown>;
}

let liveCache: LiveAqiCache | null = null;
const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 6000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const app = express();
app.use(express.json({ limit: '1mb' }));

app.get('/api/ai/status', (_req: Request, res: Response) => {
  res.json({ configured: Boolean(getAiClient()) });
});

app.all('/api/air', (req: Request, res: Response) => {
  void airHandler(req, res);
});

app.all('/api/insight', (req: Request, res: Response) => {
  void insightHandler(req, res);
});

app.get('/api/live-aqi', async (req: Request, res: Response) => {
  const force = req.query.force === '1';
  if (!force && liveCache && Date.now() - liveCache.fetchedAt < LIVE_CACHE_TTL_MS) {
    res.json(liveCache.payload);
    return;
  }

  // Coordinates: UB Center, Bayankhoshuu/SKhD, Bayanzurkh East, Zaisan/Khan-Uul, Nalaikh, Baganuur, Bagakhangai
  const aqUrl =
    'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=47.9188,47.9598,47.9167,47.8842,47.7681,47.7819,47.3490&longitude=106.9176,106.8050,106.9700,106.9154,107.2606,108.3522,107.4840&current=us_aqi,pm2_5,pm10,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,ozone&hourly=us_aqi,pm2_5&timezone=Asia%2FUlaanbaatar&forecast_days=1';
  const weatherUrl =
    'https://api.open-meteo.com/v1/forecast?latitude=47.9188&longitude=106.9176&current=temperature_2m,apparent_temperature,relative_humidity_2m,surface_pressure,wind_speed_10m,wind_direction_10m,weather_code&hourly=temperature_2m,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max&timezone=Asia%2FUlaanbaatar&forecast_days=7';

  interface OpenMeteoAqEntry {
    latitude: number;
    longitude: number;
    current?: {
      time?: string;
      us_aqi?: number;
      pm2_5?: number;
      pm10?: number;
      nitrogen_dioxide?: number;
      sulphur_dioxide?: number;
      carbon_monoxide?: number;
      ozone?: number;
    };
    hourly?: { time?: string[]; us_aqi?: number[]; pm2_5?: number[] };
  }

  const [aqRaw, weatherRaw] = await Promise.all([
    fetchJsonWithTimeout<OpenMeteoAqEntry[] | OpenMeteoAqEntry>(aqUrl),
    fetchJsonWithTimeout<{
      current?: {
        time?: string;
        temperature_2m?: number;
        apparent_temperature?: number;
        relative_humidity_2m?: number;
        surface_pressure?: number;
        wind_speed_10m?: number;
        wind_direction_10m?: number;
        weather_code?: number;
      };
      hourly?: {
        time?: string[];
        temperature_2m?: number[];
        wind_speed_10m?: number[];
      };
      daily?: {
        time?: string[];
        weather_code?: number[];
        temperature_2m_max?: number[];
        temperature_2m_min?: number[];
        wind_speed_10m_max?: number[];
      };
    }>(weatherUrl),
  ]);

  const aqList = Array.isArray(aqRaw) ? aqRaw : aqRaw ? [aqRaw] : [];
  const openMeteoAq = aqList.map((entry) => ({
    lat: entry.latitude,
    lon: entry.longitude,
    aqi: Math.round(entry.current?.us_aqi ?? 0),
    pm25: Math.round(entry.current?.pm2_5 ?? 0),
    pm10: Math.round(entry.current?.pm10 ?? 0),
    no2: Math.round(entry.current?.nitrogen_dioxide ?? 0),
    so2: Math.round(entry.current?.sulphur_dioxide ?? 0),
    co: Number((entry.current?.carbon_monoxide ?? 0).toFixed(1)),
    o3: Math.round(entry.current?.ozone ?? 0),
    time: entry.current?.time ?? '',
  }));

  const centerAq = aqList[0];

  const payload = {
    sourceLabel: 'Open-Meteo бодит цагийн мэдээлэл',
    fetchedAtIso: new Date().toISOString(),
    officialStations: [] as OfficialStationFeed[],
    openMeteoAq,
    hourlyAir: centerAq?.hourly ?? null,
    weather: weatherRaw ?? null,
  };

  if (openMeteoAq.length > 0 || weatherRaw) {
    liveCache = { fetchedAt: Date.now(), payload };
  }

  res.json(payload);
});

app.post('/api/ai/chat', async (req: Request, res: Response) => {
  try {
    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        code: 'AI_UNCONFIGURED',
        error: 'AI үйлчилгээ идэвхжээгүй байна.',
      });
      return;
    }

    const {
      messages,
      selectedStation,
      medicalConditions,
      stationsSummary,
      stream,
    } = req.body as {
      messages?: ChatMessageInput[];
      selectedStation?: StationSnapshot;
      medicalConditions?: string[];
      stationsSummary?: Array<{ name: string; aqi: number; crowdLevel?: string; category?: string }>;
      stream?: boolean;
    };

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: 'Мессеж хоосон байна.' });
      return;
    }

    const cleanSpots = (stationsSummary ?? [])
      .filter((s) => s.aqi <= 75)
      .sort((a, b) => a.aqi - b.aqi)
      .slice(0, 5)
      .map((s) => `${s.name} (AQI ${s.aqi})`)
      .join(', ');

    const pollutedSpots = (stationsSummary ?? [])
      .filter((s) => s.aqi >= 150)
      .sort((a, b) => b.aqi - a.aqi)
      .slice(0, 5)
      .map((s) => `${s.name} (AQI ${s.aqi})`)
      .join(', ');

    const medicalList =
      medicalConditions && medicalConditions.length > 0
        ? medicalConditions.join(', ')
        : 'Онцгой эмгэггүй';

    const systemInstruction = `Улаанбаатарын агаарын чанар, эрүүл мэндийн туслах. Монгол кирилл, Англи галиг, Англи асуултад товч, тодорхой Монголоор хариул (Англиар асуувал Англиар).
Өгөгдөл:
- Байршил: ${selectedStation?.name ?? 'Улаанбаатар'} (${selectedStation?.fullDistrict ?? ''}) · AQI ${selectedStation?.aqi ?? 50}, PM2.5 ${selectedStation?.pm25 ?? 15} µg/m³, ${selectedStation?.temp ?? -15}°C, Салхи ${selectedStation?.wind ?? 2} м/с${selectedStation?.isPredicted ? ' (таамаг)' : ''}
- Эрүүл мэндийн горим: ${medicalList}
- Цэвэр бүсүүд: ${cleanSpots || 'Зайсан, Гачуурт, Нисэх'}
- Өндөр бохирдолтой: ${pollutedSpots || 'Байхгүй'}
Дүрэм:
1. Зөвлөгөө нь хэрэглэгчийн өвчин (${medicalList}) ба өнөөдрийн AQI (${selectedStation?.aqi ?? 50})-аас хамаарч өөр өөр, бодит байх.
2. Маск, агаар цэвэршүүлэгч зэрэг ганц бүтээгдэхүүн бүү давтаж санал болго; гарах цаг, хөдөлгөөний хязгаар, шинж тэмдэг хянах, цэвэр бүс сонгоход төвлөр.
3. 3–5 товч өгүүлбэрт багтаа.`;

    // Keep only recent 8 turns for ultra-fast latency
    const recentMessages = messages.slice(-8);
    const contents = recentMessages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.text }],
    }));

    if (stream) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const streamResp = await ai.models.generateContentStream({
        model: 'gemini-3.5-flash-lite',
        contents,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        },
      });

      for await (const chunk of streamResp) {
        if (chunk.text) {
          res.write(chunk.text);
        }
      }
      res.end();
      return;
    }

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents,
      config: {
        systemInstruction,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });

    const reply = response.text?.trim();
    if (!reply) {
      res.status(502).json({ error: 'AI-аас хоосон хариу ирлээ.' });
      return;
    }

    res.json({ reply });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'AI серверт алдаа гарлаа.';
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ error: message });
  }
});

app.post('/api/ai/advice', async (req: Request, res: Response) => {
  try {
    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        code: 'AI_UNCONFIGURED',
        error: 'AI үйлчилгээ идэвхжээгүй байна.',
      });
      return;
    }

    const { selectedStation, medicalConditions, stayLimitText, customQuestion, stream } =
      req.body as {
        selectedStation?: StationSnapshot;
        medicalConditions?: string[];
        stayLimitText?: string;
        customQuestion?: string;
        stream?: boolean;
      };

    const medicalList =
      medicalConditions && medicalConditions.length > 0
        ? medicalConditions.join(', ')
        : 'Онцгой эмгэггүй';

    const prompt = customQuestion?.trim()
      ? `Хэрэглэгчийн асуулт: "${customQuestion.trim()}"`
      : 'Энэ байршлын өнөөдрийн AQI болон миний эрүүл мэндийн нөхцөлд тохирсон өдөр тутмын зөвлөгөө (гадаа гарах цаг, анхаарах шинж тэмдэг, орлуулж очих цэвэр газар) өгнө үү.';

    const systemInstruction = `Улаанбаатарын агаарын бохирдлын эрүүл мэндийн зөвлөх.
Өгөгдөл:
- Байршил: ${selectedStation?.name ?? 'Улаанбаатар'} · AQI ${selectedStation?.aqi ?? 50}, PM2.5 ${selectedStation?.pm25 ?? 15} µg/m³, ${selectedStation?.temp ?? -15}°C, Салхи ${selectedStation?.wind ?? 2} м/с
- Эрүүл мэндийн горим: ${medicalList}
- Хугацааны хязгаар: ${stayLimitText ?? ''}
Заавар:
- Монголоор 3–4 товч цэгцтэй зөвлөгөө өг.
- Зөвлөгөөг хэрэглэгчийн өвчин (${medicalList}) ба өнөөдрийн AQI (${selectedStation?.aqi ?? 50})-д яг тааруулан өөр өөрөөр бич.
- Маск, агаар цэвэршүүлэгч зэрэг ганц бүтээгдэхүүн бүү давтаж санал болго; өдөр тутмын бодит эрүүл мэндийн алхмууд өг.`;

    if (stream) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const streamResp = await ai.models.generateContentStream({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        },
      });

      for await (const chunk of streamResp) {
        if (chunk.text) {
          res.write(chunk.text);
        }
      }
      res.end();
      return;
    }

    const response = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
      config: {
        systemInstruction,
        thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
      },
    });

    const advice = response.text?.trim();
    if (!advice) {
      res.status(502).json({ error: 'AI зөвлөгөө хоосон байна.' });
      return;
    }

    res.json({ advice });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'AI зөвлөгөө авахад алдаа гарлаа.';
    if (res.headersSent) {
      res.end();
      return;
    }
    res.status(500).json({ error: message });
  }
});

// Always return JSON for unknown /api routes instead of falling through to index.html
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API зам олдсонгүй.' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
