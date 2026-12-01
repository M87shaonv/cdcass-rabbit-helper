// 实况考试探查：真开浏览器（窗口居中放在屏幕上，不隐藏、不关），一路点进考试页，
// 把每一步的请求、响应、DOM、截图实时落盘。
//
// 为什么要浏览器：考试答题页是 JS 渲染 + 有防作弊脚本，纯 HTTP 只能拿到空壳。
// 为什么要看得见：考试次数只有一次，出了岔子用户能立刻接手。
//
// 用法（桌面端用 --exam-probe 拉起来，凭据走 IPC）：
//   node engine/exam-live.mjs duxingkej --course=STM32 --enter
//   node engine/exam-live.mjs duxingkej --node=1421176            // 只看考试信息卡
//   node engine/exam-live.mjs duxingkej --url=/user/exam?nodeId=1&examId=2
// 参数：
//   --course=关键字   课程标题包含该词（默认取第一门有考试的课）
//   --node=nodeId     直接指定考试节点
//   --enter           点「开始考试」进入答题页（会消耗一次考试机会，谨慎）
//   --hold=秒         结束时窗口保持打开多久（默认 90；0 表示跑完就关）
//   --no-login        登录态失效时不自动登录，直接退出
//
// 输出：
//   @@examlive {"ok":true,...}
// 产物：
//   <dataHome>/logs/exam-live/<时间戳>-*.json|html|png|jsonl
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveSite, profileDir, logsDir } from './sites.mjs';
import { chromeLaunch } from './sites.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { readCourses } from './lib/courses.mjs';
import { ensureOcr } from './lib/ocr.mjs';
import { sleep } from './lib/util.mjs';

const argv = process.argv.slice(2);
const platform = argv.find((a) => !a.startsWith('-')) || '';
const arg = (name, def = '') => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : def;
};
const flag = (name) => argv.includes('--' + name);

const site = resolveSite(platform);
const profile = process.env.CDCAS_PROFILE || site.key;
const wantCourse = arg('course', '');
const wantNode = arg('node', '');
const wantUrl = arg('url', '');
const enter = flag('enter');
const hold = Number(arg('hold', '90')) || 0;
const t0 = Date.now();

const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const out = (obj) => console.log('@@examlive ' + JSON.stringify(obj));

// —— 全程留档 ——
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = path.join(logsDir(), 'exam-live');
fs.mkdirSync(dir, { recursive: true });
const jsonl = path.join(dir, stamp + '-live.jsonl');
const fd = fs.openSync(jsonl, 'a');
let seq = 0;
const brief = (d) => {
  const s = d.text || d.title || d.url || d.message || '';
  return String(s).replace(/\s+/g, ' ').slice(0, 90);
};
const rec = {
  file: jsonl,
  ev(kind, data = {}) {
    try { fs.writeSync(fd, JSON.stringify(Object.assign({ t: new Date().toISOString(), at: Date.now() - t0, kind }, data)) + '\n'); } catch (e) {}
    if (kind !== 'req') log(kind + (brief(data) ? ' ' + brief(data) : ''));
  },
  save(name, content) {
    seq += 1;
    const f = path.join(dir, stamp + '-' + String(seq).padStart(2, '0') + '-' + name);
    fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 1));
    log('已保存 ' + path.basename(f));
    return f;
  },
  close() { try { fs.closeSync(fd); } catch (e) {} },
};

