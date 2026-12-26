import { recordFromPrompt, type RecordRequest } from './core.js';
import type { ChangeItem } from './change.js';
import type { Provider } from './agents.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const prompt = arg('prompt');
if (!prompt) {
  console.error(
    'Usage: npm run cli -- --prompt "..." [--url https://...] [--assert "..."] [--changes-json \'[...]\'] [--repo ./repo] [--base-ref HEAD~1] [--headed] [--timeout 180000] [--provider openai-compatible|acp] [--agent codebuddy]  (provider defaults to saved config)',
  );
  process.exit(1);
}

const req: RecordRequest = {
  prompt,
  url: arg('url'),
  assert: arg('assert'),
  name: arg('name'),
  headed: process.argv.includes('--headed'),
  timeoutMs: arg('timeout') ? Number(arg('timeout')) : undefined,
  repoDir: arg('repo'),
  baseRef: arg('base-ref'),
  changes: arg('changes-json') ? JSON.parse(arg('changes-json')!) as ChangeItem[] : undefined,
  agent: arg('agent'),
  provider: arg('provider') as Provider | undefined,
};

const result = await recordFromPrompt(req);
console.log(JSON.stringify(result, null, 2));
if (result.status === 'failed') process.exitCode = 1;
