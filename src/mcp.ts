import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TIMELINE_FILE } from './change.js';
import { listAgents, resolveAgent } from './agents.js';
import { CONFIG_FILE, getEffectiveConfig, validateOpenAIConfig } from './config.js';
import { evidenceFileUrl } from './review-store.js';
import { isRequirementUnverified, requirementInputSchema } from './review.js';
import { localApiRequest, localServerBaseUrl, waitForReview, type ReviewViewPayload } from './local-server.js';
import fs from 'node:fs/promises';

const server = new McpServer({
  name: 'tracegate',
  version: '0.2.0',
});

function asText(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function reviewSummaryPayload(review: ReviewViewPayload) {
  const base = localServerBaseUrl();
  return {
    reviewId: review.id,
    name: review.name || null,
    reviewUrl: review.reviewUrl.startsWith('http') ? review.reviewUrl : `${base}${review.reviewUrl}`,
    status: review.status,
    counts: review.counts,
    requirements: review.requirements.map((item) => ({
      id: item.id,
      title: item.title,
      round: item.round,
      captureStatus: item.status,
      verdict: item.verdict,
      autoCheck: item.autoCheck ?? null,
      unverified: isRequirementUnverified(item),
      error: item.error ?? null,
      evidence: item.evidenceAssets.map((asset) => ({
        kind: asset.kind,
        round: asset.round,
        url: `${base}${evidenceFileUrl(review.id, asset.file)}`,
      })),
      comments: item.comments.map((c) => ({ author: c.author, text: c.text, createdAt: c.createdAt })),
    })),
  };
}

server.registerTool(
  'create_acceptance_review',
  {
    title: 'Create a requirement-by-requirement acceptance review board (Artideck Verify style)',
    description:
      'Break the work into a list of requirements and pass them in requirements[]. TraceGate opens ONE local review board listing every requirement and sequentially captures an independent screenshot and/or screen recording for each one. Returns reviewUrl IMMEDIATELY without blocking. Give reviewUrl to the human user so they can inspect screenshots/videos and Pass or Reject each requirement with comments. Typical loop: create_acceptance_review -> share reviewUrl with user -> wait_for_acceptance_review (or get_acceptance_review) -> fix rejected items in code -> rerun_acceptance_review -> repeat until all approved.',
    inputSchema: {
      name: z.string().optional().describe('Review board title'),
      url: z.string().optional().describe('Default starting URL for requirements that do not specify their own url'),
      evidence: z.enum(['both', 'screenshot', 'video']).optional().describe('Default evidence per requirement (default both = screenshot + video)'),
      requirements: z.array(requirementInputSchema).optional().describe('Structured requirement list. Each item needs title; prompt = browser action steps (falls back to description); acceptance = advisory Midscene assertion; evidence overrides board default; referenceImage = design mockup for side-by-side comparison; beforeImage = pre-fix screenshot for bug before/after comparison (local path, http URL or data URL)'),
      viewport: z.object({ width: z.number(), height: z.number() }).optional(),
      headed: z.boolean().optional(),
      timeoutMs: z.number().optional().describe('Per-requirement execution timeout in ms'),
      provider: z.enum(['acp', 'openai-compatible']).optional(),
      agent: z.string().optional(),
      prompt: z.string().optional().describe('Legacy shortcut: single requirement prompt when requirements is omitted'),
      assert: z.string().optional(),
      changes: z.array(z.object({
        scope: z.string(),
        description: z.string(),
        before: z.string().optional(),
        after: z.string().optional(),
        acceptance: z.string().optional(),
        files: z.array(z.string()).optional(),
      })).optional().describe('Legacy changes list converted to requirements'),
      repoDir: z.string().optional(),
      baseRef: z.string().optional(),
    },
  },
  async (args) => {
    try {
      const review = await localApiRequest<ReviewViewPayload>('/api/reviews', {
        method: 'POST',
        body: JSON.stringify(args),
      });
      return asText({
        reviewId: review.id,
        reviewUrl: review.reviewUrl,
        status: review.status,
        counts: review.counts,
        next: `把链接发给用户逐条确认：${review.reviewUrl}。随后调用 wait_for_acceptance_review 等待人工结论。`,
      });
    } catch (err) {
      return asText(`create_acceptance_review failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'get_acceptance_review',
  {
    title: 'Read per-requirement review verdicts, comments and evidence',
    description: 'Read the current board state: each requirement\'s human verdict (pending/approved/rejected), comments, advisory AI check result, and screenshot/video URLs.',
    inputSchema: {
      reviewId: z.string().describe('Review board ID returned by create_acceptance_review'),
    },
  },
  async ({ reviewId }) => {
    try {
      const review = await localApiRequest<ReviewViewPayload>(`/api/reviews/${encodeURIComponent(reviewId)}`);
      return asText(reviewSummaryPayload(review));
    } catch (err) {
      return asText(`get_acceptance_review failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'wait_for_acceptance_review',
  {
    title: 'Wait until the human finishes reviewing all requirements',
    description:
      'Poll the local TraceGate server until capture is idle AND every requirement has a human verdict (approved or rejected). Returns all verdicts and comments. On timeout returns the current snapshot with timedOut=true (not an error) so you can keep waiting or ask the user.',
    inputSchema: {
      reviewId: z.string().describe('Review board ID'),
      timeoutMs: z.number().optional().describe('Max wait time in ms (default 300000, max 1800000)'),
    },
  },
  async ({ reviewId, timeoutMs }) => {
    try {
      const { review, timedOut } = await waitForReview(reviewId, timeoutMs ?? 300_000);
      return asText({
        timedOut,
        note: timedOut
          ? '等待超时，仍有需求未被人为确认。可继续调用 wait_for_acceptance_review 或在对话中提醒用户查看链接。'
          : review.status === 'approved'
            ? '所有需求均已由用户确认通过（approved）。'
            : '用户评审已完成，存在被驳回需求。请根据 rejected 项的 comments 修改代码后调用 rerun_acceptance_review。',
        ...reviewSummaryPayload(review),
      });
    } catch (err) {
      return asText(`wait_for_acceptance_review failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'rerun_acceptance_review',
  {
    title: 'Re-capture rejected or specified requirements after fixes',
    description:
      'After fixing rejected items, call this to re-run ONLY the requested requirements (or all rejected ones when ids is omitted) on the SAME board. Each target round increments, prior evidence is archived into history, and its verdict resets to pending. Returns immediately (202); follow with wait_for_acceptance_review or tell the user to refresh the board.',
    inputSchema: {
      reviewId: z.string().describe('Review board ID'),
      ids: z.array(z.string()).optional().describe('Requirement ids to re-capture; omit to re-run all rejected requirements'),
    },
  },
  async ({ reviewId, ids }) => {
    try {
      const review = await localApiRequest<ReviewViewPayload>(`/api/reviews/${encodeURIComponent(reviewId)}/rerun`, {
        method: 'POST',
        body: JSON.stringify(ids ? { ids } : {}),
      });
      return asText({
        reviewId: review.id,
        reviewUrl: review.reviewUrl,
        status: review.status,
        rerun: review.requirements.filter((r) => r.status === 'queued').map((r) => r.id),
        next: '证据正在后台重新采集。页面会自动刷新；确认新证据请调用 wait_for_acceptance_review。',
      });
    } catch (err) {
      return asText(`rerun_acceptance_review failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'record_screen',
  {
    title: 'Record a screen session from a prompt (legacy synchronous wrapper)',
    description:
      'Legacy one-shot recording: executes a natural-language prompt via Midscene on the local TraceGate server and returns machine check results plus reviewUrl. Prefer create_acceptance_review for per-requirement screenshot/video evidence and human sign-off.',
    inputSchema: {
      prompt: z.string().describe('Natural-language requirement to execute and record'),
      url: z.string().optional().describe('Starting URL of the page'),
      assert: z.string().optional().describe('Expected visual state to assert after execution'),
      name: z.string().optional(),
      headed: z.boolean().optional(),
      timeoutMs: z.number().optional(),
      viewport: z.object({ width: z.number(), height: z.number() }).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      agent: z.string().optional(),
      provider: z.enum(['acp', 'openai-compatible']).optional(),
      changes: z.array(z.object({
        scope: z.string(),
        description: z.string(),
        before: z.string().optional(),
        after: z.string().optional(),
        acceptance: z.string().optional(),
        files: z.array(z.string()).optional(),
      })).optional(),
      repoDir: z.string().optional(),
      baseRef: z.string().optional(),
    },
  },
  async (args) => {
    try {
      const result = await localApiRequest<Record<string, unknown>>('/api/record', {
        method: 'POST',
        body: JSON.stringify(args),
      });
      const { review, ...rest } = result;
      void review;
      return asText(rest, rest.status === 'failed');
    } catch (err) {
      return asText(`record_screen failed: ${err instanceof Error ? err.message : String(err)}`, true);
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
          command: currentAgent ? `${currentAgent.command} ${currentAgent.args.join(' ')}` : null,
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
      return asText(payload);
    } catch (err) {
      return asText(`list_agents failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'list_recordings',
  {
    title: 'List recorded sessions and review boards',
    description: 'List previous review boards and legacy recordings (newest first).',
    inputSchema: {},
  },
  async () => {
    try {
      return asText(await localApiRequest('/api/records'));
    } catch (err) {
      return asText(`list_recordings failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  },
);

server.registerTool(
  'get_timeline',
  {
    title: 'Get change acceptance document timeline',
    description: 'Return the accumulated change/acceptance document evolution across recordings.',
    inputSchema: {},
  },
  async () => {
    const text = await fs.readFile(TIMELINE_FILE, 'utf8').catch(() => '');
    return asText(text);
  },
);

await server.connect(new StdioServerTransport());
