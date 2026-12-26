import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, SERVER } from './constants.js';

export type Provider = 'acp' | 'openai-compatible';

export interface OpenAIConfig {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  modelFamily: string;
  protocol: string;
}

export interface AcpConfig {
  agent: string;
  timeoutMs: number;
}

export interface TraceGateConfig {
  provider: Provider;
  openaiCompatible: OpenAIConfig;
  acp: AcpConfig;
}

export interface OpenAICompatibilityStatus {
  ok: boolean;
  missing: string[];
}

export class ConfigValidationError extends Error {}

export const CONFIG_FILE = (process.env.TRACEGATE_CONFIG_FILE ?? '').trim() || path.join(DATA_DIR, 'config.json');
export const DEFAULT_PROVIDER: Provider = 'openai-compatible';
export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_MODEL_PROTOCOL = 'openai-chat';
export const DEFAULT_ACP_AGENT = 'codebuddy';
export const DEFAULT_ACP_TIMEOUT_MS = SERVER.TIMEOUT_MS;
export const PROVIDERS: Provider[] = ['acp', 'openai-compatible'];
export const MODEL_PROTOCOLS = ['openai-chat', 'openai-responses'] as const;
const MAX_ACP_TIMEOUT_MS = 3_600_000;

interface SavedConfig {
  provider?: Provider;
  openaiCompatible?: Partial<OpenAIConfig>;
  acp?: Partial<AcpConfig>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProvider(raw: string): Provider {
  const value = raw.trim();
  if ((PROVIDERS as string[]).includes(value)) return value as Provider;
  throw new ConfigValidationError(`Unknown provider "${value}". Supported: ${PROVIDERS.join(', ')}`);
}

function parseTimeout(raw: unknown, label: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ConfigValidationError(`${label} must be a positive number`);
  }
  if (raw > MAX_ACP_TIMEOUT_MS) {
    throw new ConfigValidationError(`${label} must be <= ${MAX_ACP_TIMEOUT_MS}`);
  }
  return Math.round(raw);
}

function validateBaseUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigValidationError(`Invalid baseUrl: "${value}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigValidationError('baseUrl must start with http:// or https://');
  }
}

function parseSaved(raw: Record<string, unknown>): SavedConfig {
  const saved: SavedConfig = {};
  if (raw.provider !== undefined) {
    if (typeof raw.provider !== 'string') throw new ConfigValidationError('config.provider must be a string');
    saved.provider = parseProvider(raw.provider);
  }
  if (raw.openaiCompatible !== undefined) {
    if (!isRecord(raw.openaiCompatible)) throw new ConfigValidationError('config.openaiCompatible must be an object');
    const source = raw.openaiCompatible;
    const target: Partial<OpenAIConfig> = {};
    for (const key of ['baseUrl', 'apiKey', 'modelName', 'modelFamily', 'protocol'] as const) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== 'string') throw new ConfigValidationError(`config.openaiCompatible.${key} must be a string`);
      target[key] = value;
    }
    if (target.baseUrl && target.baseUrl.trim()) validateBaseUrl(target.baseUrl.trim());
    if (target.protocol !== undefined && target.protocol !== '' && !(MODEL_PROTOCOLS as readonly string[]).includes(target.protocol)) {
      throw new ConfigValidationError(`Invalid protocol "${target.protocol}". Supported: ${MODEL_PROTOCOLS.join(', ')}`);
    }
    saved.openaiCompatible = target;
  }
  if (raw.acp !== undefined) {
    if (!isRecord(raw.acp)) throw new ConfigValidationError('config.acp must be an object');
    const target: Partial<AcpConfig> = {};
    if (raw.acp.agent !== undefined) {
      if (typeof raw.acp.agent !== 'string' || !raw.acp.agent.trim()) {
        throw new ConfigValidationError('config.acp.agent must be a non-empty string');
      }
      target.agent = raw.acp.agent.trim();
    }
    if (raw.acp.timeoutMs !== undefined) {
      target.timeoutMs = parseTimeout(raw.acp.timeoutMs, 'config.acp.timeoutMs');
    }
    saved.acp = target;
  }
  return saved;
}

async function readSavedConfig(): Promise<SavedConfig> {
  let text: string;
  try {
    text = await fs.readFile(CONFIG_FILE, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigValidationError(`Invalid config file ${CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed)) throw new ConfigValidationError(`Invalid config file ${CONFIG_FILE}: expected a JSON object`);
  return parseSaved(parsed);
}

