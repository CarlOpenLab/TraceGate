import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tracegate-test-'));
process.env.TRACEGATE_DATA_DIR = tempDataDir;

const review = await import('../src/review.js');
const store = await import('../src/review-store.js');
const { parseByteRange } = await import('../src/http-range.js');

const now = '2026-01-01T00:00:00.000Z';

function makeItem(overrides = {}) {
  return {
    ...review.normalizeRequirements({ requirements: [{ title: '测试项', prompt: '点击按钮', acceptance: '显示完成' }] })[0],
    status: 'ready',
    round: 1,
    evidenceAssets: [{ kind: 'screenshot', file: 'req-1-r1.png', round: 1 }],
    finishedAt: now,
    ...overrides,
  };
}

test('normalizeRequirements: requirements 列表、默认值、prompt 回退与 evidence 覆盖', () => {
  const items = review.normalizeRequirements({
    url: 'http://localhost:3000/',
    evidence: 'both',
    timeoutMs: 60000,
    requirements: [
      { title: '开关通知', description: '点击通知开关后文本变为已开启', acceptance: '显示已开启' },
      { id: 'custom_id', title: '计数器', prompt: '点两次加一', evidence: 'screenshot', timeoutMs: 10000 },
    ],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'req-1');
  assert.equal(items[0].prompt, '点击通知开关后文本变为已开启');
  assert.equal(items[0].evidence, 'both');
  assert.equal(items[0].timeoutMs, 60000);
  assert.equal(items[0].url, 'http://localhost:3000/');
  assert.equal(items[1].id, 'custom_id');
  assert.equal(items[1].evidence, 'screenshot');
  assert.equal(items[1].timeoutMs, 10000);
  assert.equal(items[1].status, 'queued');
  assert.equal(items[1].verdict, 'pending');
});

test('normalizeRequirements: 兼容 legacy changes 与 prompt/assert，校验非法/重复 id', () => {
  const fromChanges = review.normalizeRequirements({
    changes: [{ scope: '按钮', description: '点击后变色', acceptance: '按钮为绿色' }],
  });
  assert.equal(fromChanges.length, 1);
  assert.equal(fromChanges[0].title, '按钮');
  assert.equal(fromChanges[0].acceptance, '按钮为绿色');

  const fromPrompt = review.normalizeRequirements({ prompt: '点击 Go 按钮', assert: '显示 Done', name: 'Go 用例' });
  assert.equal(fromPrompt[0].title, 'Go 用例');
  assert.equal(fromPrompt[0].prompt, '点击 Go 按钮');
  assert.equal(fromPrompt[0].acceptance, '显示 Done');

  assert.throws(() => review.normalizeRequirements({}), review.ReviewValidationError);
  assert.throws(() => review.normalizeRequirements({ requirements: [{ id: '../bad', title: 'x' }] }), review.ReviewValidationError);
  assert.throws(() => review.normalizeRequirements({ requirements: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] }), /重复/);
});

test('summarizeReview: 状态流转与 unverified 统计', () => {
  const base = makeItem();
  const assertItem = { ...base, id: 'b' };
  assert.equal(review.summarizeReview({ requirements: [base, { ...assertItem, status: 'running' }] }).status, 'capturing');

  const pendingNoAcceptance = { ...base, id: 'b', verdict: 'pending', acceptance: undefined };
  const mixed = review.summarizeReview({ requirements: [base, pendingNoAcceptance] });
  assert.equal(mixed.status, 'in_review');
  assert.equal(mixed.counts.unverified, 0);

  const approvedNoAcceptance = { ...pendingNoAcceptance, verdict: 'approved' };
  const approved = review.summarizeReview({ requirements: [{ ...base, verdict: 'approved' }, approvedNoAcceptance] });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.counts.unverified, 0);

  const failedCapture = { ...base, id: 'c', status: 'failed', error: 'goto timeout' };
  assert.equal(review.isRequirementUnverified(failedCapture), true);
  assert.equal(review.summarizeReview({ requirements: [failedCapture] }).counts.unverified, 1);

  const changes = review.summarizeReview({ requirements: [{ ...base, verdict: 'approved' }, { ...base, id: 'b', verdict: 'rejected' }] });
  assert.equal(changes.status, 'changes_requested');

  const aiFailed = { ...base, verdict: 'approved', autoCheck: { passed: false, detail: '不符' } };
  assert.equal(review.isRequirementUnverified(aiFailed), true);
  assert.equal(review.isReviewSettled({ requirements: [base] }), false);
  assert.equal(review.isReviewSettled({ requirements: [{ ...base, verdict: 'approved' }] }), true);
});

