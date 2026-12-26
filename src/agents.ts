import path from 'node:path';
import { DATA_DIR } from './constants.js';
import {
  ConfigValidationError,
  DEFAULT_ACP_AGENT,
  getEffectiveConfig,
  validateOpenAIConfig,
  type OpenAICompatibilityStatus,
  type Provider,
  type TraceGateConfig,
} from './config.js';

export type { Provider } from './config.js';

export interface AgentPreset {
  id: string;
  label: string;
  command: string;
  args: string[];
  description: string;
}

export interface ResolvedAgent extends AgentPreset {
  cwd: string;
  timeoutMs: number;
  source: 'request' | 'env-command' | 'config' | 'default';
}

export const DEFAULT_AGENT_ID = DEFAULT_ACP_AGENT;

const NPX_COMMAND = process.platform === 'win32' ? 'npx.cmd' : 'npx';

const PRESETS: AgentPreset[] = [
  {
    id: 'codebuddy',
    label: 'CodeBuddy (ACP)',
    command: 'codebuddy',
    args: ['--acp'],
    description: '腾讯 CodeBuddy CLI 的原生 ACP 模式。',
  },
  {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    command: 'opencode',
    args: ['acp'],
    description: 'OpenCode CLI 的原生 ACP 模式。',
  },
  {
    id: 'claude-code',
    label: 'Claude Code (ACP adapter)',
    command: NPX_COMMAND,
    args: ['-y', '@zed-industries/claude-code-acp'],
    description: '通过 Zed 官方 claude-code-acp 适配器接入 Claude Code。',
  },
  {
    id: 'codex',
    label: 'Codex (ACP adapter)',
    command: NPX_COMMAND,
    args: ['-y', '@zed-industries/codex-acp'],
    description: '通过 Zed 官方 codex-acp 适配器接入 Codex。',
  },
];

const PROVIDER_VALUES: Provider[] = ['acp', 'openai-compatible'];

function clonePreset(preset: AgentPreset): AgentPreset {
  return { ...preset, args: [...preset.args] };
}

function findPreset(id: string): AgentPreset {
  const found = PRESETS.find((preset) => preset.id === id);
  if (!found) {
    throw new ConfigValidationError(`Unknown agent "${id}". Available agents: ${PRESETS.map((preset) => preset.id).join(', ')}`);
  }
  return clonePreset(found);
}

function parseEnvArgs(raw: string | undefined): string[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new ConfigValidationError(`Invalid TRACEGATE_ACP_ARGS JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === 'string')) {
      throw new ConfigValidationError('Invalid TRACEGATE_ACP_ARGS: expected a JSON array of strings');
    }
    return [...parsed];
  }
  return trimmed.split(/\s+/);
}

export function listAgents(): AgentPreset[] {
  return PRESETS.map(clonePreset);
}

export async function resolveProvider(override?: Provider | string, config?: TraceGateConfig): Promise<Provider> {
  const overrideText = override === undefined || override === null ? '' : String(override).trim();
  if (overrideText) {
    if ((PROVIDER_VALUES as string[]).includes(overrideText)) return overrideText as Provider;
    throw new ConfigValidationError(`Unknown provider "${overrideText}". Supported: ${PROVIDER_VALUES.join(', ')}`);
  }
  return (config ?? await getEffectiveConfig()).provider;
}

export async function resolveAgent(
  input: { agent?: string; timeoutMs?: number } = {},
  config?: TraceGateConfig,
): Promise<ResolvedAgent> {
  const cfg = config ?? await getEffectiveConfig();
  const requested = (input.agent ?? '').trim();
  const envCommand = (process.env.TRACEGATE_ACP_COMMAND ?? '').trim();

  let preset: AgentPreset;
  let source: ResolvedAgent['source'];
  if (requested) {
    preset = findPreset(requested);
    source = 'request';
  } else if (envCommand) {
    preset = {
      id: 'custom',
      label: `Custom (${envCommand})`,
      command: envCommand,
      args: parseEnvArgs(process.env.TRACEGATE_ACP_ARGS),
      description: '自定义 ACP agent 命令（TRACEGATE_ACP_COMMAND）。',
    };
    source = 'env-command';
  } else {
    preset = findPreset(cfg.acp.agent);
    source = cfg.acp.agent === DEFAULT_AGENT_ID ? 'default' : 'config';
  }

  const envCwd = (process.env.TRACEGATE_ACP_CWD ?? '').trim();
  const cwd = envCwd ? path.resolve(envCwd) : path.resolve(DATA_DIR, 'acp-work', preset.id);

  const inputTimeout = input.timeoutMs;
  const timeoutMs = typeof inputTimeout === 'number' && Number.isFinite(inputTimeout) && inputTimeout > 0
    ? inputTimeout
    : cfg.acp.timeoutMs;

  return { ...preset, cwd, timeoutMs, source };
}

export async function validateOpenAICompatibleEnv(config?: TraceGateConfig): Promise<OpenAICompatibilityStatus> {
  return validateOpenAIConfig(config ?? await getEffectiveConfig());
}
