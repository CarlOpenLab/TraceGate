import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { enqueue, recordFromPrompt, RECORDINGS_DIR, type RecordRequest } from './core.js';
import { MAGPIE, SERVER } from './constants.js';
import { TIMELINE_FILE } from './change.js';

const PORT = SERVER.PORT;
const HOST = SERVER.HOST;
const ALLOWED_FILES = new Set([
  'recording.webm', 'report.html', 'case.yaml', 'final.png',
  'manifest.json', 'changes.md', 'acceptance.json',
]);
const ID_RE = /^[A-Za-z0-9-]+$/;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 1024 * 1024) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      send(res, 200, {
        ok: true,
        modelConfigured: Boolean(process.env.MIDSCENE_MODEL_API_KEY || process.env.MIDSCENE_MODEL_AUTH_MODE),
        modelBaseUrl: process.env.MIDSCENE_MODEL_BASE_URL || MAGPIE.BASE_URL,
        modelName: process.env.MIDSCENE_MODEL_NAME || MAGPIE.MODEL_NAME,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/record') {
      const body = await readJson(req);
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        send(res, 400, { error: 'prompt is required' });
        return;
      }
      const request = body as unknown as RecordRequest;
      const result = await enqueue(() => recordFromPrompt(request));
      send(res, 200, result);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/records') {
      const entries = await fs.readdir(RECORDINGS_DIR, { withFileTypes: true }).catch(() => []);
      const records = await Promise.all(
        entries
          .filter((e) => e.isDirectory() && ID_RE.test(e.name))
          .map(async (e) => {
            try {
              return JSON.parse(await fs.readFile(path.join(RECORDINGS_DIR, e.name, 'manifest.json'), 'utf8'));
            } catch {
              return null;
            }
          }),
      );
      send(res, 200, records.filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt)));
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/records/')) {
      const id = pathname.slice('/api/records/'.length);
      if (!ID_RE.test(id)) {
        send(res, 400, { error: 'invalid recording id' });
        return;
      }
      const manifest = path.join(RECORDINGS_DIR, id, 'manifest.json');
      const data = await fs.readFile(manifest, 'utf8').catch(() => undefined);
      if (!data) {
        send(res, 404, { error: 'recording not found' });
        return;
      }
      send(res, 200, JSON.parse(data));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/timeline') {
      const data = await fs.readFile(TIMELINE_FILE, 'utf8').catch(() => '');
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(data);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/files/')) {
      const segments = pathname.slice('/files/'.length).split('/');
      if (segments.length !== 2 || !ID_RE.test(segments[0]) || !ALLOWED_FILES.has(segments[1])) {
        send(res, 400, { error: 'invalid file path' });
        return;
      }
      const file = path.join(RECORDINGS_DIR, segments[0], segments[1]);
      const data = await fs.readFile(file).catch(() => undefined);
      if (!data) {
        send(res, 404, { error: 'file not found' });
        return;
      }
      const type = segments[1].endsWith('.html')
        ? 'text/html; charset=utf-8'
        : segments[1].endsWith('.yaml') || segments[1].endsWith('.md')
          ? segments[1].endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/yaml; charset=utf-8'
          : segments[1].endsWith('.webm')
            ? 'video/webm'
            : segments[1].endsWith('.png')
              ? 'image/png'
              : 'application/json; charset=utf-8';
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
      return;
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[midscene-recorder] listening on http://${HOST}:${PORT}`);
});
