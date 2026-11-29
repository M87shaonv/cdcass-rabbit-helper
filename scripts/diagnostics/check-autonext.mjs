// 诊断：验证注入脚本的「播完自动下一节」是否真的生效
import { chromium } from 'playwright';
import fs from 'node:fs';
import { resolveSite, profileDir, chromeLaunch } from '../../engine/sites.mjs';

const site = resolveSite(process.argv[2] || 'duxingkej');
const cfg = { enabled: true, autoPlay: true, autoNext: true, skipExam: true, muted: true, solveCaptcha: false, keepAlive: true, debug: false };
const scriptSource = fs.readFileSync(new URL('../../../page/userscript.js', import.meta.url), 'utf8');
const ctx = await chromium.launchPersistentContext(profileDir(site.key), chromeLaunch());
const stateFile = profileDir(site.key) + '/storage-state.json';
if (fs.existsSync(stateFile)) {
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (saved.cookies) await ctx.addCookies(saved.cookies);
}
await ctx.addInitScript({
  content: [
    `if (location.hostname === 'cdcas.duxingkej.com') {`,
    `  try { localStorage.setItem('__CDAS_PLAYER_CFG__', ${JSON.stringify(JSON.stringify(cfg))}); } catch (e) {}`,
    `  var __cdasBoot = function () {`, scriptSource, `  };`,
    `  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', __cdasBoot, { once: true }); } else { __cdasBoot(); }`,
    `}`,
  ].join('\n'),
});
const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto(site.origin + '/user/node?nodeId=1421064', { waitUntil: 'domcontentloaded', timeout: 45000 });
await page.waitForSelector('video', { timeout: 30000 });
await new Promise((r) => setTimeout(r, 8000));     // 等脚本起播
const before = await page.evaluate(() => ({ url: location.href, t: document.querySelector('video').currentTime, d: document.querySelector('video').duration }));
// 跳到结尾前 4 秒，观察脚本的尾段触发 → 随机等待 1-3 秒 → 导航下一节
await page.evaluate(() => { const v = document.querySelector('video'); v.currentTime = Math.max(0, v.duration - 4); v.play().catch(() => {}); });
const t0 = Date.now();
let after = before;
while (Date.now() - t0 < 30000) {
  await new Promise((r) => setTimeout(r, 1000));
  after = await page.evaluate(() => ({ url: location.href, t: document.querySelector('video') ? document.querySelector('video').currentTime : -1 })).catch(() => after);
  if (after.url !== before.url) break;
}
console.log(JSON.stringify({ before, after, elapsedMs: Date.now() - t0, navigated: after.url !== before.url }, null, 2));
await ctx.close();