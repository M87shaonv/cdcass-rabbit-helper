// 连播引擎：Playwright 有头 Chrome/Edge + 注入页面播放脚本
//
// 课程进度以平台「学习记录」（/user/study_record）为准，不再看课程卡片上的百分比：
//   1. 拉 /user/study_record.json 全量分页 → 每个视频的 视频时长 / 已计学时 / 进度 / 状态
//   2. 未学（进度 0）：直接跳到该节点，从头播
//      未学完：剩余 = 视频时长 - 已计学时，从已计学时处续播
//   3. 播到结尾后随机 1–3 秒再查一次记录：达标（已学）就下一个，不达标按新的剩余量补播
//   4. 全部节点已学 → 这门课才算 100%
//
// 页面内脚本只负责播放/续播/保活/验证码定位；换节由 Node 侧按计划驱动
// （autoNext=false，避免页面在结尾 1.5 秒就跳走，丢掉最后的学时）。
//
// 用法（桌面端会带上 CDCAS_PROFILE / CDCAS_HIDDEN）：
//   node engine/run-course.mjs duxingkej
//   node engine/run-course.mjs duxingkej --courseId=1011342
//   node engine/run-course.mjs duxingkej --courseId=1011342 --planOnly=1
//   node engine/run-course.mjs duxingkej --courseId=1011342 --limit=2
import fs from 'node:fs';
import { resolveSite, profileDir, logsDir, runPaths } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { createCloak } from './lib/winwindow.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { ensureOcr, ocrImage } from './lib/ocr.mjs';
import { startLive } from './lib/live.mjs';
import { rand, sleep } from './lib/util.mjs';
import {
  fetchCourseRecord, fetchNodeRecord, summarize, orderByCatalog, resumePosition,
} from './lib/study.mjs';

const args = process.argv.slice(2);
const siteKey = args.find((a) => !a.startsWith('--')) || 'duxingkej';
const opt = (name) => {
  const hit = args.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=').slice(1).join('=') : null;
};
const site = resolveSite(siteKey);
const profileName = process.env.CDCAS_PROFILE || site.key;
const hidden = process.env.CDCAS_HIDDEN === '1';
const onlyCourse = opt('courseId');
const fromCourse = opt('from');          // 从这门课开始（含），用于验证“已完成 → 跳下一门”
const onlyNode = opt('nodeId');          // 只补某一个节点（诊断/验证用）
const planOnly = opt('planOnly') === '1' || opt('planOnly') === 'true';
const limit = Math.max(0, Number(opt('limit')) || 0);
const { statusFile, stopFlag } = runPaths(profileName);
const userscript = new URL('../page/userscript.js', import.meta.url);

