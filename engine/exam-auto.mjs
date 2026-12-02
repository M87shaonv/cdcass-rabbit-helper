// 自动考试：开一个看得见的窗口 → 进考试 → 抓题 → 逐题问模型 → 像人一样填 → 按配置交卷。
//
// 规矩（都是从实际操作里换来的）：
//   - 窗口居中摆在屏幕上，可见、可手动改答案；中途绝不主动关浏览器，关掉可能没有成绩；
//   - 题目结构来自真实页面：#topic-tab-N（题干/选项/answerId）、#topic-head-N（题号）、
//     textarea[name=answer]（简答）、.next_exam（保存并下一题）、.complete（交卷）；
//   - 模型只在内存里拿到 key，由主进程通过 IPC 传进来，不落盘；
//   - 节奏按人算：选择题每题 5–30 秒（配置），简答按字数自然打字，交卷前留检查时间；
//   - 页面上挂一个很小的悬浮条（重答 / 交卷），不加到站点 DOM 的样式体系里（shadow root）。
//
// 用法（主进程 --exam-auto 拉起）：
//   node engine/exam-auto.mjs cdcas.qintaiyfkj.com --node=17 --exam=1
//   --url=/user/exam?nodeId=17&examId=1   直接指定地址
//   --dry=1                                只进页面抓题，不答题（诊断）
//
// 输出：@@prog {...} 进度；@@exam {...} 结果；IPC: exam-state / exam-log / exam-done
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { chromium } from 'playwright-core';
import { resolveSite, profileDir, logsDir, chromeLaunch } from './sites.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups, isLoginUrl } from './lib/auth-flow.mjs';
import { ensureOcr } from './lib/ocr.mjs';
import { startLive } from './lib/live.mjs';
import { callAI } from './lib/ai.mjs';
import { systemPrompt, buildQuestionPrompt } from './lib/ai-prompt.mjs';
import { sleep, rand } from './lib/util.mjs';

const argv = process.argv.slice(2);
const platform = argv.find((a) => !a.startsWith('-')) || '';
const arg = (name, def = '') => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : def;
};

const site = resolveSite(platform);
const profile = process.env.CDCAS_PROFILE || site.key;
const nodeId = arg('node', '');
const examId = arg('exam', '');
const urlArg = arg('url', '');
const dry = arg('dry', '0') === '1';
const FAST = process.env.CDCAS_EXAM_FAST === '1';

let examUrl = '';      // 这场考试的地址：断网重开后要回到这里

const t0 = Date.now();
const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const out = (obj) => console.log('@@exam ' + JSON.stringify(obj));
const sendIpc = (obj) => { try { if (typeof process.send === 'function') process.send(obj); } catch (e) {} };

// —— 留档 ——
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = path.join(logsDir(), 'exam-live');
fs.mkdirSync(dir, { recursive: true });
const jsonl = path.join(dir, stamp + '-auto.jsonl');
const fd = fs.openSync(jsonl, 'a');
let seq = 0;
const rec = {
  ev(kind, data = {}) {
    try { fs.writeSync(fd, JSON.stringify(Object.assign({ t: new Date().toISOString(), at: Date.now() - t0, kind }, data)) + '\n'); } catch (e) {}
  },
  say(msg, kind = 'step') { rec.ev(kind, { text: msg }); log(msg); },
  save(name, content) {
    seq += 1;
    const f = path.join(dir, stamp + '-' + String(seq).padStart(2, '0') + '-' + name);
    try { fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 1)); } catch (e) {}
    return f;
  },
  shot: async (page, name) => {
    try {
      seq += 1;
      const f = path.join(dir, stamp + '-' + String(seq).padStart(2, '0') + '-' + name + '.png');
      await page.screenshot({ path: f });
      return f;
    } catch (e) { return ''; }
  },
};

// —— 状态 ——
const S = {
  phase: 'boot',
  total: 0,
  done: 0,
  current: 0,
  title: arg('title', ''),
  submitted: false,
  error: '',
  timer: '',
  paused: false,
  pending: [],      // 还没填上答案的题号（从 1 开始）
  lastAnswer: null, // { index, type, answer, text }：界面上显示模型刚给的内容
  waitUntil: 0,     // 真实模拟的停顿结束时间（毫秒时间戳），界面按它倒计时
  waitTotal: 0,
  typing: 0,        // 逐字输入进度 0-100
  human: true,      // 是否真人模拟（关掉就没有停顿，界面据此不显示等待）
  offline: false,   // 断网中：等网络回来会自己接着答
  score: '',        // 交卷后能读到的分数（多数平台要等批阅）
};
function emit(extra = {}) {
  Object.assign(S, extra);
  sendIpc(Object.assign({ t: 'exam-state' }, S));
}

// —— 主进程下发配置（登录凭据 + AI 配置）——
let BOOT = null;
function waitBoot() {
  return new Promise((resolve) => {
    if (typeof process.send !== 'function') return resolve({ ok: false, reason: 'no-ipc' });
    let done = false;
    const fin = (v) => { if (done) return; done = true; clearTimeout(tm); resolve(v); };
    const tm = setTimeout(() => fin({ ok: false, reason: 'boot-timeout' }), 20000);
    process.on('message', (m) => {
      if (!m) return;
      if (m.t === 'boot') fin(Object.assign({ ok: true }, m));
      if (m.t === 'cmd') onCmd(m);
    });
    try { process.send({ t: 'ready' }); } catch (e) { fin({ ok: false, reason: 'no-ipc' }); }
  });
}

// —— 命令：重答 / 暂停 / 继续 / 交卷 / 停止 ——
let restartFlag = false;
let submitFlag = false;
let submitAfter = false;
let stopFlag = false;
let paused = false;
let variant = 0;
let answeredSet = new Set();   // 已经填好的题下标：暂停再继续时从断点接上
let unsureSet = new Set();     // 填了但平台没确认保存的题：补答时优先重新保存
let activeCtx = null;          // 当前浏览器上下文：中途掉登录态时要拿它重存快照
let activeOcr = null;          // 本进程的 OCR 句柄：重登时复用
const aiCtls = new Set();      // 在途的模型请求：停止/暂停/重答要能立刻掐断
function abortAI() {
  for (const c of Array.from(aiCtls)) { try { c.abort(); } catch (e) {} }
  aiCtls.clear();
}
function onCmd(m) {
  const cmd = String((m && m.cmd) || '');
  rec.say('收到指令 ' + cmd, 'cmd');
  if (cmd === 'reanswer') {
    variant += 1;
    restartFlag = true;
    abortAI();
    if (S.phase === 'answering') submitAfter = false;
  } else if (cmd === 'pause') {
    paused = true;
    abortAI();
    emit({ paused: true });
  } else if (cmd === 'resume') {
    paused = false;
    emit({ paused: false });
  } else if (cmd === 'submit') {
    submitFlag = true;
    if (S.phase === 'answering') submitAfter = true;
  } else if (cmd === 'stop') {
    stopFlag = true;
    abortAI();
  }
}

