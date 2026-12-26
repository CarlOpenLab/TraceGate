import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { applyConfig, ACP, BROWSER_PROFILE_DIR, REPORT_DIR, SERVER } from './constants.js';
import { AcpClient, createAcpOpenAIClient } from './acp.js';
import { getEffectiveConfig } from './config.js';
import { resolveAgent } from './agents.js';
import { enqueue } from './queue.js';
import {
  applyCaptureResult,
  ReviewValidationError,
  type AutoCheckResult,
  type EvidenceAsset,
  type ReviewManifest,
  type RequirementReviewItem,
} from './review.js';
import {
  markRequirementsForRerun,
  readReview,
  requireReview,
  runDirFor,
  updateReview,
} from './review-store.js';

interface CaptureAgent {
  act: (prompt: string, options?: { abortSignal?: AbortSignal }) => Promise<unknown>;
  assert: (assertion: string) => Promise<unknown>;
  destroy: () => Promise<void>;
}

interface ModelSessionConfig {
  modelConfig: Record<string, string>;
  acp?: AcpClient;
}

const activeBatches = new Map<string, Promise<ReviewManifest>>();
const reservedBatches = new Set<string>();

export function isReviewCaptureActive(reviewId: string): boolean {
  return activeBatches.has(reviewId) || reservedBatches.has(reviewId);
}

async function buildModelSession(review: ReviewManifest): Promise<ModelSessionConfig> {
  const config = await getEffectiveConfig();
  if (review.provider === 'acp') {
    const resolvedAgent = await resolveAgent({
      agent: review.agent?.id && review.agent.id !== 'custom' ? review.agent.id : undefined,
      timeoutMs: config.acp.timeoutMs,
    }, config);
    const acp = await AcpClient.create({
      command: resolvedAgent.command,
      args: resolvedAgent.args,
      cwd: resolvedAgent.cwd,
      timeoutMs: resolvedAgent.timeoutMs,
    });
    return {
      acp,
      modelConfig: {
        MIDSCENE_MODEL_NAME: ACP.MODEL_NAME,
        MIDSCENE_MODEL_BASE_URL: ACP.BASE_URL,
        MIDSCENE_MODEL_API_KEY: ACP.API_KEY,
        MIDSCENE_MODEL_FAMILY: ACP.MODEL_FAMILY,
        MIDSCENE_MODEL_PROTOCOL: ACP.PROTOCOL,
      },
    };
  }
  return {
    modelConfig: {
      MIDSCENE_MODEL_NAME: config.openaiCompatible.modelName,
      MIDSCENE_MODEL_BASE_URL: config.openaiCompatible.baseUrl,
      MIDSCENE_MODEL_API_KEY: config.openaiCompatible.apiKey,
      MIDSCENE_MODEL_PROTOCOL: config.openaiCompatible.protocol,
      ...(config.openaiCompatible.modelFamily ? { MIDSCENE_MODEL_FAMILY: config.openaiCompatible.modelFamily } : {}),
    },
  };
}

async function findNewestReport(since: number): Promise<string | undefined> {
  if (!existsSync(REPORT_DIR)) return undefined;
  const entries = await fs.readdir(REPORT_DIR, { withFileTypes: true });
  const candidates = await Promise.all(
    entries
      .filter((e) => e.isFile() && e.name.endsWith('.html'))
      .map(async (e) => {
        const full = path.join(REPORT_DIR, e.name);
        const stat = await fs.stat(full);
        return { full, mtimeMs: stat.mtimeMs };
      }),
  );
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.find((c) => c.mtimeMs >= since)?.full;
}