fs.mkdirSync(logsDir(), { recursive: true });
const logFile = `${logsDir()}/run-${profileName.replace(/[^a-z0-9._-]/gi, '_')}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
const log = (msg) => {
  const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg;
  console.log(line);
  try { fs.appendFileSync(logFile, line + '\n'); } catch (e) {}
};
const stopping = () => fs.existsSync(stopFlag);
try { fs.rmSync(stopFlag, { force: true }); } catch (e) {}

// 父进程看门狗：桌面端被强杀/崩溃时不会走到"发停止标记"这一步，
// 引擎发现父进程没了就自己写停止标记，让主循环走正常收尾（存登录态、关浏览器），
// 避免留下还在跑的 Chrome 和孤儿进程。
const PARENT_PID = process.ppid;
const parentWatch = setInterval(() => {
  try {
    process.kill(PARENT_PID, 0);
  } catch (e) {
    try { fs.writeFileSync(stopFlag, 'parent-gone'); } catch (err) {}
    clearInterval(parentWatch);
  }
}, 5000);
if (parentWatch.unref) parentWatch.unref();

// 隐身守护：桌面端由主进程统一持有（所有账号共用一份 PowerShell），引擎不再各拉一份
const cloak = process.env.CDCAS_CLOAK_MAIN === '1' ? null : createCloak({ log });
const setCloak = (mode) => {
  if (!cloak) return;
  (mode === 'show' ? cloak.show() : cloak.hide()).catch(() => {});
};

if (!fs.existsSync(userscript)) {
  console.error('缺少 page/userscript.js');
  process.exit(1);
}
const scriptSource = fs.readFileSync(userscript, 'utf8');
let scriptCfg = {};
try { scriptCfg = JSON.parse(process.env.CDCAS_SCRIPT_CFG || '{}') || {}; } catch (e) {}
// 界面「自动下一节」关闭时：补完当前这一节就停，不擅自连着播下一节
const planAutoNext = scriptCfg.autoNext !== false;
// 页内脚本始终 autoNext=false：换节由本引擎按学习记录驱动，避免结尾 1.5 秒跳走丢掉最后一段学时
const desktopCfg = {
  enabled: true, autoPlay: scriptCfg.autoPlay !== false, autoNext: false,
  skipExam: true, muted: scriptCfg.muted !== false,
  solveCaptcha: false,   // 验证码交给本引擎（OCR 走 Node，避免页面 https→http 混合内容被拦）
  keepAlive: true, debug: false,
  goNextMin: 1200, goNextMax: 3000,
};

if (hidden && cloak) {
  cloak.path(profileDir(profileName)).catch(() => {});
  // 浏览器是本进程直接拉起的：按父进程 PID 匹配最稳（profile 命令行匹配作为兜底）
  cloak.parent(process.pid).catch(() => {});
  // 启动前就进入隐藏模式：窗口一出现（哪怕只有一帧）就会被守护进程钉到屏幕外
  cloak.hide().catch(() => {});
}
const ctx = await launchHeaded(profileDir(profileName), {
  hidden,
  browser: process.env.CDCAS_BROWSER || 'auto',
});
if (hidden) setCloak('hide');
// 恢复会话快照（桌面端为 safeStorage 加密存储）
const saved = await loadState(profileName);
if (saved) {
  try {
    if (saved.cookies && saved.cookies.length) await ctx.addCookies(saved.cookies);
    for (const o of saved.origins || []) {
      if (!o.origin.startsWith(site.origin)) continue;
      await ctx.addInitScript((items) => {
        for (const it of items) { try { localStorage.setItem(it.name, it.value); } catch (e) {} }
      }, o.localStorage || []);
    }
    log('已恢复会话快照');
  } catch (e) { log('会话快照恢复失败：' + e.message); }
}
// 注入脚本（只在平台域名生效；先写桌面端配置再执行脚本）
// addInitScript 在 document 还没 body 时就执行，脚本 boot 需要 DOM，
// 所以这里等 DOMContentLoaded 再启动（页面 DOM 就绪后再执行）。
// 桌面端不需要页面内的悬浮面板：启动后直接把面板节点移除，播放开关在客户端设置里。
const host = new URL(site.origin).hostname;
await ctx.addInitScript({
  content: [
    `if (location.hostname === ${JSON.stringify(host)}) {`,
    `  try { localStorage.setItem('__CDAS_PLAYER_CFG__', ${JSON.stringify(JSON.stringify(desktopCfg))}); } catch (e) {}`,
    `  var __cdasNoPanel = function () {`,
    `    try {`,
    `      var p = document.querySelector('div[id$="_panel"]');`,
    `      if (p && /课程助手|小兔助手/.test(p.textContent || '')) p.remove();`,
    `    } catch (e) {}`,
    `  };`,
    `  var __cdasBoot = function () {`,
    scriptSource,
    `    __cdasNoPanel();`,
    `  };`,
    `  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', __cdasBoot, { once: true }); }`,
    `  else { __cdasBoot(); }`,
    `}`,
  ].join('\n'),
});

const page = ctx.pages()[0] || (await ctx.newPage());
const live = process.env.CDCAS_PREVIEW === '0'
  ? { ok: false, stop: () => {} }
  : await startLive(page, profileName, log, { cloak });
let studyPosts = 0;
page.on('request', (req) => {
  if (/\/user\/node\/study$/.test(req.url())) {
    studyPosts++;
    if (studyPosts <= 3 || studyPosts % 20 === 0) log('学时上报 #' + studyPosts + ' ' + (req.postData() || '').slice(0, 80));
  }
});
const writeStatus = (obj) => {
  try { fs.writeFileSync(statusFile, JSON.stringify(Object.assign({ updatedAt: new Date().toISOString(), profile: profileName }, obj), null, 2)); } catch (e) {}
};

