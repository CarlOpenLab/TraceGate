import path from 'node:path';

/**
 * 全局常量：默认走本机 magpie 网关，无需 .env。
 * 只需按 magpie `GET http://127.0.0.1:3425/v1/models` 返回的实际视觉模型 id 调整 MODEL_NAME / MODEL_FAMILY。
 */
export const MAGPIE = {
  BASE_URL: 'http://127.0.0.1:3425/v1',
  API_KEY: 'magpie-midscene', // magpie 本机网关接受任意 key，用 magpie-<应用名> 标记调用来源
  MODEL_NAME: 'workbuddy/qwen4-max',
  MODEL_FAMILY: 'qwen4',
  PROTOCOL: 'openai-chat',
} as const;

export const SERVER = {
  PORT: 4310,
  HOST: '127.0.0.1',
  DATA_DIR: path.resolve('./data'),
  HEADLESS: true,
  TIMEOUT_MS: 180_000,
} as const;

export const DATA_DIR = SERVER.DATA_DIR;
export const RECORDINGS_DIR = path.join(DATA_DIR, 'recordings');
export const REPORT_DIR = path.join(DATA_DIR, 'midscene_run', 'report');

/** 把常量写入 Midscene 环境变量；已显式设置的环境变量优先。 */
export function applyConfig(): void {
  process.env.MIDSCENE_MODEL_BASE_URL ||= MAGPIE.BASE_URL;
  process.env.MIDSCENE_MODEL_API_KEY ||= MAGPIE.API_KEY;
  process.env.MIDSCENE_MODEL_NAME ||= MAGPIE.MODEL_NAME;
  process.env.MIDSCENE_MODEL_FAMILY ||= MAGPIE.MODEL_FAMILY;
  process.env.MIDSCENE_MODEL_PROTOCOL ||= MAGPIE.PROTOCOL;
  // 必须在 @midscene/web 加载前设置，决定报告输出目录
  process.env.MIDSCENE_RUN_DIR = process.env.MIDSCENE_RUN_DIR || path.join(DATA_DIR, 'midscene_run');
}
