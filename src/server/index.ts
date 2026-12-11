import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApiApp } from './app.ts';
import { BeatYieldRepository } from './db.ts';

const PORT = Number(process.env.PORT || 3001);
const repo = new BeatYieldRepository();
const app = createApiApp(repo);

if (process.env.NODE_ENV === 'production') {
  const distDir = path.resolve(process.cwd(), 'dist');
  if (fs.existsSync(distDir)) {
    app.use('/*', serveStatic({ root: './dist' }));
    app.get('*', (c) => {
      const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
      return c.html(indexHtml);
    });
  }
}

serve(
  {
    fetch: app.fetch,
    port: PORT,
    hostname: '127.0.0.1',
  },
  (info) => {
    console.log(`[BeatYield API] Listening on http://127.0.0.1:${info.port}`);
  },
);