// 上一次可能把窗口钉在 -32000（隐身模式），直接用这套 profile 会在屏幕外启动。
// 启动前先把记录的位置改回屏幕内，再由 CDP 精确居中，避免"窗口先闪在屏幕外"。
function resetPlacement(userDataDir) {
  try {
    const file = path.join(userDataDir, 'Default', 'Preferences');
    if (!fs.existsSync(file)) return;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const b = json && json.browser;
    if (!b || !b.window_placement) return;
    const wp = b.window_placement;
    const w = 1360;
    const h = 860;
    const left = Math.max(0, Math.round(((Number(wp.work_area_right) || 1920) - w) / 2));
    const top = Math.max(0, Math.round(((Number(wp.work_area_bottom) || 1080) - h) / 2));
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

// 窗口摆到屏幕正中，可见、可点、可人工接手
async function centerWindow(page) {
  const cdp = await page.context().newCDPSession(page);
  const size = await page.evaluate(() => ({
    w: window.screen.availWidth || 1920,
    h: window.screen.availHeight || 1080,
    sw: window.screen.width || 1920,
    sh: window.screen.height || 1080,
  }));
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  const width = Math.max(1120, Math.min(1440, Math.round(size.w * 0.76)));
  const height = Math.max(720, Math.min(940, Math.round(size.h * 0.86)));
  const left = Math.max(0, Math.round((size.w - width) / 2));
  const top = Math.max(0, Math.round((size.h - height) / 2));
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left, top, width, height } }).catch(() => {});
  return { screen: size, width, height, left, top };
}

// 页面结构：题目容器、选项、输入框、倒计时
async function domSnapshot(page) {
  const frames = [];
  for (const f of page.frames()) {
    const s = await f.evaluate(() => {
      const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const all = Array.from(document.querySelectorAll('input,textarea,select'));
      const items = all.slice(0, 200).map((el) => {
        const chain = [];
        let p = el.parentElement;
        for (let i = 0; i < 4 && p; i++) { chain.push((p.tagName || '').toLowerCase() + (p.className ? '.' + String(p.className).split(/\s+/).slice(0, 2).join('.') : '')); p = p.parentElement; }
        return {
          tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '', id: el.id || '',
          value: el.value && String(el.value).slice(0, 40), checked: !!el.checked,
          label: clean((el.closest('label') || {}).innerText || '').slice(0, 60),
          chain,
        };
      });
      const radios = {};
      for (const el of all) {
        if (el.type !== 'radio' && el.type !== 'checkbox') continue;
        const k = el.name || el.id || '?';
        radios[k] = (radios[k] || 0) + 1;
      }
      // 可能是题目容器的元素：类名带题/quest/exam/paper/topic
      const boxes = [];
      const seen = new Set();
      for (const el of document.querySelectorAll('[class]')) {
        const c = String(el.className || '');
        if (!/question|quest|topic|paper|exam|timu|subject|item/i.test(c)) continue;
        if (seen.has(el)) continue;
        seen.add(el);
        boxes.push({ cls: c.slice(0, 80), tag: el.tagName.toLowerCase(), n: el.children.length, text: clean(el.innerText).slice(0, 80) });
        if (boxes.length >= 25) break;
      }
      const timerEl = document.querySelector('[class*="time"],[class*="countdown"],[id*="time"]');
      return {
        url: location.href,
        title: document.title,
        ready: document.readyState,
        inputs: items,
        groups: radios,
        boxes,
        timer: clean(timerEl && timerEl.innerText).slice(0, 40),
        scrollH: document.documentElement.scrollHeight,
        viewH: window.innerHeight,
        textLen: clean(document.body && document.body.innerText).length,
        text: clean(document.body && document.body.innerText).slice(0, 6000),
        htmlLen: (document.body && document.body.innerHTML || '').length,
      };
    }).catch(() => null);
    if (s) frames.push(Object.assign({ frame: f === page.mainFrame() ? 'main' : f.url().slice(0, 80) }, s));
  }
  return frames;
}

async function shot(page, name) {
  try {
    const f = path.join(dir, stamp + '-' + String(++seq).padStart(2, '0') + '-' + name + '.png');
    await page.screenshot({ path: f, fullPage: false });
    log('截图 ' + path.basename(f));
    return f;
  } catch (e) { return ''; }
}

