// 考试时间抓取：把每门课目录最下方的「考试」节点读出来，只取标题、起止时间、总分、状态。
//
// 严格只读：只打开考试节点页（平台在这里显示考试信息卡），不点「开始考试」、不进入答题、
// 不提交答案。目的是让界面能提前看到各平台各课程的考试安排，不错过、也不误触。
//
// 输出：
//   @@prog {"stage":"course","i":1,"total":3,"text":"实验室安全教育"}
//   @@exams {"ok":true,"exams":[{courseId,courseTitle,title,startAt,endAt,score,status,nodeId}]}
import { resolveSite, profileDir } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { readCourses } from './lib/courses.mjs';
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
const limit = Number(opt('limit')) || 0;

const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const prog = (obj) => console.log('@@prog ' + JSON.stringify(obj));
const out = (obj) => console.log('@@exams ' + JSON.stringify(obj));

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

let ctx = null;
async function closeAll() {
  try { if (ctx) await ctx.close(); } catch (e) {}
  ctx = null;
}

const pad = (n) => String(n).padStart(2, '0');
function toIso(text) {
  const m = String(text || '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return '';
  return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]) + 'T' + pad(m[4]) + ':' + m[5] + ':' + (m[6] || '00');
}

// 从考试信息卡里读字段：有的平台用标签文本，有的直接是表格
function parseExamText(text, btnText) {
  const t = String(text || '').replace(/\r/g, '');
  const grab = (re) => {
    const m = t.match(re);
    return m ? String(m[1] || '').replace(/\s+/g, ' ').trim() : '';
  };
  const cut = (v) => String(v || '').split(/\s*(?:未开始|进行中|考试中|已结束|已完成|已交卷|继续考试|开始时间|结束时间|总分)\s*[:：]?/)[0].trim();
  const rawTitle = grab(/考试标题\s*[:：]\s*([^\n]+)/) || grab(/试卷名称\s*[:：]\s*([^\n]+)/);
  const title = cut(rawTitle);
  const start = String(grab(/开始时间\s*[:：]\s*([^\n]+)/)).split(/\s*结束时间/)[0].trim();
  const end = String(grab(/结束时间\s*[:：]\s*([^\n]+)/)).split(/\s*总分/)[0].trim();
  const score = grab(/总分\s*[:：]\s*([\d.]+)/);
  const btn = String(btnText || '').replace(/\s+/g, '');
  const now = Date.now();
  const s = toIso(start);
  const e = toIso(end);
  let status = 'unknown';
  if (/已完成|已交卷|已阅卷|已结束/.test(btn)) status = 'done';
  else if (/考试中|进行中|继续考试/.test(btn)) status = 'ongoing';
  else if (/未开始|未开放/.test(btn)) status = 'pending';
  else if (s && now < Date.parse(s)) status = 'pending';
  else if (e && now > Date.parse(e)) status = 'closed';
  else if (s && e) status = 'open';
  return { title, startAt: s, endText: start, endAt: e, endEndText: end, score, button: btn, status };
}

async function readExamCard(page) {
  return page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    // 找含「考试标题」的最小容器，避开整页导航文字
    let box = null;
    const all = Array.from(document.querySelectorAll('div,section,li,dl,table'));
    for (const el of all) {
      const t = el.innerText || '';
      if (!/考试标题|试卷名称/.test(t)) continue;
      // 优先取同时含起止时间的卡片；只有标题的容器会漏掉时间
      if (!/开始时间/.test(t) && !/结束时间/.test(t)) continue;
      if (!box || t.length < (box.innerText || '').length) box = el;
    }
    if (!box) {
      for (const el of all) {
        const t = el.innerText || '';
        if (!/考试标题|试卷名称/.test(t)) continue;
        if (!box || t.length < (box.innerText || '').length) box = el;
      }
    }
    const btnEls = Array.from(document.querySelectorAll('a,button,span,div'))
      .filter((el) => {
        const t = clean(el.innerText || el.textContent);
        return t && t.length <= 8 && /未开始|进行中|考试中|已结束|已完成|已交卷|继续考试|开始考试/.test(t);
      });
    return {
      text: box ? clean(box.innerText).slice(0, 800) : '',
      pageText: clean(document.body.innerText).slice(0, 2000),
      html: box ? box.outerHTML.slice(0, 2500) : '',
      button: btnEls.length ? clean(btnEls[0].innerText || btnEls[0].textContent) : '',
    };
  }).catch(() => null);
}