// 会话快照：登录态在运行中也可能续期；每 5 分钟落一次，退出前再落一次，
// 下次启动就不必再为"校验登录"多开一个 Chrome，更不会反复登录触发风控。
let lastPersist = 0;
async function persistSession(force) {
  if (!force && Date.now() - lastPersist < 5 * 60 * 1000) return;
  lastPersist = Date.now();
  try {
    const st = await ctx.storageState();
    const how = await saveState(profileName, st);
    log('会话快照已更新' + (how === 'enc' ? '（加密）' : '（未加密：主程序未运行）'));
  } catch (e) { log('会话快照保存失败：' + (e && e.message || e)); }
}

async function readCourses(p) {
  return p.evaluate(() => {
    const out = [];
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href*="/user/course?courseId="]')) {
      const id = (a.getAttribute('href').match(/courseId=(\d+)/) || [])[1];
      if (!id || seen.has(id) || !a.textContent.trim()) continue;
      seen.add(id);
      let box = a.closest('li') || a.parentElement;
      for (let i = 0; i < 4 && box && !/学习进度/.test(box.innerText || ''); i++) box = box.parentElement;
      const txt = (box && box.innerText || '').replace(/\s+/g, ' ');
      out.push({
        courseId: id,
        title: a.textContent.trim().slice(0, 80),
        progress: parseFloat((txt.match(/学习进度：\s*([\d.]+)%/) || [])[1] || '0'),
      });
    }
    return out;
  });
}

async function readNode(p) {
  return p.evaluate(() => {
    const shown = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 2 && r.height > 2 && st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) !== 0;
    };
    const pickCap = (root) => {
      const img = Array.from(root.querySelectorAll('img')).filter((im) => /\/service\/code/.test(im.getAttribute('src') || '') && shown(im))[0];
      if (!img) return null;
      const input = Array.from(root.querySelectorAll('input')).filter((i) => shown(i) && !['hidden', 'checkbox', 'radio'].includes(i.type))[0];
      const btn = Array.from(root.querySelectorAll('.layui-layer-btn0, button, a')).filter((b) => shown(b) && /确定|确认|提交|开始播放|继续|播放/.test((b.textContent || '').trim()))[0];
      if (input) input.setAttribute('data-cdas-cap', '1');
      if (btn) btn.setAttribute('data-cdas-submit', '1');
      img.setAttribute('data-cdas-img', '1');
      return { hasInput: !!input, hasBtn: !!btn };
    };
    const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
    const videos = Array.from(document.querySelectorAll('video'));
    let v = null;
    for (const x of videos) {
      if (!v) { v = x; continue; }
      const a = x.getBoundingClientRect(), b = v.getBoundingClientRect();
      if (a.width * a.height > b.width * b.height) v = x;
    }
    const links = Array.from(document.querySelectorAll('.detmain-navlist a[href*="/user/node"]'));
    const cur = document.querySelector('.detmain-navlist a.on[href*="/user/node"]') || null;
    const idx = cur ? links.indexOf(cur) : -1;
    let cap = null;
    const box = document.getElementById('video-captcha');
    if (box && box.children.length && shown(box)) {
      const hasCodeImg = pickCap(box);
      // 平台还有点击式验证码（canvas/图片），不一定走 /service/code，也要认出来并暂停重试
      const hasAny = Array.from(box.querySelectorAll('input,img,canvas'))
        .some((el) => shown(el) && !['hidden', 'checkbox', 'radio'].includes(el.type || ''));
      if (hasCodeImg || hasAny) cap = { type: hasCodeImg ? 'video-captcha' : 'other' };
    }
    if (!cap) {
      for (const layer of document.querySelectorAll('.layui-layer')) {
        if (!shown(layer)) continue;
        if (pickCap(layer.querySelector('.layui-layer-wrap') || layer)) { cap = { type: 'layui' }; break; }
      }
    }
    return {
      url: location.href,
      nodeId: val('video-nodeId'),
      index: idx + 1, total: links.length,
      nodeTitle: cur ? (cur.textContent || '').replace(/\s+/g, ' ').trim() : '',
      currentTime: v ? v.currentTime : 0,
      duration: v && isFinite(v.duration) && v.duration > 0 ? v.duration : parseFloat(val('video-duration')) || 0,
      paused: v ? v.paused : true,
      ended: v ? v.ended : false,
      ready: v ? v.readyState : 0,
      captcha: cap,
    };
  }).catch(() => null);
}

