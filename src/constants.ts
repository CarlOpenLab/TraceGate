import path from 'node:path';

/**
 * 全局常量：通过 ACP 直连 CodeBuddy，不经过 HTTP 反代。
 * 下列 MODEL_* 仅为满足 Midscene 配置校验的占位值，实际请求由 createOpenAIClient 转交 ACP。
 */
export const ACP = {
  COMMAND: 'codebuddy',
  ARGS: ['--acp'],
  BASE_URL: 'acp://codebuddy',
  API_KEY: 'acp',
  MODEL_NAME: 'codebuddy-acp',
  MODEL_FAMILY: 'tencent-hy',
  PROTOCOL: 'openai-chat',
} as const;

/** 默认推理走 Midscene 原生 OpenAI-compatible 模型配置（baseUrl + apiKey + modelName）。 */
const envPort = Number(process.env.TRACEGATE_PORT);
export const SERVER = {
  PORT: Number.isInteger(envPort) && envPort > 0 ? envPort : 4310,
  HOST: process.env.TRACEGATE_HOST || '127.0.0.1',
  DATA_DIR: path.resolve(process.env.TRACEGATE_DATA_DIR || './data'),
  HEADLESS: true,
  TIMEOUT_MS: 180_000,
} as const;

export const DATA_DIR = SERVER.DATA_DIR;
export const RECORDINGS_DIR = path.join(DATA_DIR, 'recordings');
export const REPORT_DIR = path.join(DATA_DIR, 'midscene_run', 'report');
/** 持久化浏览器登录态，headed 登录一次后录制可复用 cookie */
export const BROWSER_PROFILE_DIR = path.join(DATA_DIR, 'browser-profile');
/** Playground 静态页面目录 */
export const PLAYGROUND_DIR = path.resolve('./playground');

/** 必须在 @midscene/web 加载前调用，决定报告输出目录。 */
export function applyConfig(): void {
  process.env.MIDSCENE_RUN_DIR ||= path.join(DATA_DIR, 'midscene_run');
}