// 进入节点页（课程页只有「继续学习」按钮，目录在节点页）
async function openCatalog(page, courseId) {
  await page.goto(site.origin + '/user/course?courseId=' + courseId, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await sleep(400);
  await dismissPopups(page).catch(() => {});
  if (await page.$('.detmain-navlist')) return true;
  const go = await page.$('a.btn1[href*="/user/node"]') || await page.$('a[href*="/user/node"][class*="btn"]');
  if (!go) return false;
  await go.click({ timeout: 5000 }).catch(() => {});
  await page.waitForSelector('.detmain-navlist', { timeout: 12000 }).catch(() => {});
  await sleep(500);
  return !!(await page.$('.detmain-navlist'));
}

// 目录里「考试」分组下的节点：文本或分组名命中考试/测验/考核
async function readExamNodes(page) {
  return page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const nodes = [];
    for (const group of document.querySelectorAll('.detmain-navlist .group')) {
      const nameEl = group.querySelector('.name');
      const gname = clean(nameEl && nameEl.textContent);
      const isExamGroup = /考试|测验|考核|测评/.test(gname);
      for (const a of group.querySelectorAll('a[href*="/user/node"]')) {
        const t = clean(a.textContent);
        const m = /nodeId=(\d+)/.exec(a.getAttribute('href') || '');
        if (!m) continue;
        if (!isExamGroup && !/考试|测验|考核|测评/.test(t)) continue;
        nodes.push({ nodeId: m[1], text: t.slice(0, 60), group: gname.slice(0, 40) });
      }
    }
    return nodes;
  }).catch(() => []);
}

async function main() {
  await askCreds();
  const ocrOn = process.env.CDCAS_OCR !== '0';
  const ocr = ocrOn ? await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false })) : { ok: false, disabled: true };

  try {
    ctx = await launchHeaded(profileDir(profile), { hidden: hiding });
  } catch (e) {
    out({ ok: false, reason: /already in use|正在使用|ProcessSingleton/i.test(String(e && e.message || e)) ? 'busy' : 'launch-failed', message: String(e && e.message || e).slice(0, 200) });
    return 3;
  }
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);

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
    log('登录态失效，尝试自动登录');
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

  prog({ stage: 'list', i: 1, total: 1, text: '读取课程列表' });
  let courses = [];
  for (let i = 0; i < 3 && !courses.length; i++) {
    courses = await readCourses(page).catch(() => []);
    if (!courses.length) await sleep(1200);
  }
  if (!courses.length) { out({ ok: false, reason: 'no-courses' }); return 6; }
  if (limit > 0) courses = courses.slice(0, limit);
  log('课程 ' + courses.length + ' 门');

  const exams = [];
  let anyExam = false;
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    prog({ stage: 'course', i: i + 1, total: courses.length, text: c.title });
    try {
      const hasNav = await openCatalog(page, c.courseId);
      if (!hasNav) { continue; }
      const nodes = await readExamNodes(page);
      if (!nodes.length) { log('《' + c.title + '》没有考试节点'); continue; }
      anyExam = true;
      for (const n of nodes) {
        await page.goto(site.origin + '/user/node?nodeId=' + n.nodeId, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await sleep(600);
        const card = await readExamCard(page);
        if (!card) continue;
        const info = parseExamText(card.text || '', card.button);
        if (!info.startAt && card.pageText) {
          const alt = parseExamText(card.pageText, card.button);
          Object.assign(info, { startAt: alt.startAt, endAt: alt.endAt, startText: alt.endText, endText: alt.endEndText, score: alt.score, title: info.title || alt.title });
        }
        const item = {
          platform: site.key,
          courseId: c.courseId,
          courseTitle: c.title,
          nodeId: n.nodeId,
          title: info.title || n.text,
          startAt: info.startAt,
          endAt: info.endAt,
          startText: info.endText,
          endText: info.endEndText,
          score: info.score,
          status: info.status,
          statusText: info.button,
        };
        // 卡片没解析出时间时，至少把节点名留下，界面上还能看到「有考试」
        exams.push(item);
        log('考试《' + item.title + '》' + (item.startAt || '?') + ' → ' + (item.endAt || '?') + ' ' + (item.status || ''));
      }
    } catch (e) {
      log('《' + c.title + '》读取失败：' + (e && e.message || e).slice(0, 100));
    }
  }

  try { await saveState(profile, await ctx.storageState()); } catch (e) {}
  out({
    ok: true,
    platform: site.key,
    platformName: site.name,
    origin: site.origin,
    account: credUser,
    fetchedAt: new Date().toISOString(),
    courses: courses.length,
    hasExam: anyExam,
    exams,
  });
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log('抓取异常：' + (e && e.message || e));
  out({ ok: false, reason: 'error', message: String(e && e.message || e).slice(0, 200) });
  code = 1;
} finally {
  await closeAll();
}
process.exitCode = code;
setTimeout(() => process.exit(code), 3000).unref();