function replaceItem(manifest: ReviewManifest, nextItem: RequirementReviewItem): ReviewManifest {
  return {
    ...manifest,
    requirements: manifest.requirements.map((item) => (item.id === nextItem.id ? nextItem : item)),
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function captureOneRequirement(
  context: BrowserContext,
  review: ReviewManifest,
  item: RequirementReviewItem,
  itemRound: number,
  session: ModelSessionConfig,
  createAgent: (page: Page, modelConfig: Record<string, string>, options?: unknown) => CaptureAgent,
): Promise<{ status: 'ready' | 'failed'; autoCheck?: AutoCheckResult; error?: string; evidenceAssets: EvidenceAsset[] }> {
  const runDir = runDirFor(review.id);
  const evidenceAssets: EvidenceAsset[] = [];
  let page: Page | undefined;
  let agent: CaptureAgent | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gotoError: string | undefined;
  let actError: string | undefined;
  let fatalError: string | undefined;
  let videoError: string | undefined;
  let assertResult: AutoCheckResult | undefined;
  const wantsVideo = item.evidence !== 'screenshot';
  const wantsShot = item.evidence !== 'video';

  try {
    page = await context.newPage();
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(new Error('recording timed out')), item.timeoutMs);

    const targetUrl = item.url || review.url;
    if (targetUrl) {
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      } catch (err) {
        gotoError = messageOf(err);
      }
    }

    if (!gotoError && (item.prompt || item.acceptance)) {
      const activeAgent = createAgent(
        page,
        session.modelConfig,
        session.acp ? { createOpenAIClient: createAcpOpenAIClient(session.acp) } : undefined,
      );
      agent = activeAgent;

      if (item.prompt) {
        try {
          await activeAgent.act(item.prompt, { abortSignal: controller.signal });
        } catch (err) {
          actError = messageOf(err);
        }
      }

      if (!actError && item.acceptance) {
        try {
          await activeAgent.assert(item.acceptance);
          assertResult = { passed: true };
        } catch (err) {
          assertResult = { passed: false, detail: messageOf(err) };
        }
      }
    }

    if (wantsShot || gotoError || actError || fatalError) {
      const shotName = `${item.id}-r${itemRound}.png`;
      try {
        await page.screenshot({ path: path.join(runDir, shotName) });
        evidenceAssets.push({ kind: 'screenshot', file: shotName, round: itemRound });
      } catch (err) {
        fatalError = messageOf(err);
      }
    }
  } catch (err) {
    fatalError = messageOf(err);
    if (page) {
      const shotName = `${item.id}-r${itemRound}.png`;
      await page.screenshot({ path: path.join(runDir, shotName) }).then(() => {
        if (!evidenceAssets.some((a) => a.file === shotName)) {
          evidenceAssets.push({ kind: 'screenshot', file: shotName, round: itemRound });
        }
      }).catch(() => undefined);
    }
  } finally {
    if (timer) clearTimeout(timer);
    const video = wantsVideo ? page?.video() ?? undefined : undefined;
    await agent?.destroy().catch(() => undefined);
    if (page) await page.close().catch(() => undefined);
    if (video) {
      const videoName = `${item.id}-r${itemRound}.webm`;
      try {
        await video.saveAs(path.join(runDir, videoName));
        if (existsSync(path.join(runDir, videoName))) {
          evidenceAssets.push({ kind: 'video', file: videoName, round: itemRound });
        }
      } catch (err) {
        videoError = messageOf(err);
      }
    }
  }

  const hasShot = evidenceAssets.some((a) => a.kind === 'screenshot');
  const hasVideo = evidenceAssets.some((a) => a.kind === 'video');
  const evidenceComplete = (wantsShot ? hasShot : true) && (wantsVideo ? hasVideo : true);
  const hardError = gotoError || fatalError || actError || videoError;
  const ok = !hardError && evidenceComplete;
  const error = hardError
    ? (gotoError ? `页面打开失败: ${gotoError}` : undefined) ?? (actError ? `act 执行失败: ${actError}` : undefined) ?? fatalError ?? videoError
    : !evidenceComplete
      ? '期望的证据文件未生成完整'
      : undefined;

  const autoCheck: AutoCheckResult | undefined = item.acceptance
    ? assertResult ?? { passed: false, detail: error || '未执行自动断言' }
    : undefined;

  return {
    status: ok ? 'ready' : 'failed',
    ...(autoCheck ? { autoCheck } : {}),
    ...(error ? { error } : {}),
    evidenceAssets,
  };
}

