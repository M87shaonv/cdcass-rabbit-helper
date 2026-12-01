// 考试实况会话：打开考试页 → 点「开始答题」→ 确认 → 停在答题页不再关闭窗口。
//
// 进入考试后中途退出未提交会没有成绩，所以这个脚本的规矩是：
//   - 窗口居中放在屏幕上，可见、可人工接手；
//   - 绝不主动 close 浏览器，脚本常驻，只有用户关窗口或 Ctrl+C 才结束；
//   - 全程把 DOM、请求、响应、截图写进 logs/exam-live/，供后续分析题目结构。
//
// 用法（桌面端用 --exam-probe 拉起来，凭据走 IPC）：
//   node engine/exam-session.mjs cdcas.qintaiyfkj.com --node=17 --exam=1
//   node engine/exam-session.mjs cdcas.qintaiyfkj.com --node=17 --exam=1 --arm=answer
// 参数：
//   --node=nodeId --exam=examId   考试节点与试卷
//   --url=...                     直接指定地址（默认按 node/exam 拼）
//   --arm=answer|start|dry        动作：start=只点开始并抓题；dry=只看说明页
//   --tick=秒                     心跳间隔（默认 15）
//
// 输出：@@examsession {...}
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveSite, profileDir, logsDir, chromeLaunch } from './sites.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { autoLogin, sessionProblem, dismissPopups } from './lib/auth-flow.mjs';
import { ensureOcr } from './lib/ocr.mjs';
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
const arm = arg('arm', 'start');
const tick = Math.max(5, Number(arg('tick', '15')) || 15);
const answerOn = arg('answer', '0') === '1' || argv.includes('--answer');
const submitOn = arg('submit', '0') === '1' || argv.includes('--submit');
const answerFile = arg('answers', path.join(logsDir(), 'exam-answers.json'));

const t0 = Date.now();
const log = (m) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + m);
const out = (obj) => console.log('@@examsession ' + JSON.stringify(obj));

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const dir = path.join(logsDir(), 'exam-live');
fs.mkdirSync(dir, { recursive: true });
const jsonl = path.join(dir, stamp + '-session.jsonl');
const fd = fs.openSync(jsonl, 'a');
let seq = 0;
const rec = {
  file: jsonl,
  dir,
  ev(kind, data = {}) {
    try { fs.writeSync(fd, JSON.stringify(Object.assign({ t: new Date().toISOString(), at: Date.now() - t0, kind }, data)) + '\n'); } catch (e) {}
  },
  say(msg, kind = 'step') {
    rec.ev(kind, { text: msg });
    log(msg);
  },
  save(name, content) {
    seq += 1;
    const f = path.join(dir, stamp + '-' + String(seq).padStart(2, '0') + '-' + name);
    fs.writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content, null, 1));
    log('已保存 ' + path.basename(f));
    return f;
  },
};

function resetPlacement(userDataDir) {
  try {
    const file = path.join(userDataDir, 'Default', 'Preferences');
    if (!fs.existsSync(file)) return;
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const b = json && (json.browser || (json.browser = {}));
    // 没有记录也要写一条：Chrome 异常退出后可能把窗口位置留在 -32000，下次启动直接跑到屏幕外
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

async function centerWindow(page) {
  const cdp = await page.context().newCDPSession(page);
  const size = await page.evaluate(() => ({
    w: window.screen.availWidth || 1920,
    h: window.screen.availHeight || 1080,
  }));
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  const width = Math.max(1120, Math.min(1400, Math.round(size.w * 0.74)));
  const height = Math.max(720, Math.min(920, Math.round(size.h * 0.84)));
  const left = Math.max(0, Math.round((size.w - width) / 2));
  const top = Math.max(0, Math.round((size.h - height) / 2));
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left, top, width, height } }).catch(() => {});
  return { width, height, left, top };
}