test('applyRequirementReview / prepareRerun / applyCaptureResult: 评论、局部重跑与历史归档', () => {
  const reviewed = review.applyRequirementReview(makeItem(), { verdict: 'rejected', comment: '颜色不对', author: 'alice' }, '2026-01-02T00:00:00.000Z');
  assert.equal(reviewed.verdict, 'rejected');
  assert.equal(reviewed.reviewedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(reviewed.comments.length, 1);
  assert.equal(reviewed.comments[0].author, 'alice');

  const other = makeItem({ id: 'req-2', verdict: 'approved' });
  const manifest = {
    schemaVersion: 2,
    kind: 'acceptance-review',
    id: 'r1',
    evidence: 'both',
    startedAt: now,
    updatedAt: now,
    viewport: { width: 1280, height: 720 },
    provider: 'openai-compatible',
    requirements: [reviewed, other],
    artifacts: { manifest: 'manifest.json' },
  };

  const prepared = review.prepareRerun(manifest, undefined, '2026-01-03T00:00:00.000Z');
  assert.deepEqual(prepared.ids, ['req-1']);
  assert.equal(prepared.manifest.requirements[0].status, 'queued');
  assert.equal(prepared.manifest.requirements[0].verdict, 'pending');
  assert.equal(prepared.manifest.requirements[0].finishedAt, now);
  assert.equal(prepared.manifest.requirements[0].evidenceAssets.length, 1);
  assert.equal(prepared.manifest.requirements[1].verdict, 'approved');

  assert.throws(() => review.prepareRerun({ ...manifest, requirements: [reviewed, other].map((i) => ({ ...i, verdict: 'approved' })) }), /没有需要重跑/);
  assert.throws(() => review.prepareRerun({ ...manifest, requirements: [makeItem({ status: 'running' })] }, ['req-1']), /正在排队或录制中/);

  const recaptured = review.applyCaptureResult(prepared.manifest.requirements[0], {
    round: 2,
    status: 'ready',
    evidenceAssets: [{ kind: 'screenshot', file: 'req-1-r2.png', round: 2 }],
    startedAt: '2026-01-04T00:00:00.000Z',
    finishedAt: '2026-01-04T00:01:00.000Z',
  });
  assert.equal(recaptured.round, 2);
  assert.equal(recaptured.history.length, 1);
  assert.equal(recaptured.history[0].round, 1);
  assert.equal(recaptured.history[0].evidenceAssets[0].file, 'req-1-r1.png');
  assert.equal(recaptured.evidenceAssets[0].file, 'req-1-r2.png');
});

test('review-store: 并发 patch 不同需求不会丢更新，文件始终为合法 JSON', async () => {
  const id = 'review-concurrent-test';
  const manifest = {
    schemaVersion: 2,
    kind: 'acceptance-review',
    id,
    name: '并发测试',
    evidence: 'both',
    startedAt: now,
    updatedAt: now,
    viewport: { width: 1280, height: 720 },
    provider: 'openai-compatible',
    requirements: Array.from({ length: 20 }, (_, i) => makeItem({ id: `req-${i + 1}` })),
    artifacts: { manifest: 'manifest.json' },
  };
  await store.writeJsonAtomic(store.manifestPathFor(id), manifest);

  await Promise.all(
    manifest.requirements.map((item, i) =>
      store.patchRequirementReview(id, item.id, {
        verdict: i % 2 === 0 ? 'approved' : 'rejected',
        comment: `意见 ${i + 1}`,
      }),
    ),
  );

  const saved = await store.requireReview(id);
  assert.equal(saved.requirements.filter((r) => r.verdict === 'approved').length, 10);
  assert.equal(saved.requirements.filter((r) => r.verdict === 'rejected').length, 10);
  assert.equal(saved.requirements.filter((r) => r.comments.length === 1).length, 20);
  const raw = await fs.readFile(store.manifestPathFor(id), 'utf8');
  assert.doesNotThrow(() => JSON.parse(raw));
});

test('parseByteRange 与文件名白名单', () => {
  assert.equal(parseByteRange(undefined, 100), null);
  assert.deepEqual(parseByteRange('bytes=0-49', 100), { start: 0, end: 49 });
  assert.deepEqual(parseByteRange('bytes=50-', 100), { start: 50, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=90-200', 100), { start: 90, end: 99 });
  assert.equal(parseByteRange('bytes=100-', 100), 'invalid');
  assert.equal(parseByteRange('bytes=10-5', 100), 'invalid');
  assert.equal(parseByteRange('bytes=0-1,5-6', 100), 'invalid');
  assert.equal(parseByteRange('items=0-1', 100), 'invalid');
  assert.equal(parseByteRange('bytes=-0', 100), 'invalid');
  assert.equal(parseByteRange('bytes=0-1', 0), 'invalid');

  assert.equal(review.EVIDENCE_FILE_RE.test('req-1-r1.png'), true);
  assert.equal(review.EVIDENCE_FILE_RE.test('req-1-r2.webm'), true);
  assert.equal(review.EVIDENCE_FILE_RE.test('../req-1-r1.png'), false);
  assert.equal(review.EVIDENCE_FILE_RE.test('req-1-r1.exe'), false);
  assert.equal(review.REF_FILE_RE.test('ref-req-1.png'), true);
  assert.equal(review.REF_FILE_RE.test('ref-../x.png'), false);
});
