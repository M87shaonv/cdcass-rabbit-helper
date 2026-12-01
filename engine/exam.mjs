// 考试信息只读探查：列出账号下有哪些考试、考试入口长什么样、题目能不能读到。
//
// 严格只读：只打开考试列表/详情页，绝不点击「开始考试 / 进入考试 / 开始答题」，
// 不提交任何答案。目的有两个：
//   1. 确认平台考试页的结构（DOM / 接口），为后续功能做底座；
//   2. 提前看清考试次数、时限、题型，避免误触把次数用掉。
//
// 用法（桌面端用 --exam-probe 拉起来，凭据走 IPC）：
//   CDCAS_PROFILE=<runKey> node engine/exam.mjs duxingkej
// 输出：
//   @@exam {"ok":true,...}
import { resolveSite, profileDir } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { readCourses } from './lib/courses.mjs';
import { fetchCourseRecord } from './lib/study.mjs';
import { ensureOcr } from './lib/ocr.mjs';
import { sleep } from './lib/util.mjs';

const argv = process.argv.slice(2);
const platform = argv.find((a) => !a.startsWith('-')) || '';
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : '';
};

const site = resolveSite(platform);
const profile = process.env.CDCAS_PROFILE || site.key;
const hiding = process.env.CDCAS_HIDDEN === '1';
const t0 = Date.now();

const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const out = (obj) => console.log('@@exam ' + JSON.stringify(obj));

let credUser = process.env.CDCAS_USER || '';
let credPass = process.env.CDCAS_PASS || '';
let credSchool = process.env.CDCAS_SCHOOL || '';
async function askCreds() {
  if (typeof process.send !== 'function') return false;
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; clearTimeout(tm); resolve(v); } };
    const tm = setTimeout(() => fin(false), 6000);
    process.on('message', (m) => {
      if (m && m.t === 'auth') {
        credUser = String(m.user || credUser || '');
        credPass = String(m.pass || credPass || '');
        credSchool = String(m.school || credSchool || '');
        fin(true);
      }
    });
    try { process.send({ t: 'auth-ready' }); } catch (e) { fin(false); }
  });
}

// 只认这些字：出现即认为是考试相关入口
const KEY_SRC = '考试|测验|考核|测评|测试|答题|期末|期中';
// 出现这些的链接一律只记录不打开：可能就是「开始考试」，进去会消耗次数
const DANGER_SRC = '(^|[/?=&])(start|begin|enter|answer|doing|exam-ing|paper-do|do-?exam)';
const SAFE_HOST = site.origin;

let ctx = null;
async function closeAll() {
  try { if (ctx) await ctx.close(); } catch (e) {}
  ctx = null;
}

function abs(href) {
  try { return new URL(href, site.origin).href; } catch (e) { return ''; }
}

function sameSite(url) {
  try { return new URL(url).origin === SAFE_HOST; } catch (e) { return false; }
}

// 抓页面里"看得见的骨架"：标题、表格、卡片、表单、可见按钮
async function snapshot(p) {
  return p.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const pick = (sel, limit) => Array.from(document.querySelectorAll(sel)).slice(0, limit).map((el) => clean(el.innerText || el.textContent || '')).filter(Boolean);
    const tables = Array.from(document.querySelectorAll('table')).slice(0, 4).map((t) => ({
      head: pick.call(null, 'table thead th', 12),
      rows: Array.from(t.querySelectorAll('tbody tr')).slice(0, 8).map((tr) => Array.from(tr.querySelectorAll('td')).map((td) => clean(td.innerText || td.textContent || '')).filter(Boolean)),
    }));
    const buttons = Array.from(document.querySelectorAll('a,button')).slice(0, 80)
      .map((el) => clean(el.innerText || el.textContent || ''))
      .filter((t) => t && t.length <= 24).slice(0, 30);
    return {
      title: clean(document.title),
      h1: pick('h1,h2,h3,.title,.tit', 6),
      tables,
      forms: Array.from(document.querySelectorAll('form')).length,
      inputs: Array.from(document.querySelectorAll('input,textarea,select')).slice(0, 30).map((el) => ({
        tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '', id: el.id || '',
      })),
      buttons,
      text: clean(document.body && document.body.innerText).slice(0, 800),
    };
  }).catch(() => null);
}

