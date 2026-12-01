// 实时画面与输入回传：
// - 出帧：CDP Page.startScreencast；默认按屏幕刷新上限推流（60fps 封顶），不做 250ms 硬节流。
//   原有 250ms 节流就是"只有 4 帧"的根因：不管页面多流畅，每秒只取 4 张。
// - 带宽：帧以 base64 走 stdout 的 @@frame 行；写不出去（背压）时丢帧，绝不排队堆积。
// - 输入：主进程向 stdin 写 @@in 行，这里用 page.mouse/keyboard 产生 isTrusted 真事件
//   类型：down / up / move（拖拽）、click（clicks=2 为双击）、wheel、key（组合键）、text（字符输入）
// - 窗口：主进程写 @@win hide|show，由守护进程执行后回 @@win ok|none
// 坐标用 0–1 归一化，渲染端按舞台尺寸换算，避开 DPR 与缩放差异。
import readline from 'node:readline';
import { makePreview } from './preview.mjs';

const clampNum = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
// 目标帧率：默认 60。注意视频本身通常只有 24/25/30fps，推流不会无中生有；
// 这里保证的是"不再人为压到 4fps"，交互/滚动/鼠标移动能跑满 60。
const TARGET_FPS = clampNum(process.env.CDCAS_PREVIEW_FPS, 5, 60, 60);
const PERIOD = 1000 / TARGET_FPS;   // 每帧时间预算（相位累加，不按墙钟硬切）
const QUALITY = clampNum(process.env.CDCAS_PREVIEW_Q, 30, 90, 58);
const MAX_W = clampNum(process.env.CDCAS_PREVIEW_W, 640, 1920, 1152);
// viewport 没锁定时（真实窗口大小）viewportSize() 是 null，用调用方量出来的尺寸兜底，
// 否则按 1280x800 缩放，画面会糊、预览上的点击坐标也会偏。
let fallbackVp = null;

function keyCombo(m) {
  const mods = [];
  if (m.ctrl) mods.push('Control');
  if (m.alt) mods.push('Alt');
  if (m.shift) mods.push('Shift');
  if (m.meta) mods.push('Meta');
  let key = String(m.key || '');
  if (key === ' ') key = 'Space';
  return mods.concat(key).filter(Boolean).join('+');
}

function buttonOf(m) {
  return m.button === 2 ? 'right' : (m.button === 1 ? 'middle' : 'left');
}

// 归一化坐标换算成页面坐标用的尺寸。
// 不能用启动时量到的尺寸：窗口被拉伸、最大化、全屏（F11）之后 innerWidth/innerHeight 都会变，
// 拿旧值换算就会整体偏移——越靠右下偏得越多。所以每次输入现问一次页面。
async function pageSize(page) {
  const s = await page.evaluate(() => ({
    w: Math.round(window.innerWidth || 0),
    h: Math.round(window.innerHeight || 0),
  })).catch(() => null);
  if (s && s.w > 100 && s.h > 100) return s;
  const vp = page.viewportSize();
  if (vp && vp.width > 100) return { w: vp.width, h: vp.height };
  return fallbackVp || { w: 1280, h: 800 };
}