function waitManualCaptcha() {
  log('验证码需要手动输入：请在客户端预览里直接输入（需要原生窗口可点「显示窗口」）');
}

async function solveCaptcha(p) {
  const shot = await p.evaluate(() => {
    const img = document.querySelector('img[data-cdas-img="1"]');
    if (!img) return '';
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      return String(c.toDataURL('image/png')).split(',')[1] || '';
    } catch (e) { return ''; }
  }).catch(() => '');
  if (!shot) { log('取验证码图失败，尝试元素截图'); }
  let code = shot ? await ocrImage(shot) : '';
  if (!code) {
    // canvas 空白帧（图片刚刷新）时用 CDP 元素截图再识别一次，减少手打
    const el = await p.locator('img[data-cdas-img="1"]').screenshot({ type: 'png' }).catch(() => null);
    if (el && el.length) code = await ocrImage(el.toString('base64'));
  }
  if (!code) { log('OCR 未连上/未识别，等待手打'); return false; }
  log('OCR 识别为 ' + code + '，开始键入');
  await p.locator('input[data-cdas-cap="1"]').first().click({ timeout: 4000 }).catch(() => {});
  await p.keyboard.type(code, { delay: 25 });
  await sleep(rand(120, 280));
  await p.locator('[data-cdas-submit="1"]').first().click({ timeout: 4000 }).catch(() => {});
  await sleep(rand(700, 1300));
  return true;
}

// 目录顺序：节点页左侧列表的 nodeId 顺序，用来决定补学先后（和学习记录接口返回顺序无关）
async function readCatalogOrder(p) {
  return p.evaluate(() => Array.from(document.querySelectorAll('.detmain-navlist a[href*="/user/node"]'))
    .map((a) => ((a.getAttribute('href') || '').match(/nodeId=(\d+)/) || [])[1])
    .filter(Boolean));
}

