import crypto from 'node:crypto';
import { z } from 'zod';
import { SERVER } from './constants.js';
import type { ChangeItem } from './change.js';
import type { Provider } from './config.js';

export type EvidenceMode = 'both' | 'screenshot' | 'video';
export type Verdict = 'pending' | 'approved' | 'rejected';
export type ItemCaptureStatus = 'queued' | 'running' | 'ready' | 'failed';
export type ReviewStatus = 'capturing' | 'in_review' | 'changes_requested' | 'approved';

export const EVIDENCE_MODES: EvidenceMode[] = ['both', 'screenshot', 'video'];
export const VERDICTS: Verdict[] = ['pending', 'approved', 'rejected'];
export const ID_RE = /^[A-Za-z0-9-]+$/;
export const REQ_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
export const EVIDENCE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}-r[0-9]+\.(png|webm)$/i;
export const REF_FILE_RE = /^(ref|before)-[A-Za-z0-9_-]{1,80}\.(png|jpe?g|webp|gif)$/i;

export class ReviewValidationError extends Error {}

export interface RequirementInput {
  id?: string;
  title: string;
  description?: string;
  prompt?: string;
  url?: string;
  acceptance?: string;
  evidence?: EvidenceMode;
  referenceImage?: string;
  beforeImage?: string;
  timeoutMs?: number;
}

export interface CreateReviewInput {
  name?: string;
  url?: string;
  evidence?: EvidenceMode;
  requirements?: RequirementInput[];
  viewport?: { width: number; height: number };
  headed?: boolean;
  timeoutMs?: number;
  provider?: Provider;
  agent?: string;
  metadata?: Record<string, unknown>;
  prompt?: string;
  assert?: string;
  changes?: ChangeItem[];
  repoDir?: string;
  baseRef?: string;
}

export interface EvidenceAsset {
  kind: 'screenshot' | 'video';
  file: string;
  round: number;
}

export interface AutoCheckResult {
  passed: boolean;
  detail?: string;
}

export interface ReviewComment {
  id: string;
  author: string;
  text: string;
  createdAt: string;
}

export interface RequirementHistoryEntry {
  round: number;
  capturedAt: string;
  evidenceAssets: EvidenceAsset[];
  autoCheck?: AutoCheckResult;
}

export interface RequirementReviewItem {
  id: string;
  title: string;
  description?: string;
  prompt?: string;
  url?: string;
  acceptance?: string;
  evidence: EvidenceMode;
  referenceImage?: string;
  referenceImageFile?: string;
  beforeImage?: string;
  beforeImageFile?: string;
  timeoutMs: number;
  status: ItemCaptureStatus;
  verdict: Verdict;
  round: number;
  autoCheck?: AutoCheckResult;
  evidenceAssets: EvidenceAsset[];
  history: RequirementHistoryEntry[];
  comments: ReviewComment[];
  error?: string;
  reviewedAt?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ReviewManifest {
  schemaVersion: 2;
  kind: 'acceptance-review';
  id: string;
  name?: string;
  url?: string;
  evidence: EvidenceMode;
  startedAt: string;
  finishedAt?: string;
  updatedAt: string;
  viewport: { width: number; height: number };
  headed?: boolean;
  provider: Provider;
  agent?: { id: string; label: string; command: string; args: string[] };
  metadata?: Record<string, unknown>;
  requirements: RequirementReviewItem[];
  artifacts: {
    manifest: string;
    report?: string;
    changeDoc?: string;
    caseYaml?: string;
  };
}

export interface ReviewCounts {
  total: number;
  approved: number;
  rejected: number;
  pending: number;
  failed: number;
  unverified: number;
}

export interface ReviewSummary {
  status: ReviewStatus;
  counts: ReviewCounts;
}

export const requirementInputSchema = z.object({
  id: z.string().regex(REQ_ID_RE, 'id 只能包含字母、数字、_、-，且不超过 80 字符').optional(),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(10_000).optional(),
  prompt: z.string().max(10_000).optional(),
  url: z.string().max(2000).optional(),
  acceptance: z.string().max(5000).optional(),
  evidence: z.enum(['both', 'screenshot', 'video']).optional(),
  referenceImage: z.string().max(20_000_000).optional(),
  beforeImage: z.string().max(20_000_000).optional(),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
});

export const createReviewInputSchema = z.object({
  name: z.string().max(500).optional(),
  url: z.string().max(2000).optional(),
  evidence: z.enum(['both', 'screenshot', 'video']).optional(),
  requirements: z.array(requirementInputSchema).min(1).max(100).optional(),
  viewport: z.object({ width: z.number().int().min(320).max(7680), height: z.number().int().min(240).max(4320) }).optional(),
  headed: z.boolean().optional(),
  timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  provider: z.enum(['acp', 'openai-compatible']).optional(),
  agent: z.string().max(100).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().max(20_000).optional(),
  assert: z.string().max(5000).optional(),
  changes: z.array(z.object({
    scope: z.string(),
    description: z.string(),
    before: z.string().optional(),
    after: z.string().optional(),
    acceptance: z.string().optional(),
    files: z.array(z.string()).optional(),
  })).optional(),
  repoDir: z.string().max(2000).optional(),
  baseRef: z.string().max(500).optional(),
});

function cleanText(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function validTimeout(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 3_600_000) {
    throw new ReviewValidationError(`${label} 必须是 1 ~ 3600000 之间的毫秒数`);
  }
  return Math.round(value);
}

export function assertEvidenceMode(value: unknown, label = 'evidence'): EvidenceMode | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (EVIDENCE_MODES as string[]).includes(value)) return value as EvidenceMode;
  throw new ReviewValidationError(`${label} 必须是 both、screenshot 或 video`);
}

