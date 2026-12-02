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
import net from 'node:net';
import { resolveSite, profileDir, logsDir, runPaths, siteHost } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { createCloak } from './lib/winwindow.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { ensureOcr, ocrImage } from './lib/ocr.mjs';
import { startLive } from './lib/live.mjs';
import { rand, sleep } from './lib/util.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { readCourses, readCatalogOrder } from './lib/courses.mjs';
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
let ctx;
try {
  ctx = await launchHeaded(profileDir(profileName), {
    hidden,
    browser: process.env.CDCAS_BROWSER || 'auto',
  });
} catch (e) {
  // 浏览器起不来（profile 被占用 / Chrome 被卸载 / 参数异常）：必须留下可读的日志，
  // 否则桌面端只看到一个退出码，用户完全不知道发生了什么
  log('浏览器启动失败：' + (e && e.message || e));
  writeStatus({ state: 'error', message: '浏览器启动失败：' + String(e && e.message || e).slice(0, 120) });
  process.exitCode = 1;
  throw Object.assign(new Error('浏览器启动失败'), { handled: true });
}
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
// 自动化动作计数：界面「自动登录 / 自动下一节 / 自动验证码 / 自动模拟」直接读它
const autoStats = { login: 0, next: 0, code: 0, sim: 0 };
let lastStatus = null;
// 状态文件不再每 2 秒全量重写：状态种类变了立刻写，纯进度最多 12 秒一次。
// 主进程每秒 stat 一次目录，写法太勤会让长时间挂机一直有磁盘和 CPU 抖动。
let statusTimer = null;
let statusWrittenAt = 0;
let statusWrittenKind = '';
const TERMINAL_STATES = new Set(['idle', 'done', 'error', 'stopped']);
function statusKindOf(s) {
  const n = s.node || null;
  return [
    s.state || '', s.message || '', s.allDone ? 1 : 0, s.stopped ? 1 : 0,
    (s.course && s.course.courseId) || '',
    (s.plan && s.plan.index) || '',
    // 换节、暂停、弹验证码都要立刻反映到界面，不能等 12 秒
    (n && (n.nodeId || n.index)) || '',
    n && n.paused ? 'p' : '',
    n && n.captcha ? 'c' : '',
  ].join('|');
}
function flushStatus() {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  if (!lastStatus) return;
  lastStatus.updatedAt = new Date().toISOString();
  lastStatus.auto = Object.assign({}, autoStats);
  try { fs.writeFileSync(statusFile, JSON.stringify(lastStatus, null, 2)); } catch (e) {}
  statusWrittenAt = Date.now();
  statusWrittenKind = statusKindOf(lastStatus);
}
function queueStatus() {
  if (!lastStatus) return;
  const now = Date.now();
  const changed = statusKindOf(lastStatus) !== statusWrittenKind;
  const gap = changed ? 800 : 12000;
  // 收尾状态（停止/完成/出错）必须当场落盘：写完进程可能就退出了，定时器等不到
  if (TERMINAL_STATES.has(lastStatus.state) || now - statusWrittenAt >= gap) { flushStatus(); return; }
  if (statusTimer) return;
  statusTimer = setTimeout(() => { statusTimer = null; flushStatus(); }, gap - (now - statusWrittenAt));
  statusTimer.unref && statusTimer.unref();
}
const writeStatus = (obj) => {
  lastStatus = Object.assign({ updatedAt: new Date().toISOString(), profile: profileName }, obj, { auto: Object.assign({}, autoStats) });
  queueStatus();
};
// 计数变了就立刻重写一次状态文件，界面不用等下一轮播放刷新
function bumpAuto(k) {
  if (!(k in autoStats)) return;
  autoStats[k] += 1;
  if (!lastStatus) return;
  lastStatus.auto = Object.assign({}, autoStats);
  flushStatus();
}

// —— 学习记录实时快照 ——
// 引擎本来就在按「学习记录」核对进度，这里把读到的课程记录顺手写到磁盘，
// 主进程合并进「学习记录」面板。这样界面看到的是正在播放的这个浏览器里的真实数据，
// 不用再为看记录另开一个浏览器（同账号双开会互相顶下线，也更容易触发风控）。
const liveRecordsFile = statusFile.replace(/status-([^/\\]+)\.json$/, 'live-$1.json');
const liveCourses = new Map();     // courseId -> 课程记录（和记录面板同一套字段）
function snapshotCourse(course, rec) {
  const nodes = rec.list.slice().sort((a, b) =>
    (Number(a.chapterId) - Number(b.chapterId)) || (a.sort - b.sort) || String(a.nodeId).localeCompare(String(b.nodeId))
  ).map((n) => ({
    nodeId: n.nodeId,
    name: n.name,
    state: n.state,
    stateText: n.stateText,
    videoSeconds: n.videoSeconds,
    studiedSeconds: Math.min(n.studiedSeconds, n.videoSeconds || n.studiedSeconds),
    remaining: n.remaining,
    progress: Math.round(n.progress * 1000) / 10,
  }));
  const sum = summarize(rec.list);
  const learned = nodes.reduce((a, n) => a + (n.videoSeconds ? Math.min(n.studiedSeconds, n.videoSeconds) : 0), 0);
  return {
    courseId: String(course.courseId),
    title: course.title,
    cardProgress: course.progress,
    ok: true,
    total: sum.total,
    done: sum.done,
    partial: sum.partial,
    unlearned: sum.unlearned,
    remaining: sum.remaining,
    totalSeconds: sum.totalSeconds,
    learnedSeconds: learned,
    percent: sum.total ? Math.round((sum.done / sum.total) * 1000) / 10 : 0,
    complete: sum.total > 0 && sum.done === sum.total,
    nodes,
    at: new Date().toISOString(),
  };
}
function publishLive() {
  if (!liveCourses.size) return;
  try {
    const payload = {
      ok: true,
      live: true,
      platform: site.key,
      platformName: site.name,
      origin: site.origin,
      account: credUser,
      fetchedAt: new Date().toISOString(),
      courses: Array.from(liveCourses.values()),
    };
    fs.writeFileSync(liveRecordsFile, JSON.stringify(payload));
  } catch (e) {}
}
// 单节达标后只改这一节，省得整门课重读一遍记录
function patchLiveNode(courseId, item) {
  const cur = liveCourses.get(String(courseId));
  if (!cur || !item) return;
  const i = cur.nodes.findIndex((n) => n.nodeId === String(item.nodeId));
  if (i < 0) return;
  cur.nodes[i] = {
    nodeId: item.nodeId,
    name: item.name || cur.nodes[i].name,
    state: item.state,
    stateText: item.stateText,
    videoSeconds: item.videoSeconds,
    studiedSeconds: Math.min(item.studiedSeconds, item.videoSeconds || item.studiedSeconds),
    remaining: item.remaining,
    progress: Math.round(item.progress * 1000) / 10,
  };
  const done = cur.nodes.filter((n) => n.state === 'done').length;
  const remaining = cur.nodes.reduce((a, n) => a + (n.state === 'done' ? 0 : Math.max(0, n.remaining || 0)), 0);
  cur.done = done;
  cur.remaining = remaining;
  cur.percent = cur.total ? Math.round((done / cur.total) * 1000) / 10 : 0;
  cur.complete = cur.total > 0 && done === cur.total;
  cur.at = new Date().toISOString();
  publishLive();
}