// 暂停时整条作答链停在这里，页面不动，用户可以直接上手改答案
async function waitWhilePaused() {
  if (!paused) return false;
  emit({ paused: true });
  rec.say('已暂停，等你点继续', 'pause');
  while (paused && !stopFlag) await sleep(400);
  emit({ paused: false });
  return true;
}

// 可被指令打断的等待：重答/停止/暂停时不用等完 30 秒
async function waitPaced(ms) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (restartFlag || stopFlag || submitFlag || paused) return;
    await sleep(Math.min(400, end - Date.now()));
  }
}

// 只看每题填没填，不解题干——给界面报「还有几题没答」
// 读不到时返回 null：null 和「一题没漏」必须分开，否则交卷前会把空卷当成已答满
async function scanFilled(page) {
  let rows = null;
  try {
    rows = await page.evaluate(() => {
      const out = [];
      for (const el of Array.from(document.querySelectorAll('[id^="topic-tab-"]'))) {
        const m = /(\d+)$/.exec(el.id || '');
        if (!m) continue;
        const idx = Number(m[1]);
        const picked = el.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length;
        const ta = el.querySelector('textarea[name=answer]');
        const text = ta ? String(ta.value || '').trim() : '';
        out.push({ idx, filled: picked > 0 || !!text, picked, len: text.length });
      }
      return out.sort((a, b) => a.idx - b.idx);
    });
  } catch (e) {
    rows = null;
  }
  return rows;
}

function pendingOf(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => !r.filled).map((r) => r.idx + 1);
}

// —— 真实模拟的等待：把结束时间报给界面，那边自己倒计时 ——
function setWait(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  emit(n ? { waitUntil: Date.now() + n, waitTotal: n } : { waitUntil: 0, waitTotal: 0 });
}

// —— 断网 ——
// 页面上的报错、请求失败、导航超时，最后都归到这里：等网络回来再重开考试页接着答。
let netDown = false;
function isNetFail(e) {
  const t = String((e && (e.message || e)) || '');
  return /net::|ERR_INTERNET|ERR_NETWORK|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TIMED_OUT|ERR_ADDRESS|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed|Navigation timeout|Timeout .* exceeded/i.test(t);
}

async function pageDead(page) {
  if (page.isClosed()) return true;
  const u = page.url() || '';
  if (/^chrome-error:|^about:neterror/i.test(u)) return true;
  const t = await page.evaluate(() => String((document.body && document.body.innerText) || '').slice(0, 300)).catch(() => '');
  return /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|无法访问此网站|未连接到互联网|网络连接已断开/.test(t);
}

// 网络恢复的判定不看平台返回什么，只要这个域名连得上就算回来了。
// 用进程自己去连：断网时浏览器停在错误页，那一页里跑不了 fetch。
function netAlive() {
  return new Promise((resolve) => {
    let u = null;
    try { u = new URL(site.origin); } catch (e) { return resolve(false); }
    const mod = u.protocol === 'http:' ? http : https;
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: '/user/login',
      method: 'GET',
      timeout: 8000,
      rejectUnauthorized: false,
      headers: { 'user-agent': 'Mozilla/5.0' },
    }, (res) => { res.resume(); fin(true); });
    req.on('timeout', () => { try { req.destroy(); } catch (e) {} fin(false); });
    req.on('error', () => fin(false));
    req.end();
  });
}

async function waitOnline(page, why) {
  const wasDown = netDown;
  netDown = true;
  emit({ offline: true, error: '网络断开，等恢复后继续' });
  if (!wasDown) rec.say('连不上平台' + (why ? '（' + why + '）' : '') + '，等网络恢复');
  const start = Date.now();
  while (!stopFlag) {
    await sleep(2500);
    if (page.isClosed()) break;
    if (await netAlive()) {
      netDown = false;
      emit({ offline: false, error: '' });
      rec.say('网络恢复（断了 ' + Math.round((Date.now() - start) / 1000) + ' 秒），接着答');
      return true;
    }
    // 断得太久就别硬撑了，留给人接手
    if (Date.now() - start > 45 * 60 * 1000) break;
    if ((Date.now() - start) % 30000 < 2600) rec.say('仍在等网络恢复（已 ' + Math.round((Date.now() - start) / 1000) + ' 秒）', 'beat');
  }
  netDown = false;
  emit({ offline: false, error: '' });
  return false;
}

// 进考场的按钮：没开始是「开始做题」，中途退出后再进来是「继续考试」
async function clickEnterExam(page) {
  return await page.evaluate(() => {
    const texts = /^(开始做题|开始考试|开始答题|继续考试|继续作答|进入考试|进入答题)$/;
    const cands = Array.from(document.querySelectorAll('#start-btn,a.start-exam,a[href*="/user/exam/start"],a[href*="/user/exam/continue"],a[href*="/user/node/exam"]'));
    const byText = Array.from(document.querySelectorAll('a,button')).find((x) => texts.test(String(x.innerText || '').trim()));
    const el = cands.find((x) => x.getClientRects().length) || byText;
    if (!el) return false;
    el.click();
    return true;
  }).catch(() => false);
}

async function topicCount(page) {
  return await page.evaluate(() => document.querySelectorAll('[id^="topic-tab-"]').length).catch(() => 0);
}

// 断网 / 页面崩了之后回到答题页：已答的题还在平台上，回来就能接着往下答
async function recoverExamPage(page) {
  rec.say('重新打开考试页');
  for (let i = 0; i < 4 && !stopFlag; i++) {
    const cur = page.url() || '';
    const target = /^https?:/i.test(cur) && !/\/user\/login/i.test(cur) ? cur : (examUrl || site.origin + '/user/index?kind=run');
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => rec.say('重开失败 ' + String((e && e.message) || e).slice(0, 60), 'warn'));
    await sleep(Math.round(rand(1100, 1900)));
    if (await topicCount(page)) { rec.say('答题区回来了'); return true; }
    if (await clickEnterExam(page)) {
      await sleep(Math.round(rand(900, 1500)));
      const conf = await page.$('.layui-layer-btn0');
      if (conf) await conf.click().catch(() => {});
      await sleep(2500);
      if (await topicCount(page)) { rec.say('已回到答题页'); return true; }
    }
    if (!(await netAlive())) { await waitOnline(page, '重开考试页'); continue; }
    await sleep(2000);
  }
  rec.say('没能回到答题页，停在考试入口等手动接手', 'error');
  return false;
}

// 题目保存/翻页都可能碰上断网：先确认页面还活着，不行就等网络 + 重开
async function ensurePage(page, what) {
  if (!(await pageDead(page))) return true;
  rec.say((what || '页面') + '打不开了，等症状过去再重开', 'warn');
  if (!(await waitOnline(page, what))) return false;
  return await recoverExamPage(page);
}

