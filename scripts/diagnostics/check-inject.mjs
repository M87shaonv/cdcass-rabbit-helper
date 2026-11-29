// 诊断：验证注入脚本真的在运行、拟人行为真的在发生
import { chromium } from 'playwright';
import fs from 'node:fs';
import { resolveSite, profileDir, logsDir, chromeLaunch } from '../../engine/sites.mjs';

const site = resolveSite(process.argv[2] || 'duxingkej');
const cfg = {
  enabled: true, autoPlay: true, autoNext: true, skipExam: true,
  muted: true, solveCaptcha: false, keepAlive: true, debug: true,
};
const scriptSource = fs.readFileSync(new URL('../../../page/userscript.js', import.meta.url), 'utf8');
const ctx = await chromium.launchPersistentContext(profileDir(site.key), chromeLaunch());
const stateFile = profileDir(site.key) + '/storage-state.json';
if (fs.existsSync(stateFile)) {
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (saved.cookies) await ctx.addCookies(saved.cookies);
  for (const o of saved.origins || []) {
    if (!o.origin.startsWith(site.origin)) continue;
    await ctx.addInitScript((items) => { for (const it of items) { try { localStorage.setItem(it.name, it.value); } catch (e) {} } }, o.localStorage || []);
  }
}
await ctx.addInitScript({
  content: [
    `if (location.hostname === 'cdcas.duxingkej.com') {`,
    `  try { localStorage.setItem('__CDAS_PLAYER_CFG__', ${JSON.stringify(JSON.stringify(cfg))}); } catch (e) {}`,
    `  var __cdasBoot = function () {`,
    scriptSource,
    `  };`,
    `  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', __cdasBoot, { once: true }); }`,
    `  else { __cdasBoot(); }`,
    `}`,
  ].join('\n'),
});
const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto(site.origin + '/user/node?nodeId=1421064', { waitUntil: 'domcontentloaded', timeout: 45000 });
await page.waitForSelector('video', { timeout: 30000 });
await page.evaluate(() => {
  window.__mm = 0; window.__pd = 0; window.__kd = 0; window.__sc = window.scrollY;
  document.addEventListener('mousemove', () => { window.__mm++; }, true);
  document.addEventListener('pointerdown', () => { window.__pd++; }, true);
  document.addEventListener('keydown', () => { window.__kd++; }, true);
});
await new Promise((r) => setTimeout(r, 50000));
const result = await page.evaluate(() => {
  const v = document.querySelector('video');
  const dbg = Object.keys(window).find((k) => /^_[a-z0-9]{6}$/.test(k));
  return {
    panel: Array.from(document.querySelectorAll('span')).some((s) => s.textContent === '小兔助手'),
    cfgStored: (localStorage.getItem('__CDAS_PLAYER_CFG__') || '').slice(0, 120),
    dbgName: dbg || null,
    dbgStatus: dbg && window[dbg] && window[dbg].status ? window[dbg].status() : null,
    muted: v ? v.muted : null, paused: v ? v.paused : null, t: v ? v.currentTime : null,
    mousemove: window.__mm, pointerdown: window.__pd, keydown: window.__kd,
    scrolled: Math.abs(window.scrollY - window.__sc) > 1,
    keepAlive: dbg && window[dbg].selfTest ? window[dbg].selfTest().keepAlive : null,
  };
});
console.log(JSON.stringify(result, null, 2));
await page.screenshot({ path: logsDir() + '/check-inject.png' }).catch(() => {});
await ctx.close();