async function applyInput(page, m) {
  if (!page || page.isClosed()) return;
  const nx = Math.min(1, Math.max(0, Number(m.x) || 0));
  const ny = Math.min(1, Math.max(0, Number(m.y) || 0));
  const vp = await pageSize(page);
  // 落在最右/最下一像素之外时浏览器会忽略，先夹到可点范围内
  const x = Math.min(nx * vp.w, vp.w - 1);
  const y = Math.min(ny * vp.h, vp.h - 1);
  const quiet = (p) => p.catch(() => {});
  switch (m.type) {
    case 'down':
      await quiet(page.mouse.move(x, y));
      await quiet(page.mouse.down({ button: buttonOf(m) }));
      break;
    case 'up':
      await quiet(page.mouse.move(x, y));
      await quiet(page.mouse.up({ button: buttonOf(m) }));
      break;
    case 'move':
      await quiet(page.mouse.move(x, y));
      break;
    case 'click':
      await quiet(page.mouse.move(x, y, { steps: 2 + Math.floor(Math.random() * 3) }));
      if (m.clicks === 2) await quiet(page.mouse.dblclick(x, y, { button: buttonOf(m) }));
      else await quiet(page.mouse.click(x, y, { button: buttonOf(m) }));
      break;
    case 'wheel':
      await quiet(page.mouse.move(x, y));
      await quiet(page.mouse.wheel(Number(m.dx) || 0, Number(m.dy) || 0));
      break;
    case 'key': {
      const combo = keyCombo(m);
      if (!combo) return;
      await quiet(page.keyboard.press(combo));
      break;
    }
    case 'text': {
      const text = String(m.text || '').slice(0, 200);
      if (text) await quiet(page.keyboard.type(text));
      break;
    }
    default:
      return;
  }
}

export function attachInput(getPage, opts = {}) {
  const cloak = opts.cloak || null;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let queuedMove = null;
  let moveScheduled = false;
  const run = (fn) => { chain = chain.then(fn).catch(() => {}); };
  rl.on('line', (line) => {
    if (line.startsWith('@@live ')) {
      if (opts.onLive) {
        const on = line.slice(7).trim() !== '0';
        try { opts.onLive(on); } catch (e) {}
      }
      return;
    }
    if (line.startsWith('@@win ')) {
      const mode = line.slice(6).trim();
      run(async () => {
        const r = cloak ? (mode === 'show' ? await cloak.show() : await cloak.hide()) : { ok: false };
        try { process.stdout.write('@@win ' + (r && r.ok ? 'ok' : 'none') + '\n'); } catch (e) {}
      });
      return;
    }
    if (!line.startsWith('@@in ')) return;
    let m = null;
    try { m = JSON.parse(line.slice(5)); } catch (e) { return; }
    if (m.type === 'move') {
      queuedMove = m;
      if (moveScheduled) return;
      moveScheduled = true;
      run(async () => { moveScheduled = false; const mm = queuedMove; queuedMove = null; await applyInput(getPage(), mm); });
      return;
    }
    run(() => applyInput(getPage(), m));
  });
  return () => { try { rl.close(); } catch (e) {} };
}