// 中途掉登录态：用下发的账号密码重登一次，再回考试页接着答
async function relogin(page, why) {
  const auth = (BOOT && BOOT.auth) || {};
  if (!auth.user || !auth.pass) return false;
  rec.say('登录态失效' + (why ? '（' + why + '）' : '') + '，重新登录', 'warn');
  const r = await autoLogin(page, {
    origin: site.origin,
    user: auth.user,
    pass: auth.pass,
    ocr: activeOcr || { ok: false },
    log: (m) => rec.say(m, 'login'),
    schoolId: auth.school || '',
    manualMs: 120000,
  }).catch((e) => ({ ok: false, message: String((e && e.message) || e) }));
  if (!r || !r.ok) {
    rec.say('重新登录失败：' + ((r && r.message) || '未知原因'), 'error');
    return false;
  }
  if (activeCtx) { try { await saveState(profile, await activeCtx.storageState()); } catch (e) {} }
  await page.goto(examUrl || page.url(), { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(1200);
  await dismissPopups(page).catch(() => {});
  return true;
}

// —— 窗口 ——
function resetPlacement(userDataDir) {
  try {
    const file = path.join(userDataDir, 'Default', 'Preferences');
    if (!fs.existsSync(file)) return;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const b = json && (json.browser || (json.browser = {}));
    const wp = b.window_placement || (b.window_placement = {});
    const w = 1360;
    const h = 880;
    const left = 60;
    const top = 40;
    Object.assign(wp, {
      left, top, right: left + w, bottom: top + h,
      work_area_left: 0, work_area_top: 0,
      work_area_right: left + w, work_area_bottom: top + h,
      maximized: false,
    });
    const tmp = file + '.xt-tmp';
    fs.writeFileSync(tmp, JSON.stringify(json));
    fs.renameSync(tmp, file);
  } catch (e) {}
}

// —— 抓题：一次把整份卷子读出来（所有 tab 都在 DOM 里，只是隐藏）——
async function dumpQuestions(page) {
  const list = await page.evaluate(() => {
    const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const TYPE = { 1: '单选', 2: '多选', 3: '判断', 4: '简答', 5: '填空', 6: '论述' };
    const items = [];
    for (const el of Array.from(document.querySelectorAll('[id^="topic-tab-"]'))) {
      const m = String(el.id).match(/^topic-tab-(\d+)$/);
      if (!m) continue;
      const idx = Number(m[1]);
      const main = el.querySelector('.courseexamcon-main') || el;
      const typeText = clean((el.querySelector('.head .type') || {}).textContent || '');
      const dataType = String(main.getAttribute('data-type') || '').trim();
      const scoreText = clean((el.querySelector('.head .total') || {}).textContent || '');
      const stem = clean((el.querySelector('.name') || {}).textContent || '');
      const options = [];
      for (const li of Array.from(el.querySelectorAll('.list li'))) {
        const inp = li.querySelector('input[type=radio],input[type=checkbox]');
        if (!inp) continue;
        const txt = clean((li.querySelector('.txt') || li).textContent || '');
        options.push({ key: String(inp.value || '').toUpperCase(), text: txt.replace(/^[A-H][.、]\s*/, '') });
      }
      const ta = el.querySelector('textarea[name=answer]');
      const answerId = ((el.querySelector('input[name=answerId]') || {}).value || '').trim();
      const head = document.getElementById('topic-head-' + idx);
      const picked = Array.from(el.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked')).map((i) => String(i.value || '').toUpperCase());
      // 多选题的真实特征是多选框，比读“多选”两个字可靠（也有写“多项选择”的）
      const multiBox = !!el.querySelector('.list input[type=checkbox]');
      const type = typeText || TYPE[dataType] || (options.length ? (multiBox ? '多选' : '单选') : '简答');
      items.push({
        idx,
        answerId,
        type,
        multi: multiBox || dataType === '2' || /多选|多项/.test(type),
        score: (scoreText.match(/(\d+(?:\.\d+)?)/) || [])[1] || '',
        stem,
        options,
        multiline: !!ta,
        value: ta ? String(ta.value || '') : '',
        answered: !!(head && /\bok\b/.test(head.className)) || picked.length > 0 || !!(ta && String(ta.value || '').trim()),
        picked,
      });
    }
    return items.sort((a, b) => a.idx - b.idx);
  }).catch(() => []);
  return list;
}

// —— 拟人输入：按中文输入法的节奏分块，逗号句号处停一下 ——
async function humanType(page, sel, text, onPct) {
  const s = String(text || '');
  await page.click(sel).catch(() => {});
  await sleep(Math.round(rand(160, 420)));
  let i = 0;
  let lastTick = 0;
  while (i < s.length) {
    if (stopFlag || restartFlag) return;
    while (paused && !stopFlag) await sleep(400);
    const n = Math.round(rand(5, 13));
    const chunk = s.slice(i, i + n);
    i += n;
    await page.type(sel, chunk, { delay: Math.round(rand(28, 78)) }).catch(async () => {
      try { await page.fill(sel, await page.inputValue(sel) + chunk); } catch (e) {}
    });
    // 打字进度报给界面：字多的时候能看到已经写到哪了
    if (onPct && Date.now() - lastTick > 900) {
      lastTick = Date.now();
      onPct(Math.min(100, Math.round((i / s.length) * 100)));
    }
    const tail = chunk.slice(-1);
    await sleep(/[。！？；\n]/.test(tail) ? Math.round(rand(320, 900)) : Math.round(rand(110, 340)));
  }
  if (onPct) onPct(100);
}

async function goToQuestion(page, idx) {
  const shown = await page.evaluate((i) => {
    const t = document.querySelector('#topic-tab-' + i);
    return !!(t && (t.offsetParent !== null || t.getClientRects().length));
  }, idx).catch(() => false);
  if (shown) return true;
  const ok = await page.click('#topic-head-' + idx, { timeout: 8000 }).then(() => true).catch(() => false);
  if (!ok) {
    await page.evaluate((i) => {
      const a = document.getElementById('topic-head-' + i);
      if (a) a.click();
    }, idx).catch(() => {});
  }
  await sleep(Math.round(rand(360, 780)));
  return true;
}

async function clearChoice(page, idx) {
  await page.evaluate((i) => {
    const box = document.querySelector('#topic-tab-' + i);
    if (!box) return;
    for (const inp of Array.from(box.querySelectorAll('input[type=checkbox]:checked'))) {
      try { inp.click(); } catch (e) {}
    }
  }, idx).catch(() => {});
}

async function pickChoice(page, idx, letters) {
  const box = '#topic-tab-' + idx;
  const picked = [];
  for (const k of letters) {
    const sel = box + ' li label:has(input[value="' + k + '"])';
    let ok = await page.click(sel, { timeout: 4000 }).then(() => true).catch(() => false);
    if (!ok) {
      ok = await page.evaluate((a) => {
        const inp = document.querySelector('#topic-tab-' + a.idx + ' input[value="' + a.k + '"]');
        if (!inp) return false;
        (inp.closest('label') || inp).click();
        return true;
      }, { idx, k }).catch(() => false);
    }
    if (!ok) return picked;
    picked.push(k);
    await sleep(Math.round(rand(260, 780)));
  }
  return picked;
}

async function isFilled(page, idx) {
  return await page.evaluate((i) => {
    const el = document.querySelector('#topic-tab-' + i);
    if (!el) return false;
    const picked = el.querySelectorAll('input[type=radio]:checked,input[type=checkbox]:checked').length;
    const ta = el.querySelector('textarea[name=answer]');
    return picked > 0 || !!(ta && String(ta.value || '').trim());
  }, idx).catch(() => false);
}

// 三态：ok 为 true 平台点亮题号；false 明确没存上；null 读不到（页面在跳、被弹层挡）
async function saveCurrent(page, idx) {
  let clicked = false;
  try {
    clicked = await page.evaluate((i) => {
      const box = document.querySelector('#topic-tab-' + i);
      if (!box) return false;
      const btn = box.querySelector('.next_exam') || box.querySelector('.next_submit');
      if (btn) { btn.click(); return true; }
      const form = box.querySelector('form');
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
        return true;
      }
      return false;
    }, idx);
  } catch (e) {
    // 提交会触发跳转，evaluate 被打断是正常的
    clicked = true;
  }
  if (!clicked) return { ok: false, reason: 'no-button' };
  await sleep(Math.round(rand(900, 1700)));
  await page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
  // 断网时点保存会落在浏览器的错误页上：等网络回来重开，这一题算没存上
  if (await pageDead(page)) {
    await ensurePage(page, '保存答案');
    return { ok: false, reason: 'dead' };
  }
  const state = await page.evaluate((i) => {
    const h = document.getElementById('topic-head-' + i);
    if (!h) return null;
    return /\bok\b/.test(h.className);
  }, idx).catch(() => undefined);
  if (state === undefined) return { ok: null, reason: 'read-failed' };
  if (state === null) return { ok: null, reason: 'no-head' };
  return state ? { ok: true } : { ok: false, reason: 'not-marked' };
}

// 交卷后的回顾页仍保留全部 topic-tab，不能只看题目数；
// 没有倒计时也没有“下一题”，且正文明确写着已交卷，才算真的交上了。
// 这里不认“成绩/得分”这种单字：正常答题页的抬头也常带这两个字。
const SUBMITTED_TEXT = /已交卷|交卷成功|已提交|考试回顾|不可继续答题|查看成绩|查看试卷|已完成|待批阅/;
function submittedState(s) {
  if (!s) return false;
  if ((Number(s.topics) || 0) === 0) return true;
  return !s.timer && !s.next && SUBMITTED_TEXT.test(String(s.text || ''));
}

async function submitPaper(page) {
  emit({ phase: 'submitting' });
  rec.say('交卷：准备提交');
  const idx = await page.evaluate(() => {
    const t = Array.from(document.querySelectorAll('[id^="topic-tab-"]')).find((x) => x.getClientRects().length);
    return t ? Number((t.id.match(/(\d+)$/) || [])[1]) : 0;
  }).catch(() => 0);
  await sleep(Math.round(rand(1200, 2600)));
  let clicked = await page.evaluate((i) => {
    const box = document.querySelector('#topic-tab-' + i) || document;
    const b = box.querySelector('.complete') || document.querySelector('.complete');
    if (!b) return false;
    b.click();
    return true;
  }, idx).catch(() => false);
  if (!clicked) {
    clicked = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('input[type=submit]')).find((x) => /提交试卷/.test(x.value || ''));
      if (!b) return false;
      b.click();
      return true;
    }).catch(() => false);
  }
  if (!clicked) { rec.say('没找到交卷按钮', 'error'); emit({ phase: 'review', error: 'no-submit-button' }); return false; }
  await sleep(Math.round(rand(1000, 2000)));
  const conf = await page.$('.layui-layer-btn0');
  if (conf) {
    rec.say('确认交卷');
    await conf.click().catch(() => {});
  } else {
    const c2 = await page.evaluate(() => {
      const b = document.querySelector('.layui-layer-btn0, .layui-layer-dialog .layui-layer-btn a');
      if (!b) return false;
      b.click();
      return true;
    }).catch(() => false);
    if (!c2) rec.say('没有确认弹层，可能已直接提交');
  }
  await sleep(3500);
  await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  if (await pageDead(page)) {
    // 交卷那一刻断网：页面可能已经提交成功，回来了先看一眼再决定
    rec.say('交卷时断网了，等网络回来确认结果', 'warn');
    if (await waitOnline(page, '交卷')) {
      await page.goto(examUrl || page.url(), { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(1800);
    }
  }
  const state = await page.evaluate(() => ({
    url: location.href,
    text: String(document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 1200),
    topics: document.querySelectorAll('[id^="topic-tab-"]').length,
    timer: !!document.querySelector('#count-down'),
    next: !!document.querySelector('.next_exam'),
  })).catch(() => ({ url: '', text: '', topics: 0, timer: false, next: false }));
  rec.save('after-submit.html', await page.content().catch(() => ''));
  await rec.shot(page, 'submitted');
  const done = submittedState(state);
  const score = scoreOf(state.text);
  rec.say('交卷后：' + (state.url || '').replace(site.origin, '') + (done ? '（已离开答题页）' : '（仍在答题页，需人工确认）') + (score ? '，成绩 ' + score : '，成绩未给出'));
  emit({ phase: done ? 'submitted' : 'review', submitted: done, timer: '', score });
  if (done) sendIpc({ t: 'exam-done', submitted: true, url: state.url, text: state.text.slice(0, 200), score });
  return done;
}

// 交卷后的分数：平台多数要等批阅，能读到就先读
function scoreOf(text) {
  const t = String(text || '');
  // 限定 0 到 150 分，避免把“成绩查询时间：2026”这类日期读成分数
  const m = t.match(/(?:成绩|得分)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*分?/);
  if (!m) return '';
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0 || n > 150) return '';
  return m[1];
}