// 题目结构：题干、题型、选项、已选项。先按"通用"抓，真实平台字段随后补。
async function dumpExam(page) {
  const frames = [];
  for (const f of page.frames()) {
    const s = await f.evaluate(() => {
      const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const qs = [];
      const seen = new Set();
      // 候选题容器：类名/ID 里带题、题目、paper、exam、question
      const cand = Array.from(document.querySelectorAll(
        '.exam-item,.question-item,.paper-item,[class*="question"],[class*="timu"],[class*="subject"],[class*="exam-list"] > li,[class*="exam-list"] > div'
      ));
      for (const el of cand) {
        if (seen.has(el)) continue;
        seen.add(el);
        const text = clean(el.innerText);
        if (!text || text.length < 6) continue;
        const opts = Array.from(el.querySelectorAll('input[type=radio],input[type=checkbox]')).map((i) => ({
          name: i.name || '', value: i.value || '', id: i.id || '',
          label: clean((i.closest('label') || {}).innerText || ''),
          checked: !!i.checked,
        }));
        qs.push({ cls: String(el.className || '').slice(0, 60), text: text.slice(0, 500), opts });
        if (qs.length >= 60) break;
      }
      const radios = Array.from(document.querySelectorAll('input[type=radio],input[type=checkbox]'));
      const groups = {};
      for (const el of radios) {
        const k = el.name || el.id || '?';
        groups[k] = (groups[k] || 0) + 1;
      }
      const timerEl = document.querySelector('.count_down,[class*="count"],#timer');
      const stateEl = document.querySelector('#stateName,[class*="state"]');
      return {
        url: location.href,
        title: document.title,
        questions: qs,
        groups,
        radios: radios.length,
        timer: clean(timerEl && timerEl.innerText).slice(0, 40),
        state: clean(stateEl && stateEl.innerText).slice(0, 20),
        text: clean(document.body && document.body.innerText).slice(0, 4000),
        scrollH: document.documentElement.scrollHeight,
        viewH: window.innerHeight,
      };
    }).catch(() => null);
    if (s) frames.push(Object.assign({ frame: f === page.mainFrame() ? 'main' : String(f.url()).slice(0, 80) }, s));
  }
  return frames;
}

// 页面里可能挂着整份试卷的对象：先找出来，能一次拿全就不用翻页
async function dumpGlobals(page) {
  return page.evaluate(() => {
    const out = [];
    for (const k of Object.keys(window)) {
      if (!/exam|paper|question|test|topic|quiz|subject|data/i.test(k)) continue;
      let v;
      try { v = window[k]; } catch (e) { continue; }
      if (!v || typeof v === 'function') continue;
      let s = '';
      try { s = JSON.stringify(v); } catch (e) { continue; }
      if (!s || s.length < 60) continue;
      out.push({ k, len: s.length, sample: s.slice(0, 1200) });
      if (out.length >= 25) break;
    }
    return out;
  }).catch(() => []);
}

// 拟人输入：分段插入、每段之间停顿，接近人打字而不是一次性塞进去
async function humanType(page, sel, text) {
  const parts = String(text).split(/(?<=[。；！？\n])/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 3) {
    const chunk = parts.slice(i, i + 3).join('');
    await page.type(sel, chunk, { delay: Math.round(rand(6, 16)) }).catch(async () => {
      await page.fill(sel, await page.inputValue(sel) + chunk).catch(() => {});
    });
    await sleep(Math.round(rand(60, 180)));
  }
}