/** 把 requirements / 旧 changes / 旧 prompt 统一归一化为需求列表（纯函数，便于测试）。 */
export function normalizeRequirements(
  input: CreateReviewInput,
  extraChanges: ChangeItem[] = [],
): Omit<RequirementReviewItem, 'referenceImageFile'>[] {
  const defaultEvidence = assertEvidenceMode(input.evidence) ?? 'both';
  const defaultTimeout = validTimeout(input.timeoutMs, 'timeoutMs') ?? SERVER.TIMEOUT_MS;
  const drafts: RequirementInput[] = [];

  if (Array.isArray(input.requirements) && input.requirements.length > 0) {
    for (const item of input.requirements) {
      if (!item || typeof item.title !== 'string' || !item.title.trim()) {
        throw new ReviewValidationError('每条需求的 title 不能为空');
      }
      drafts.push(item);
    }
  } else if (Array.isArray(input.changes) && input.changes.length > 0) {
    for (const c of input.changes) {
      drafts.push({
        title: c.scope?.trim() || '变更项',
        description: [c.description, c.before ? `变更前：${c.before}` : '', c.after ? `变更后：${c.after}` : ''].filter(Boolean).join('\n'),
        prompt: c.description,
        acceptance: c.acceptance,
      });
    }
  } else if (cleanText(input.prompt)) {
    const prompt = cleanText(input.prompt)!;
    drafts.push({
      title: cleanText(input.name) || prompt.slice(0, 60),
      description: input.name && input.name !== prompt ? prompt : undefined,
      prompt,
      acceptance: input.assert,
    });
  }

  for (const c of extraChanges) {
    drafts.push({
      title: c.scope?.trim() || 'git diff',
      description: [c.description, c.files?.length ? `涉及文件：${c.files.join(', ')}` : ''].filter(Boolean).join('\n'),
      prompt: c.acceptance ? c.description : undefined,
      acceptance: c.acceptance,
    });
  }

  if (drafts.length === 0) {
    throw new ReviewValidationError('至少需要提供一条 requirements 需求，或兼容参数 prompt / changes');
  }
  if (drafts.length > 100) {
    throw new ReviewValidationError('单次评审最多 100 条需求');
  }

  const seen = new Set<string>();
  return drafts.map((raw, index) => {
    const id = raw.id?.trim() || `req-${index + 1}`;
    if (!REQ_ID_RE.test(id)) {
      throw new ReviewValidationError(`非法需求 id "${id}"：只能包含字母、数字、_、-，且不超过 80 字符`);
    }
    if (seen.has(id)) throw new ReviewValidationError(`需求 id 重复：${id}`);
    seen.add(id);

    const title = raw.title.trim();
    const description = cleanText(raw.description);
    const prompt = cleanText(raw.prompt) ?? cleanText(description);
    const evidence = assertEvidenceMode(raw.evidence, `${id}.evidence`) ?? defaultEvidence;
    const timeoutMs = validTimeout(raw.timeoutMs, `${id}.timeoutMs`) ?? defaultTimeout;

    return {
      id,
      title,
      ...(description ? { description } : {}),
      ...(prompt ? { prompt } : {}),
      ...(cleanText(raw.url) || cleanText(input.url) ? { url: cleanText(raw.url) || cleanText(input.url) } : {}),
      ...(cleanText(raw.acceptance) ? { acceptance: cleanText(raw.acceptance) } : {}),
      evidence,
      ...(cleanText(raw.referenceImage) ? { referenceImage: cleanText(raw.referenceImage) } : {}),
      ...(cleanText(raw.beforeImage) ? { beforeImage: cleanText(raw.beforeImage) } : {}),
      timeoutMs,
      status: 'queued',
      verdict: 'pending',
      round: 1,
      evidenceAssets: [],
      history: [],
      comments: [],
    };
  });
}