export async function startLive(page, siteKey, log = () => {}, opts = {}) {
  if (Number(opts.width) > 320 && Number(opts.height) > 240) {
    fallbackVp = { width: Math.round(Number(opts.width)), height: Math.round(Number(opts.height)) };
  }
  let cdp = null;
  let paused = false;
  let screencastOn = false;
  let acc = 0;                  // 帧时间预算余量：相位累加，保证平均帧率不因取整掉到一半
  let lastAt = Date.now();
  let blocked = false;          // stdout 背压：先丢帧，等 drain 再继续
  let sent = 0;
  const vp0 = page.viewportSize() || fallbackVp || { width: 1280, height: 800 };
  const outW = Math.min(vp0.width, MAX_W);
  const scale = outW / vp0.width;
  const castOpts = {
    format: 'jpeg',
    quality: QUALITY,
    maxWidth: Math.max(320, Math.round(outW)),
    maxHeight: Math.max(200, Math.round(vp0.height * scale)),
    everyNthFrame: 1,
  };
  const startCast = async () => {
    if (!cdp || screencastOn) return;
    try { await cdp.send('Page.startScreencast', castOpts); screencastOn = true; } catch (e) {}
  };
  // 帧行手工拼，不走 JSON.stringify：base64 一帧几十 KB，
  // stringify 会把它整个再扫一遍，白费一次内存带宽
  const keyJson = JSON.stringify(String(siteKey || ''));
  const frameLine = (w, h, b64) => '{"key":' + keyJson + ',"w":' + w + ',"h":' + h + ',"b64":"' + b64 + '"}\n';
  const stopCast = async () => {
    if (!cdp || !screencastOn) return;
    try { await cdp.send('Page.stopScreencast'); } catch (e) {}
    screencastOn = false;
  };
  try {
    process.stdout.on('drain', () => { blocked = false; });
  } catch (e) {}
  // 主进程发 @@live 0/1：非当前预览的账号停掉 screencast，省掉 Chrome 的 JPEG 编码和 IPC
  let pauseChain = Promise.resolve();
  const setPaused = (p) => {
    p = !!p;
    if (paused === p) return pauseChain;
    paused = p;
    pauseChain = pauseChain.then(() => (p ? stopCast() : startCast())).catch(() => {});
    return pauseChain;
  };
  const closeInput = attachInput(() => page, Object.assign({}, opts, {
    onLive: (on) => { setPaused(!on); },
  }));
  try {
    cdp = await page.context().newCDPSession(page);
    await startCast();
    if (paused) await stopCast();
    cdp.on('Page.screencastFrame', (f) => {
      try { cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); } catch (e) {}
      const now = Date.now();
      if (lastAt) acc += now - lastAt;
      lastAt = now;
      if (paused || blocked) return;
      // 60fps 封顶：用相位累加而不是"距上一帧不足 16ms 就丢"。
      // 高刷屏（100/120Hz）下后者会退化成隔帧发送（只剩 50fps）；
      // 累加器把余量留下来，平均仍是 60fps，偶尔连发两帧，画面更均匀。
      if (acc < PERIOD) return;
      acc = Math.min(acc - PERIOD, PERIOD);
      // 坐标换算要用视口尺寸（CDP 的 deviceWidth/Height 是屏幕尺寸，不能用）
      const vp = page.viewportSize() || fallbackVp || { width: 1280, height: 800 };
      let ok = true;
      try {
        ok = process.stdout.write('@@frame ' + frameLine(vp.width, vp.height, f.data));
      } catch (e) { ok = false; }
      if (!ok) blocked = true;
      sent += 1;
      if (sent === 1 || sent % 600 === 0) {
        log('实时画面 ' + (sent === 1 ? '首帧' : sent + ' 帧') + ' · 上限 ' + TARGET_FPS + 'fps · ' + castOpts.maxWidth + 'x' + castOpts.maxHeight + ' q' + castOpts.quality);
      }
    });
    // 看门狗：窗口钉在屏外后，少数机器上 screencast 会完全断帧（静态页本来就不出帧）。
    // 超过 1.5 秒没有帧就改用 page.screenshot 补一帧，保证预览不会永久停在旧画面。
    let shooting = false;
    const watchdog = setInterval(async () => {
      if (paused || Date.now() - lastAt <= 1500 || shooting) return;
      shooting = true;
      try {
        if (!page || page.isClosed()) return;
        const buf = await page.screenshot({ type: 'jpeg', quality: Math.min(QUALITY, 70), animations: 'disabled', caret: 'hide' });
        const vp = page.viewportSize() || fallbackVp || { width: 1280, height: 800 };
        lastAt = Date.now();
        process.stdout.write('@@frame ' + frameLine(vp.width, vp.height, buf.toString('base64')));
      } catch (e) {
      } finally {
        shooting = false;
      }
    }, 500);
    if (watchdog.unref) watchdog.unref();
    log('实时画面已连接（上限 ' + TARGET_FPS + 'fps）');
    return {
      ok: true,
      setPaused,
      stop: () => {
        clearInterval(watchdog);
        try { closeInput(); } catch (e) {}
        try { Promise.resolve(stopCast()).then(() => cdp.detach()).catch(() => {}); } catch (e) {}
      },
    };
  } catch (e) {
    log('实时画面不可用，退回定时截图（' + (e && e.message || e) + '）');
    try { if (cdp) await cdp.detach(); } catch (_) {}
    const capture = makePreview(page, siteKey);
    capture(0).catch(() => {});
    const timer = setInterval(() => { capture().catch(() => {}); }, 2500);
    return { ok: false, stop: () => { clearInterval(timer); try { closeInput(); } catch (e) {} } };
  }
}