// 逐题填答：点题号 → 填答案（文本或选项）→ 保存（最后一题按需交卷）
async function answerPaper(page, answers, doSubmit) {
  const list = await page.$$eval('a.topic-head', (els) => els.map((e, i) => ({
    id: e.getAttribute('data-id') || '',
    idx: (e.id.match(/topic-head-(\d+)/) || [])[1] || String(i),
  }))).catch(() => []);
  rec.say('题号区 ' + list.length + ' 题');
  if (!list.length) return { ok: false, reason: 'no-topics' };

  // 每题做多快：选择题按 4-9 秒一题，简答按字数自然耗时
  const pace = (n) => Math.round(rand(4500, 11000));

  const done = [];
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    const raw = answers[it.id];
    if (!raw) { rec.say('第 ' + (i + 1) + ' 题没有答案，跳过'); continue; }
    const box = '#topic-tab-' + it.idx;
    await page.click('#topic-head-' + it.idx).catch(() => {});
    await sleep(Math.round(rand(400, 900)));

    const ta = await page.$(box + ' textarea[name=answer]');
    let filled = 0;
    if (ta) {
      await page.click(box + ' textarea[name=answer]').catch(() => {});
      await sleep(Math.round(rand(150, 350)));
      const cur = await page.inputValue(box + ' textarea[name=answer]').catch(() => '');
      if (cur.trim().length) {
        rec.say('第 ' + (i + 1) + ' 题已有 ' + cur.length + ' 字，清空后重写');
        await page.fill(box + ' textarea[name=answer]', '').catch(() => {});
        await sleep(Math.round(rand(250, 500)));
      }
      await humanType(page, box + ' textarea[name=answer]', String(raw));
      filled = (await page.inputValue(box + ' textarea[name=answer]').catch(() => '')).length;
      rec.say('第 ' + (i + 1) + ' 题已输入 ' + filled + ' 字');
    } else {
      // 选择题 / 判断题：按答案里的字母逐个点选项
      const keys = String(raw).toUpperCase().replace(/[^A-H]/g, '').split('');
      const picked = [];
      for (const k of keys) {
        const sel = box + ' label:has(input[value="' + k + '"])';
        const ok = await page.click(sel, { timeout: 4000 }).then(() => true).catch(() => false);
        if (!ok) {
          const ok2 = await page.evaluate((args) => {
            const inp = document.querySelector(args.box + ' input[value="' + args.k + '"]');
            if (!inp) return false;
            inp.click();
            return true;
          }, { box, k }).catch(() => false);
          if (!ok2) { rec.say('第 ' + (i + 1) + ' 题选项 ' + k + ' 点不到'); continue; }
        }
        picked.push(k);
        await sleep(Math.round(rand(220, 620)));
      }
      filled = picked.length;
      rec.say('第 ' + (i + 1) + ' 题选择 ' + picked.join('') + '（' + keys.length + ' 项）');
    }

    if (!filled) { rec.say('第 ' + (i + 1) + ' 题没有写入成功，跳过保存'); continue; }
    done.push({ idx: it.id, chars: filled });
    // 看题、核对的时间：选择题也要有几秒，别 40 题 80 秒刷完
    await sleep(pace(i));

    const last = i === list.length - 1;
    if (last) {
      if (!doSubmit) { rec.say('最后一题，按配置不交卷'); break; }
      // 交卷前留一点时间，像人检查一遍
      rec.say('答完，留一会儿检查再交卷');
      await sleep(Math.round(rand(30000, 60000)));
      rec.say('点「提交试卷」');
      // 交卷按钮在最后一题才显示，但 DOM 里一直都在：用 DOM click，避免等可见性超时
      const clicked = await page.evaluate((idx) => {
        const b = document.querySelector('#topic-tab-' + idx + ' .complete');
        if (!b) return false;
        b.click();
        return true;
      }, it.idx).catch(() => false);
      if (!clicked) { rec.say('没找到提交按钮'); break; }
      await sleep(Math.round(rand(1200, 2000)));
      const confirm = await page.$('.layui-layer-btn0');
      if (confirm) {
        rec.say('确认交卷');
        await confirm.click().catch(() => {});
      } else {
        rec.say('未见确认弹层，可能已直接提交');
      }
      await sleep(3500);
      rec.save('after-submit.html', await page.content().catch(() => ''));
      try { await page.screenshot({ path: path.join(dir, stamp + '-' + String(++seq).padStart(2, '0') + '-submitted.png') }); } catch (e) {}
      rec.say('交卷后地址 ' + page.url().replace(site.origin, ''));
    } else {
      const next = await page.$('#topic-tab-' + it.idx + ' .next_exam');
      if (next) { await next.click().catch(() => {}); await sleep(Math.round(rand(1800, 2600))); }
      else { rec.say('第 ' + (i + 1) + ' 题没有「继续下一题」按钮'); }
      await dismissPopups(page).catch(() => {});
    }
  }
  return { ok: true, done };
}

