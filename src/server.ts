import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { recordFromPrompt, type RecordRequest } from './core.js';
import { PLAYGROUND_DIR, SERVER } from './constants.js';
import { TIMELINE_FILE } from './change.js';
import {
  CONFIG_FILE,
  ConfigValidationError,
  DEFAULT_ACP_AGENT,
  DEFAULT_ACP_TIMEOUT_MS,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_PROTOCOL,
  DEFAULT_PROVIDER,
  getEffectiveConfig,
  saveConfig,
  validateOpenAIConfig,
  type TraceGateConfig,
} from './config.js';
import { listAgents, resolveAgent } from './agents.js';
import {
  EVIDENCE_FILE_RE,
  ID_RE,
  REF_FILE_RE,
  ReviewValidationError,
  VERDICTS,
  type Verdict,
} from './review.js';
import {
  createReviewManifest,
  listAllRecords,
  listReviews,
  patchRequirementReview,
  requireReview,
  ReviewNotFoundError,
  reviewView,
  runDirFor,
} from './review-store.js';
import { isReviewCaptureActive, scheduleReviewCapture, startReviewRerun } from './review-runner.js';
import { parseByteRange } from './http-range.js';

const PORT = SERVER.PORT;
const HOST = SERVER.HOST;
const ALLOWED_FILES = new Set([
  'recording.webm', 'report.html', 'case.yaml', 'final.png',
  'manifest.json', 'changes.md', 'acceptance.json',
]);

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body, null, 2));
}

function publicBaseUrl(req: http.IncomingMessage): string {
  const host = req.headers.host || `${HOST}:${PORT}`;
  return `http://${host}`;
}

function isAllowedArtifactFile(file: string): boolean {
  return ALLOWED_FILES.has(file) || EVIDENCE_FILE_RE.test(file) || REF_FILE_RE.test(file);
}

function mimeType(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case '.html': return 'text/html; charset=utf-8';
    case '.yaml': return 'text/yaml; charset=utf-8';
    case '.md': return 'text/markdown; charset=utf-8';
    case '.webm': return 'video/webm';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.gif': return 'image/gif';
    default: return 'application/json; charset=utf-8';
  }
}

async function sendArtifactFile(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
  const segments = pathname.slice('/files/'.length).split('/').filter(Boolean);
  if (segments.length !== 2 || !ID_RE.test(segments[0])) {
    send(res, 400, { error: 'invalid file path' });
    return;
  }
  let filename: string;
  try {
    filename = decodeURIComponent(segments[1]);
  } catch {
    send(res, 400, { error: 'invalid file path encoding' });
    return;
  }
  const dir = path.resolve(runDirFor(segments[0]));
  const filePath = path.resolve(dir, filename);
  if (!isAllowedArtifactFile(filename) || path.dirname(filePath) !== dir) {
    send(res, 400, { error: 'invalid file name' });
    return;
  }

  const stat = await fs.stat(filePath).catch(() => undefined);
  if (!stat || !stat.isFile()) {
    send(res, 404, { error: 'file not found' });
    return;
  }

  const range = parseByteRange(req.headers.range, stat.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }

  const headers: Record<string, string | number> = {
    'Content-Type': mimeType(filename),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
  };
  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
      'Content-Length': length,
    });
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(filePath, { start: range.start, end: range.end }).on('error', () => res.destroy()).pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
}

class BadRequestError extends Error {}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 25 * 1024 * 1024) throw new BadRequestError('request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected JSON object');
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new BadRequestError(`invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 3)}••••${key.slice(-4)}`;
}

function publicConfigView(config: TraceGateConfig): Record<string, unknown> {
  return {
    provider: config.provider,
    openaiCompatible: {
      baseUrl: config.openaiCompatible.baseUrl,
      modelName: config.openaiCompatible.modelName,
      modelFamily: config.openaiCompatible.modelFamily,
      protocol: config.openaiCompatible.protocol,
      hasApiKey: Boolean(config.openaiCompatible.apiKey),
      apiKeyMasked: maskApiKey(config.openaiCompatible.apiKey),
    },
    acp: {
      agent: config.acp.agent,
      timeoutMs: config.acp.timeoutMs,
    },
  };
}

async function buildConfigPayload(): Promise<Record<string, unknown>> {
  const config = await getEffectiveConfig();
  return {
    config: publicConfigView(config),
    agents: listAgents(),
    defaults: {
      provider: DEFAULT_PROVIDER,
      baseUrl: DEFAULT_BASE_URL,
      protocol: DEFAULT_MODEL_PROTOCOL,
      acpAgent: DEFAULT_ACP_AGENT,
      acpTimeoutMs: DEFAULT_ACP_TIMEOUT_MS,
    },
    configFile: CONFIG_FILE,
    modelStatus: validateOpenAIConfig(config),
  };
}

