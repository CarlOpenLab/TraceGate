import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, SERVER } from './constants.js';
import { isReviewSettled, type ReviewCounts, type ReviewManifest, type ReviewStatus } from './review.js';

const CUSTOM_URL = (process.env.TRACEGATE_SERVER_URL ?? '').trim().replace(/\/$/, '');

export function localServerBaseUrl(): string {
  return CUSTOM_URL || `http://${SERVER.HOST}:${SERVER.PORT}`;
}

async function pingHealth(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

let ensurePromise: Promise<string> | null = null;

export async function ensureLocalServer(timeoutMs = 20_000): Promise<string> {
  const baseUrl = localServerBaseUrl();
  if (await pingHealth(baseUrl)) return baseUrl;
  if (CUSTOM_URL) {
    throw new Error(`TraceGate 服务未在 ${CUSTOM_URL} 响应（由 TRACEGATE_SERVER_URL 指定，不自动启动）`);
  }
  if (ensurePromise) return ensurePromise;

  ensurePromise = (async () => {
    const serverEntry = fileURLToPath(new URL('./server.ts', import.meta.url));
    const tracegateRoot = path.resolve(path.dirname(serverEntry), '..');
    const child = spawn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: tracegateRoot,
      env: {
        ...process.env,
        TRACEGATE_DATA_DIR: DATA_DIR,
        TRACEGATE_PORT: String(SERVER.PORT),
        TRACEGATE_HOST: SERVER.HOST,
      },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      if (await pingHealth(baseUrl)) return baseUrl;
    }
    throw new Error(`TraceGate 本地服务启动超时（${baseUrl}）。请先手动运行 npm run serve 查看日志。`);
  })().finally(() => {
    ensurePromise = null;
  });
  return ensurePromise;
}

export async function localApiRequest<T = unknown>(pathname: string, init?: RequestInit): Promise<T> {
  const baseUrl = await ensureLocalServer();
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const text = await res.text();
  let data: unknown = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const message = data && typeof data === 'object' && 'error' in data
      ? String((data as { error: unknown }).error)
      : text || `HTTP ${res.status}`;
    const err = new Error(message) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export interface ReviewViewPayload extends ReviewManifest {
  status: ReviewStatus;
  counts: ReviewCounts;
  reviewUrl: string;
}

export async function waitForReview(
  reviewId: string,
  timeoutMs = 300_000,
  pollIntervalMs = 2000,
): Promise<{ review: ReviewViewPayload; timedOut: boolean }> {
  const boundedTimeout = Math.min(Math.max(timeoutMs, 1000), 1_800_000);
  const deadline = Date.now() + boundedTimeout;
  for (;;) {
    const review = await localApiRequest<ReviewViewPayload>(`/api/reviews/${encodeURIComponent(reviewId)}`);
    if (isReviewSettled(review)) return { review, timedOut: false };
    if (Date.now() >= deadline) return { review, timedOut: true };
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
}