function envTimeoutMs(): number | undefined {
  const raw = (process.env.TRACEGATE_ACP_TIMEOUT_MS ?? '').trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/** 优先级：请求参数 > data/config.json > 环境变量（含 MIDSCENE_MODEL_*）> 默认值。 */
export async function getEffectiveConfig(): Promise<TraceGateConfig> {
  const saved = await readSavedConfig();
  const envProviderRaw = (process.env.TRACEGATE_PROVIDER ?? '').trim();
  const provider = saved.provider ?? (envProviderRaw ? parseProvider(envProviderRaw) : DEFAULT_PROVIDER);

  const savedModel = saved.openaiCompatible ?? {};
  const envBaseUrl = (process.env.MIDSCENE_MODEL_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
  const envApiKey = (process.env.MIDSCENE_MODEL_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  const envModelName = (process.env.MIDSCENE_MODEL_NAME ?? '').trim();
  const envModelFamily = (process.env.MIDSCENE_MODEL_FAMILY ?? '').trim();
  const envProtocol = (process.env.MIDSCENE_MODEL_PROTOCOL ?? '').trim();

  const baseUrl = (savedModel.baseUrl !== undefined ? savedModel.baseUrl : envBaseUrl || DEFAULT_BASE_URL).trim();
  const apiKey = (savedModel.apiKey !== undefined ? savedModel.apiKey : envApiKey).trim();
  const modelName = (savedModel.modelName !== undefined ? savedModel.modelName : envModelName).trim();
  const modelFamily = (savedModel.modelFamily !== undefined ? savedModel.modelFamily : envModelFamily).trim();
  const protocol = (savedModel.protocol !== undefined ? savedModel.protocol : envProtocol || DEFAULT_MODEL_PROTOCOL).trim() || DEFAULT_MODEL_PROTOCOL;

  const savedAcp = saved.acp ?? {};
  const envAcpAgent = (process.env.TRACEGATE_ACP_AGENT ?? '').trim();
  const agent = savedAcp.agent ?? (envAcpAgent || DEFAULT_ACP_AGENT);
  const timeoutMs = savedAcp.timeoutMs ?? envTimeoutMs() ?? DEFAULT_ACP_TIMEOUT_MS;

  return {
    provider,
    openaiCompatible: { baseUrl, apiKey, modelName, modelFamily, protocol },
    acp: { agent, timeoutMs },
  };
}

export function validateOpenAIConfig(config: TraceGateConfig): OpenAICompatibilityStatus {
  const missing: string[] = [];
  if (!config.openaiCompatible.baseUrl.trim()) missing.push('MIDSCENE_MODEL_BASE_URL');
  if (!config.openaiCompatible.apiKey.trim()) missing.push('MIDSCENE_MODEL_API_KEY');
  if (!config.openaiCompatible.modelName.trim()) missing.push('MIDSCENE_MODEL_NAME');
  if (!config.openaiCompatible.modelFamily.trim()) missing.push('MIDSCENE_MODEL_FAMILY');
  return { ok: missing.length === 0, missing };
}

export async function saveConfig(input: unknown): Promise<TraceGateConfig> {
  if (!isRecord(input)) throw new ConfigValidationError('config body must be a JSON object');
  const existing = await readSavedConfig();
  const next: SavedConfig = {
    provider: existing.provider,
    openaiCompatible: { ...(existing.openaiCompatible ?? {}) },
    acp: { ...(existing.acp ?? {}) },
  };

  if (input.provider !== undefined) {
    if (typeof input.provider !== 'string') throw new ConfigValidationError('provider must be a string');
    next.provider = parseProvider(input.provider);
  }

  if (input.clearApiKey === true) {
    next.openaiCompatible!.apiKey = '';
  }

  if (input.openaiCompatible !== undefined) {
    if (!isRecord(input.openaiCompatible)) throw new ConfigValidationError('openaiCompatible must be an object');
    const source = input.openaiCompatible;
    const model = next.openaiCompatible!;
    for (const key of ['baseUrl', 'modelName', 'modelFamily'] as const) {
      if (source[key] === undefined) continue;
      if (typeof source[key] !== 'string') throw new ConfigValidationError(`openaiCompatible.${key} must be a string`);
      const value = (source[key] as string).trim();
      if (key === 'baseUrl' && value) validateBaseUrl(value);
      model[key] = value;
    }
    if (source.protocol !== undefined) {
      if (typeof source.protocol !== 'string') throw new ConfigValidationError('openaiCompatible.protocol must be a string');
      const protocol = source.protocol.trim();
      if (protocol && !(MODEL_PROTOCOLS as readonly string[]).includes(protocol)) {
        throw new ConfigValidationError(`Invalid protocol "${protocol}". Supported: ${MODEL_PROTOCOLS.join(', ')}`);
      }
      model.protocol = protocol || DEFAULT_MODEL_PROTOCOL;
    }
    if (source.clearApiKey === true) {
      model.apiKey = '';
    } else if (source.apiKey !== undefined) {
      if (typeof source.apiKey !== 'string') throw new ConfigValidationError('openaiCompatible.apiKey must be a string');
      const apiKey = source.apiKey.trim();
      if (apiKey) model.apiKey = apiKey;
    }
  }

  if (input.acp !== undefined) {
    if (!isRecord(input.acp)) throw new ConfigValidationError('acp must be an object');
    const source = input.acp;
    const acp = next.acp!;
    if (source.agent !== undefined) {
      if (typeof source.agent !== 'string' || !source.agent.trim()) {
        throw new ConfigValidationError('acp.agent must be a non-empty string');
      }
      acp.agent = source.agent.trim();
    }
    if (source.timeoutMs !== undefined) {
      acp.timeoutMs = parseTimeout(source.timeoutMs, 'acp.timeoutMs');
    }
  }

  const persisted: Record<string, unknown> = {};
  if (next.provider) persisted.provider = next.provider;
  const model = Object.fromEntries(Object.entries(next.openaiCompatible ?? {}).filter(([, value]) => value !== undefined));
  if (Object.keys(model).length) persisted.openaiCompatible = model;
  const acp = Object.fromEntries(Object.entries(next.acp ?? {}).filter(([, value]) => value !== undefined));
  if (Object.keys(acp).length) persisted.acp = acp;

  await fs.mkdir(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(persisted, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, CONFIG_FILE);
  return getEffectiveConfig();
}