const DEMO_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>TraceGate Demo 验收页</title>
<style>
body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#172033}
.card{border:1px solid #dfe4ee;border-radius:12px;padding:20px;margin:16px 0}
button{font-size:15px;padding:8px 16px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;cursor:pointer}
#notify-toggle[aria-checked="true"]{background:#16a34a;color:#fff;border-color:#16a34a}
.modal{position:fixed;inset:0;background:rgba(15,23,42,.4);display:flex;align-items:center;justify-content:center}
.modal[hidden]{display:none}.dialog{background:#fff;padding:28px 36px;border-radius:12px;font-size:20px;font-weight:600}
</style></head><body>
<h1>TraceGate 验收演示页</h1>
<div class="card"><h2>消息通知</h2><p>当前状态：<strong id="notify-state">已关闭</strong></p>
<button id="notify-toggle" aria-checked="false" onclick="toggleNotify()">通知开关</button></div>
<div class="card"><h2>计数器</h2><p style="font-size:28px">当前数量：<strong id="count">0</strong></p>
<button id="inc" onclick="document.getElementById('count').textContent=Number(document.getElementById('count').textContent)+1">增加</button></div>
<div class="card"><h2>保存确认</h2><button id="open-modal" onclick="document.getElementById('modal').hidden=false">打开弹窗</button></div>
<div id="modal" class="modal" hidden><div class="dialog">保存成功</div></div>
<script>function toggleNotify(){const b=document.getElementById('notify-toggle');const on=b.getAttribute('aria-checked')!=='true';b.setAttribute('aria-checked',String(on));document.getElementById('notify-state').textContent=on?'已开启':'已关闭';}</script>
</body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/playground')) {
      const html = await fs.readFile(path.join(PLAYGROUND_DIR, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/demo') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(DEMO_HTML);
      return;
    }

    if (req.method === 'GET' && pathname === '/health') {
      const config = await getEffectiveConfig();
      if (config.provider === 'acp') {
        const agent = await resolveAgent(undefined, config);
        const modelName = `${agent.command} ${agent.args.join(' ')}`.trim();
        send(res, 200, {
          ok: true,
          provider: config.provider,
          modelConfigured: true,
          modelName,
          agent: { id: agent.id, label: agent.label, command: agent.command, args: agent.args },
          acpCommand: modelName,
        });
      } else {
        const check = validateOpenAIConfig(config);
        send(res, 200, {
          ok: true,
          provider: config.provider,
          modelConfigured: check.ok,
          modelName: config.openaiCompatible.modelName || 'openai-compatible',
          baseUrl: config.openaiCompatible.baseUrl,
          modelFamily: config.openaiCompatible.modelFamily || null,
          modelProtocol: config.openaiCompatible.protocol,
          agent: null,
          ...(check.ok ? {} : { missing: check.missing }),
        });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      send(res, 200, await buildConfigPayload());
      return;
    }

    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/config') {
      const body = await readJson(req);
      const acpInput = body.acp;
      if (acpInput && typeof acpInput === 'object' && !Array.isArray(acpInput)) {
        const agent = (acpInput as Record<string, unknown>).agent;
        if (typeof agent === 'string' && !listAgents().some((preset) => preset.id === agent)) {
          throw new BadRequestError(`Unknown agent "${agent}". Available agents: ${listAgents().map((preset) => preset.id).join(', ')}`);
        }
      }
      await saveConfig(body);
      send(res, 200, { ...(await buildConfigPayload()), saved: true });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/models') {
      const config = await getEffectiveConfig();
      const check = validateOpenAIConfig(config);
      const models: Array<Record<string, unknown>> = listAgents().map((a) => ({
        id: `acp:${a.id}`,
        provider: 'acp',
        agent: a.id,
        label: a.label,
        family: 'acp',
        vision: true,
        configured: true,
      }));
      models.push({
        id: 'openai-compatible',
        provider: 'openai-compatible',
        label: config.openaiCompatible.modelName || 'OpenAI-compatible',
        family: config.openaiCompatible.modelFamily || 'openai',
        vision: true,
        configured: check.ok,
      });
      const current = config.provider === 'acp'
        ? { provider: config.provider, name: `acp:${config.acp.agent}` }
        : { provider: config.provider, name: 'openai-compatible' };
      send(res, 200, { current, models, modelReady: check });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reviews') {
      const body = await readJson(req);
      const manifest = await createReviewManifest(body);
      try {
        scheduleReviewCapture(manifest.id).catch(() => undefined);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
      send(res, 202, reviewView(manifest, publicBaseUrl(req)));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/reviews') {
      send(res, 200, await listReviews(publicBaseUrl(req)));
      return;
    }

    const reviewItemMatch = /^\/api\/reviews\/([^/]+)\/requirements\/([^/]+)$/.exec(pathname);
    if (req.method === 'PATCH' && reviewItemMatch) {
      const [, reviewId, reqId] = reviewItemMatch;
      if (!ID_RE.test(reviewId)) throw new BadRequestError('invalid review id');
      const body = await readJson(req);
      let verdict: Verdict | undefined;
      if (body.verdict !== undefined) {
        if (typeof body.verdict !== 'string' || !(VERDICTS as string[]).includes(body.verdict)) {
          throw new BadRequestError(`verdict 必须是 ${VERDICTS.join(' / ')}`);
        }
        verdict = body.verdict as Verdict;
      }
      if (body.comment !== undefined && typeof body.comment !== 'string') throw new BadRequestError('comment must be a string');
      if (body.author !== undefined && typeof body.author !== 'string') throw new BadRequestError('author must be a string');
      const comment = typeof body.comment === 'string' ? body.comment.trim() : '';
      if (!verdict && !comment) throw new BadRequestError('请提供 verdict 或非空 comment');
      const updated = await patchRequirementReview(reviewId, decodeURIComponent(reqId), {
        ...(verdict ? { verdict } : {}),
        ...(comment ? { comment } : {}),
        ...(typeof body.author === 'string' && body.author.trim() ? { author: body.author.trim() } : {}),
      });
      send(res, 200, reviewView(updated, publicBaseUrl(req)));
      return;
    }

    const rerunMatch = /^\/api\/reviews\/([^/]+)\/rerun$/.exec(pathname);
    if (req.method === 'POST' && rerunMatch) {
      const reviewId = rerunMatch[1];
      if (!ID_RE.test(reviewId)) throw new BadRequestError('invalid review id');
      const body = await readJson(req);
      let ids: string[] | undefined;
      if (body.ids !== undefined) {
        if (!Array.isArray(body.ids) || !body.ids.every((v) => typeof v === 'string')) {
          throw new BadRequestError('ids must be an array of strings');
        }
        ids = body.ids;
      }
      const { manifest } = await startReviewRerun(reviewId, ids);
      send(res, 202, reviewView(manifest, publicBaseUrl(req)));
      return;
    }

    const reviewGetMatch = /^\/api\/reviews\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && reviewGetMatch) {
      const id = reviewGetMatch[1];
      if (!ID_RE.test(id)) throw new BadRequestError('invalid review id');
      const manifest = await requireReview(id);
      send(res, 200, reviewView(manifest, publicBaseUrl(req)));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/record') {
      const body = await readJson(req);
      if (body.provider !== undefined && body.provider !== 'acp' && body.provider !== 'openai-compatible') {
        send(res, 400, { error: 'invalid provider' });
        return;
      }
      if (body.agent !== undefined && typeof body.agent !== 'string') {
        send(res, 400, { error: 'invalid agent' });
        return;
      }
      const hasInput = (typeof body.prompt === 'string' && Boolean(body.prompt.trim()))
        || (Array.isArray(body.requirements) && body.requirements.length > 0)
        || (Array.isArray(body.changes) && body.changes.length > 0);
      if (!hasInput) {
        send(res, 400, { error: 'prompt, requirements or changes is required' });
        return;
      }
      const result = await recordFromPrompt(body as unknown as RecordRequest);
      send(res, 200, result);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/records') {
      send(res, 200, await listAllRecords());
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/records/')) {
      const id = pathname.slice('/api/records/'.length);
      if (!ID_RE.test(id)) {
        send(res, 400, { error: 'invalid recording id' });
        return;
      }
      const manifest = path.join(runDirFor(id), 'manifest.json');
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
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/files/')) {
      await sendArtifactFile(req, res, pathname);
      return;
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof BadRequestError || err instanceof ConfigValidationError || err instanceof ReviewValidationError) {
      send(res, 400, { error: err.message });
      return;
    }
    if (err instanceof ReviewNotFoundError) {
      send(res, 404, { error: err.message });
      return;
    }
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

export function startServer(port = PORT, host = HOST): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      console.log(`[tracegate] listening on http://${host}:${port}`);
      resolve(server);
    });
  });
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  startServer().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
