// 学习记录抓取：把平台「学习记录」原样抓回来给界面看，不做任何估算。
//
// 为什么单独一个脚本：刷课引擎跑完就退了（浏览器也关掉），这时界面上只剩一个
// "全部完成"的字样，用户没法核对到底是真 100% 还是引擎判定的 100%。
// 这个脚本按需（或后台自动）启动一个隐身浏览器，用同一套 profile 复用登录态，
// 逐门课调 /user/study_record.json 拉全量记录，算出"已学节点/总节点/剩余时长"，
// 再交给主进程显示。
//
// 用法：
//   CDCAS_PROFILE=<runKey> node engine/records.mjs duxingkej
//   node engine/records.mjs duxingkej --account=243817330117 --limit=3
//
// 输出（stdout，主进程逐行解析）：
//   @@prog {"stage":"list","i":1,"total":1,"text":"读取课程列表"}
//   @@records {"ok":true,...}        抓取完成
//   @@records {"ok":false,"reason":"need-login",...}
import { resolveSite, profileDir } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { readCourses } from './lib/courses.mjs';
import { fetchCourseRecord, summarize } from './lib/study.mjs';
import { ensureOcr } from './lib/ocr.mjs';
import { sleep } from './lib/util.mjs';

const argv = process.argv.slice(2);
const platform = argv.find((a) => !a.startsWith('-')) || '';
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : '';
};
const limit = Number(opt('limit')) || 0;
const accountHint = opt('account');

const site = resolveSite(platform);
const profile = process.env.CDCAS_PROFILE || site.key;
const hiding = process.env.CDCAS_HIDDEN === '1';

const t0 = Date.now();
const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const prog = (obj) => console.log('@@prog ' + JSON.stringify(obj));
const out = (obj) => console.log('@@records ' + JSON.stringify(obj));
const round1 = (n) => Math.round(n * 10) / 10;

// —— 凭据：主进程通过 IPC 下发（不落盘、不进环境变量）——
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
let persistSession = async () => {};
async function closeAll() {
  try { if (ctx) await ctx.close(); } catch (e) {}
  ctx = null;
}