async function main() {
  const ocr = process.env.CDCAS_OCR === '0' ? { ok: false } : await ensureOcr({ waitMs: 15000 }).catch(() => ({ ok: false }));
  resetPlacement(profileDir(profile));
  const ctx = await chromium.launchPersistentContext(profileDir(profile), chromeLaunch({ hidden: false, viewport: null }));
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(30000);

  const bodies = [];
  page.on('request', (r) => {
    const type = r.resourceType();
    if (!['document', 'xhr', 'fetch'].includes(type)) return;
    rec.ev('req', { m: r.method(), type, url: r.url().slice(0, 260) });
  });
  page.on('response', async (res) => {
    try {
      const type = res.request().resourceType();
      if (!['document', 'xhr', 'fetch'].includes(type)) return;
      const ct = String(res.headers()['content-type'] || '');
      if (!/json|html|text/i.test(ct)) return;
      const body = await res.text().catch(() => '');
      rec.ev('res', { status: res.status(), type, ct: ct.split(';')[0], len: body.length, url: res.url().slice(0, 260) });
      if (/json/i.test(ct) && bodies.length < 80 && body.length < 500000) {
        bodies.push({ url: res.url(), status: res.status(), body });
      }
    } catch (e) {}
  });
  page.on('dialog', async (d) => {
    rec.ev('dialog', { text: d.message().slice(0, 200), type: d.type() });
    await d.accept().catch(() => {});
  });
  ctx.on('close', () => { rec.say('浏览器已被关闭', 'close'); });

  const win = await centerWindow(page);
  rec.say('窗口居中 ' + win.width + 'x' + win.height + ' @ ' + win.left + ',' + win.top);

  const saved = await loadState(profile);
  if (saved) {
    try {
      if (saved.cookies && saved.cookies.length) await ctx.addCookies(saved.cookies);
      rec.say('已恢复会话快照');
    } catch (e) { rec.say('会话恢复失败 ' + (e && e.message)); }
  }

  const go = async (url, note) => {
    rec.say('打开 ' + url.replace(site.origin, '') + (note ? '（' + note + '）' : ''));
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => rec.say('打开失败 ' + String(e.message).slice(0, 80)));
    await sleep(900);
    await dismissPopups(page).catch(() => {});
  };

  await go(site.origin + '/user/index?kind=run', '首页');
  const prob = await sessionProblem(page);
  if (prob.kind) {
    rec.say('登录态失效，尝试自动登录');
    const r = await autoLogin(page, {
      origin: site.origin,
      user: process.env.CDCAS_USER || '', pass: process.env.CDCAS_PASS || '',
      ocr, log: (m) => rec.say(m, 'login'), schoolId: process.env.CDCAS_SCHOOL || '', manualMs: 60000,
    }).catch((e) => ({ ok: false, message: String(e && e.message || e) }));
    if (!r.ok) { out({ ok: false, reason: 'need-login', message: r.message || '' }); return 5; }
    try { await saveState(profile, await ctx.storageState()); } catch (e) {}
    await centerWindow(page).catch(() => {});
    await go(site.origin + '/user/index?kind=run', '重新进首页');
  }

  // —— 打开考试说明页 ——
  const examUrl = urlArg ? site.origin + urlArg
    : site.origin + '/user/exam?nodeId=' + nodeId + (examId ? '&examId=' + examId : '');
  await go(examUrl, '考试说明页');
  await sleep(1200);
  const before = await dumpExam(page);
  rec.save('exam-intro.json', before);

  if (arm !== 'dry') {
    // 已经在答题页就不重复开始（有题号区就说明进来了）
    const already = await page.evaluate(() => /\/user\/exam\/(start|answer|paper)/.test(location.pathname)
      || !!document.querySelector('.topic-head') || !!document.querySelector('textarea[name=answer]'));
    if (already) {
      rec.say('已经在答题页，不再点开始');
    } else {
      const hasStart = await page.$('#start-btn')
        || await page.$('a.start-exam')
        || await page.$('a[href*="/user/exam/start"]');
      if (!hasStart) { out({ ok: false, reason: 'no-start', frames: before, dir, jsonl }); return 2; }
      rec.say('点击「开始答题 / 继续考试」');
      await hasStart.click().catch(() => {});
      await sleep(1200 + rand(200, 600));
      // layui 确认层
      const btn = await page.$('.layui-layer-btn0');
      if (btn) {
        rec.say('确认弹层：点确定');
        await btn.click().catch(() => {});
      } else {
        rec.say('没有确认弹层，继续');
      }
      await sleep(2500);
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await sleep(2500);
    }
  }

  await dismissPopups(page).catch(() => {});
  const dom = await dumpExam(page);
  const globals = await dumpGlobals(page);
  rec.save('exam-dom.json', dom);
  rec.save('exam-globals.json', globals);
  rec.save('exam-page.html', await page.content().catch(() => ''));
  if (bodies.length) rec.save('exam-net.json', bodies);
  try {
    const f = path.join(dir, stamp + '-' + String(++seq).padStart(2, '0') + '-answer.png');
    await page.screenshot({ path: f });
    rec.say('截图 ' + path.basename(f));
  } catch (e) {}

  out({
    ok: true,
    url: page.url().replace(site.origin, ''),
    frames: dom,
    globals: globals.map((g) => ({ k: g.k, len: g.len, sample: g.sample.slice(0, 300) })),
    artifacts: { dir, jsonl },
  });

  // —— 自动填答 ——
  if (answerOn) {
    let answers = {};
    try {
      answers = (JSON.parse(fs.readFileSync(answerFile, 'utf8')).answers) || {};
    } catch (e) {
      rec.say('答案文件读取失败：' + (e && e.message), 'error');
    }
    rec.say('开始填答，共 ' + Object.keys(answers).length + ' 份答案' + (submitOn ? '，最后交卷' : '，先不交卷'));
    const r = await answerPaper(page, answers, submitOn).catch((e) => ({ ok: false, message: String(e && e.message) }));
    rec.save('answer-result.json', r);
    rec.say('填答结束 ' + JSON.stringify(r).slice(0, 300), 'answer');
  }

  // 只抓结构就退出（诊断用）：考试中绝对不要走这条
  if (arg('once', '0') === '1' || argv.includes('--once')) {
    rec.say('抓取完成，关闭浏览器退出');
    await ctx.close().catch(() => {});
    return 0;
  }

  // —— 常驻：不关窗口，只记录 ——
  rec.say('进入常驻记录，窗口保持打开（Ctrl+C 才退出）');
  let lastSig = '';
  let quiet = 0;
  while (true) {
    await sleep(tick * 1000);
    if (page.isClosed()) { rec.say('页面已关闭', 'close'); break; }
    const s = await dumpExam(page).catch(() => null);
    if (!s || !s[0]) continue;
    const m = s[0];
    const sig = [m.timer, m.state, m.radios, m.text.length, m.url].join('|');
    rec.ev('beat', { timer: m.timer, state: m.state, radios: m.radios, textLen: m.textLen || m.text.length, url: m.url.replace(site.origin, '') });
    // 结构有变（翻页、出现新题目）就留一份快照
    if (sig !== lastSig) {
      lastSig = sig;
      rec.save('page-' + String(++seq).padStart(2, '0') + '.json', { timer: m.timer, state: m.state, url: m.url, groups: m.groups, text: m.text });
      try {
        const f = path.join(dir, stamp + '-' + String(seq).padStart(2, '0') + '-beat.png');
        await page.screenshot({ path: f });
      } catch (e) {}
    } else if (++quiet % 20 === 0) {
      rec.say('仍在答题页，倒计时 ' + m.timer, 'beat');
    }
  }
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (e) {
  log('异常：' + (e && e.stack || e));
  out({ ok: false, reason: 'error', message: String((e && e.message) || e).slice(0, 300) });
  code = 1;
} finally {
  try { fs.closeSync(fd); } catch (e) {}
}
process.exitCode = code;