// 会话快照：登录态在运行中也可能续期；每 5 分钟落一次，退出前再落一次，
// 下次启动就不必再为"校验登录"多开一个 Chrome，更不会反复登录触发风控。
let lastPersist = 0;
async function persistSession(force) {
  if (!force && Date.now() - lastPersist < 5 * 60 * 1000) return;
  lastPersist = Date.now();
  try {
    const st = await ctx.storageState();
    const how = await saveState(profileName, st);
    log(how === 'enc' ? '会话快照已更新（加密）' : how === 'plain' ? '会话快照已更新（明文，仅调试）' : '会话快照没有存上：加密服务不可用');
  } catch (e) { log('会话快照保存失败：' + (e && e.message || e)); }
}

// 桌面端要看学习记录/考试时，让它把当前浏览器里的会话立刻落盘：
// 正在刷课的账号 cookie 一定是最新的，直接拿来用，比另开浏览器登录便宜，也不会互相挤下线。
if (typeof process.send === 'function') {
  process.on('message', async (m) => {
    if (!m || m.t !== 'dump-state') return;
    if (!ctx) {
      try { process.send({ t: 'state-dumped', ok: false }); } catch (e) {}
      return;
    }
    await persistSession(true);
    try { process.send({ t: 'state-dumped', ok: true }); } catch (e) {}
  });
}

// —— 凭据（桌面端通过 IPC 匿名管道下发：不写文件、不进环境变量）——
let credUser = process.env.CDCAS_USER || '';
let credPass = process.env.CDCAS_PASS || '';
let credSchool = process.env.CDCAS_SCHOOL || '';
async function readAuthFromParent() {
  if (typeof process.send !== 'function') return false;
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; clearTimeout(tm); resolve(v); } };
    const tm = setTimeout(() => fin(false), 6000);
    process.on('message', (m) => {
      if (m && m.t === 'auth') {
        credUser = String(m.user || credUser);
        credPass = String(m.pass || credPass);
        credSchool = String(m.school || credSchool);
        fin(true);
      }
    });
    try { process.send({ t: 'auth-ready' }); } catch (e) { fin(false); }
  });
}
// 把学到的学校告诉桌面端，下次登录直接用它，不用再逐个试
function reportSchool(id, name) {
  if (!id || typeof process.send !== 'function') return;
  try { process.send({ t: 'school', id: String(id), name: name || '' }); } catch (e) {}
}

