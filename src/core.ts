import fs from 'node:fs/promises';
import path from 'node:path';
import { RECORDINGS_DIR, REPORT_DIR } from './constants.js';
import { enqueue } from './queue.js';
import type { Provider } from './agents.js';
import type { AcceptanceCheck, AcceptanceReport, ChangeItem } from './change.js';
import type { EvidenceMode, RequirementInput, ReviewManifest } from './review.js';
import { createReviewManifest, runDirFor } from './review-store.js';
import { scheduleReviewCapture } from './review-runner.js';

export interface RecordRequest {
  prompt?: string;
  url?: string;
  assert?: string;
  name?: string;
  headed?: boolean;
  timeoutMs?: number;
  viewport?: { width: number; height: number };
  metadata?: Record<string, unknown>;
  changes?: ChangeItem[];
  repoDir?: string;
  baseRef?: string;
  agent?: string;
  provider?: Provider;
  requirements?: RequirementInput[];
  evidence?: EvidenceMode;
}

export interface RecordArtifacts {
  video?: string;
  videos?: string[];
  screenshots?: string[];
  report?: string;
  caseYaml: string;
  finalScreenshot?: string;
  changeDoc: string;
  acceptance: string;
  manifest: string;
}

export interface RecordResult {
  id: string;
  reviewId?: string;
  reviewUrl?: string;
  review?: ReviewManifest;
  status: 'passed' | 'failed';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  request: RecordRequest;
  artifacts: RecordArtifacts;
  acceptance: AcceptanceReport;
  provider: Provider;
  agent?: { id: string; label: string; command: string; args: string[] };
  error?: string;
}

export { RECORDINGS_DIR, REPORT_DIR, enqueue };

/** 旧接口兼容包装：统一走逐需求评审引擎，等待采集完成（不等待人工确认）后返回机器检查摘要。 */
export async function recordFromPrompt(req: RecordRequest): Promise<RecordResult> {
  const created = await createReviewManifest(req);
  const review = await scheduleReviewCapture(created.id);
  const dir = runDirFor(review.id);

  const changes: ChangeItem[] = review.requirements.map((item) => ({
    scope: item.title,
    description: item.description || item.prompt || item.title,
    acceptance: item.acceptance,
  }));

  const checks: AcceptanceCheck[] = review.requirements.map((item) => {
    const passed = item.status === 'ready' && (!item.acceptance || item.autoCheck?.passed === true);
    const shot = item.evidenceAssets.find((a) => a.kind === 'screenshot');
    return {
      name: `${item.title}${item.acceptance ? `: ${item.acceptance}` : ''}`,
      kind: item.acceptance ? 'assert' : 'act',
      passed,
      detail: item.error || item.autoCheck?.detail,
      ...(shot ? { evidence: path.join(dir, shot.file) } : {}),
    };
  });

  const videoFiles = review.requirements
    .flatMap((item) => item.evidenceAssets.filter((a) => a.kind === 'video').map((a) => path.join(dir, a.file)));
  const shotFiles = review.requirements
    .flatMap((item) => item.evidenceAssets.filter((a) => a.kind === 'screenshot').map((a) => path.join(dir, a.file)));

  checks.push({
    name: '逐需求录屏/截图证据',
    kind: 'artifact',
    passed: videoFiles.length > 0 || shotFiles.length > 0,
  });

  const checksPassed = checks.filter((c) => c.passed).length;
  const checkPassRate = checks.length ? checksPassed / checks.length : 1;
  const withAcceptance = review.requirements.filter((i) => i.acceptance).length;
  const machinePassed = review.requirements.every((i) => i.status === 'ready' && (!i.acceptance || i.autoCheck?.passed));
  const finishedAt = review.finishedAt || new Date().toISOString();

  const artifacts: RecordArtifacts = {
    ...(videoFiles[0] ? { video: videoFiles[0] } : {}),
    ...(videoFiles.length ? { videos: videoFiles } : {}),
    ...(shotFiles.length ? { screenshots: shotFiles } : {}),
    caseYaml: path.join(dir, 'case.yaml'),
    ...(review.artifacts.report ? { report: path.join(dir, review.artifacts.report) } : {}),
    ...(shotFiles[0] ? { finalScreenshot: shotFiles[0] } : {}),
    changeDoc: path.join(dir, 'changes.md'),
    acceptance: path.join(dir, 'acceptance.json'),
    manifest: path.join(dir, 'manifest.json'),
  };

  const acceptance: AcceptanceReport = {
    status: machinePassed ? 'passed' : 'failed',
    score: Math.round(checkPassRate * 100),
    metrics: {
      durationMs: new Date(finishedAt).getTime() - new Date(review.startedAt).getTime(),
      actCompleted: review.requirements.every((i) => i.status !== 'failed'),
      checksTotal: checks.length,
      checksPassed,
      checkPassRate,
      changesTotal: review.requirements.length,
      changesWithAcceptance: withAcceptance,
      changeCoverage: review.requirements.length ? withAcceptance / review.requirements.length : 1,
      videoRecorded: videoFiles.length > 0,
      reportGenerated: Boolean(review.artifacts.report),
      caseGenerated: true,
    },
    checks,
    changes,
  };

  await fs.writeFile(artifacts.acceptance, JSON.stringify(acceptance, null, 2), 'utf8');

  return {
    id: review.id,
    reviewId: review.id,
    reviewUrl: `/?review=${encodeURIComponent(review.id)}`,
    review,
    status: acceptance.status,
    startedAt: review.startedAt,
    finishedAt,
    durationMs: acceptance.metrics.durationMs,
    request: req,
    artifacts,
    acceptance,
    provider: review.provider,
    ...(review.agent ? { agent: review.agent } : {}),
    ...(machinePassed ? {} : { error: review.requirements.filter((i) => i.status === 'failed').map((i) => `${i.title}: ${i.error || 'failed'}`).join('; ') || '部分自动断言未通过，请在验收看板确认' }),
  };
}
