// 考试时间抓取：把每门课目录最下方的「考试」节点读出来，只取标题、起止时间、总分、状态。
//
// 全程纯 HTTP，不启动浏览器：会话 cookie 直接带上，首页拿课程 → 节点页拿目录 →
// 考试节点页拿信息卡。考试卡片是服务端渲染的，字段在首屏 HTML 里就有。
// cookie 失效时用账号密码走一次 HTTP 登录（验证码交本地 OCR），成功即写回快照。
// 账号正在刷课时不自己登录，只读引擎刚落盘的会话，避免互相挤下线。
//
// 严格只读：只 GET 节点页，不点「开始考试」、不进入答题、不提交答案。
//
// 输出：
//   @@prog {"stage":"course","i":1,"total":3,"text":"实验室安全教育"}
//   @@exams {"ok":true,"exams":[{courseId,courseTitle,title,startAt,endAt,score,status,nodeId}]}
import { resolveSite } from './sites.mjs';
import { openSession, looksLoginPage } from './lib/net.mjs';
import { httpLogin } from './lib/login-http.mjs';
import { parseCourses, parseCatalog, pickExamNodes, parseExamCard } from './lib/htmlpage.mjs';
import { fetchRecordPageHttp } from './lib/study.mjs';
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
const limit = Number(opt('limit')) || 0;
// 账号正在刷课：只读不登录，避免把正在跑的会话挤下线
const running = process.env.CDCAS_RUNNING === '1';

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

// 考试卡里的 examId：后面接 AI 做题要用（现在只登记）
function examIdOf(href) {
  const m = String(href || '').match(/[?&]examId=(\d+)/);
  return m ? m[1] : '';
}

// 课程页只有「继续学习」一个节点链接，它就是目录入口；万一没有就从记录接口取第一个节点
async function catalogEntry(client, courseId) {
  const r = await client.get('/user/course?courseId=' + courseId, {
    referer: site.origin + '/user/index?kind=run',
  });
  if (!r.status) throw new Error('网络不可用');
  if (looksLoginPage(r.text)) throw new Error('登录已失效');
  const m = r.text.match(/href=["'][^"']*\/user\/node\?[^"']*\bnodeId=(\d+)[^"']*["']/i);
  if (m) return m[1];
  const rec = await fetchRecordPageHttp(client, courseId, { page: 1 }).catch(() => null);
  const first = rec && rec.list && rec.list[0];
  return first ? first.nodeId : '';
}

async function collectExams(client, courses) {
  const exams = [];
  let anyExam = false;
  let authFail = false;

  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    prog({ stage: 'course', i: i + 1, total: courses.length, text: c.title });
    try {
      const entry = await catalogEntry(client, c.courseId);
      if (!entry) { log('《' + c.title + '》没有目录入口'); continue; }
      const node = await client.get('/user/node?nodeId=' + entry, {
        referer: site.origin + '/user/course?courseId=' + c.courseId,
      });
      if (!node.status) throw new Error('网络不可用');
      if (looksLoginPage(node.text)) throw new Error('登录已失效');
      const nodes = pickExamNodes(parseCatalog(node.text));
      if (!nodes.length) { log('《' + c.title + '》没有考试节点'); continue; }
      anyExam = true;

      for (const n of nodes) {
        const r = await client.get('/user/node?nodeId=' + n.nodeId, {
          referer: site.origin + '/user/node?nodeId=' + entry,
        });
        const card = r.status ? parseExamCard(r.text) : null;
        // 目录里「考试」分组可能挂着章节节点：不是考试页（没有考试入口）就跳过，别在面板里充数
        if (!card && !/\/user\/exam\?/.test(String(r.text || ''))) {
          log('《' + c.title + '》' + n.text + ' 不是考试节点，跳过');
          continue;
        }
        exams.push({
          platform: site.key,
          courseId: c.courseId,
          courseTitle: c.title,
          nodeId: n.nodeId,
          examId: examIdOf(card && card.href),
          title: (card && card.title) || n.text,
          startAt: (card && card.startAt) || '',
          endAt: (card && card.endAt) || '',
          startText: (card && card.startText) || '',
          endText: (card && card.endText) || '',
          score: (card && card.score) || '',
          grade: (card && card.grade) || '',
          status: (card && card.status) || 'unknown',
          statusText: (card && card.statusText) || '',
        });
        await sleep(120);
      }
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 80);
      log('《' + c.title + '》读取失败：' + msg);
      if (/登录/.test(msg)) { authFail = true; break; }
    }
  }
  return { exams, anyExam, authFail };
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
  log('课程 ' + courses.length + ' 门');

  const { exams, anyExam, authFail } = await collectExams(client, courses);
  if (authFail) return { reason: 'need-login' };
  return {
    payload: {
      ok: true,
      platform: site.key,
      platformName: site.name,
      origin: site.origin,
      account: credUser,
      fetchedAt: new Date().toISOString(),
      source: 'http',
      courses: courses.length,
      hasExam: anyExam,
      exams,
    },
  };
}

async function main() {
  await askCreds();

  const client = await openSession(profile, site.origin);
  if (!client.hasCookies) log('没有可用的登录态快照');
  else log('使用会话 cookie 直接请求平台');

  let r = await fetchAll(client);

  if (r.reason === 'need-login' || r.reason === 'no-session') {
    if (running) {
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
  if (r.payload) { out(r.payload); return 0; }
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
process.exitCode = code;
setTimeout(() => process.exit(code), 3000).unref();
