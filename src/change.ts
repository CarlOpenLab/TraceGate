import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './constants.js';
import type { RecordResult } from './core.js';

const execFileAsync = promisify(execFile);

export interface ChangeItem {
  /** 模块 / 页面 / 功能范围 */
  scope: string;
  /** 改了什么 */
  description: string;
  before?: string;
  after?: string;
  /** 对应的验收断言，由 Midscene 逐条执行 */
  acceptance?: string;
  files?: string[];
}

export interface AcceptanceCheck {
  name: string;
  kind: 'act' | 'assert' | 'artifact' | 'coverage';
  passed: boolean;
  detail?: string;
  evidence?: string;
}

export interface AcceptanceReport {
  status: 'passed' | 'failed';
  score: number;
  metrics: {
    durationMs: number;
    actCompleted: boolean;
    checksTotal: number;
    checksPassed: number;
    checkPassRate: number;
    changesTotal: number;
    changesWithAcceptance: number;
    changeCoverage: number;
    videoRecorded: boolean;
    reportGenerated: boolean;
    caseGenerated: boolean;
  };
  checks: AcceptanceCheck[];
  changes: ChangeItem[];
}

export const TIMELINE_FILE = path.join(DATA_DIR, 'docs', 'timeline.md');

async function gitDiff(repoDir: string, baseRef?: string): Promise<ChangeItem | undefined> {
  const ref = baseRef || 'HEAD~1';
  try {
    const [stat, files, subject] = await Promise.all([
      execFileAsync('git', ['-C', repoDir, 'diff', '--stat', ref], { maxBuffer: 1024 * 1024 }),
      execFileAsync('git', ['-C', repoDir, 'diff', '--name-only', ref], { maxBuffer: 1024 * 1024 }),
      execFileAsync('git', ['-C', repoDir, 'log', '-1', '--pretty=%s'], { maxBuffer: 64 * 1024 }),
    ]);
    const list = files.stdout.trim().split('\n').filter(Boolean);
    return {
      scope: 'git diff',
      description: subject.stdout.trim() || `diff against ${ref}`,
      files: list,
      acceptance: undefined,
    };
  } catch {
    return undefined;
  }
}

/** 合并调用方显式声明的变更与 git diff 自动采集的变更。 */
export async function collectChanges(input: {
  changes?: ChangeItem[];
  repoDir?: string;
  baseRef?: string;
}): Promise<ChangeItem[]> {
  const changes: ChangeItem[] = [...(input.changes || [])];
  if (input.repoDir) {
    const diff = await gitDiff(input.repoDir, input.baseRef);
    if (diff) changes.push(diff);
  }
  return changes;
}

/** 计算可量化的验收结果。 */
export function buildAcceptance(
  result: RecordResult,
  changes: ChangeItem[],
  checks: AcceptanceCheck[],
): AcceptanceReport {
  const withAcceptance = changes.filter((c) => c.acceptance?.trim()).length;
  const changeCoverage = changes.length ? withAcceptance / changes.length : 1;
  const checksTotal = checks.length;
  const checksPassed = checks.filter((c) => c.passed).length;
  const checkPassRate = checksTotal ? checksPassed / checksTotal : 1;
  const score = Math.round(checkPassRate * 100);
  const passed = checkPassRate === 1 && changeCoverage === 1 && result.status === 'passed';

  return {
    status: passed ? 'passed' : 'failed',
    score,
    metrics: {
      durationMs: result.durationMs,
      actCompleted: result.status === 'passed',
      checksTotal,
      checksPassed,
      checkPassRate,
      changesTotal: changes.length,
      changesWithAcceptance: withAcceptance,
      changeCoverage,
      videoRecorded: Boolean(result.artifacts.video),
      reportGenerated: Boolean(result.artifacts.report),
      caseGenerated: Boolean(result.artifacts.caseYaml),
    },
    checks,
    changes,
  };
}

function mdCell(value?: string): string {
  return (value || '-').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}

