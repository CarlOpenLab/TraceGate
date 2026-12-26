import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { enqueue, recordFromPrompt, RECORDINGS_DIR } from './core.js';
import { TIMELINE_FILE } from './change.js';
import { listAgents, resolveAgent } from './agents.js';
import { CONFIG_FILE, getEffectiveConfig, validateOpenAIConfig } from './config.js';
import fs from 'node:fs/promises';
import path from 'node:path';

const server = new McpServer({
  name: 'tracegate',
  version: '0.1.0',
});

server.registerTool(
  'record_screen',
  {
    title: 'Record a screen session from a prompt',
    description:
      'Use Midscene to visually execute a natural-language requirement in a browser while recording video, step-by-step HTML report and a replayable YAML case. Call this when another agent gives you a prompt that should be recorded. By default it uses the configured provider (Midscene OpenAI-compatible via baseUrl); optionally choose an ACP agent preset (see list_agents) or override the provider.',
    inputSchema: {
      prompt: z.string().describe('Natural-language requirement to execute and record'),
      url: z.string().optional().describe('Starting URL of the page'),
      assert: z.string().optional().describe('Expected visual state to assert after execution'),
      name: z.string().optional().describe('Friendly name for the generated case'),
      headed: z.boolean().optional().describe('Show the browser window'),
      timeoutMs: z.number().optional().describe('Overall timeout in milliseconds (default 180000)'),
      viewport: z.object({ width: z.number(), height: z.number() }).optional(),
      metadata: z.record(z.string(), z.unknown()).optional().describe('Caller agent / task context'),
      agent: z.string().optional().describe('ACP agent preset id (run list_agents to see available presets, e.g. codebuddy, opencode, claude-code, codex); only used when provider is acp'),
      provider: z.enum(['acp', 'openai-compatible']).optional().describe('Reasoning provider. Defaults to the saved config (openai-compatible). Use acp to let an external ACP agent act as the model.'),
      changes: z.array(z.object({
        scope: z.string().describe('模块/页面/功能范围'),
        description: z.string().describe('改了什么'),
        before: z.string().optional(),
        after: z.string().optional(),
        acceptance: z.string().optional().describe('该变更对应的验收断言，由 Midscene 逐条执行'),
        files: z.array(z.string()).optional(),
      })).optional().describe('本次变更清单'),
      repoDir: z.string().optional().describe('可选：git 仓库目录，自动采集 diff 作为变更项'),
      baseRef: z.string().optional().describe('git diff 对比基线，默认 HEAD~1'),
    },
  },
  async (args) => {
    try {
      const result = await enqueue(() => recordFromPrompt(args));
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
        isError: result.status === 'failed',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text' as const, text: `record_screen failed: ${msg}` }],
        isError: true,
      };
    }
  },
);

server.registerTool(
  'list_agents',
  {
    title: 'List available ACP agents and provider configuration',
    description: 'List the configured provider, OpenAI-compatible model settings (base URL, model name, whether the API key is set), ACP agent presets, and whether the active provider is ready.',
    inputSchema: {},
  },
  async () => {
    try {
      const config = await getEffectiveConfig();
      const check = validateOpenAIConfig(config);
      const currentAgent = config.provider === 'acp' ? await resolveAgent(undefined, config) : undefined;
      const agents = listAgents().map((a) => ({
        id: a.id,
        label: a.label,
        command: a.command,
        args: a.args,
        description: a.description,
        active: currentAgent?.id === a.id,
      }));
      const payload = {
        current: {
          provider: config.provider,
          agent: currentAgent?.id ?? null,
          label: currentAgent?.label ?? null,
          command: currentAgent ? `${currentAgent.command} ${currentAgent.args.join(' ')}`.trim() : null,
          model: config.provider === 'openai-compatible'
            ? {
                baseUrl: config.openaiCompatible.baseUrl || null,
                name: config.openaiCompatible.modelName || null,
                family: config.openaiCompatible.modelFamily || null,
                protocol: config.openaiCompatible.protocol,
                hasApiKey: Boolean(config.openaiCompatible.apiKey),
              }
            : null,
        },
        providers: ['acp', 'openai-compatible'],
        agents,
        openaiCompatible: check,
        configFile: CONFIG_FILE,
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text' as const, text: `list_agents failed: ${msg}` }], isError: true };
    }
  },
);

server.registerTool(
  'list_recordings',
  {
    title: 'List recorded sessions',
    description: 'List previous recordings with their artifact paths.',
    inputSchema: {},
  },
  async () => {
    const entries = await fs.readdir(RECORDINGS_DIR, { withFileTypes: true }).catch(() => []);
    const records = await Promise.all(
      entries
        .filter((e) => e.isDirectory())
        .map(async (e) => {
          try {
            return JSON.parse(await fs.readFile(path.join(RECORDINGS_DIR, e.name, 'manifest.json'), 'utf8'));
          } catch {
            return null;
          }
        }),
    );
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(records.filter(Boolean), null, 2) }],
    };
  },
);

server.registerTool(
  'get_timeline',
  {
    title: 'Get change acceptance document timeline',
    description: 'Return the accumulated change/acceptance document evolution across all recordings.',
    inputSchema: {},
  },
  async () => {
    const text = await fs.readFile(TIMELINE_FILE, 'utf8').catch(() => '');
    return { content: [{ type: 'text' as const, text }] };
  },
);

await server.connect(new StdioServerTransport());