// —— 单题：问模型 + 填进去 ——
function stripAnswer(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```[a-z]*\n?/i, '').replace(/```$/,'').trim();
  s = s.replace(/^(参考答案|答案|答)\s*[:：]\s*/,'').trim();
  s = s.replace(/^["“”'']([\s\S]*)["“”'']$/, '$1').trim();
  return s;
}

// 模型第一行给答案，第二行给依据（依据只给界面看，不写进试卷）
function splitHead(text) {
  const lines = String(text || '').trim().split(/\n+/).map((x) => x.trim()).filter(Boolean);
  return { head: lines[0] || '', rest: lines.slice(1).join(' ').trim() };
}

function cleanThink(text) {
  return String(text || '')
    .replace(/^(理由|依据|解析|思路|说明)\s*[:：]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function lettersOf(text, q) {
  const raw = String(text || '').toUpperCase();
  const max = (q.options || []).length || 4;
  const multi = q.multi === true || /多选|多项/.test(q.type || '');
  const has = (k) => k.charCodeAt(0) - 65 < max;
  const out = [];
  const push = (k) => { if (has(k) && out.indexOf(k) < 0) out.push(k); };
  const finish = () => {
    out.sort();
    return multi ? out : out.slice(0, 1);
  };
  // 判断题：模型常回“正确/错误”，先映射成 A/B
  const judge = raw.trim().replace(/[。.!！\s]/g, '');
  if (/判断/.test(q.type || '')) {
    if (/^(正确|对|是|√|Y|YES|TRUE|T)$/.test(judge)) return ['A'];
    if (/^(错误|错|否|×|X|N|NO|FALSE|F)$/.test(judge)) return ['B'];
  }
  // A、B、D 与 A B D 和 ABD 统一成连写再解析，别只认最后一种
  const compact = raw.replace(/[\s、,，;；和及与\/|·。.]+/g, '');
  if (/^[A-H]{1,8}$/.test(compact)) { for (const ch of compact) push(ch); return finish(); }
  const m = raw.match(/(?:答案|选项|选择|选)\s*[:：]?\s*([A-H](?:\s*[、,，\s]?[A-H]){0,7})/);
  if (m) for (const ch of m[1].replace(/[^A-H]/g, '')) push(ch);
  if (!out.length) {
    const m2 = raw.match(/\b([A-H]{1,8})\b/);
    if (m2) for (const ch of m2[1]) push(ch);
  }
  if (!out.length) for (const mm of raw.matchAll(/\b([A-H])\b/g)) push(mm[1]);
  return finish();
}

function aiErrorText(r) {
  const map = {
    auth: 'API Key 不对或没有权限',
    'no-key': '缺少 API Key',
    'no-model': '缺少模型名称',
    'no-base': '缺少接口地址',
    'not-found': '接口地址或模型名不对',
    'rate-limit': '调用太频繁，被限流',
    timeout: '请求超时',
    network: '网络不通',
    empty: '模型没有返回内容',
  };
  return (map[r.reason] || '调用失败') + (r.message ? '（' + r.message + '）' : '');
}

async function askAI(q, v, strict) {
  const ai = (BOOT && BOOT.ai) || {};
  const base = buildQuestionPrompt({
    q: Object.assign({}, q, { course: ai.course || '', examTitle: S.title || '' }),
    minutesLeft: S.minutesLeft || '',
    variant: v,
    total: S.total,
    index: q.idx + 1,
  });
  // 按题型给预算：选择题只要一行字母加一句依据，给 1800 token 只会让模型写废话
  const isChoice = (q.options || []).length > 0;
  const isFill = !isChoice && /填空/.test(q.type || '');
  const maxTokens = isChoice ? 128 : isFill ? 400 : 1400;
  const left = Number(S.minutesLeft) || 0;
  let timeoutMs = isChoice ? 25000 : isFill ? 40000 : 90000;
  // 只剩几分钟时不能再等一个长超时
  if (left && left <= 3) timeoutMs = Math.min(timeoutMs, 25000);
  const ctrl = new AbortController();
  aiCtls.add(ctrl);
  try {
    const r = await callAI({
      format: ai.format,
      baseUrl: ai.baseUrl,
      model: ai.model,
      key: ai.key,
      system: systemPrompt({ style: ai.style }),
      user: strict ? base + '\n只回复选项字母，不要写别的，例如：B' : base,
      temperature: Math.min(1.2, (Number(ai.temperature) || 0.72) + (v > 0 ? 0.08 * v : 0)),
      maxTokens,
      timeoutMs,
      signal: ctrl.signal,
    });
    if (!r.ok && r.reason !== 'aborted') rec.say('第 ' + (q.idx + 1) + ' 题模型调用失败：' + aiErrorText(r), 'error');
    return r;
  } finally {
    aiCtls.delete(ctrl);
  }
}

async function answerOne(page, q, v, pre) {
  const started = Date.now();
  await waitWhilePaused();
  // 掉登录态：先重登再答，否则后面每个点击都会失败
  if (isLoginUrl(page.url())) {
    const back = await relogin(page, '作答中');
    if (!back) return { ok: false, reason: 'login' };
  }
  // 上一题保存时如果断过网，这里先把页面救回来
  if (await pageDead(page)) await ensurePage(page, '继续作答');
  await goToQuestion(page, q.idx);
  emit({ current: q.idx + 1, typing: 0 });

  // 先问模型，再动手：模型失败就跳过，不乱点
  // 停顿期间预取的结果直接拿来用，省掉一次往返
  let r = pre ? await pre.catch(() => null) : null;
  if (!r || (!r.ok && r.reason !== 'aborted')) r = await askAI(q, v);
  if (!r.ok) {
    if (r.reason === 'aborted' || stopFlag || restartFlag) return { ok: true, skipped: true };
    return { ok: false, reason: 'ai' };
  }

  if (q.options && q.options.length) {
    let sp = splitHead(r.text);
    let letters = lettersOf(sp.head || r.text, q);
    if (!letters.length) {
      // 模型答成了正文：再问一次，只要字母
      rec.say('第 ' + (q.idx + 1) + ' 题回复不是字母，再问一次');
      r = await askAI(q, v, true);
      if (!r.ok && (r.reason === 'aborted' || stopFlag || restartFlag)) return { ok: true, skipped: true };
      if (r.ok) { sp = splitHead(r.text); letters = lettersOf(sp.head || r.text, q); }
    }
    if (!letters.length) {
      rec.say('第 ' + (q.idx + 1) + ' 题拿不到选项：' + String(r.text || '').slice(0, 40), 'error');
      return { ok: false, reason: 'parse' };
    }
    const think = cleanThink(sp.rest);
    await waitWhilePaused();
    if (stopFlag) return { ok: true, skipped: true };
    await clearChoice(page, q.idx);
    const picked = await pickChoice(page, q.idx, letters);
    if (!picked.length) return { ok: false, reason: 'click' };
    rec.say('第 ' + (q.idx + 1) + ' 题选 ' + picked.join('') + (think ? '（' + think + '）' : ''));
    emit({ lastAnswer: { index: q.idx + 1, type: q.type, kind: 'choice', answer: picked.join(''), think, at: Date.now() } });

    // 选中之后像人一样停顿再下一题：配置的 5–30 秒是这一题的总时长
    const want = FAST ? rand(600, 1500) : rand(Number(BOOT.qMin) || 5, Number(BOOT.qMax) || 30) * 1000;
    const rest = want - (Date.now() - started);
    if (rest > 300) { setWait(rest); await waitPaced(rest); setWait(0); }
    // 停顿期间点了暂停：先停住，别把这一题保存掉，用户可能正想改
    await waitWhilePaused();
    if (restartFlag || stopFlag) return { ok: true, skipped: true };
    let saved = await saveCurrent(page, q.idx);
    if (!saved.ok) {
      const filled = await isFilled(page, q.idx);
      if (!filled) {
        rec.say('第 ' + (q.idx + 1) + ' 题没保存上，稍后补答', 'warn');
        return { ok: false, reason: 'save' };
      }
      // 页面有值但平台没确认：先算已答，补答轮会再核对一次保存
      unsureSet.add(q.idx);
      rec.say('第 ' + (q.idx + 1) + ' 题保存状态没确认，稍后核对', 'warn');
    } else {
      unsureSet.delete(q.idx);
    }
    await dismissPopups(page).catch(() => {});
    emit({ done: S.done + 1 });
    return { ok: true, answer: picked.join('') };
  }

  // 简答/填空：清空 → 慢慢打字 → 存
  const isFill = /填空/.test(q.type || '');
  const sp = splitHead(r.text);
  const text = stripAnswer(isFill ? (sp.head || r.text) : r.text);
  if (!text) return { ok: false, reason: 'empty' };
  const think = isFill ? cleanThink(sp.rest) : '';
  // 简答不把正文抛给界面（那是写给阅卷老师的），只报「正在打字中」
  emit({ lastAnswer: isFill
    ? { index: q.idx + 1, type: q.type, kind: 'fill', answer: text.slice(0, 120), think, at: Date.now() }
    : { index: q.idx + 1, type: q.type, kind: 'essay', text: '', saved: false, at: Date.now() } });
  if (!FAST && BOOT && BOOT.human) {
    const pause = rand(1500, 5000);
    setWait(pause);
    await waitPaced(pause);
    setWait(0);
  }
  if (restartFlag || stopFlag) return { ok: true, skipped: true };
  await waitWhilePaused();
  if (stopFlag) return { ok: true, skipped: true };
  const box = '#topic-tab-' + q.idx + ' textarea[name=answer]';
  const cur = await page.inputValue(box).catch(() => '');
  if (cur.trim()) {
    rec.say('第 ' + (q.idx + 1) + ' 题原答案 ' + cur.length + ' 字，先清空');
    await page.fill(box, '').catch(() => {});
    await sleep(Math.round(rand(200, 480)));
  }
  await humanType(page, box, text, (pct) => emit({ typing: pct }));
  emit({ typing: 0 });
  const filled = await page.inputValue(box).catch(() => '');
  rec.say('第 ' + (q.idx + 1) + ' 题写入 ' + filled.length + ' 字');
  let saved = await saveCurrent(page, q.idx);
  if (!saved.ok) {
    const onPage = await isFilled(page, q.idx);
    if (!onPage) {
      rec.say('第 ' + (q.idx + 1) + ' 题没保存上，稍后补答', 'warn');
      return { ok: false, reason: 'save' };
    }
    unsureSet.add(q.idx);
    rec.say('第 ' + (q.idx + 1) + ' 题保存状态没确认，稍后核对', 'warn');
  } else {
    unsureSet.delete(q.idx);
  }
  await dismissPopups(page).catch(() => {});
  if (!isFill) emit({ lastAnswer: { index: q.idx + 1, type: q.type, kind: 'essay', text: '', saved: true, at: Date.now() } });
  emit({ done: S.done + 1 });
  return { ok: true, answer: text.slice(0, 60) };
}

async function answerAll(page, questions) {
  answeredSet = new Set();
  unsureSet = new Set();
  S.done = 0;
  // 中途退出过、或者断网重开回来的：页面上已经有答案的题不再重问，也不覆盖
  if (!variant) {
    const rows = await scanFilled(page);
    if (rows) for (const r of rows) if (r.filled) answeredSet.add(r.idx);
    if (answeredSet.size) {
      S.done = answeredSet.size;
      rec.say('接着上次的进度：' + answeredSet.size + ' 题已有答案，从剩下的往下答');
    }
  }
  emit({ phase: 'answering', total: questions.length, done: answeredSet.size, pending: [] });

  // 停顿那十几秒里顺手把后面两题先问了，轮到它时直接用，整卷能省掉一半等待
  const aiCache = new Map();
  const cacheKey = (q) => q.idx + ':' + variant;
  const prefetch = (q) => {
    if (!q) return;
    const isChoice = (q.options || []).length > 0;
    if (!isChoice && !/填空/.test(q.type || '')) return;   // 简答生成长，不预取
    if (answeredSet.has(q.idx)) return;
    const k = cacheKey(q);
    if (aiCache.has(k)) return;
    aiCache.set(k, askAI(q, variant).catch(() => null));
    if (aiCache.size > 4) { const first = aiCache.keys().next().value; aiCache.delete(first); }
  };
  const takeAI = (q) => {
    const k = cacheKey(q);
    const p = aiCache.get(k) || null;
    if (p) aiCache.delete(k);
    return p;
  };
  for (let i = 0; i < questions.length; i++) {
    await waitWhilePaused();
    if (stopFlag) break;
    if (restartFlag) {
      restartFlag = false;
      i = -1;
      answeredSet = new Set();
      unsureSet = new Set();
      aiCache.clear();
      S.done = 0;
      emit({ done: 0, pending: [], lastAnswer: null, typing: 0, waitUntil: 0 });
      rec.say('按要求重新作答，第 ' + variant + ' 轮');
      continue;
    }
    if (submitFlag && !submitAfter) break;
    const q = questions[i];
    if (answeredSet.has(q.idx)) continue;
    // 先把后面两题的请求发出去，当前题的节奏不受影响
    prefetch(questions[i + 1]);
    prefetch(questions[i + 2]);
    try {
      const r = await answerOne(page, q, variant, takeAI(q));
      if (r.ok) answeredSet.add(q.idx);
      else rec.say('第 ' + (q.idx + 1) + ' 题跳过：' + r.reason, 'warn');
    } catch (e) {
      rec.say('第 ' + (q.idx + 1) + ' 题异常：' + ((e && e.message) || e), 'error');
      await sleep(1500);
    }
    if (submitAfter) { submitAfter = false; break; }
  }

  // 补答一：没答上的、以及保存没确认的。页面里已经有值只是没保存的，先补一次保存
  for (let round = 0; round < 2 && !stopFlag && !paused; round++) {
    const rows = await scanFilled(page);
    const left = questions.filter((q) => {
      if (!answeredSet.has(q.idx) || unsureSet.has(q.idx)) return true;
      if (!rows) return false;
      const row = rows.find((x) => x.idx === q.idx);
      return !row || !row.filled;
    });
    if (!left.length) break;
    rec.say('还有 ' + left.length + ' 题要补，第 ' + (round + 1) + ' 轮');
    for (const q of left) {
      await waitWhilePaused();
      if (stopFlag || restartFlag) break;
      const row = rows && rows.find((x) => x.idx === q.idx);
      try {
        // 只差一次保存：补按保存，别重问模型覆盖已经写好的答案
        if (unsureSet.has(q.idx) && row && row.filled) {
          await goToQuestion(page, q.idx);
          const sv = await saveCurrent(page, q.idx);
          if (sv.ok) { unsureSet.delete(q.idx); answeredSet.add(q.idx); continue; }
        }
        const r = await answerOne(page, q, variant + 1, null);
        if (r.ok) { answeredSet.add(q.idx); if (!r.skipped) unsureSet.delete(q.idx); }
      } catch (e) {
        rec.say('第 ' + (q.idx + 1) + ' 题补答异常：' + ((e && e.message) || e), 'warn');
      }
    }
  }

  // 补答二：以页面实际填没填为准，断网重开、保存没确认都可能留下空格
  for (let round = 0; round < 2 && !stopFlag && !paused; round++) {
    const rows = await scanFilled(page);
    if (!rows) {
      rec.say('读不到答题状态，补答跳过', 'warn');
      break;
    }
    const miss = rows.filter((r) => !r.filled);
    if (!miss.length) break;
    rec.say('页面上还有 ' + miss.length + ' 题空着，再补一遍');
    for (const r of miss) {
      await waitWhilePaused();
      if (stopFlag) break;
      const q = questions.find((x) => x.idx === r.idx);
      if (!q) continue;
      try {
        const rr = await answerOne(page, q, variant + 1, null);
        if (rr.ok) answeredSet.add(q.idx);
      } catch (e) {
        rec.say('第 ' + (q.idx + 1) + ' 题补答异常：' + ((e && e.message) || e), 'warn');
      }
    }
  }

  const rows = await scanFilled(page);
  if (rows) emit({ pending: pendingOf(rows), done: rows.filter((r) => r.filled).length });
}

// 剩余时间（分钟）：页面写的是「4 时 57 分 50 秒」，换算成分钟给模型做篇幅参考
async function readMinutesLeft(page) {
  const t = await page.evaluate(() => {
    const el = document.querySelector('#count-down') || document.querySelector('[class*="count"]');
    return String((el && el.textContent) || '');
  }).catch(() => '');
  const h = /(\d+)\s*(?:时|小时)/.exec(t);
  const m = /(\d+)\s*分/.exec(t);
  const s = /(\d+)\s*秒/.exec(t);
  if (!h && !m) return '';
  return String((Number(h && h[1]) || 0) * 60 + (Number(m && m[1]) || 0) + (s ? 1 : 0));
}

async function main() {
  const ocr = process.env.CDCAS_OCR === '0' ? { ok: false } : await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false }));
  activeOcr = ocr;
  resetPlacement(profileDir(profile));
  // 和刷课一样不显示浏览器窗口：画面走预览，操作走软件里的按钮，桌面上不留窗口
  const hiddenWin = process.env.CDCAS_HIDDEN !== '0';
  const ctx = await chromium.launchPersistentContext(profileDir(profile), chromeLaunch({ hidden: hiddenWin, viewport: null }));
  activeCtx = ctx;
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);
  page.on('dialog', async (d) => { rec.ev('dialog', { text: d.message().slice(0, 200) }); await d.accept().catch(() => {}); });
  ctx.on('close', () => { rec.say('浏览器已关闭', 'close'); emit({ phase: 'closed' }); });

  emit({ phase: 'window' });
  // 画面走 screencast，按窗口真实内宽出图：锁死 viewport 会和窗口尺寸打架（画面被裁或发糊）
  const inner = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => null);
  if (inner) rec.say('窗口 ' + inner.w + 'x' + inner.h + '（隐藏）');
  startLive(page, profile, log, inner ? { width: inner.w, height: inner.h } : {}).catch(() => {});

  const saved = await loadState(profile);
  if (saved) {
    try {
      if (saved.cookies && saved.cookies.length) await ctx.addCookies(saved.cookies);
      for (const o of saved.origins || []) {
        if (!String(o.origin || '').startsWith(site.origin)) continue;
        await ctx.addInitScript((items) => {
          for (const it of items) { try { localStorage.setItem(it.name, it.value); } catch (e) {} }
        }, o.localStorage || []);
      }
      rec.say('已恢复会话快照');
    } catch (e) { rec.say('会话恢复失败 ' + (e && e.message), 'warn'); }
  }

  const go = async (url, note) => {
    for (let i = 0; i < 3; i++) {
      rec.say('打开 ' + String(url).replace(site.origin, '') + (note ? '（' + note + '）' : '') + (i ? ' 第 ' + (i + 1) + ' 次' : ''));
      const ok = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
        .then(() => true)
        .catch((e) => { rec.say('打开失败 ' + String((e && e.message) || e).slice(0, 80), 'warn'); return false; });
      await sleep(900);
      await dismissPopups(page).catch(() => {});
      if (ok && !(await pageDead(page))) return true;
      // 打不开多半是断网或平台抽风：等网络回来自动再试，别直接失败
      if (!(await waitOnline(page, '打开考试页'))) break;
    }
    return false;
  };

  emit({ phase: 'login' });
  await go(site.origin + '/user/index?kind=run', '首页');
  const prob = await sessionProblem(page);
  if (prob.kind) {
    emit({ phase: 'login', error: '登录态失效，正在登录' });
    rec.say('登录态失效，自动登录');
    const boot0 = BOOT || {};
    const r = await autoLogin(page, {
      origin: site.origin,
      user: (boot0.auth && boot0.auth.user) || process.env.CDCAS_USER || '',
      pass: (boot0.auth && boot0.auth.pass) || process.env.CDCAS_PASS || '',
      ocr, log: (m) => rec.say(m, 'login'), schoolId: (boot0.auth && boot0.auth.school) || process.env.CDCAS_SCHOOL || '',
      manualMs: 120000,
    }).catch((e) => ({ ok: false, message: String((e && e.message) || e) }));
    if (!r.ok) {
      rec.say('登录未通过：' + (r.message || ''), 'error');
      emit({ phase: 'error', error: '登录未通过，窗口留着可手动登录' });
      return idleLoop(page);
    }
    try { await saveState(profile, await ctx.storageState()); } catch (e) {}
    await go(site.origin + '/user/index?kind=run', '重新进首页');
  }

  // —— 进考试 ——
  examUrl = urlArg ? site.origin + urlArg
    : site.origin + '/user/exam?nodeId=' + nodeId + (examId ? '&examId=' + examId : '');
  emit({ phase: 'enter' });
  await go(examUrl, '考试页');
  await sleep(1200);

  let hasTopics = await page.evaluate(() => document.querySelectorAll('[id^="topic-tab-"]').length > 0).catch(() => false);

  // 未开始/已交卷：先看清楚再动手，别把次数消耗掉
  const guard = await page.evaluate(() => {
    const t = String(document.body && document.body.innerText || '').replace(/\s+/g, ' ');
    return {
      text: t.slice(0, 1200),
      topics: document.querySelectorAll('[id^="topic-tab-"]').length,
      start: !!document.querySelector('#start-btn,a.start-exam,a[href*="/user/exam/start"]'),
      timer: !!document.querySelector('#count-down'),
      next: !!document.querySelector('.next_exam'),
    };
  }).catch(() => ({ text: '', topics: 0, start: false, timer: false, next: false }));

  const closedText = /已完成|已交卷|已阅卷|已结束|查看成绩|待批阅|考试回顾|查看试卷|已提交|不可继续答题/.test(guard.text);
  // 回顾页也会保留题目 tab：没有倒计时、没有“下一题”就说明已经交过卷了
  const reviewPage = guard.topics > 0 && !guard.timer && !guard.next && closedText;
  if ((!hasTopics && closedText) || reviewPage) {
    rec.say('这场考试已经交过卷了，不再进入');
    emit({ phase: 'done-already', error: '这场考试已经完成' });
    sendIpc({ t: 'exam-done', submitted: true, already: true });
    return idleLoop(page);
  }
  if (!hasTopics && /未开始|未开放|尚未开始/.test(guard.text) && !guard.start) {
    rec.say('这场考试还没到时间，窗口留着');
    emit({ phase: 'error', error: '考试还没开始' });
    return idleLoop(page);
  }

  if (!hasTopics) {
    // 说明页：点开始；中途退出过就是「继续考试」
    const clicked = await clickEnterExam(page);
    rec.say('点击进入考试 ' + (clicked ? '成功' : '没找到入口'));
    if (clicked) {
      await sleep(Math.round(rand(900, 1600)));
      const conf = await page.$('.layui-layer-btn0');
      if (conf) { rec.say('确认开始'); await conf.click().catch(() => {}); }
      else {
        await page.evaluate(() => {
          const b = document.querySelector('.layui-layer-btn0');
          if (b) b.click();
        }).catch(() => {});
      }
      await sleep(3000);
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await sleep(2000);
      hasTopics = await page.evaluate(() => document.querySelectorAll('[id^="topic-tab-"]').length > 0).catch(() => false);
    }
    if (!hasTopics) {
      rec.say('没进到答题页，窗口留着可手动接手', 'error');
      await rec.shot(page, 'no-topics');
      emit({ phase: 'error', error: '没能进入答题页，请手动开始' });
      return idleLoop(page);
    }
  }

  await dismissPopups(page).catch(() => {});
  await rec.shot(page, 'answering');

  const questions = await dumpQuestions(page);
  S.total = questions.length;
  S.minutesLeft = await readMinutesLeft(page);
  S.title = S.title || (await page.title().catch(() => '')) || '考试';
  rec.save('questions.json', questions);
  sendIpc({ t: 'exam-questions', questions, title: S.title });
  rec.say('共 ' + questions.length + ' 题：' + questions.map((q) => q.type).join(' / '));

  if (dry) {
    out({ ok: true, phase: 'dry', total: questions.length, questions });
    emit({ phase: 'review' });
    return idleLoop(page);
  }

  await answerAll(page, questions);
  emit({ typing: 0, waitUntil: 0, waitTotal: 0, current: 0 });

  // —— 收尾：交卷 / 留给人看 ——
  await waitWhilePaused();
  if (await pageDead(page)) await ensurePage(page, '交卷前');
  const rows0 = await scanFilled(page);
  if (!rows0) {
    // 读不到状态就不能判断有没有漏题，宁可停在这里让人看，也不交空卷
    rec.say('读不到答题状态，先不交卷', 'error');
    emit({ phase: 'review', error: '读不到答题状态，已暂停交卷' });
    return idleLoop(page);
  }
  const miss0 = pendingOf(rows0);
  emit({ pending: miss0, done: rows0.filter((r) => r.filled).length });

  const autoSubmit = !!(BOOT && BOOT.autoSubmit);
  if (miss0.length) {
    // 有题没填就不交卷：交上去这几题就是 0 分，不如留着让人补
    rec.say('第 ' + miss0.join('、') + ' 题还没有答案，先不交卷', 'warn');
    emit({ phase: 'review', error: '还有 ' + miss0.length + ' 题没有答案' });
  } else if (submitFlag || (autoSubmit && !stopFlag)) {
    submitFlag = false;
    // 交卷前留一段检查时间，别 3 分钟就交；界面上能看到还剩多久
    if (!FAST) {
      const rest = rand(60000, 150000);
      rec.say('答完，停 ' + Math.round(rest / 1000) + ' 秒再交卷');
      setWait(rest);
      await waitPaced(rest);
      setWait(0);
    }
    await waitWhilePaused();
    if (!stopFlag) await submitPaper(page);
  } else {
    rec.say('按配置不自动交卷，答案已保存，可手动改完再交');
    emit({ phase: 'review' });
  }

  return idleLoop(page);
}