// 网络：只留文档 / XHR / fetch，响应体存文件备查
function watch(page) {
  const bodies = [];
  page.on('request', (r) => {
    const type = r.resourceType();
    if (!['document', 'xhr', 'fetch'].includes(type)) return;
    rec.ev('req', { m: r.method(), type, url: r.url().slice(0, 300), post: r.postData() ? r.postData().slice(0, 600) : '' });
  });
  page.on('response', async (res) => {
    try {
      const type = res.request().resourceType();
      if (!['document', 'xhr', 'fetch'].includes(type)) return;
      const ct = String(res.headers()['content-type'] || '');
      if (!/json|html|text/i.test(ct)) return;
      const body = await res.text().catch(() => '');
      rec.ev('res', { status: res.status(), type, ct: ct.split(';')[0], len: body.length, url: res.url().slice(0, 300) });
      if (bodies.length < 60 && body.length < 400000) bodies.push({ url: res.url(), status: res.status(), ct: ct.split(';')[0], body });
    } catch (e) {}
  });
  page.on('dialog', async (d) => {
    rec.ev('dialog', { text: d.message().slice(0, 200), type: d.type() });
    await d.accept().catch(() => {});
  });
  return bodies;
}

async function main() {
  const ocrOn = process.env.CDCAS_OCR !== '0';
  const ocr = ocrOn ? await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false })) : { ok: false, disabled: true };

  resetPlacement(profileDir(profile));
  const ctx = await chromium.launchPersistentContext(profileDir(profile), chromeLaunch({ hidden: false, viewport: null }));  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);
  const bodies = watch(page);
  ctx.on('close', () => log('浏览器被关闭'));

  const win = await centerWindow(page);
  rec.ev('window', { text: '窗口居中 ' + win.width + 'x' + win.height + ' @ ' + win.left + ',' + win.top, win });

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
      rec.ev('session', { text: '已恢复会话快照' });
    } catch (e) { rec.ev('session', { text: '会话恢复失败 ' + (e && e.message) }); }
  }

  const go = async (url, note) => {
    rec.ev('nav', { url: url.replace(site.origin, ''), text: note || '' });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => rec.ev('navfail', { url, text: String(e.message).slice(0, 100) }));
    await sleep(800);
    await dismissPopups(page).catch(() => {});
  };

  await go(site.origin + '/user/index?kind=run', '首页');
  const prob = await sessionProblem(page);
  if (prob.kind) {
    rec.ev('login', { text: '登录态失效 ' + (prob.text || prob.kind) });
    if (flag('no-login')) { out({ ok: false, reason: 'need-login' }); return 5; }
    const r = await autoLogin(page, {
      origin: site.origin, user: process.env.CDCAS_USER || '', pass: process.env.CDCAS_PASS || '',
      ocr, log: (m) => rec.ev('login', { text: m }), schoolId: process.env.CDCAS_SCHOOL || '', manualMs: 60000,
    }).catch((e) => ({ ok: false, message: String(e && e.message || e) }));
    if (!r.ok) { out({ ok: false, reason: 'need-login', message: r.message || '' }); return 5; }
    try { await saveState(profile, await ctx.storageState()); } catch (e) {}
    await centerWindow(page).catch(() => {});
    await go(site.origin + '/user/index?kind=run', '重新进首页');
  }

  const courses = await readCourses(page).catch(() => []);
  rec.ev('courses', { text: '课程 ' + courses.length + ' 门：' + courses.map((c) => c.title).join(' / '), courses });
  rec.save('courses.json', courses);
  if (!courses.length) { out({ ok: false, reason: 'no-courses' }); return 2; }

  // —— 直接开指定 URL ——
  if (wantUrl) {
    await go(site.origin + wantUrl, '指定地址');
    const wantClick = arg('click', '');
    const wantSel = arg('clickSel', '');
    if (wantSel) {
      const okClick = await page.click(wantSel, { timeout: 8000 }).then(() => true).catch(() => false);
      rec.ev('click', { text: '点击 ' + wantSel + (okClick ? ' 成功' : ' 失败') });
      await sleep(1800);
    }
    if (wantClick) {
      const done = await page.evaluate((t) => {
        const all = Array.from(document.querySelectorAll('a,button,li,span,div'));
        const el = all.find((x) => (x.innerText || '').trim() === t && x.offsetParent !== null);
        if (!el) return false;
        el.click();
        return true;
      }, wantClick).catch(() => false);
      rec.ev('click', { text: '点击「' + wantClick + '」' + (done ? '成功' : '未找到') });
      await sleep(2500);
    }
    const frames = await domSnapshot(page);
    rec.save('dom.json', frames);
    rec.save('page.html', await page.content().catch(() => ''));
    await shot(page, 'url-page');
    out({ ok: true, phase: 'url', url: wantUrl, frames, artifacts: { dir, jsonl } });
    return 0;
  }

  // —— 选课 ——
  let course = null;
  if (wantCourse) {
    course = courses.find((c) => c.title.includes(wantCourse))
      || courses.find((c) => String(c.courseId) === wantCourse);
    if (!course) {
      out({ ok: false, reason: 'no-course', message: '没有标题包含「' + wantCourse + '」的课程', courses: courses.map((c) => c.title) });
      return 2;
    }
  } else {
    // 没有指定就从第一门课开始找考试节点
    course = courses[0];
  }
  rec.ev('course', { text: '课程《' + course.title + '》' + course.courseId });

  // —— 进节点页拿目录 ——
  await go(site.origin + '/user/course?courseId=' + course.courseId, '课程页');
  let nodeId = wantNode;
  if (!nodeId) {
    const entry = await page.evaluate(() => {
      const a = document.querySelector('a[href*="/user/node"][href*="nodeId="]');
      return a ? (a.getAttribute('href') || '') : '';
    }).catch(() => '');
    nodeId = (entry.match(/nodeId=(\d+)/) || [])[1] || '';
    if (!nodeId) {
      const btn = await page.$('a.btn1[href*="/user/node"]') || await page.$('a[href*="/user/node"][class*="btn"]');
      if (btn) { await btn.click().catch(() => {}); await sleep(1500); }
    }
  }
  if (!nodeId) {
    const entry2 = await page.evaluate(() => {
      const a = document.querySelector('a[href*="/user/node"][href*="nodeId="]');
      return a ? (a.getAttribute('href') || '') : '';
    }).catch(() => '');
    nodeId = (entry2.match(/nodeId=(\d+)/) || [])[1] || '';
  }
  if (!nodeId) { out({ ok: false, reason: 'no-node', message: '课程里没有目录节点' }); return 3; }
  await go(site.origin + '/user/node?nodeId=' + nodeId, '目录节点页');
  await page.waitForSelector('.detmain-navlist', { timeout: 10000 }).catch(() => {});

  const catalog = await page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const groups = [];
    for (const g of document.querySelectorAll('.detmain-navlist .group, .detmain-navlist [class*="group"]')) {
      const name = clean((g.querySelector('.name') || {}).innerText || '').slice(0, 20);
      const links = Array.from(g.querySelectorAll('a[href*="/user/node"]')).map((a) => ({
        text: clean(a.innerText).slice(0, 60),
        href: a.getAttribute('href') || '',
        nodeId: (((a.getAttribute('href') || '').match(/nodeId=(\d+)/)) || [])[1] || '',
      })).filter((x) => x.text && x.nodeId);
      if (links.length) groups.push({ name, links });
    }
    return groups;
  }).catch(() => []);
  rec.save('catalog.json', catalog);
  const examGroups = catalog.filter((g) => /考试|测验|考核|测评/.test(g.name));
  const examNodes = examGroups.flatMap((g) => g.links.map((l) => Object.assign({ group: g.name }, l)));
  rec.ev('catalog', { text: '目录 ' + catalog.length + ' 组，考试节点 ' + examNodes.length + ' 个：' + examNodes.map((n) => n.text).join(' / ') });
  if (!examNodes.length) { out({ ok: false, reason: 'no-exam', message: '这门课目录里没有考试分组' }); return 3; }

  // —— 打开考试节点页（信息卡）——
  const target = examNodes[0];
  await go(site.origin + '/user/node?nodeId=' + target.nodeId, '考试节点页');
  await sleep(1200);
  const card = await page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const links = Array.from(document.querySelectorAll('a[href*="/user/exam"], a[href*="/user/node/exam"]')).map((a) => ({
      text: clean(a.innerText).slice(0, 40),
      href: a.getAttribute('href') || '',
      cls: String(a.className || '').slice(0, 40),
    }));
    const box = document.querySelector('.detmain-stard, [class*="stard"], [class*="exam"]');
    return {
      title: clean(document.title),
      links,
      cardText: box ? clean(box.innerText).slice(0, 400) : '',
      bodyText: clean(document.body.innerText).slice(0, 3000),
      ready: document.readyState,
    };
  }).catch(() => null);
  rec.save('exam-card.json', card);
  rec.save('exam-node.html', await page.content().catch(() => ''));
  await shot(page, 'exam-card');

  // —— 进入答题页 ——
  if (!enter) {
    out({ ok: true, phase: 'node-only', course: course.title, node: target.text, links: card && card.links, artifacts: { dir, jsonl } });
    await holdOpen(page);
    return 0;
  }

  // 入口优先用状态按钮（/user/exam?...），其次「考试测验」
  const links = (card && card.links) || [];
  const startLink = links.find((l) => /\/user\/exam\?/.test(l.href))
    || links.find((l) => /\/user\/node\/exam\?/.test(l.href))
    || null;
  if (!startLink) { out({ ok: false, reason: 'no-entry', message: '没找到考试入口', links }); await holdOpen(page); return 3; }
  rec.ev('entry', { text: '考试入口 ' + startLink.text + ' ' + startLink.href });

  const before = page.url();
  const clicked = await page.evaluate((href) => {
    const a = Array.from(document.querySelectorAll('a')).find((x) => (x.getAttribute('href') || '') === href);
    if (!a) return false;
    a.click();
    return true;
  }, startLink.href).catch(() => false);
  rec.ev('click', { text: '点击考试入口 ' + (clicked ? '成功' : '未找到链接') });
  if (!clicked) {
    await page.goto(site.origin + startLink.href, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }
  // 等页面稳定：可能在原页弹层，也可能整页跳转
  await sleep(2500);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(2500);
  await dismissPopups(page).catch(() => {});
  rec.ev('exam-page', { text: '当前地址 ' + page.url().replace(site.origin, '') + (page.url() === before ? '（未跳转，可能是弹层）' : '') });

  const frames = await domSnapshot(page);
  rec.save('exam-dom.json', frames);
  rec.save('exam-page.html', await page.content().catch(() => ''));
  await shot(page, 'exam-page');
  if (bodies.length) rec.save('exam-net.json', bodies);

  out({
    ok: true,
    phase: 'entered',
    course: course.title,
    node: target.text,
    url: page.url().replace(site.origin, ''),
    frames,
    net: bodies.map((b) => ({ url: String(b.url).slice(0, 200), status: b.status, len: b.body.length })),
    artifacts: { dir, jsonl },
  });
  await holdOpen(page);
  return 0;
}

// 跑完不关窗口：考试中途关掉会直接判失败，留给人接手
async function holdOpen(page) {
  if (hold <= 0) return;
  log('窗口保持打开 ' + hold + ' 秒，期间可人工接手');
  await sleep(hold * 1000);
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log('探查异常：' + (e && e.stack || e));
  out({ ok: false, reason: 'error', message: String((e && e.message) || e).slice(0, 300), dir, jsonl });
  code = 1;
} finally {
  rec.close();
}
process.exitCode = code;
setTimeout(() => process.exit(code), 4000).unref();
