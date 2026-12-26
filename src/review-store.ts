import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { RECORDINGS_DIR, REPORT_DIR } from './constants.js';
import { collectChanges } from './change.js';
import {
  ConfigValidationError,
  getEffectiveConfig,
  validateOpenAIConfig,
} from './config.js';
import { resolveAgent, resolveProvider } from './agents.js';
import {
  applyRequirementReview,
  buildReviewCaseYaml,
  buildReviewMarkdown,
  createReviewInputSchema,
  ID_RE,
  normalizeRequirements,
  prepareRerun,
  summarizeReview,
  ReviewValidationError,
  type CreateReviewInput,
  type ReviewManifest,
  type RequirementReviewItem,
  type Verdict,
} from './review.js';

export { RECORDINGS_DIR, REPORT_DIR };

export function runDirFor(id: string): string {
  if (!ID_RE.test(id)) throw new ReviewValidationError('非法记录 ID');
  return path.join(RECORDINGS_DIR, id);
}

export function manifestPathFor(id: string): string {
  return path.join(runDirFor(id), 'manifest.json');
}

export function evidenceFileUrl(reviewId: string, file: string): string {
  return `/files/${encodeURIComponent(reviewId)}/${encodeURIComponent(file)}`;
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

async function writeReviewFiles(manifest: ReviewManifest): Promise<void> {
  const dir = runDirFor(manifest.id);
  await writeJsonAtomic(manifestPathFor(manifest.id), manifest);
  await fs.writeFile(path.join(dir, 'changes.md'), buildReviewMarkdown(manifest), 'utf8');
}

export async function writeCaseYamlFile(manifest: ReviewManifest): Promise<void> {
  const dir = runDirFor(manifest.id);
  const file = path.join(dir, 'case.yaml');
  await fs.writeFile(file, buildReviewCaseYaml(manifest), 'utf8');
}

export async function readReview(id: string): Promise<ReviewManifest | null> {
  if (!ID_RE.test(id)) return null;
  try {
    const raw = JSON.parse(await fs.readFile(manifestPathFor(id), 'utf8')) as Partial<ReviewManifest>;
    if (raw && raw.schemaVersion === 2 && raw.kind === 'acceptance-review' && Array.isArray(raw.requirements)) {
      return raw as ReviewManifest;
    }
    return null;
  } catch {
    return null;
  }
}

export async function requireReview(id: string): Promise<ReviewManifest> {
  const manifest = await readReview(id);
  if (!manifest) throw new ReviewNotFoundError(id);
  return manifest;
}

export class ReviewNotFoundError extends Error {
  constructor(id: string) {
    super(`评审记录不存在: ${id}`);
  }
}

const reviewTails = new Map<string, Promise<unknown>>();

function withReviewLock<T>(id: string, task: () => Promise<T>): Promise<T> {
  const prev = reviewTails.get(id) ?? Promise.resolve();
  const next = prev.then(task, task);
  const settled = next.catch(() => undefined);
  reviewTails.set(id, settled);
  void settled.finally(() => {
    if (reviewTails.get(id) === settled) reviewTails.delete(id);
  });
  return next;
}

export async function updateReview(
  id: string,
  mutator: (current: ReviewManifest) => ReviewManifest | Promise<ReviewManifest>,
): Promise<ReviewManifest> {
  return withReviewLock(id, async () => {
    const current = await requireReview(id);
    const next = await mutator(current);
    next.updatedAt = new Date().toISOString();
    await writeReviewFiles(next);
    return next;
  });
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

async function materializeReferenceImages(manifest: ReviewManifest, baseDir: string): Promise<void> {
  const dir = runDirFor(manifest.id);
  for (const item of manifest.requirements) {
    const pairs: Array<['referenceImageFile' | 'beforeImageFile', string | undefined, string]> = [
      ['referenceImageFile', item.referenceImage, 'ref'],
      ['beforeImageFile', item.beforeImage, 'before'],
    ];
    for (const [dstKey, rawValue, prefix] of pairs) {
      const ref = rawValue?.trim();
      if (!ref || ref.startsWith('data:') || /^https?:\/\//i.test(ref)) continue;
      const extMatch = ref.match(IMAGE_EXT_RE);
      if (!extMatch) throw new ReviewValidationError(`参考图必须是图片路径（png/jpg/jpeg/webp/gif）或 http(s)/data URL: ${ref}`);
      const src = path.resolve(baseDir, ref);
      const file = `${prefix}-${item.id}${extMatch[0].toLowerCase()}`;
      await fs.copyFile(src, path.join(dir, file)).catch((err) => {
        throw new ReviewValidationError(`无法复制参考图 ${ref}: ${err instanceof Error ? err.message : String(err)}`);
      });
      item[dstKey] = file;
    }
  }
}

export async function createReviewManifest(rawInput: unknown): Promise<ReviewManifest> {
  const parsed = createReviewInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new ReviewValidationError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  }
  const input = parsed.data as CreateReviewInput;

  const config = await getEffectiveConfig();
  const provider = await resolveProvider(input.provider, config);
  const resolvedAgent = provider === 'acp'
    ? await resolveAgent({ agent: input.agent, timeoutMs: input.timeoutMs }, config)
    : undefined;
  if (provider === 'openai-compatible') {
    const check = validateOpenAIConfig(config);
    if (!check.ok) {
      throw new ConfigValidationError(
        `openai-compatible provider is not configured: missing ${check.missing.join(', ')}. Set them in the web settings page (/api/config) or via MIDSCENE_MODEL_* env vars.`,
      );
    }
  }

  const extraChanges = input.repoDir
    ? await collectChanges({ repoDir: input.repoDir, baseRef: input.baseRef })
    : [];
  const baseItems = normalizeRequirements(input, extraChanges);
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const dir = runDirFor(id);
  await fs.mkdir(path.join(dir, 'video'), { recursive: true });
  await fs.mkdir(REPORT_DIR, { recursive: true });

  const requirements: RequirementReviewItem[] = baseItems.map((item) => ({ ...item, referenceImageFile: undefined }));
  const manifest: ReviewManifest = {
    schemaVersion: 2,
    kind: 'acceptance-review',
    id,
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(input.url?.trim() ? { url: input.url.trim() } : {}),
    evidence: input.evidence ?? 'both',
    startedAt: now,
    updatedAt: now,
    viewport: input.viewport ?? { width: 1280, height: 720 },
    ...(input.headed !== undefined ? { headed: input.headed } : {}),
    provider,
    ...(resolvedAgent ? {
      agent: {
        id: resolvedAgent.id,
        label: resolvedAgent.label,
        command: resolvedAgent.command,
        args: resolvedAgent.args,
      },
    } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
    requirements,
    artifacts: {
      manifest: 'manifest.json',
      changeDoc: 'changes.md',
      caseYaml: 'case.yaml',
    },
  };

  await materializeReferenceImages(manifest, input.repoDir || process.cwd());
  await writeReviewFiles(manifest);
  await writeCaseYamlFile(manifest);
  return manifest;
}

export async function patchRequirementReview(
  reviewId: string,
  reqId: string,
  patch: { verdict?: Verdict; comment?: string; author?: string },
): Promise<ReviewManifest> {
  return updateReview(reviewId, (manifest) => {
    const index = manifest.requirements.findIndex((i) => i.id === reqId);
    if (index < 0) throw new ReviewValidationError(`需求不存在: ${reqId}`);
    const now = new Date().toISOString();
    const nextItem = applyRequirementReview(manifest.requirements[index], patch, now);
    const requirements = manifest.requirements.slice();
    requirements[index] = nextItem;
    return { ...manifest, requirements };
  });
}

export async function markRequirementsForRerun(reviewId: string, ids?: string[]): Promise<{ manifest: ReviewManifest; ids: string[] }> {
  let rerunIds: string[] = [];
  const manifest = await updateReview(reviewId, (current) => {
    const prepared = prepareRerun(current, ids);
    rerunIds = prepared.ids;
    return prepared.manifest;
  });
  return { manifest, ids: rerunIds };
}

export function reviewView(manifest: ReviewManifest, baseUrl = '') {
  return {
    ...manifest,
    ...summarizeReview(manifest),
    reviewUrl: `${baseUrl}/?review=${encodeURIComponent(manifest.id)}`,
  };
}

export async function listReviews(baseUrl = '') {
  const entries = await fs.readdir(RECORDINGS_DIR, { withFileTypes: true }).catch(() => []);
  const manifests = await Promise.all(
    entries.filter((e) => e.isDirectory() && ID_RE.test(e.name)).map((e) => readReview(e.name)),
  );
  return manifests
    .filter((m): m is ReviewManifest => Boolean(m))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((m) => reviewView(m, baseUrl));
}

export async function listAllRecords() {
  const entries = await fs.readdir(RECORDINGS_DIR, { withFileTypes: true }).catch(() => []);
  const records = await Promise.all(
    entries.filter((e) => e.isDirectory() && ID_RE.test(e.name)).map(async (e) => {
      try {
        const raw = JSON.parse(await fs.readFile(path.join(RECORDINGS_DIR, e.name, 'manifest.json'), 'utf8'));
        if (raw?.schemaVersion === 2 && raw.kind === 'acceptance-review') return reviewView(raw);
        return raw;
      } catch {
        return null;
      }
    }),
  );
  return records.filter(Boolean).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}
