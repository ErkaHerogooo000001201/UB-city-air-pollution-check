import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Request, Response } from 'express';
import airHandler from './api/air.js';
import insightHandler from './api/insight.js';
import liveAqiHandler from './api/live-aqi.js';
import aiStatusHandler from './api/ai/status.js';
import aiChatHandler from './api/ai/chat.js';
import aiAdviceHandler from './api/ai/advice.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

const app = express();
app.use(express.json({ limit: '1mb' }));

app.all('/api/ai/status', (req: Request, res: Response) => {
  void aiStatusHandler(req, res);
});

app.all('/api/air', (req: Request, res: Response) => {
  void airHandler(req, res);
});

app.all('/api/insight', (req: Request, res: Response) => {
  void insightHandler(req, res);
});

app.all('/api/live-aqi', (req: Request, res: Response) => {
  void liveAqiHandler(req, res);
});

app.all('/api/ai/chat', (req: Request, res: Response) => {
  void aiChatHandler(req, res);
});

app.all('/api/ai/advice', (req: Request, res: Response) => {
  void aiAdviceHandler(req, res);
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

if (!process.env.VERCEL) {
  void startServer();
}

export default app;