function fmt(s) {
  if (!isFinite(s) || s < 0) return '--:--';
  s = Math.floor(s);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function fmtLong(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? h + ' 小时 ' + m + ' 分' : m + ' 分钟';
}

// 进入课程详情页并落到一个节点页，拿到左侧目录顺序
async function enterCourse(course) {
  await page.goto(site.origin + '/user/course?courseId=' + course.courseId, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // 首次登录的「修改密码」提示框会挡住按钮；只点右上角 X（点确定会跳转到改密页）
  await page.evaluate(() => { for (const el of document.querySelectorAll('.layui-layer-close')) { try { el.click(); } catch (e) {} } }).catch(() => {});
  await page.waitForFunction(() => {
    return !!(document.querySelector('a.btn1[href*="/user/node?nodeId="]') ||
      Array.from(document.querySelectorAll('a[href*="/user/node?nodeId="]')).filter((x) => /学习/.test(x.textContent || ''))[0]);
  }, { timeout: 15000 }).catch(() => {});
  const cont = await page.evaluate(() => {
    const a = document.querySelector('a.btn1[href*="/user/node?nodeId="]') ||
      Array.from(document.querySelectorAll('a[href*="/user/node?nodeId="]')).filter((x) => /学习/.test(x.textContent || ''))[0];
    if (!a) return '';
    a.setAttribute('data-cdas-cont', '1');
    return a.getAttribute('href');
  });
  if (!cont) return false;
  let entered = false;
  try {
    await page.locator('a[data-cdas-cont="1"]').first().click({ timeout: 5000 });
    entered = await page.waitForSelector('video', { timeout: 20000 }).then(() => true).catch(() => false);
  } catch (e) {}
  if (!entered) {
    await page.goto(new URL(cont, site.origin).href, { waitUntil: 'domcontentloaded', timeout: 45000 });
  }
  await page.waitForSelector('video', { timeout: 30000 }).catch(() => {});
  return true;
}

// 让视频从 pos 秒开始播（pos<=1 视为从头）
async function startPlayback(pos, muted) {
  return page.evaluate(({ p, m }) => {
    const vs = Array.from(document.querySelectorAll('video'));
    if (!vs.length) return { ok: false };
    let v = vs[0];
    for (const x of vs) {
      const a = x.getBoundingClientRect(), b = v.getBoundingClientRect();
      if (a.width * a.height > b.width * b.height) v = x;
    }
    try { v.muted = !!m; } catch (e) {}
    try { v.volume = 0; } catch (e) {}
    if (p > 1) { try { v.currentTime = p; } catch (e) {} }
    try { v.play().catch(() => {}); } catch (e) {}
    return { ok: true, t: v.currentTime, d: v.duration, paused: v.paused };
  }, { p: pos, m: muted }).catch(() => ({ ok: false }));
}

// 补一个节点：续播 → 播到结尾 → 等 1–3 秒 → 查记录；没达标按新的剩余量再补
async function playNode(course, item, planInfo, ocr) {
  let target = item;
  let attempt = 0;
  let maxAttempt = 3;
  while (attempt < maxAttempt) {
    if (stopping()) return { stopped: true };
    const pos = attempt === 0 ? resumePosition(target) : Math.max(0, (target.videoSeconds || 0) - Math.max(1, target.remaining) - 3);
    log(`▶ 第 ${planInfo.index}/${planInfo.total} 个待补 · ${target.name} · ` +
      `时长 ${fmt(target.videoSeconds)} · 已计 ${fmt(target.studiedSeconds)} · ` +
      `剩余 ${fmt(target.remaining)} · 从 ${fmt(pos)} 开始` + (attempt ? `（第 ${attempt + 1} 次补）` : ''));

    await page.goto(new URL(target.url, site.origin).href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    // 页面可能先弹"其他视频页面已打开"之类提示，关掉不影响播放
    await page.evaluate(() => { for (const el of document.querySelectorAll('.layui-layer-close')) { try { el.click(); } catch (e) {} } }).catch(() => {});
    const ready = await page.waitForFunction(() => {
      const v = document.querySelector('video');
      return v && (v.readyState >= 1 || (isFinite(v.duration) && v.duration > 1));
    }, { timeout: 25000 }).then(() => true).catch(() => false);
    if (!ready) {
      log('节点页视频未就绪，跳过该节点');
      return { ok: false, item: target };
    }
    await sleep(rand(800, 1800));
    // 记录里 videoDuration 偶尔是 00:00（平台漏填），以页面真实时长为准；续播点也不能太贴近结尾，
    // 至少留 10 秒，否则一进去就 ended，学时一秒都加不上。
    const live = await readNode(page);
    const actual = live && live.duration > 0 ? live.duration : 0;
    let startPos = pos;
    if (actual > 0) {
      if (!target.videoSeconds) target.videoSeconds = Math.round(actual);
      if (startPos > actual - 10) startPos = Math.max(0, actual - Math.max(10, Math.min(30, actual / 3)));
    }
    if (startPos !== pos) log('  页面实际时长 ' + fmt(actual) + '，续播点调整为 ' + fmt(startPos));
    const started = await startPlayback(startPos, desktopCfg.muted);
    if (!started.ok) { log('未找到可播放的 <video>，跳过'); return { ok: false, item: target }; }

    const budget = (target.videoSeconds ? Math.max(target.videoSeconds - startPos, 30) : 4 * 3600) + 150;
    const t0 = Date.now();
    let lastResumeAt = Date.now();
    let capTried = 0;
    let capHinted = false;
    let lastSig = '';
    let lastLog = 0;
    let timedOut = false;
    while (true) {
      if (stopping()) return { stopped: true };
      await sleep(2000);
      if (page.url().includes('/user/login')) {
        log('登录态失效，页面跳转到登录页');
        return { needLogin: true };
      }
      const st = await readNode(page);
      if (!st) continue;
      const sig = [st.captcha ? 1 : 0, st.nodeId, st.index, Math.floor(st.currentTime / 2), st.paused ? 1 : 0, st.ended ? 1 : 0].join('|');
      if (sig !== lastSig) {
        lastSig = sig;
        writeStatus({
          state: st.captcha ? 'captcha' : 'playing',
          course: statusCourse(course),
          node: st,
          plan: planInfo,
        });
      }
      if (Date.now() - lastLog > 30000) {
        lastLog = Date.now();
        log(`  ${fmt(st.currentTime)}/${fmt(st.duration)} · ${st.nodeTitle || target.name}` + (st.captcha ? ' · 验证码' : ''));
      }
      if (st.captcha) {
        const canSolve = ocr.ok && st.captcha.type !== 'other';
        if (canSolve && capTried < 3) { capTried++; await solveCaptcha(page); }
        else if (canSolve) { await sleep(10000); capTried = 0; }
        else { if (!capHinted) { capHinted = true; waitManualCaptcha(); } await sleep(5000); }
        lastResumeAt = Date.now();
        continue;
      }
      capTried = 0;
      capHinted = false;
      if (st.ended) break;
      if (st.duration && st.currentTime >= st.duration - 0.3) break;
      if (st.paused && !st.ended) {
        if (Date.now() - lastResumeAt > 10000) {
          log('暂停超过 10 秒，兜底续播');
          await startPlayback(0, desktopCfg.muted);
          lastResumeAt = Date.now();
        }
      } else {
        lastResumeAt = Date.now();
      }
      if ((Date.now() - t0) / 1000 > budget) { timedOut = true; break; }
      await persistSession(false);
    }

    // 播到结尾后不要立刻查：平台在 ended 时上报，给 1–3 秒随机延迟，避免读到上一份数据
    const waitMs = Math.round(rand(1000, 3000));
    await sleep(waitMs);
    let fresh = null;
    try { fresh = await fetchNodeRecord(page, course.courseId, target.nodeId, target.name); }
    catch (e) { log('查询学习记录失败：' + (e && e.message || e)); }
    if (fresh) {
      if (actual > 0 && !fresh.videoSeconds) fresh.videoSeconds = Math.round(actual);
      target = fresh;
      log('  复查学习记录：' + target.stateText + ' · ' + Math.round(target.progress * 100) + '% · 已计 ' + fmt(target.studiedSeconds));
    } else {
      log('  复查学习记录失败，按未达标处理');
    }
    if (fresh && fresh.done) {
      writeStatus({ state: 'node-done', course: statusCourse(course), node: { nodeTitle: target.name, index: planInfo.index, total: planInfo.total }, plan: planInfo });
      return { ok: true, item: target };
    }
    if (timedOut) {
      log('  本节点播放超时（' + Math.round(budget) + 's），按未达标处理');
      return { ok: false, item: target, timeout: true };
    }
    attempt++;
    if (attempt >= maxAttempt) {
      log('  已尝试 ' + maxAttempt + ' 次仍未达标，先跳过，稍后统一重试');
      return { ok: false, item: target };
    }
    log('  还差 ' + fmt(target.remaining) + '，按剩余时长再补一次');
  }
  return { ok: false, item: target };
}

// 兜底：学习记录接口不可用（平台改版/临时故障）时，退回页面连播：
// 从「继续学习」节点开始，播完点目录里的下一节，跳过考试节点。
// 这条路径不知道哪些已学完，只会按目录往后播，属于最后手段。
async function legacyCourse(course, ocr) {
  log('学习记录不可用，退回页面连播模式（无法按记录跳过已学视频）');
  const ok = await enterCourse(course);
  if (!ok) { log('课程页没有可进入的节点，跳过'); return 'skip'; }
  for (let guard = 0; guard < 200; guard++) {
    if (stopping()) return 'stopped';
    await page.waitForSelector('video', { timeout: 30000 }).catch(() => {});
    const head = await readNode(page);
    if (head && head.captcha && ocr.ok) await solveCaptcha(page);
    log('▶ 连播：' + ((head && head.nodeTitle) || page.url()));
    await sleep(rand(800, 1600));
    await startPlayback(0, desktopCfg.muted);
    let lastResume = Date.now();
    let end = false;
    while (!end) {
      if (stopping()) return 'stopped';
      await sleep(2500);
      if (page.url().includes('/user/login')) return 'needLogin';
      const st = await readNode(page);
      if (!st) continue;
      if (st.captcha) {
        if (ocr.ok && st.captcha.type !== 'other') await solveCaptcha(page);
        else log('验证码需要人工处理（可在预览里直接输入）');
        await sleep(4000);
        lastResume = Date.now();
        continue;
      }
      if (st.ended || (st.duration && st.currentTime >= st.duration - 0.3)) end = true;
      else if (st.paused && Date.now() - lastResume > 10000) { await startPlayback(st.currentTime, desktopCfg.muted); lastResume = Date.now(); }
      else if (!st.paused) lastResume = Date.now();
      await persistSession(false);
    }
    await sleep(rand(1000, 3000));
    const next = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('.detmain-navlist a[href*="/user/node"]'));
      const cur = document.querySelector('.detmain-navlist a.on[href*="/user/node"]');
      const i = links.indexOf(cur);
      for (let k = i + 1; k < links.length; k++) {
        const t = (links[k].textContent || '').replace(/\s+/g, ' ').trim();
        if (/考试|测试|测验/.test(t)) continue;
        return links[k].getAttribute('href');
      }
      return '';
    }).catch(() => '');
    if (!planAutoNext) { log('已按设置停在当前视频（自动下一节已关闭）'); return 'done'; }
    if (!next) { log('已到最后一个视频节点'); return 'done'; }
    await page.goto(new URL(next, site.origin).href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
  return 'done';
}

function statusCourse(course) {  if (!course) return null;
  return {
    courseId: course.courseId,
    title: course.title,
    progress: course.recordProgress != null ? course.recordProgress : course.progress,
    record: course.record || null,
  };
}

try {
  // 登录态检查
  await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (page.url().includes('/user/login')) {
    log('未登录，请先在客户端里登录');
    writeStatus({ state: 'need-login' });
    await ctx.close();
    process.exit(3);
  }
  await page.waitForFunction(() => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 10000 }).catch(() => {});
  // 登录有效：立刻把最新 cookie/localStorage 落盘，下次启动可直接沿用
  await persistSession(true);
  let courses = await readCourses(page);
  log('课程：' + courses.map((c) => c.title + ' ' + c.progress + '%').join(' | '));

  const ocrOff = process.env.CDCAS_OCR === '0';
  const ocr = ocrOff ? { ok: false, disabled: true } : await ensureOcr({ waitMs: 25000 });
  if (ocrOff) log('自动验证码已关闭，视频验证码将等待手动输入');
  else log('OCR 服务：' + (ocr.ok ? (ocr.started ? '已自动启动' : '已连接') : '未连接（验证码将等待手打）' + (ocr.reason ? '：' + ocr.reason : '')));

  // 不再按课程卡片百分比预筛：卡片进度可能滞后，是否完成一律以学习记录为准
  let queue = courses.slice();
  if (onlyCourse) queue = courses.filter((c) => c.courseId === onlyCourse);
  else if (fromCourse) {
    const i = courses.findIndex((c) => c.courseId === fromCourse);
    queue = i >= 0 ? courses.slice(i) : queue;
  }
  let stopped = false;
  let needLogin = false;
  let settingStop = false;      // 用户关了「自动下一节」：补完一节就收工
  const recordState = new Map();   // courseId -> { done, total }

  for (let qi = 0; qi < queue.length; qi++) {
    const course = queue[qi];
    if (stopping()) { stopped = true; log('收到停止请求，结束运行'); break; }
    if (course.progress >= 100 && !onlyCourse) {
      // 卡片显示 100% 也查一次记录：记录里只要还有没学完的，就继续补
      log('《' + course.title + '》卡片显示 100%，仍以学习记录复核一次');
    }
    log('进入课程：《' + course.title + '》（卡片 ' + course.progress + '%）');

    let rec = null;
    try { rec = await fetchCourseRecord(page, course.courseId); }
    catch (e) {
      log('读取学习记录失败：' + (e && e.message || e));
      writeStatus({ state: 'error', message: String(e && e.message || e) });
      const fb = await legacyCourse(course, ocr);
      if (fb === 'needLogin') { needLogin = true; break; }
      if (fb === 'stopped') { stopped = true; break; }
      continue;
    }
    let items = rec.list;
    let sum = summarize(items);
    recordState.set(course.courseId, { done: sum.done, total: sum.total });
    course.record = sum;
    course.recordProgress = sum.total ? Math.round((sum.done / sum.total) * 100) : 0;
    log(`学习记录：${sum.done}/${sum.total} 已学 · 未学 ${sum.unlearned} · 未学完 ${sum.partial} · 还差 ${fmtLong(sum.remaining)}`);
    writeStatus({ state: 'course-record', course: statusCourse(course), record: sum });

    if (!sum.total) { log('这门课没有视频记录，跳过'); continue; }
    let pending = items.filter((x) => !x.done && !x.locked);
    if (!pending.length) {
      log('《' + course.title + '》学习记录已全部「已学」，视为 100%');
      writeStatus({ state: 'skip-done', course: statusCourse(course), record: sum });
      continue;
    }
    if (onlyNode) pending = pending.filter((x) => x.nodeId === onlyNode);

    // 目录顺序（节点页左侧列表）。拿不到就退回接口顺序
    let order = [];
    if (!planOnly) {
      const ok = await enterCourse(course);
      if (ok) order = await readCatalogOrder(page).catch(() => []);
      if (!order.length) order = items.map((x) => x.nodeId);
    } else {
      order = items.map((x) => x.nodeId);
    }
    pending = orderByCatalog(pending, order);
    if (limit) pending = pending.slice(0, limit);

    log(`待补 ${pending.length} 个视频：` + pending.slice(0, 6).map((x) => x.name).join(' / ') + (pending.length > 6 ? ' …' : ''));
    if (planOnly) {
      for (const it of pending) {
        log(`  · ${it.name} | 状态 ${it.stateText} | 视频 ${fmt(it.videoSeconds)} | 已计 ${fmt(it.studiedSeconds)} | 剩余 ${fmt(it.remaining)} | 续播 ${fmt(resumePosition(it))}`);
      }
      continue;
    }

    let doneCount = 0;
    let failed = [];
    for (let i = 0; i < pending.length; i++) {
      if (stopping()) { stopped = true; break; }
      let item = pending[i];
      // 播放前再确认一次：别的窗口/平台侧可能已经学完，避免整段重看
      try {
        const fresh = await fetchNodeRecord(page, course.courseId, item.nodeId, item.name);
        if (fresh) {
          item = fresh;
          if (fresh.done) { log('已达标，跳过：' + item.name); continue; }
        }
      } catch (e) {}
      const info = { index: i + 1, total: pending.length, remaining: item.remaining };
      const r = await playNode(course, item, info, ocr);
      if (r.needLogin) { needLogin = true; break; }
      if (r.stopped) { stopped = true; break; }
      if (r.ok) {
        doneCount += 1;
        const s = recordState.get(course.courseId) || { done: 0, total: pending.length };
        s.done += 1;
        recordState.set(course.courseId, s);
        if (!planAutoNext) {
          log('本节已达标；「自动下一节」已关闭，先停在这里');
          settingStop = true;
          break;
        }
      } else {
        failed.push(item);
      }
      await persistSession(false);
    }
    if (stopped || needLogin) break;

    // 收尾复核：以记录为准判断这门课是否 100%
    let after = null;
    try { after = await fetchCourseRecord(page, course.courseId); } catch (e) {}
    if (after) {
      const s2 = summarize(after.list);
      course.record = s2;
      course.recordProgress = s2.total ? Math.round((s2.done / s2.total) * 100) : 0;
      recordState.set(course.courseId, { done: s2.done, total: s2.total });
      const left = after.list.filter((x) => !x.done);
      if (!left.length) log('《' + course.title + '》学习记录 100%（' + s2.done + '/' + s2.total + ' 已学）');
      else log('《' + course.title + '》学习记录 ' + s2.done + '/' + s2.total + '，仍有 ' + left.length + ' 个未达标：' + left.slice(0, 5).map((x) => x.name).join(' / ') + (left.length > 5 ? ' …' : ''));
      writeStatus({ state: left.length ? 'course-partial' : 'course-done', course: statusCourse(course), record: s2 });
    } else if (failed.length) {
      log('有 ' + failed.length + ' 个节点本轮未达标，下次运行会继续补');
    }
    if (settingStop) break;
  }

  if (stopped) writeStatus({ state: 'idle', stopped: true });
  if (!needLogin) {
    if (stopped) {
      log('已停止');
    } else {
      const todo = Array.from(recordState.values());
      const allDone = todo.length > 0 && todo.every((s) => s.total === 0 || s.done >= s.total);
      log('结束。本次课程学习记录：' + (todo.length ? todo.map((s) => s.done + '/' + s.total).join(' | ') : '无'));
      writeStatus({ state: allDone ? 'done' : 'idle', courses, allDone, records: todo });
    }
  } else {
    writeStatus({ state: 'need-login' });
    process.exitCode = 3;
  }
} catch (e) {
  log('运行异常：' + (e && e.message || e));
  writeStatus({ state: 'error', message: String(e && e.message || e) });
} finally {
  try { await persistSession(true); } catch (e) {}
  try { if (live && live.stop) live.stop(); } catch (e) {}
  if (cloak) cloak.stop();
  await ctx.close().catch(() => {});
}
