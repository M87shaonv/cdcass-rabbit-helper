// 预览帧率基准：不登录平台，用一张 60fps 动画页测“引擎推流 → stdout 帧”的真实帧率与带宽。
// 用法：
//   node scripts/diagnostics/preview-bench.mjs            # 默认 60fps / q58 / 1152 宽
//   CDCAS_PREVIEW_FPS=30 node scripts/diagnostics/preview-bench.mjs
//   node scripts/diagnostics/preview-bench.mjs --seconds=8 --kind=video
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startLive } from '../../engine/lib/live.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => {
  const hit = args.find((a) => a.startsWith('--' + n + '='));
  return hit ? hit.split('=').slice(1).join('=') : d;
};
const seconds = Number(opt('seconds', 8)) || 8;
const kind = opt('kind', 'anim');
const videoUrl = opt('video', process.env.CDCAS_BENCH_VIDEO || '');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-bench-'));

// 拦截 stdout：不真的打到终端，只统计帧数与字节
let frames = 0;
let bytes = 0;
let firstAt = 0;
let lastAt = 0;
const gaps = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const s = typeof chunk === 'string' ? chunk : String(chunk);
  if (s.startsWith('@@frame ')) {
    const now = Date.now();
    if (!firstAt) firstAt = now;
    if (lastAt) gaps.push(now - lastAt);
    lastAt = now;
    frames += 1;
    try { bytes += JSON.parse(s.slice(8)).b64.length; } catch (e) {}
    return true;
  }
  return write(chunk, ...rest);
};

const vp = { width: 1280, height: 800 };
const ctx = await chromium.launchPersistentContext(tmp, {
  channel: 'chrome',
  headless: false,
  viewport: vp,
  args: ['--window-position=-32000,-32000', '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--disable-features=CalculateNativeWinOcclusion', '--autoplay-policy=no-user-gesture-required'],
});
const page = ctx.pages()[0] || (await ctx.newPage());
if (kind === 'video' && videoUrl) {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#000">
  <video id="v" src="${videoUrl}" autoplay muted loop playsinline style="width:1280px;height:800px;object-fit:contain"></video>
  </body></html>`);
  await page.waitForTimeout(2500);
  const meta = await page.evaluate(() => {
    const v = document.getElementById('v');
    return { paused: v.paused, w: v.videoWidth, h: v.videoHeight, d: v.duration };
  });
  console.log('[bench] 视频 ' + JSON.stringify(meta));
} else {
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#111">
  <canvas id="c" width="1280" height="800" style="width:1280px;height:800px"></canvas>
  <script>
  const c = document.getElementById('c'), g = c.getContext('2d');
  let t = 0;
  (function loop(){ t += 0.02;
    g.fillStyle = '#111'; g.fillRect(0, 0, 1280, 800);
    for (let i = 0; i < 40; i++) {
      g.fillStyle = 'hsl(' + ((i * 9 + t * 40) % 360) + ',80%,55%)';
      g.beginPath();
      g.arc(640 + Math.cos(i + t) * 420, 400 + Math.sin(i * 1.7 + t) * 300, 40 + 20 * Math.sin(t + i), 0, 7);
      g.fill();
    }
    g.fillStyle = '#fff'; g.font = '48px sans-serif'; g.fillText('t=' + t.toFixed(1), 40, 80);
    requestAnimationFrame(loop);
  })();
  </script></body></html>`);
}
await new Promise((r) => setTimeout(r, 400));
const live = await startLive(page, 'bench', () => {}, {});
await new Promise((r) => setTimeout(r, seconds * 1000));
const dt = Math.max(0.001, (lastAt - firstAt) / 1000);
gaps.sort((a, b) => a - b);
const p = (q) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))] : 0);
console.log(`[bench] kind=${kind} fps上限=${process.env.CDCAS_PREVIEW_FPS || 60} 实测=${(frames / dt).toFixed(1)}fps ` +
  `帧数=${frames} 带宽=${(bytes / 1024 / dt).toFixed(0)}KB/s 单帧=${(bytes / Math.max(1, frames) / 1024).toFixed(0)}KB ` +
  `间隔 p50=${p(0.5)}ms p90=${p(0.9)}ms max=${gaps[gaps.length - 1] || 0}ms`);
try { live.stop(); } catch (e) {}
await ctx.close();