async function main() {
  await askCreds();
  const ocrOn = process.env.CDCAS_OCR !== '0';
  const ocr = ocrOn ? await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false })) : { ok: false, disabled: true };

  try {
    ctx = await launchHeaded(profileDir(profile), { hidden: hiding });
  } catch (e) {
    out({ ok: false, reason: 'launch-failed', message: String(e && e.message || e).slice(0, 200) });
    return 3;
  }
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);
  ctx.on('close', () => log('浏览器上下文被关闭'));
  page.on('close', () => log('页面被关闭'));
  page.on('crash', () => log('页面崩溃'));

  // 会话快照：平台用 session cookie，关掉浏览器就没了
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
    } catch (e) { log('会话恢复失败：' + (e && e.message || e)); }
  }

  // 收集 JSON 接口，判断平台是否用接口给题目（有接口后续就好做）
  const apis = [];
  page.on('response', async (res) => {
    try {
      const u = res.url();
      if (!/exam|paper|test|question|quiz|kaoshi|tiku/i.test(u)) return;
      const ct = String(res.headers()['content-type'] || '');
      if (!/json/i.test(ct)) return;
      if (apis.length >= 20) return;
      const body = await res.text().catch(() => '');
      apis.push({ url: u.replace(site.origin, ''), status: res.status(), size: body.length, preview: body.slice(0, 600) });
    } catch (e) {}
  });

  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    try {
      await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 });
      ok = true;
    } catch (e) {
      log('打开首页失败（' + String(e.message || e).split('\n')[0].slice(0, 80) + '）');
      await sleep(2000 * (i + 1));
    }
  }
  if (!ok) { out({ ok: false, reason: 'network' }); return 4; }

  let prob = await sessionProblem(page);
  if (prob.kind) {
    log('登录态失效（' + (prob.text || prob.kind) + '），尝试自动登录');
    if (!credUser || !credPass) { out({ ok: false, reason: 'need-login' }); return 5; }
    const r = await autoLogin(page, {
      origin: site.origin, user: credUser, pass: credPass, ocr,
      log, schoolId: credSchool, manualMs: 45000,
    }).catch((e) => ({ ok: false, message: String(e && e.message || e) }));
    if (!r.ok) { out({ ok: false, reason: 'need-login', message: r.message || r.reason || '' }); return 5; }
    try { await saveState(profile, await ctx.storageState()); } catch (e) {}
    await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
  await dismissPopups(page).catch(() => {});

  // 1. 首页上所有含考试字样的入口
  const home = await snapshot(page);
  const entries = await page.evaluate((src) => {
    const re = new RegExp(src);
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('a,button,li,div')) {
      const t = clean(el.innerText || el.textContent || '');
      if (!t || t.length > 24 || !re.test(t)) continue;
      const a = el.closest('a');
      const href = a ? (a.getAttribute('href') || '') : '';
      const key = t + '|' + href;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: t, href, tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 40) });
    }
    return out.slice(0, 40);
  }, KEY_SRC).catch(() => []);

  // 2. 逐个打开安全的列表页（含危险词的只记录，不进去）
  const visited = [];
  const danger = new RegExp(DANGER_SRC, 'i');
  for (const e of entries) {
    if (visited.length >= 6) break;
    const url = abs(e.href);
    if (!url || !sameSite(url)) continue;
    if (danger.test(url) || danger.test(e.href)) {
      visited.push({ text: e.text, url: url.replace(site.origin, ''), skipped: '可能是开始考试，未打开' });
      continue;
    }
    if (visited.some((v) => v.url === url.replace(site.origin, ''))) continue;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(600);
      const snap = await snapshot(page);
      visited.push({ text: e.text, url: url.replace(site.origin, ''), snap });
      log('已打开：' + e.text + ' → ' + url.replace(site.origin, ''));
    } catch (err) {
      visited.push({ text: e.text, url: url.replace(site.origin, ''), error: String(err && err.message || err).slice(0, 120) });
    }
  }

  // 2.5 课程内部：考试常常不是独立菜单，而是课程目录里的节点
  const courses = await readCourses(page).catch(() => []);
  const courseInfo = [];
  for (const c of courses.slice(0, 3)) {
    try {
      await page.goto(site.origin + '/user/course?courseId=' + c.courseId, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForFunction(
        () => document.querySelectorAll('a[href*="/user/node"]').length > 2,
        { timeout: 9000 },
      ).catch(() => {});
      await sleep(400);
      await dismissPopups(page).catch(() => {});
      // 课程页只给一个「继续学习」按钮时，从记录接口拿节点全貌（含节点类型）
      let rawNodes = null;
      try {
        const rec = await fetchCourseRecord(page, c.courseId);
        rawNodes = (rec.list || []).slice(0, 8).map((n) => ({
          nodeId: n.nodeId, name: n.name, state: n.state, stateText: n.stateText,
          type: n.type, nodeType: n.nodeType, kind: n.kind, keys: Object.keys(n).slice(0, 14),
        }));
        log('记录接口节点 ' + (rec.list || []).length + ' 个');
      } catch (e) { log('记录接口读取失败：' + (e && e.message || e).slice(0, 80)); }
      // 课程目录在节点页才渲染：课程页只有「继续学习」，先进节点页再抓目录
      if (!(await page.$('.detmain-navlist'))) {
        const go = await page.$('a.btn1[href*="/user/node"]') || await page.$('a[href*="/user/node"][class*="btn"]');
        if (go) {
          await go.click({ timeout: 5000 }).catch(() => {});
          await page.waitForSelector('.detmain-navlist', { timeout: 12000 }).catch(() => {});
          await sleep(600);
        }
      }
      const examSection = await page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const nav = document.querySelector('.detmain-navlist') || document.querySelector('[class*="navlist"]');
        if (!nav) return null;
        const all = Array.from(nav.querySelectorAll('*')).slice(0, 260).map((el) => ({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 60),
          text: clean(el.textContent).slice(0, 40),
          href: (el.getAttribute && el.getAttribute('href')) || '',
          dataId: (el.getAttribute && (el.getAttribute('data-id') || el.getAttribute('data-node') || '')) || '',
        })).filter((x) => x.text && x.text.length <= 40);
        return {
          examish: all.filter((x) => /考试|测验|考核|测评/.test(x.text)).slice(0, 20),
          all: all.slice(0, 60),
          html: nav.outerHTML.slice(0, 3500),
        };
      }).catch(() => null);
      const info = await page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const nodes = [];
        const seen = new Set();
        for (const a of document.querySelectorAll('a[href*="/user/node"]')) {
          const href = a.getAttribute('href') || '';
          const m = /nodeId=(\d+)/.exec(href);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          nodes.push({
            nodeId: m[1],
            text: clean(a.textContent).slice(0, 60),
            cls: String(a.className || '').slice(0, 40),
          });
        }
        const tabs = Array.from(document.querySelectorAll('.detmain-tab a, .nav-tabs a, .course-tab a, .detmain-nav a'))
          .map((a) => clean(a.textContent)).filter(Boolean).slice(0, 30);
        const examish = nodes.filter((n) => /考试|测验|考核|测评|测试|作业|答题/.test(n.text));
        return { nodes: nodes.slice(0, 120), tabs, examish };
      }).catch(() => null);
      courseInfo.push({ courseId: c.courseId, title: c.title, cardProgress: c.progress, ...info, rawNodes, examSection });
      log('课程《' + c.title + '》节点 ' + (info && info.nodes.length || 0) + ' 个，考试相关 ' + (info && info.examish.length || 0) + ' 个');
    } catch (e) {
      courseInfo.push({ courseId: c.courseId, title: c.title, error: String(e && e.message || e).slice(0, 120) });
    }
  }

  // 3. 常见考试路径也试一下（只 GET 列表，不碰开始按钮）
  const guesses = ['/user/exam', '/user/exam/index', '/user/exam?kind=run', '/user/test', '/user/paper'];
  const guessPages = [];
  for (const g of guesses) {
    if (guessPages.length >= 3) break;
    try {
      const r = await page.goto(site.origin + g, { waitUntil: 'domcontentloaded', timeout: 15000 });
      if (!r || r.status() >= 400) continue;
      await sleep(400);
      const snap = await snapshot(page);
      if (!snap) continue;
      const hasExam = new RegExp(KEY_SRC).test((snap.text || '') + ' ' + (snap.h1 || []).join(' '));
      if (hasExam) guessPages.push({ url: g, snap });
    } catch (e) {}
  }

  out({
    ok: true,
    platform: site.key,
    account: credUser,
    elapsedMs: Date.now() - t0,
    home: { title: home && home.title, h1: home && home.h1, nav: home && home.buttons },
    entries,
    pages: visited,
    courses: courseInfo,
    guesses: guessPages,
    apis,
  });
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log('探查异常：' + (e && e.message || e));
  out({ ok: false, reason: 'error', message: String(e && e.message || e).slice(0, 200) });
  code = 1;
} finally {
  await closeAll();
}
process.exitCode = code;
setTimeout(() => process.exit(code), 3000).unref();