/** 生成本次变更文档：改了什么 + 逐条验收 + 量化指标 + 录屏证据。 */
export function buildChangeDoc(result: RecordResult, acceptance: AcceptanceReport): string {
  const rel = (p?: string) => (p ? path.basename(p) : '-');
  const lines = [
    `# 变更验收记录 — ${result.request.name || result.id}`,
    '',
    `- 记录 ID: \`${result.id}\``,
    `- 时间: ${result.startedAt} ~ ${result.finishedAt}`,
    `- 结论: **${acceptance.status === 'passed' ? '通过' : '未通过'}**（${acceptance.score} 分）`,
    `- 需求 Prompt: ${(result.request.prompt || '').replace(/\r?\n/g, ' ')}`,
    `- 推理提供方: ${result.provider}${result.agent ? `（${result.agent.label}: ${[result.agent.command, result.agent.args.join(' ')].join(' ').trim()}）` : ''}`,
    result.request.url ? `- 起始页面: ${result.request.url}` : '',
    '',
    '## 一、本次变更',
    '',
  ];

  if (acceptance.changes.length) {
    lines.push('| 范围 | 改了什么 | 变更前 | 变更后 | 关联文件 | 验收断言 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const c of acceptance.changes) {
      lines.push(
        `| ${mdCell(c.scope)} | ${mdCell(c.description)} | ${mdCell(c.before)} | ${mdCell(c.after)} | ${mdCell(c.files?.join(', '))} | ${mdCell(c.acceptance)} |`,
      );
    }
  } else {
    lines.push('（本次未声明变更项；仅执行了需求 prompt 的验收录制）');
  }

  lines.push('', '## 二、逐条验收结果', '', '| 验收项 | 类型 | 结果 | 说明 |', '| --- | --- | --- | --- |');
  for (const c of acceptance.checks) {
    lines.push(`| ${mdCell(c.name)} | ${c.kind} | ${c.passed ? 'PASS' : 'FAIL'} | ${mdCell(c.detail)} |`);
  }

  const m = acceptance.metrics;
  lines.push(
    '',
    '## 三、量化指标',
    '',
    `- 验收通过率: ${m.checksPassed}/${m.checksTotal} (${(m.checkPassRate * 100).toFixed(1)}%)`,
    `- 变更验收覆盖率: ${m.changesWithAcceptance}/${m.changesTotal} (${(m.changeCoverage * 100).toFixed(1)}%)`,
    `- 执行耗时: ${(m.durationMs / 1000).toFixed(1)}s`,
    `- 录屏: ${m.videoRecorded ? '已生成' : '缺失'} / 回放报告: ${m.reportGenerated ? '已生成' : '缺失'} / 可复现用例: ${m.caseGenerated ? '已生成' : '缺失'}`,
    '',
    '## 四、录屏与证据',
    '',
    `- 视频: [${rel(result.artifacts.video)}](${rel(result.artifacts.video)})`,
    `- 逐帧回放报告: [${rel(result.artifacts.report)}](${rel(result.artifacts.report)})`,
    `- 终态截图: [${rel(result.artifacts.finalScreenshot)}](${rel(result.artifacts.finalScreenshot)})`,
    `- 可复现 YAML 用例: [${rel(result.artifacts.caseYaml)}](${rel(result.artifacts.caseYaml)})`,
    `- 量化结果: [acceptance.json](acceptance.json)`,
    result.error ? `- 错误: ${result.error}` : '',
    '',
  );
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** 追加到全局变迁时间线，形成迭代文档演进记录。 */
export async function appendTimeline(result: RecordResult, acceptance: AcceptanceReport): Promise<void> {
  await fs.mkdir(path.dirname(TIMELINE_FILE), { recursive: true });
  let existing = '';
  try {
    existing = await fs.readFile(TIMELINE_FILE, 'utf8');
  } catch {
    existing = '# TraceGate 变更验收文档变迁\n\n按时间顺序记录每次迭代的变更与量化验收结果。\n';
  }
  const summary = acceptance.changes.length
    ? acceptance.changes.map((c) => `- ${c.scope}: ${c.description}`).join('\n')
    : '- （无显式变更声明）';
  const entry = [
    '',
    `## ${result.startedAt} — ${result.id}`,
    '',
    `- 结论: **${acceptance.status === 'passed' ? '通过' : '未通过'}** · ${acceptance.score} 分 · ${acceptance.metrics.checksPassed}/${acceptance.metrics.checksTotal} 验收项 · ${(result.durationMs / 1000).toFixed(1)}s`,
    `- 需求: ${(result.request.prompt || '').replace(/\r?\n/g, ' ')}`,
    '',
    '变更:',
    summary,
    '',
    `- 证据: [变更文档](../recordings/${result.id}/changes.md) · [录屏](../recordings/${result.id}/recording.webm) · [回放报告](../recordings/${result.id}/report.html) · [量化结果](../recordings/${result.id}/acceptance.json)`,
    '',
  ].join('\n');
  await fs.writeFile(TIMELINE_FILE, existing.trimEnd() + '\n' + entry, 'utf8');
}