async function main() {
  await askCreds();
  const ocrOn = process.env.CDCAS_OCR !== '0';
  const ocr = ocrOn ? await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false })) : { ok: false, disabled: true };

  if (!hiding) log('打开浏览器…');
  try {
    ctx = await launchHeaded(profileDir(profile), { hidden: hiding });
  } catch (e) {
    const msg = String(e && e.message || e);
    out({ ok: false, reason: /already in use|正在使用|ProcessSingleton/i.test(msg) ? 'busy' : 'launch-failed', message: msg.slice(0, 200) });
    return 3;
  }
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);

  // 平台的登录态是 session cookie（关浏览器就没了），光靠 profile 里的 cookie 库接不上，
  // 必须像刷课引擎那样把 storage-state 快照恢复回来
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
      log('已恢复会话快照');
    } catch (e) { log('会话快照恢复失败：' + (e && e.message || e)); }
  }
  const persist = async () => {
    try { await saveState(profile, await ctx.storageState()); } catch (e) {}
  };
  persistSession = persist;

  prog({ stage: 'open', i: 1, total: 1, text: '打开平台首页' });
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    try {
      await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 });
      ok = true;
    } catch (e) {
      log('打开首页失败（' + String(e.message || e).split('\n')[0].slice(0, 80) + '），稍后重试');
      await sleep(2000 * (i + 1));
    }
  }
  if (!ok) { out({ ok: false, reason: 'network', message: '打不开平台首页' }); return 4; }

  // 会话失效就自动重登一次（有账号密码的前提下）；没有凭据只能让用户去客户端里登录
  let prob = await sessionProblem(page);
  if (prob.kind) {
    log('登录态失效（' + (prob.text || prob.kind) + '），尝试自动登录');
    prog({ stage: 'login', i: 1, total: 1, text: '登录态失效，正在自动登录' });
    if (!credUser || !credPass) { out({ ok: false, reason: 'need-login', message: '登录已失效，请先运行一次账号完成登录' }); return 5; }
    const r = await autoLogin(page, {
      origin: site.origin, user: credUser, pass: credPass, ocr,
      log, schoolId: credSchool, manualMs: 45000,
    }).catch((e) => ({ ok: false, reason: 'error', message: String(e && e.message || e) }));
    if (!r.ok) {
      out({ ok: false, reason: r.reason === 'credentials' ? 'credentials' : 'need-login', message: r.message || r.reason || '' });
      return 5;
    }
    try { process.send({ t: 'school', id: credSchool }); } catch (e) {}
    await persist();
    await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
  await dismissPopups(page).catch(() => {});

  // 课程列表：首页偶发渲染慢，重试几次
  prog({ stage: 'list', i: 1, total: 1, text: '读取课程列表' });
  let courses = [];
  for (let i = 0; i < 3 && !courses.length; i++) {
    courses = await readCourses(page).catch(() => []);
    if (!courses.length) {
      await page.waitForFunction(() => document.querySelector('a[href*="/user/course?courseId="]'), { timeout: 8000 }).catch(() => {});
      courses = await readCourses(page).catch(() => []);
      if (!courses.length) await sleep(1200);
    }
  }
  if (!courses.length) {
    const again = await sessionProblem(page);
    out({ ok: false, reason: again.kind ? 'need-login' : 'no-courses', message: again.text || '没读到课程列表' });
    return again.kind ? 5 : 6;
  }
  if (limit > 0) courses = courses.slice(0, limit);
  log('课程 ' + courses.length + ' 门：' + courses.map((c) => c.title + ' ' + c.progress + '%').join(' | '));

  const items = [];
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    prog({ stage: 'course', i: i + 1, total: courses.length, text: c.title });
    let rec = null;
    let err = null;
    for (let attempt = 0; attempt < 2 && !rec; attempt++) {
      try { rec = await fetchCourseRecord(page, c.courseId); }
      catch (e) {
        err = e;
        const msg = String(e && e.message || e).slice(0, 120);
        log('读取《' + c.title + '》记录失败：' + msg);
        // 会话中途失效：重登后重试一次
        if (attempt === 0 && /登录|不是 JSON/.test(msg)) {
          const p2 = await sessionProblem(page);
          if (p2.kind) {
            if (!credUser || !credPass) break;
            const r = await autoLogin(page, { origin: site.origin, user: credUser, pass: credPass, ocr, log, schoolId: credSchool, manualMs: 45000 })
              .catch(() => ({ ok: false }));
            if (!r.ok) break;
          }
          await sleep(600);
        } else {
          await sleep(1200);
        }
      }
    }
    if (!rec) {
      items.push({
        courseId: c.courseId, title: c.title, cardProgress: c.progress,
        ok: false, error: String(err && err.message || '读取失败').slice(0, 160),
        total: 0, done: 0, partial: 0, unlearned: 0, remaining: 0, totalSeconds: 0,
        percent: 0, donePercent: 0, nodes: [],
      });
      continue;
    }
    const nodes = rec.list
      .slice()
      .sort((a, b) => (Number(a.chapterId) - Number(b.chapterId)) || (a.sort - b.sort) || String(a.nodeId).localeCompare(String(b.nodeId)))
      .map((n) => ({
        nodeId: n.nodeId,
        name: n.name,
        state: n.state,
        stateText: n.stateText,
        videoSeconds: n.videoSeconds,
        studiedSeconds: Math.min(n.studiedSeconds, n.videoSeconds || n.studiedSeconds),
        remaining: n.remaining,
        progress: round1(n.progress * 100),
      }));
    const sum = summarize(rec.list);
    const learned = nodes.reduce((a, n) => a + (n.videoSeconds ? Math.min(n.studiedSeconds, n.videoSeconds) : 0), 0);
    // 平台的判定标准是"节点状态=已学"，所以完成度以节点为准（学时秒数会被平台
    // 少记几秒，按秒算出来常是 99.x%，看起来像没学完，反而误导人）。学时比例单独给。
    const donePercent = sum.total ? Math.round((sum.done / sum.total) * 1000) / 10 : 0;
    const timePercent = sum.totalSeconds ? Math.min(100, Math.round((learned / sum.totalSeconds) * 1000) / 10) : donePercent;
    items.push({
      courseId: c.courseId,
      title: c.title,
      cardProgress: c.progress,
      ok: true,
      total: sum.total,
      done: sum.done,
      partial: sum.partial,
      unlearned: sum.unlearned,
      remaining: sum.remaining,
      totalSeconds: sum.totalSeconds,
      learnedSeconds: learned,
      percent: donePercent,
      timePercent,
      donePercent,
      complete: sum.total > 0 && sum.done === sum.total,
      nodes,
    });
    await sleep(120);
  }

  const totalNodes = items.reduce((a, c) => a + c.total, 0);
  const doneNodes = items.reduce((a, c) => a + c.done, 0);
  const remaining = items.reduce((a, c) => a + c.remaining, 0);
  const totalSeconds = items.reduce((a, c) => a + (c.totalSeconds || 0), 0);
  const learnedSeconds = items.reduce((a, c) => a + (c.learnedSeconds || 0), 0);
  const completeCourses = items.filter((c) => c.ok && c.complete).length;
  const percent = totalNodes ? Math.round((doneNodes / totalNodes) * 1000) / 10 : 0;
  const timePercent = totalSeconds ? Math.min(100, Math.round((learnedSeconds / totalSeconds) * 1000) / 10) : percent;
  const payload = {
    ok: true,
    platform: site.key,
    platformName: site.name,
    origin: site.origin,
    account: credUser || accountHint,
    fetchedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    summary: {
      courses: items.length,
      completeCourses,
      nodes: totalNodes,
      doneNodes,
      remaining,
      totalSeconds,
      learnedSeconds,
      percent,
      timePercent,
    },
    courses: items,
  };
  log('抓取完成：' + completeCourses + '/' + items.length + ' 门课已学完，节点 ' + doneNodes + '/' + totalNodes +
    '，剩余 ' + Math.round(remaining / 60) + ' 分钟');
  await persistSession();
  out(payload);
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
process.exit(code);