// 会话失效（跳登录页 / 「您已被强制下线」弹窗）→ 自动重登；成功返回 true
let reloginAt = 0;
let reloginCount = 0;
async function recoverSession(why, ocr) {
  // 15 秒内重复触发（例如播放循环和打开节点同时发现）不重复登录：会话已经好了就直接放行
  if (Date.now() - reloginAt < 15000) return !(await sessionProblem(page)).kind;
  reloginAt = Date.now();
  reloginCount += 1;
  writeStatus({ state: 'relogin', message: '登录已失效，正在自动重新登录' + (why ? '：' + why : '') });
  log('检测到登录态失效' + (why ? '（' + why + '）' : '') + '，开始自动重新登录（第 ' + reloginCount + ' 次）');
  await dismissPopups(page).catch(() => {});
  if (!credUser || !credPass) { log('没有可用的账号密码，无法自动登录'); return false; }
  let ocrNow = ocr;
  if (!ocrNow || !ocrNow.ok) {
    try { ocrNow = await ensureOcr({ waitMs: 20000 }); } catch (e) { ocrNow = { ok: false }; }
  }
  let r = null;
  try {
    r = await autoLogin(page, {
      origin: site.origin, user: credUser, pass: credPass, ocr: ocrNow,
      schoolId: credSchool,
      onSchool: (id, name) => { credSchool = String(id); reportSchool(id, name); },
      log,
      checkStop: () => { if (stopping()) throw Object.assign(new Error('已停止'), { stopped: true }); },
      writeStatus,
    });
  } catch (e) {
    if (e && e.stopped) throw e;
    log('自动登录异常：' + (e && e.message || e));
    r = { ok: false, reason: 'error', message: String(e && e.message || e) };
  }
  if (!r || !r.ok) {
    log('自动重新登录失败：' + ((r && r.reason) || '') + (r && r.message ? ' · ' + r.message : ''));
    writeStatus({
      state: 'need-login',
      message: (r && r.reason === 'credentials') ? '账号或密码不正确，请在账号设置里更新' : '自动登录未完成，可点预览手动登录',
    });
    return false;
  }
  log('自动重新登录成功，继续刷课');
  bumpAuto('login');
  await persistSession(true);
  return true;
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
  // 上一次没通过时输入框还留着旧答案：不清空会拼成错误串
  await p.evaluate(() => {
    const el = document.querySelector('input[data-cdas-cap="1"]');
    if (el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
  }).catch(() => {});
  await p.keyboard.type(code, { delay: 25 });
  await sleep(rand(120, 280));
  await p.locator('[data-cdas-submit="1"]').first().click({ timeout: 4000 }).catch(() => {});
  await sleep(rand(700, 1300));
  bumpAuto('code');
  return true;
}

// 视频验证码换图：点图片换，不行就改 src 加随机数绕缓存；顺带把上次的错误输入清掉。
// 换完不刷新就等于下一轮又提交同一个错误答案，白耗次数。
async function refreshVideoCaptcha(p) {
  const read = () => p.evaluate(() => {
    const im = document.querySelector('img[data-cdas-img="1"]');
    return im ? (im.getAttribute('src') || '') : '';
  }).catch(() => '');
  const before = await read();
  if (!before) return '';
  await p.locator('img[data-cdas-img="1"]').first().click({ timeout: 3000 }).catch(() => {});
  await sleep(350);
  let after = await read();
  if (!after || after === before) {
    after = await p.evaluate(() => {
      const im = document.querySelector('img[data-cdas-img="1"]');
      if (!im) return '';
      im.src = (im.getAttribute('src') || '').split('?')[0] + '?r=' + Math.random();
      return im.getAttribute('src') || '';
    }).catch(() => '');
    // 等图片真的加载完：空白帧送去识别只会得到空串
    await p.waitForFunction(
      (src) => {
        const im = document.querySelector('img[data-cdas-img="1"]');
        return !!im && im.complete && im.naturalWidth > 0 && (im.getAttribute('src') || '') === src;
      },
      after, { timeout: 5000 },
    ).catch(() => {});
  }
  await p.evaluate(() => {
    const el = document.querySelector('input[data-cdas-cap="1"]');
    if (el) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
  }).catch(() => {});
  return after;
}

// 目录顺序：节点页左侧列表的 nodeId 顺序，用来决定补学先后（和学习记录接口返回顺序无关）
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
async function enterCourse(course, ocr = null) {
  const url = site.origin + '/user/course?courseId=' + course.courseId;
  let enteredPage = false;
  for (let i = 0; !enteredPage; i++) {
    if (stopping()) return false;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      enteredPage = true;
    } catch (e) {
      const msg = netErrorText(e).split('\n')[0].slice(0, 100);
      log('打开课程页失败（' + msg + '）' + (i < 2 ? '，稍后重试' : ''));
      if (i >= 2) return false;
      if (!(await waitOnline())) return false;
      await sleep(3000 * (i + 1));
    }
  }
  // 被踢下线时课程页会跳登录页：先重登，再重新进这门课
  const prob = await sessionProblem(page);
  if (prob.kind) {
    if (!(await recoverSession(prob.text || '课程页要求重新登录', ocr))) return false;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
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
  return page.evaluate(async ({ p, m }) => {
    const vs = Array.from(document.querySelectorAll('video'));
    if (!vs.length) return { ok: false };
    let v = vs[0];
    for (const x of vs) {
      const a = x.getBoundingClientRect(), b = v.getBoundingClientRect();
      if (a.width * a.height > b.width * b.height) v = x;
    }

    // 静音不等于不占音频设备：只设 muted / volume=0 时 Chrome 仍会打开系统音频输出，
    // 蓝牙耳机会被电脑占住，手机就连不上（电脑这边还听不到声音）。
    // 把元素音频接到 sinkId=none 的 AudioContext：不产生硬件输出流，设备不被占用，
    // 播放时钟照常前进。接管失败就退回元素静音，画面与进度不受影响。
    const silent = async (el) => {
      if (!el || el.__cdasSink || el.__cdasSinkFail) return;
      let ac = null;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        ac = new AC({ sinkId: { type: 'none' } });
        if (ac.state === 'suspended') await ac.resume();
        if (ac.state !== 'running') {
          try { ac.close(); } catch (e) {}
          el.__cdasSinkFail = 1;
          return;
        }
        const src = ac.createMediaElementSource(el);
        src.connect(ac.destination);
        el.__cdasSink = { ac, src };
      } catch (e) {
        try { if (ac) ac.close(); } catch (e2) {}
        el.__cdasSinkFail = 1;
      }
    };
    if (m) {
      await silent(v);
      if (!window.__cdasSinkWatch) {
        window.__cdasSinkWatch = true;
        const scan = () => { for (const x of document.querySelectorAll('video')) silent(x); };
        // 平台换节时可能重建 video，或页面里还有别的播放器：出现即接管
        document.addEventListener('play', (e) => {
          const t = e.target;
          if (t && t.tagName === 'VIDEO') silent(t);
        }, true);
        try { new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
        scan();
      }
    }
    const sink = v.__cdasSink;
    if (sink && sink.ac && sink.ac.state === 'suspended') { try { await sink.ac.resume(); } catch (e) {} }

    try { v.muted = !!m; } catch (e) {}
    try { v.volume = m ? 0 : 1; } catch (e) {}
    if (p > 1) { try { v.currentTime = p; } catch (e) {} }
    try { v.play().catch(() => {}); } catch (e) {}
    return { ok: true, t: v.currentTime, d: v.duration, paused: v.paused, sink: !!sink };
  }, { p: pos, m: muted }).catch(() => ({ ok: false }));
}

// 补一个节点：续播 → 播到结尾 → 等 1–3 秒 → 查记录；没达标按新的剩余量再补
// —— 网络兜底 ——
// 断网/网络很差时页面会停在"加载失败/一直在转"，<video> 的 currentTime 不再前进。
// 策略：**不设时限**，一直等到网络真的回来（界面显示「等待网络中，恢复网络自动继续」），
// 然后重开节点页 → 按学习记录续播，不浪费重试次数，也不判失败。
const netErrorText = (e) => String((e && e.message) || e || '');
const NET_WAIT_TEXT = '等待网络中，恢复网络自动继续';
const NET_RE = /net::|ERR_INTERNET|ERR_NETWORK|ERR_CONNECTION|ERR_NAME|ERR_TIMED|ERR_ADDRESS|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|fetch failed|Timeout|timeout/i;
const isNetError = (e) => NET_RE.test(netErrorText(e));

// 便宜的在线判断：浏览器自己的在线状态（不发网络请求，2 秒一次也不心疼）
async function pageOnline() {
  try {
    return await page.evaluate(() => navigator.onLine !== false);
  } catch (e) {
    return true; // 页面正在导航时 evaluate 会失败，按在线处理，交给后续重试
  }
}

// 真实连通性：浏览器说在线也可能是"连着 Wi-Fi 但没出口/被劫持"，再用 TCP 连一次平台 443
function tcpReachable(host, port = 443, timeout = 4000) {
  return new Promise((resolve) => {
    if (!host) return resolve(true);
    let done = false;
    let sock = null;
    const fin = (v) => {
      if (done) return;
      done = true;
      try { if (sock) sock.destroy(); } catch (e) {}
      resolve(v);
    };
    try { sock = net.connect({ host, port }); } catch (e) { return fin(false); }
    sock.setTimeout(timeout);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

async function onlineNow() {
  if (!(await pageOnline())) return false;
  return tcpReachable(siteHost(site.origin));
}

// 无限等待网络恢复；断网期间持续轮询并把状态刷成 offline（界面上的小兔子会转眼睛）
async function waitOnline() {
  if (await onlineNow()) return true;
  const t0 = Date.now();
  log('网络已断开，' + NET_WAIT_TEXT);
  let round = 0;
  while (!stopping()) {
    const waited = Math.round((Date.now() - t0) / 1000);
    writeStatus({ state: 'offline', message: NET_WAIT_TEXT, waitSeconds: waited });
    await sleep(3000);
    if (await onlineNow()) {
      log('网络已恢复（共等 ' + fmtLong((Date.now() - t0) / 1000) + '），继续播放');
      return true;
    }
    round += 1;
    if (round % 20 === 0) log('仍在等待网络…已等 ' + fmtLong((Date.now() - t0) / 1000));
  }
  return false;
}

// 打开节点页：网络类失败一直等网络重试；其它失败重试 3 次
async function openNode(target, ocr = null) {
  let hard = 0;
  let soft = 0;
  for (;;) {
    if (stopping()) return false;
    if (!(await waitOnline())) return false;
    const href = new URL(target.url, site.origin).href;
    try {
      await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // 节点页被重定向到登录页：先原地重登，再开一次
      const prob = await sessionProblem(page);
      if (prob.kind) {
        if (!(await recoverSession(prob.text || '打开节点页时要求登录', ocr))) return false;
        await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      }
      return true;
    } catch (e) {
      const msg = netErrorText(e).split('\n')[0].slice(0, 100);
      if (isNetError(e)) {
        soft += 1;
        // 网络"在线"但页面一直打不开（域名/证书/平台挂了）：连续 20 次就放弃本节，别无限转
        if (soft > 20) { log('节点页连续 ' + soft + ' 次打不开（' + msg + '），先跳过本节'); return false; }
        log('打开节点页失败（' + msg + '），等网络恢复后重试');
        if (!(await waitOnline())) return false;
        await sleep(2000);
        continue;
      }
      hard += 1;
      log('打开节点页失败（' + msg + '）' + (hard < 3 ? '，' + Math.round(3 * hard) + ' 秒后重试' : '，先放弃'));
      if (hard >= 3) return false;
      await sleep(3000 * hard);
    }
  }
}

async function waitVideoReady(timeout = 25000) {
  return page.waitForFunction(() => {
    const v = document.querySelector('video');
    return v && (v.readyState >= 1 || (isFinite(v.duration) && v.duration > 1));
  }, { timeout }).then(() => true).catch(() => false);
}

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

    let opened = await openNode(target, ocr);
    if (!opened) {
      log('节点页打不开（网络异常），本节先跳过，稍后重试');
      return { ok: false, item: target, network: true };
    }
    // 页面可能先弹"其他视频页面已打开"之类提示，关掉不影响播放
    await page.evaluate(() => { for (const el of document.querySelectorAll('.layui-layer-close')) { try { el.click(); } catch (e) {} } }).catch(() => {});
    let ready = await waitVideoReady();
    if (!ready) {
      // 网络抖动时视频元素常常晚几秒才就绪，重开一次再等，别一上来就判死
      log('视频未就绪，重新打开本节再等一次');
      await sleep(rand(1500, 3000));
      opened = await openNode(target, ocr);
      if (opened) ready = await waitVideoReady(20000);
    }
    if (!ready) {
      log('节点页视频始终未就绪（可能是网络或平台问题），先跳过该节点');
      return { ok: false, item: target, network: true };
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
    let capSpent = 0;            // 本节累计识别次数：换图再议会一直涨，必须有个上限
    let capStartAt = 0;          // 本节第一次遇到验证码的时间
    let capHinted = false;
    let lastSig = '';
    let lastLog = 0;
    let timedOut = false;
    let lastT = -1;              // 上一次观察到的播放位置
    let lastAdvanceAt = Date.now(); // 上次前进的时间
    let stallReloads = 0;
    let noVideoSince = 0;        // 页面上已经找不到 <video> 的时间（断网错误页 / 被踢回列表）
    let lastSimAt = Date.now();  // 上次「像人一样动一下」的时间
    let simNext = rand(45, 95) * 1000;
    while (true) {
      if (stopping()) return { stopped: true };
      await sleep(2000);
      // 登录态失效：跳登录页，或者弹出「您已被强制下线，请重新登录」（页面不一定跳转）
      const prob = await sessionProblem(page);
      if (prob.kind) {
        if (await recoverSession(prob.text || '页面跳到登录页', ocr)) {
          // 重登成功：按学习记录核对一次，再从正确位置重开本节
          let fresh0 = null;
          try { fresh0 = await fetchNodeRecord(page, course.courseId, target.nodeId, target.name); }
          catch (e) { log('重登后查学习记录失败：' + netErrorText(e).split('\n')[0].slice(0, 80)); }
          if (fresh0) {
            if (fresh0.done) { log('重登后记录显示本节已达标'); return { ok: true, item: fresh0 }; }
            target = fresh0;
          }
          if (await openNode(target, ocr)) {
            await waitVideoReady(20000);
            const resume0 = Math.max(0, resumePosition(target) - 2);
            log('  重登后从 ' + fmt(resume0) + ' 继续');
            await startPlayback(resume0, desktopCfg.muted);
            lastT = resume0;
            lastAdvanceAt = Date.now();
            continue;
          }
        }
        log('登录态无法自动恢复，本节先停');
        return { needLogin: true };
      }
      const st = await readNode(page);
      if (!st) {
        // 页面上没有视频（断网错误页 / 被平台踢回列表）：不能干等，15 秒后按"卡住"处理
        if (!noVideoSince) noVideoSince = Date.now();
        if (Date.now() - noVideoSince > 15000) {
          if (!(await onlineNow())) {
            writeStatus({ state: 'offline', message: NET_WAIT_TEXT, course: statusCourse(course), plan: planInfo });
            if (!(await waitOnline())) return { stopped: true };
            noVideoSince = 0;
            lastAdvanceAt = Date.now();
            continue;
          }
          log('页面上找不到视频（可能停在错误页），重新打开本节');
          return { ok: false, item: target, network: true };
        }
        continue;
      }
      noVideoSince = 0;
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
        // 验证码按需处理：一出现就让 OCR 认；认不出立刻换图再认；服务没起来就当场拉一次。
        // 不再按 30 秒定时巡检——定时器只会让弹验证码的那几秒白白空等。
        const solvable = st.captcha.type !== 'other';
        if (solvable && !ocr.ok) {
          const again = await ensureOcr({ waitMs: 6000 }).catch(() => null);
          if (again && again.ok) {
            Object.assign(ocr, again);
            capTried = 0;
            log('识别服务已就绪，验证码改回自动识别');
          }
        }
        if (solvable && ocr.ok) {
          if (!capStartAt) capStartAt = Date.now();
          capSpent += 1;
          // 识别服务不健康时会无限换图，平台那边的验证码错误次数会一直涨。
          // 每次进这一节给 12 次、8 分钟的预算，超了就跳过，下轮再来。
          if (capSpent > 12 || Date.now() - capStartAt > 8 * 60 * 1000) {
            log('本节验证码已识别 ' + capSpent + ' 次仍未通过，先跳过（下轮再补）');
            return { ok: false, item: target, captcha: true };
          }
          const solved = await solveCaptcha(page);
          capTried += 1;
          // 连着认不出：多半是识别服务本身不健康，当场重拉一次
          if (!solved && capTried % 3 === 0) {
            const again = await ensureOcr({ waitMs: 5000 }).catch(() => null);
            if (again && again.ok) Object.assign(ocr, again);
          }
          // 换一张图，避免下一轮把同一个错误答案再提交一遍
          await refreshVideoCaptcha(page);
          if (capTried > 6) {
            capTried = 0;
            log('验证码连续多轮未通过，放慢节奏再试');
            await sleep(8000);
          } else {
            await sleep(solved ? 1200 : 600);
          }
        } else if (solvable) {
          // 服务确实拉不起来：给一次手打提示，但每轮都重新看验证码还在不在
          if (!capHinted) { capHinted = true; waitManualCaptcha(); }
          await sleep(1500);
        } else {
          await sleep(3000);   // 非图形码的验证方式只能在页面上人工处理
        }
        lastResumeAt = Date.now();
        continue;
      }
      capTried = 0;
      capHinted = false;
      capSpent = 0;      // 这一轮验证码过去了，预算重新算
      capStartAt = 0;
      // 像人一样动一下：隔一分钟上下轻轻滚一小段、鼠标挪两下再滚回来，
      // 长时间鼠标一动不动太像脚本（改回原位，不影响播放器定位）
      if (st && Date.now() - lastSimAt > simNext) {
        lastSimAt = Date.now();
        simNext = rand(45, 95) * 1000;
        try {
          const dy = Math.round(rand(60, 140)) * (Math.random() < 0.5 ? -1 : 1);
          const vp = page.viewportSize() || { width: 1360, height: 860 };
          await page.mouse.move(Math.round(rand(80, Math.max(160, vp.width - 80))), Math.round(rand(80, Math.max(200, vp.height - 220))), { steps: 4 });
          await page.mouse.wheel(0, dy);
          await sleep(rand(900, 1800));
          await page.mouse.wheel(0, -dy);
          bumpAuto('sim');
        } catch (e) {}
      }
      // 播放位置有没有真的前进：断网/加载失败时页面看着在"播放"，时间却不动，
      // 以前只能等到节点预算耗尽（视频时长 +150 秒）才退出，表现就是卡死在那一个界面。
      if (st.currentTime > lastT + 0.4) { lastT = st.currentTime; lastAdvanceAt = Date.now(); }
      const stalled = st.captcha || st.ended ? 0 : Date.now() - lastAdvanceAt;
      // 断网早点亮出来：12 秒不动 + 浏览器说自己离线，就先切到"等网络"，别等满 45 秒
      if (stalled > 12000 && stalled < 45000 && !(await pageOnline())) {
        writeStatus({ state: 'offline', message: NET_WAIT_TEXT, course: statusCourse(course), node: st, plan: planInfo });
      }
      if (stalled > 45000) {
        // 先分清是"断网"还是"视频本身卡住"：断网就一直等网络，不消耗重开次数
        if (!(await onlineNow())) {
          writeStatus({ state: 'offline', message: NET_WAIT_TEXT, course: statusCourse(course), node: st, plan: planInfo });
          if (!(await waitOnline())) return { stopped: true };
          lastAdvanceAt = Date.now();
          lastT = st.currentTime;
          log('网络已恢复，重新打开本节并按学习记录续播');
        } else {
          stallReloads += 1;
          if (stallReloads > 3) {
            log('本节连续 ' + (stallReloads - 1) + ' 次重开仍无进展，先跳过（下轮再补）');
            return { ok: false, item: target, stall: true };
          }
          log('本节 45 秒没有前进（视频加载失败或平台卡顿），第 ' + stallReloads + ' 次重开');
        }
        writeStatus({ state: 'reload', message: '画面卡住，正在重新加载本节', plan: planInfo });
        // 回到学习记录核对真实进度：可能平台已经算上了，避免重看一遍
        let fresh2 = null;
        try { fresh2 = await fetchNodeRecord(page, course.courseId, target.nodeId, target.name); }
        catch (e) { log('查询学习记录失败：' + netErrorText(e).split('\n')[0].slice(0, 80)); }
        if (fresh2) {
          if (fresh2.done) {
            log('  记录显示本节已达标，直接算完成');
            return { ok: true, item: fresh2 };
          }
          target = fresh2;
        }
        const again = await openNode(target, ocr);
        if (!again) { lastAdvanceAt = Date.now(); continue; }
        await page.evaluate(() => { for (const el of document.querySelectorAll('.layui-layer-close')) { try { el.click(); } catch (e) {} } }).catch(() => {});
        await waitVideoReady(20000);
        const resume = Math.max(0, resumePosition(target) - 2);
        log('  从 ' + fmt(resume) + ' 继续（按学习记录 ' + fmt(target.studiedSeconds) + '）');
        await startPlayback(resume, desktopCfg.muted);
        lastT = resume;
        lastAdvanceAt = Date.now();
        await persistSession(false);
        continue;
      }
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
    // 达标判定必须读最新的：不能吃到几秒前那份缓存
    try { fresh = await fetchNodeRecord(page, course.courseId, target.nodeId, target.name, { fresh: true }); }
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
      patchLiveNode(course.courseId, fresh);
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
  const ok = await enterCourse(course, ocr);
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
    let nullReads = 0;
    while (!end) {
      if (stopping()) return 'stopped';
      await sleep(2500);
      const prob2 = await sessionProblem(page);
      if (prob2.kind) {
        if (!(await recoverSession(prob2.text || '连播中登录失效', ocr))) return 'needLogin';
        return 'relogin';   // 交回外层：重新进课程、按目录继续
      }
      const st = await readNode(page);
      if (!st) {
        // 页面没有视频（断网错误页）：等网络；网络是好的就换下一个节点，别死等
        nullReads += 1;
        if (nullReads >= 8) {
          nullReads = 0;
          if (!(await onlineNow())) {
            writeStatus({ state: 'offline', message: NET_WAIT_TEXT });
            if (!(await waitOnline())) return 'stopped';
          } else {
            log('连播：页面上没有视频，跳过这个节点');
            end = true;
          }
        }
        continue;
      }
      nullReads = 0;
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
  // 凭据：桌面端会在收到 auth-ready 后通过 IPC 回传账号密码（最多等 6 秒）
  await readAuthFromParent();
  // 登录态检查：开机没网不报错退出，一直等网络回来再进（状态显示"等待网络中，恢复网络自动继续"）
  const bootUrl = site.origin + '/user/index?kind=run';
  for (let i = 0; ; i++) {
    if (stopping()) throw Object.assign(new Error('已停止'), { stopped: true });
    try {
      await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      break;
    } catch (e) {
      const msg = netErrorText(e).split('\n')[0].slice(0, 100);
      const netish = isNetError(e);
      log('打开平台首页失败（' + msg + '）' + (netish ? '，等网络恢复后重试' : i < 2 ? '，稍后重试' : '，先放弃'));
      if (!netish && i >= 2) throw e;
      if (i >= 30) throw e;   // 网络一直在"在线"但平台打不开（域名/证书），别无限转
      if (netish && !(await waitOnline())) throw Object.assign(new Error('已停止'), { stopped: true });
      await sleep(netish ? 1500 : 3000 * (i + 1));
    }
  }
  // 登录态失效（cookie 过期/被挤下线）：先自己重登一次，不行才交给桌面端
  if (page.url().includes('/user/login')) {
    log('启动时未登录，尝试自动登录');
    if (!(await recoverSession('启动时未登录', null))) {
      // 有可能是登录回调/跳转的瞬时状态：再访问一次确认，真不行才上交
      await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1200);
      if (page.url().includes('/user/login')) {
        writeStatus({ state: 'need-login' });
        await ctx.close();
        process.exit(3);
      }
      log('复查已是登录态，继续');
    }
  }
  // 课程卡片有时比登录回调晚渲染：抓不到就重进首页，最多 3 次
  let gotCards = await page.waitForFunction(
    () => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 12000 },
  ).then(() => true).catch(() => false);
  for (let i = 0; !gotCards && i < 2; i++) {
    const prob = await sessionProblem(page);
    if (prob.kind && !(await recoverSession(prob.text || '页面不是课程页', null))) break;
    log('课程列表没出来，重新打开首页（第 ' + (i + 1) + ' 次）');
    await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    gotCards = await page.waitForFunction(
      () => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 12000 },
    ).then(() => true).catch(() => false);
  }
  // 登录有效：立刻把最新 cookie/localStorage 落盘，下次启动可直接沿用
  await persistSession(true);
  let courses = await readCourses(page);
  if (!courses.length && !onlyCourse) {
    // 首页没渲染出课程卡片：常见于被踢下线、页面半加载、登录回调慢，重试几轮再下结论
    for (let i = 0; i < 3 && !courses.length; i++) {
      const prob = await sessionProblem(page);
      if (prob.kind && !(await recoverSession(prob.text || '课程列表为空', null))) break;
      log('课程列表为空，重新打开首页（第 ' + (i + 1) + ' 次）');
      await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(2500);
      courses = await readCourses(page);
    }
  }
  log('课程：' + (courses.length ? courses.map((c) => c.title + ' ' + c.progress + '%').join(' | ') : '（没有读到课程）'));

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
  if (!queue.length) {
    log('没有可处理的课程（账号下没有课程，或课程列表一直没加载出来）');
    writeStatus({ state: 'idle', message: '没有可处理的课程，请确认账号下已有课程' });
  }
  let stopped = false;
  let needLogin = false;
  let settingStop = false;      // 用户关了「自动下一节」：补完一节就收工
  const recordState = new Map();   // courseId -> { done, total }
  const netFails = new Map();      // courseId -> 记录接口连续网络失败次数（兜底用，别无限重来）
  let reloginRetries = 0;

  // 回首页重读课程列表：课程可能在本次运行期间被老师追加（新章节、新课程）。
  // 列表页是唯一来源，读不到就按"没有新增"处理，不打断已完成的状态。
  const rereadCourseList = async () => {
    try {
      if (stopping()) return null;
      await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 12000 });
      await page.waitForFunction(
        () => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 6000 },
      ).catch(() => {});
      const prob = await sessionProblem(page);
      if (prob.kind) {
        if (!(await recoverSession(prob.text || '复查课程列表时登录失效', ocr))) return null;
        await page.goto(bootUrl, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
        await page.waitForFunction(
          () => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 6000 },
        ).catch(() => {});
      }
      return await readCourses(page);
    } catch (e) {
      log('复查课程列表失败：' + netErrorText(e).split('\n')[0].slice(0, 100));
      return null;
    }
  };

  // 外层按轮次跑：一轮把所有课程过一遍，全部达标后回首页看有没有新增课程。
  // 有就补进队列再跑一轮（最多 4 轮），没有就结束——已完成的状态不变。
  let round = 0;
  for (;;) {
    round += 1;
    for (let qi = 0; qi < queue.length; qi++) {
      const course = queue[qi];
      if (stopping()) { stopped = true; log('收到停止请求，结束运行'); break; }
      // 每门课开始前先确认会话还在：被挤下线时不要带着失效 cookie 去查记录/翻页
      const probC = await sessionProblem(page);
      if (probC.kind) {
        if (!(await recoverSession(probC.text || '进入课程前登录失效', ocr))) { needLogin = true; break; }
      }
      if (course.progress >= 100 && !onlyCourse) {
        // 卡片显示 100% 也查一次记录：记录里只要还有没学完的，就继续补
        log('《' + course.title + '》卡片显示 100%，仍以学习记录复核一次');
      }
      log('进入课程：《' + course.title + '》（卡片 ' + course.progress + '%）');

      let rec = null;
      let recErr = null;
      let netRetries = 0;
      let sessRetries = 0;
      // 记录接口也会被网络抖动打断：网络类失败不算重试次数，一直等网络；
      // 接口本身不可用（平台改版之类）才退回页面连播
      for (let i = 0; i < 3 && !rec; i++) {
        if (stopping()) { stopped = true; break; }
        if (!(await waitOnline())) break;
        try { rec = await fetchCourseRecord(page, course.courseId, { fresh: true }); }
        catch (e) {
          recErr = e;
          const msg = netErrorText(e).split('\n')[0].slice(0, 100);
          // 接口返回 HTML：会话被踢了，重登后重来（不消耗普通重试次数）
          if (/不是 JSON|登录可能已失效/.test(msg) && sessRetries < 2) {
            sessRetries += 1;
            log('学习记录接口返回登录页，判定登录已失效，自动重登后重试');
            if (!(await recoverSession('记录接口被重定向到登录页', ocr))) { needLogin = true; break; }
            i -= 1;
            continue;
          }
          if (isNetError(e) && netRetries < 20) {
            netRetries += 1;
            log('读取学习记录失败（' + msg + '），等网络恢复后重试');
            i -= 1;                    // 网络问题不消耗重试次数
            if (!(await waitOnline())) break;
            await sleep(1000);
          } else {
            log('读取学习记录失败（' + msg + '）' + (i < 2 ? '，稍后重试' : ''));
            if (i < 2) await sleep(3000 * (i + 1));
          }
        }
      }
      if (stopped) break;
      if (!rec) {
        const raw = netErrorText(recErr);
        const nf = (netFails.get(course.courseId) || 0) + 1;
        netFails.set(course.courseId, nf);
        // 网络类而且还没超过上限：等网络恢复后重来；超过上限说明平台本身有问题，退回连播
        const looksNetwork = isNetError(recErr) && nf <= 5;
        writeStatus({ state: looksNetwork ? 'offline' : 'error', message: looksNetwork ? NET_WAIT_TEXT : raw.slice(0, 160) });
        if (looksNetwork) {
          log('学习记录读取受网络影响（第 ' + nf + ' 次），等网络恢复后重试本课程');
          if (!(await waitOnline())) { stopped = true; break; }
          continue;
        }
        const fb = await legacyCourse(course, ocr);
        if (fb === 'needLogin') { needLogin = true; break; }
        if (fb === 'stopped') { stopped = true; break; }
        if (fb === 'relogin') { qi -= 1; reloginRetries += 1; if (reloginRetries > 3) { log('连播模式多次重登仍继续不下去，先跳过这门课'); reloginRetries = 0; } continue; }
        continue;
      }
      netFails.delete(course.courseId);
      let items = rec.list;
      let sum = summarize(items);
      // 空记录不等于学完了：首页显示有进度却读回空列表，多半是接口异常，重读一次再判断
      if (!sum.total && Number(course.progress) > 0) {
        log('《' + course.title + '》记录为空但首页进度 ' + course.progress + '%，重读一次');
        const again = await fetchCourseRecord(page, course.courseId, { fresh: true }).catch(() => null);
        if (again && again.list.length) { rec = again; items = again.list; sum = summarize(items); }
        else {
          log('《' + course.title + '》学习记录仍然读不到，本轮按未知处理');
          recordState.set(course.courseId, { done: 0, total: 0, unknown: true });
          writeStatus({ state: 'error', message: '《' + course.title + '》学习记录读不到，稍后重试', course: statusCourse(course) });
          continue;
        }
      }
      recordState.set(course.courseId, { done: sum.done, total: sum.total });
      course.record = sum;
      course.recordProgress = sum.total ? Math.round((sum.done / sum.total) * 100) : 0;
      log(`学习记录：${sum.done}/${sum.total} 已学 · 未学 ${sum.unlearned} · 未学完 ${sum.partial} · 还差 ${fmtLong(sum.remaining)}`);
      writeStatus({ state: 'course-record', course: statusCourse(course), record: sum });
      // 实时快照：界面的「学习记录」直接用这份，不再另开浏览器
      liveCourses.set(String(course.courseId), snapshotCourse(course, rec));
      publishLive();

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
        const ok = await enterCourse(course, ocr);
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
        let r = await playNode(course, item, info, ocr);
        // 断网导致本节没播成：网络回来后补一次，不直接算失败
        if (!r.ok && r.network && !r.stopped && !r.needLogin && !stopping()) {
          log('网络原因没播成，等网络恢复后重试本节');
          if (await waitOnline()) r = await playNode(course, item, info, ocr);
        }
        if (r.needLogin) { needLogin = true; break; }
        if (r.stopped) { stopped = true; break; }
        if (r.ok) {
          doneCount += 1;
          bumpAuto('next');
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

    if (stopped || needLogin || settingStop) break;
    // 只有"全部课程都达标"才值得再读一次列表；定向运行（单课/单节点/限量）不追问
    const todo0 = Array.from(recordState.values());
    // 读不到记录的课（unknown）不能当成 0/0 达标，否则一次接口异常就被报成「全部完成」
    const allDone0 = todo0.length > 0 && todo0.every((s) => !s.unknown && s.done >= s.total);
    if (!allDone0 || round >= 4 || onlyCourse || fromCourse || onlyNode || limit || planOnly) break;
    // 先把"已完成"落下去：界面立刻显示完成的小兔子，核对课程列表在后台做（几秒内结束）
    writeStatus({ state: 'done', courses, allDone: true, records: todo0 });
    log('全部完成，核对课程列表有没有新增');
    const latest = await rereadCourseList();
    if (!latest || !latest.length) break;
    const known = new Set(queue.map((c) => String(c.courseId)));
    const added = latest.filter((c) => !known.has(String(c.courseId)));
    if (!added.length) {
      log('课程列表没有新增，学习结束');
      break;
    }
    log('课程列表新增 ' + added.length + ' 门：' + added.map((c) => '《' + c.title + '》').join(' ') + '，继续学习');
    // 有新课程就不算完成：把界面从完成态切回运行态
    writeStatus({ state: 'course-record', message: '发现 ' + added.length + ' 门新课程，继续学习' });
    queue = queue.concat(added);
  }

  if (stopped) writeStatus({ state: 'idle', stopped: true });
  if (!needLogin) {
    if (stopped) {
      log('已停止');
    } else {
      const todo = Array.from(recordState.values());
      const allDone = todo.length > 0 && todo.every((s) => !s.unknown && s.done >= s.total);
      log('结束。本次课程学习记录：' + (todo.length ? todo.map((s) => s.done + '/' + s.total).join(' | ') : '无'));
      writeStatus({ state: allDone ? 'done' : 'idle', courses, allDone, records: todo });
    }
  } else {
    writeStatus({ state: 'need-login' });
    process.exitCode = 3;
  }
} catch (e) {
  if (e && e.stopped) {
    log('已停止');
    writeStatus({ state: 'idle', stopped: true });
  } else {
    log('运行异常：' + (e && e.message || e));
    writeStatus({ state: 'error', message: String(e && e.message || e) });
  }
} finally {
  try { await persistSession(true); } catch (e) {}
  try { if (live && live.stop) live.stop(); } catch (e) {}
  try { if (cloak) cloak.stop(); } catch (e) {}
  // Chrome 偶尔关不干净（beforeunload / 弹窗 / 截图通道没收干净）：
  // 最多等 5 秒就放手，否则界面会一直停在"运行中"，后面什么事都干不了
  await Promise.race([ctx.close().catch(() => {}), sleep(5000)]);
  setTimeout(() => process.exit(process.exitCode || 0), 1500).unref();
}
