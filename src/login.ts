import { chromium } from 'playwright';
import { BROWSER_PROFILE_DIR } from './constants.js';

const url = process.argv[2];
if (!url) {
  console.error('Usage: npm run login -- <url>');
  process.exit(1);
}

const context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
  headless: false,
  viewport: { width: 1280, height: 720 },
});
const page = context.pages()[0] ?? await context.newPage();
await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
console.log(`[tracegate] 浏览器已打开 ${url}，请完成登录，完成后关闭浏览器窗口以保存登录态。`);
await new Promise<void>((resolve) => context.on('close', () => resolve()));
console.log('[tracegate] 登录态已保存到本地浏览器 profile。');