export function isRequirementUnverified(item: RequirementReviewItem): boolean {
  return item.status === 'failed' || item.autoCheck?.passed === false;
}

export function summarizeReview(manifest: Pick<ReviewManifest, 'requirements'>): ReviewSummary {
  const items = manifest.requirements;
  const counts: ReviewCounts = {
    total: items.length,
    approved: items.filter((i) => i.verdict === 'approved').length,
    rejected: items.filter((i) => i.verdict === 'rejected').length,
    pending: items.filter((i) => i.verdict === 'pending').length,
    failed: items.filter((i) => i.status === 'failed').length,
    unverified: items.filter(isRequirementUnverified).length,
  };
  const anyActive = items.some((i) => i.status === 'queued' || i.status === 'running');
  const status: ReviewStatus = anyActive
    ? 'capturing'
    : counts.rejected > 0
      ? 'changes_requested'
      : counts.total > 0 && counts.approved === counts.total
        ? 'approved'
        : 'in_review';
  return { status, counts };
}

export function isReviewSettled(manifest: Pick<ReviewManifest, 'requirements'>): boolean {
  return manifest.requirements.every((i) => (i.status !== 'queued' && i.status !== 'running') && i.verdict !== 'pending');
}

export function applyRequirementReview(
  item: RequirementReviewItem,
  input: { verdict?: Verdict; comment?: string; author?: string },
  now = new Date().toISOString(),
): RequirementReviewItem {
  if (input.verdict !== undefined && !(VERDICTS as string[]).includes(input.verdict)) {
    throw new ReviewValidationError(`非法 verdict: ${String(input.verdict)}`);
  }
  const commentText = cleanText(input.comment);
  const next: RequirementReviewItem = { ...item, comments: [...item.comments] };
  if (input.verdict !== undefined) {
    next.verdict = input.verdict;
    if (input.verdict === 'pending') delete next.reviewedAt;
    else next.reviewedAt = now;
  }
  if (commentText) {
    next.comments.push({
      id: crypto.randomBytes(6).toString('hex'),
      author: cleanText(input.author) || 'reviewer',
      text: commentText,
      createdAt: now,
    });
  }
  return next;
}

export function prepareRerun(
  manifest: ReviewManifest,
  ids?: string[],
  now = new Date().toISOString(),
): { manifest: ReviewManifest; ids: string[] } {
  const requested = ids && ids.length > 0 ? [...new Set(ids)] : manifest.requirements.filter((i) => i.verdict === 'rejected').map((i) => i.id);
  if (requested.length === 0) throw new ReviewValidationError('没有需要重跑的需求（未指定 ids 且当前没有被驳回项）');

  const byId = new Map(manifest.requirements.map((i) => [i.id, i]));
  for (const id of requested) {
    const item = byId.get(id);
    if (!item) throw new ReviewValidationError(`需求不存在: ${id}`);
    if (item.status === 'queued' || item.status === 'running') {
      throw new ReviewValidationError(`需求 ${id} 正在排队或录制中，请等待当前采集结束后再重跑`);
    }
  }

  const target = new Set(requested);
  const requirements = manifest.requirements.map((item) => {
    if (!target.has(item.id)) return item;
    const next = { ...item, status: 'queued' as ItemCaptureStatus, verdict: 'pending' as Verdict };
    delete next.reviewedAt;
    delete next.error;
    return next;
  });
  return {
    manifest: { ...manifest, requirements, updatedAt: now, finishedAt: undefined },
    ids: requested,
  };
}

