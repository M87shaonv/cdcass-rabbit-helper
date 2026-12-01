// 学习记录抓取：把平台「学习记录」原样抓回来给界面看，不做任何估算。
//
// 全程纯 HTTP，不启动浏览器：
//   · 会话快照里那条 token cookie 直接带上，请求首页拿课程列表、逐门课调
//     /user/study_record.json 拉全量记录；
//   · cookie 失效时用账号密码走一次 HTTP 登录（验证码交给本地 OCR），登录成功
//     服务端会把那条 token 升级成登录态，存回快照，下次继续用；
//   · 账号正在刷课时不自己登录（会把正在跑的会话挤下线），而是让主进程先让引擎
//     把当前浏览器里的会话落盘，这里只负责读。
//
// 用法：
//   CDCAS_PROFILE=<runKey> node engine/records.mjs duxingkej
//   node engine/records.mjs duxingkej --account=243817330117 --limit=3
//
// 输出（stdout，主进程逐行解析）：
//   @@prog {"stage":"list","i":1,"total":1,"text":"读取课程列表"}
//   @@records {"ok":true,...}
//   @@records {"ok":false,"reason":"need-login",...}
import { resolveSite } from './sites.mjs';
import { fetchCourseRecordHttp, summarize } from './lib/study.mjs';
import { openSession, looksLoginPage } from './lib/net.mjs';
import { httpLogin } from './lib/login-http.mjs';
import { parseCourses } from './lib/htmlpage.mjs';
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
// 账号正在刷课：只读不登录，避免把正在跑的会话挤下线
const running = process.env.CDCAS_RUNNING === '1';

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

// —— 抓取主体 ——
async function collectCourses(courses, readRecord) {
  const items = [];
  let authFail = false;

  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    prog({ stage: 'course', i: i + 1, total: courses.length, text: c.title });
    let rec = null;
    let err = null;
    for (let attempt = 0; attempt < 2 && !rec; attempt++) {
      try {
        rec = await readRecord(c);
      } catch (e) {
        err = e;
        const msg = String((e && e.message) || e).slice(0, 120);
        log('读取《' + c.title + '》记录失败：' + msg);
        if (/登录|不是 JSON/.test(msg)) { authFail = true; break; }
        await sleep(900);
      }
    }
    if (!rec) {
      items.push({
        courseId: c.courseId, title: c.title, cardProgress: c.progress,
        ok: false, error: String((err && err.message) || '读取失败').slice(0, 160),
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
    await sleep(80);
  }

  return { items, authFail };
}

function buildPayload(courses, items) {
  // 汇总只按平台卡片进度：界面以平台为准，不做二次计算
  const fullCourses = items.filter((c) => c.ok && Number(c.cardProgress) >= 100).length;
  return {
    ok: true,
    platform: site.key,
    platformName: site.name,
    origin: site.origin,
    account: credUser || accountHint,
    fetchedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    source: 'http',
    summary: {
      courses: items.length,
      fullCourses,
      complete: items.length > 0 && fullCourses === items.length,
    },
    courses: items,
  };
}

async function fetchAll(client) {
  prog({ stage: 'list', i: 1, total: 1, text: '读取课程列表' });
  let home = await client.get('/user/index?kind=run');
  if (!home.status) return { reason: 'network' };
  if (looksLoginPage(home.text)) return { reason: 'need-login' };

  let courses = parseCourses(home.text);
  if (!courses.length) {
    await sleep(700);
    home = await client.get('/user/index?kind=run');
    courses = parseCourses(home.text);
  }
  if (!courses.length) return { reason: looksLoginPage(home.text) ? 'need-login' : 'no-courses' };
  if (limit > 0) courses = courses.slice(0, limit);
  log('课程 ' + courses.length + ' 门：' + courses.map((c) => c.title + ' ' + c.progress + '%').join(' | '));

  const { items, authFail } = await collectCourses(courses, (c) => fetchCourseRecordHttp(client, c.courseId));
  if (authFail) return { reason: 'need-login' };
  return { payload: buildPayload(courses, items) };
}

async function main() {
  await askCreds();

  const client = await openSession(profile, site.origin);
  if (!client.hasCookies) log('没有可用的登录态快照');
  else log('使用会话 cookie 直接请求平台');

  let r = await fetchAll(client);

  if (r.reason === 'need-login' || r.reason === 'no-session') {
    if (running) {
      // 正在刷课的账号：不自己登录（会挤掉正在跑的会话），让主进程去让引擎落盘
      out({ ok: false, reason: 'need-login', message: '登录态正在刷新，稍后自动重试' });
      return 5;
    }
    log('登录态已失效，用账号密码直接登录（不开浏览器）');
    prog({ stage: 'login', i: 1, total: 1, text: '登录态失效，正在重新登录' });
    const ocrOn = process.env.CDCAS_OCR !== '0';
    const ocr = ocrOn ? await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false })) : { ok: false, disabled: true };
    const lg = await httpLogin(client, { user: credUser, pass: credPass, ocr, log });
    if (!lg.ok) {
      out({
        ok: false,
        reason: lg.reason === 'credentials' ? 'credentials' : 'need-login',
        message: lg.message || '登录未通过',
      });
      return 5;
    }
    log('HTTP 登录成功，重新读取');
    await client.save();
    r = await fetchAll(client);
  }

  await client.save();
  if (r.payload) {
    log('抓取完成：' + r.payload.summary.fullCourses + '/' + r.payload.courses.length + ' 门课平台显示 100%');
    out(r.payload);
    return 0;
  }
  out({ ok: false, reason: r.reason || 'failed', message: '读取失败' });
  return r.reason === 'network' ? 4 : 5;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log('抓取异常：' + ((e && e.message) || e));
  out({ ok: false, reason: 'error', message: String((e && e.message) || e).slice(0, 200) });
  code = 1;
}
// 不要立刻 process.exit：stdout 是管道，立刻退出会把还没刷出去的 @@records 丢掉，
// 主进程就只能看到一个光秃秃的退出码。设 exitCode 让事件循环自己收尾，兜底再强杀。
process.exitCode = code;
setTimeout(() => process.exit(code), 3000).unref();