export async function runReviewCapture(reviewId: string, ids?: string[]): Promise<ReviewManifest> {
  const initial = await requireReview(reviewId);
  const wanted = ids && ids.length > 0 ? new Set(ids) : undefined;
  const targets = initial.requirements.filter((item) => item.status === 'queued' && (!wanted || wanted.has(item.id)));
  if (targets.length === 0) return initial;

  const startedMs = Date.now();
  const runDir = runDirFor(reviewId);
  const videoDir = path.join(runDir, 'video');
  let context: BrowserContext | undefined;
  let session: ModelSessionConfig | undefined;

  try {
    applyConfig();
    const { PlaywrightPageAgent } = await import('@midscene/web/playwright');
    session = await buildModelSession(initial);

    const headless = initial.headed ? false : SERVER.HEADLESS;
    const needVideo = targets.some((item) => item.evidence !== 'screenshot');
    context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
      headless,
      viewport: initial.viewport,
      ...(needVideo ? { recordVideo: { dir: videoDir, size: initial.viewport } } : {}),
    });
    for (const p of context.pages()) await p.close().catch(() => undefined);

    for (const target of targets) {
      const currentManifest = await readReview(reviewId);
      const freshItem = currentManifest?.requirements.find((i) => i.id === target.id);
      if (!freshItem || freshItem.status !== 'queued') continue;

      const itemRound = freshItem.finishedAt || freshItem.evidenceAssets.length > 0 ? freshItem.round + 1 : freshItem.round;
      const itemStartedAt = new Date().toISOString();
      await updateReview(reviewId, (m) => ({
        ...m,
        requirements: m.requirements.map((r) => r.id === freshItem.id
          ? { ...r, status: 'running', startedAt: itemStartedAt }
          : r),
      }));

      let result: Awaited<ReturnType<typeof captureOneRequirement>>;
      try {
        result = await captureOneRequirement(context, initial, freshItem, itemRound, session, (page, modelConfig, options) => {
          return new PlaywrightPageAgent(page, { modelConfig, ...((options as object) || {}) }) as never;
        });
      } catch (err) {
        result = { status: 'failed', error: messageOf(err), evidenceAssets: [] };
      }

      await updateReview(reviewId, (m) => {
        const cur = m.requirements.find((i) => i.id === freshItem.id);
        if (!cur) return m;
        return replaceItem(m, applyCaptureResult(cur, {
          ...result,
          round: itemRound,
          startedAt: itemStartedAt,
          finishedAt: new Date().toISOString(),
        }));
      });
    }
  } catch (err) {
    const msg = messageOf(err);
    await updateReview(reviewId, (m) => ({
      ...m,
      requirements: m.requirements.map((item) => {
        if (!targets.some((t) => t.id === item.id) || item.status !== 'queued') return item;
        return { ...item, status: 'failed' as const, error: msg };
      }),
    }));
  } finally {
    if (context) await context.close().catch(() => undefined);
    await session?.acp?.close().catch(() => undefined);
    await fs.rm(videoDir, { recursive: true, force: true }).catch(() => undefined);

    const report = await findNewestReport(startedMs - 2000);
    let reportCopied = false;
    if (report) {
      await fs.copyFile(report, path.join(runDir, 'report.html')).then(() => { reportCopied = true; }).catch(() => undefined);
    }

    await updateReview(reviewId, (m) => {
      const stillActive = m.requirements.some((i) => i.status === 'queued' || i.status === 'running');
      const next: ReviewManifest = {
        ...m,
        artifacts: reportCopied ? { ...m.artifacts, report: 'report.html' } : m.artifacts,
      };
      if (!stillActive) next.finishedAt = new Date().toISOString();
      return next;
    }).catch(() => undefined);
  }

  return requireReview(reviewId);
}

export function scheduleReviewCapture(reviewId: string, ids?: string[]): Promise<ReviewManifest> {
  if (activeBatches.has(reviewId)) {
    throw new ReviewValidationError('该评审已有采集任务正在运行，请等待完成后再操作');
  }
  reservedBatches.delete(reviewId);
  const promise = enqueue(() => runReviewCapture(reviewId, ids));
  activeBatches.set(reviewId, promise);
  const cleanup = () => {
    if (activeBatches.get(reviewId) === promise) activeBatches.delete(reviewId);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

export async function startReviewRerun(
  reviewId: string,
  ids?: string[],
): Promise<{ manifest: ReviewManifest; ids: string[] }> {
  if (isReviewCaptureActive(reviewId)) {
    throw new ReviewValidationError('该评审正在采集/重跑中，请等待当前批次结束');
  }
  reservedBatches.add(reviewId);
  try {
    const { manifest, ids: targetIds } = await markRequirementsForRerun(reviewId, ids);
    scheduleReviewCapture(reviewId, targetIds).catch(() => undefined);
    return { manifest, ids: targetIds };
  } catch (err) {
    reservedBatches.delete(reviewId);
    throw err;
  }
}
