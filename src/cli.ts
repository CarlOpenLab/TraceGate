import fs from 'node:fs/promises';
import { localApiRequest, waitForReview, type ReviewViewPayload } from './local-server.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseJsonFlag(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`${label} 不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const requirementsJson = arg('requirements-json');
  const file = arg('file');
  const prompt = arg('prompt');
  const changesJson = arg('changes-json');

  if (!prompt && !requirementsJson && !file && !changesJson) {
    console.error('Usage: npm run cli -- (--file requirements.json | --requirements-json \'[...]\' | --prompt "...") [--url https://...] [--evidence both|screenshot|video] [--assert "..."] [--changes-json \'[...]\'] [--wait] [--timeout 1800000] [--sync]');
    process.exit(1);
  }

  let filePayload: Record<string, unknown> = {};
  if (file) {
    filePayload = parseJsonFlag(await fs.readFile(file, 'utf8'), file) as Record<string, unknown>;
  }

  const payload = {
    ...filePayload,
    ...(prompt ? { prompt } : {}),
    ...(arg('url') ? { url: arg('url') } : {}),
    ...(arg('assert') ? { assert: arg('assert') } : {}),
    ...(arg('name') ? { name: arg('name') } : {}),
    ...(arg('evidence') ? { evidence: arg('evidence') } : {}),
    ...(arg('provider') ? { provider: arg('provider') } : {}),
    ...(arg('agent') ? { agent: arg('agent') } : {}),
    ...(process.argv.includes('--headed') ? { headed: true } : {}),
    ...(requirementsJson ? { requirements: parseJsonFlag(requirementsJson, '--requirements-json') } : {}),
    ...(changesJson ? { changes: parseJsonFlag(changesJson, '--changes-json') } : {}),
  };

  if (process.argv.includes('--sync')) {
    const result = await localApiRequest<Record<string, unknown>>('/api/record', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'failed') process.exitCode = 1;
    return;
  }

  const created = await localApiRequest<ReviewViewPayload>('/api/reviews', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  console.log(`Review board: ${created.reviewUrl}`);

  if (process.argv.includes('--wait')) {
    const timeoutMs = arg('timeout') ? Number(arg('timeout')) : 1_800_000;
    const { review, timedOut } = await waitForReview(created.id, timeoutMs);
    console.log(JSON.stringify({
      reviewId: review.id,
      timedOut,
      status: review.status,
      counts: review.counts,
      requirements: review.requirements.map((i) => ({ id: i.id, title: i.title, verdict: i.verdict, comments: i.comments })),
    }, null, 2));
    if (timedOut || review.status !== 'approved') process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ reviewId: created.id, reviewUrl: created.reviewUrl, status: created.status }, null, 2));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