// —— 常驻：窗口不关，等指令 / 等人工交卷 ——
async function idleLoop(page) {
  emit({ phase: S.phase === 'boot' ? 'review' : S.phase });
  let quiet = 0;
  while (true) {
    await sleep(4000);
    if (stopFlag) { rec.say('收到停止指令，窗口保留'); break; }
    if (page.isClosed()) { rec.say('页面已关闭', 'close'); break; }
    // 掉登录态：考试页会跳登录，先重登再回考试页，否则怎么点都没反应
    if (isLoginUrl(page.url())) {
      rec.say('检测到登录页，尝试重新登录', 'warn');
      await relogin(page, '空闲中');
      continue;
    }
    // 闲着也断网：等回来再回考试页，别让窗口一直停在错误页
    if (await pageDead(page)) {
      if (await ensurePage(page, '考试窗口')) rec.say('断网后已回到考试页', 'beat');
      continue;
    }
    if (restartFlag) {
      restartFlag = false;
      rec.say('空闲状态下的重答：重新读取题目');
      const qs = await dumpQuestions(page).catch(() => []);
      if (qs.length) {
        S.total = qs.length;
        S.done = 0;
        await answerAll(page, qs);
              if (BOOT && BOOT.autoSubmit) await submitPaper(page).catch(() => {});
        else emit({ phase: 'review' });
      }
      continue;
    }
    if (submitFlag) { submitFlag = false; await submitPaper(page); continue; }
    const st = await page.evaluate(() => ({
      topics: document.querySelectorAll('[id^="topic-tab-"]').length,
      timer: (document.querySelector('#count-down') || {}).textContent || '',
      next: !!document.querySelector('.next_exam'),
      text: String(document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 400),
    })).catch(() => null);
    if (!st) continue;
    if (st.timer) emit({ timer: String(st.timer).trim() });
    // 答题区还在：隔一会儿同步一次漏题情况（手改的答案也算数）
    if (st.topics > 0 && quiet % 4 === 0) {
      const rows = await scanFilled(page);
      if (rows) emit({ pending: pendingOf(rows), done: rows.filter((r) => r.filled).length, paused });
    }
    // 交卷后的回顾页仍留着题目 tab，所以不能只看 topics === 0
    if (!S.submitted && submittedState(st) && SUBMITTED_TEXT.test(st.text)) {
      const score = scoreOf(st.text);
      rec.say('检测到已交卷' + (score ? '，成绩 ' + score : ''));
      emit({ phase: 'submitted', submitted: true, score });
      sendIpc({ t: 'exam-done', submitted: true, manual: true, score });
      continue;
    }
    quiet += 1;
    if (quiet % 15 === 0) {
      rec.say('仍开着考试窗口，倒计时 ' + (st.timer || '-'), 'beat');
        }
  }
  return 0;
}

let code = 1;
try {
  const boot = await waitBoot();
  BOOT = boot;
  if (!boot.ok) {
    log('没有拿到配置：' + (boot.reason || ''));
    out({ ok: false, reason: boot.reason || 'boot-failed' });
    emit({ phase: 'error', error: '配置没有送到' });
    code = 2;
  } else {
    code = await main();
  }
} catch (e) {
  log('异常：' + (e && e.stack || e));
  out({ ok: false, reason: 'error', message: String((e && e.message) || e).slice(0, 300) });
  emit({ phase: 'error', error: String((e && e.message) || e).slice(0, 160) });
  code = 1;
} finally {
  try { fs.closeSync(fd); } catch (e) {}
}
// 进程退出不主动关浏览器：考试中途关掉可能直接没成绩，留给人接手
process.exitCode = code;