export function applyCaptureResult(
  item: RequirementReviewItem,
  result: {
    round: number;
    status: 'ready' | 'failed';
    autoCheck?: AutoCheckResult;
    error?: string;
    evidenceAssets: EvidenceAsset[];
    startedAt: string;
    finishedAt: string;
  },
): RequirementReviewItem {
  const history = [...item.history];
  if (item.finishedAt || item.evidenceAssets.length > 0) {
    history.push({
      round: item.round,
      capturedAt: item.finishedAt || result.finishedAt,
      evidenceAssets: item.evidenceAssets,
      ...(item.autoCheck ? { autoCheck: item.autoCheck } : {}),
    });
  }
  const next: RequirementReviewItem = {
    ...item,
    round: result.round,
    status: result.status,
    evidenceAssets: result.evidenceAssets,
    history,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
  };
  if (result.autoCheck) next.autoCheck = result.autoCheck;
  else delete next.autoCheck;
  if (result.error) next.error = result.error;
  else delete next.error;
  return next;
}

function yamlScalar(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
}

export function buildReviewCaseYaml(manifest: ReviewManifest): string {
  const lines = ['# Generated by TraceGate', `# Review: ${manifest.id}`, 'cases:'];
  for (const item of manifest.requirements) {
    const targetUrl = item.url || manifest.url;
    lines.push(`  - name: ${yamlScalar(`${item.id} ${item.title}`)}`);
    if (targetUrl) lines.push(`    steps:`, `      - gotoUrl: ${yamlScalar(targetUrl)}`);
    else lines.push(`    steps:`);
    if (item.prompt) lines.push(`      - act: ${yamlScalar(item.prompt)}`);
    if (item.acceptance) lines.push(`      - assert: ${yamlScalar(item.acceptance)}`);
  }
  return lines.join('\n') + '\n';
}

export function buildReviewMarkdown(manifest: ReviewManifest, baseUrl = ''): string {
  const summary = summarizeReview(manifest);
  const statusLabel: Record<ReviewStatus, string> = {
    capturing: '采集中',
    in_review: '待人工确认',
    changes_requested: '有驳回待修改',
    approved: '全部通过',
  };
  const verdictLabel: Record<Verdict, string> = { pending: '待确认', approved: '已通过', rejected: '已驳回' };
  const lines = [
    `# 需求验收记录 — ${manifest.name || manifest.id}`,
    '',
    `- 记录 ID: \`${manifest.id}\``,
    `- 整体状态: **${statusLabel[summary.status]}**（通过 ${summary.counts.approved}/${summary.counts.total}，驳回 ${summary.counts.rejected}，待确认 ${summary.counts.pending}）`,
    `- 起始时间: ${manifest.startedAt}${manifest.finishedAt ? ` ~ ${manifest.finishedAt}` : ''}`,
    '',
    '## 逐需求结论',
    '',
    '| # | 需求 | 采集状态 | AI 参考断言 | 人工结论 | 轮次 | 证据 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  manifest.requirements.forEach((item, index) => {
    const links = item.evidenceAssets.map((a) => {
      const href = baseUrl ? `${baseUrl}/files/${manifest.id}/${a.file}` : a.file;
      return `[${a.kind === 'screenshot' ? '截图' : '录屏'} R${a.round}](${href})`;
    }).join(' / ') || '-';
    const ai = item.autoCheck ? (item.autoCheck.passed ? 'PASS' : 'FAIL') : '未设置';
    lines.push(`| ${index + 1} | ${item.title.replace(/\|/g, '\\|')} | ${item.status} | ${ai} | ${verdictLabel[item.verdict]} | R${item.round} | ${links} |`);
  });

  const unverified = manifest.requirements.filter(isRequirementUnverified);
  lines.push('', '## 未能验证 / 需注意项', '');
  if (unverified.length === 0) lines.push('- 无');
  for (const item of unverified) {
    lines.push(`- **${item.title}**: ${item.error || item.autoCheck?.detail || '未配置 AI 断言，需人工确认'}`);
  }

  lines.push('', '## 评论记录', '');
  const commented = manifest.requirements.filter((i) => i.comments.length > 0);
  if (commented.length === 0) lines.push('- 无');
  for (const item of commented) {
    lines.push(`### ${item.title}`, '');
    for (const c of item.comments) lines.push(`- [${c.createdAt}] ${c.author}: ${c.text}`);
    lines.push('');
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
