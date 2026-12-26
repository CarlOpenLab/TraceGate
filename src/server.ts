import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { enqueue, recordFromPrompt, RECORDINGS_DIR, type RecordRequest } from './core.js';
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

const PORT = SERVER.PORT;
const HOST = SERVER.HOST;
const ALLOWED_FILES = new Set([
  'recording.webm', 'report.html', 'case.yaml', 'final.png',
  'manifest.json', 'changes.md', 'acceptance.json',
]);
const ID_RE = /^[A-Za-z0-9-]+$/;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body, null, 2));
}

/** 请求体过大或 JSON 解析失败：映射为 400 而非 500 */
class BadRequestError extends Error {}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 1024 * 1024) throw new BadRequestError('request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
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
      const models: Array<{
        id: string;
        provider: 'acp' | 'openai-compatible';
        agent?: string;
        label: string;
        family: string;
        vision: boolean;
        configured?: boolean;
      }> = listAgents().map((a) => ({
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
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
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
    if (err instanceof BadRequestError || err instanceof ConfigValidationError) {
      send(res, 400, { error: err.message });
      return;
    }
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[tracegate] listening on http://${HOST}:${PORT}`);
});
