// Playwright 探针：验证登录态复用、课程列表解析、视频可播、学时上报。
// 一律使用有头 Chrome（不用无头：headless 特征明显，风险大）。
//
// 用法：
//   node scripts/diagnostics/probe.mjs duxingkej --login     打开登录页手动登录，成功后保存会话快照
//   node scripts/diagnostics/probe.mjs duxingkej             检查：登录态 → 我的课程 → 进课 → 播 8 秒看上报
//   node scripts/diagnostics/probe.mjs duxingkej --courseId=1011342   指定课程
import { chromium } from 'playwright';
import fs from 'node:fs';
import { resolveSite, profileDir, logsDir, chromeLaunch } from '../../engine/sites.mjs';

const args = process.argv.slice(2);
const siteKey = args.find((a) => !a.startsWith('--')) || 'duxingkej';
const flag = (name) => args.includes('--' + name);
const opt = (name) => {
  const hit = args.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=').slice(1).join('=') : null;
};

const site = resolveSite(siteKey);
const onlyCourse = opt('courseId');
const stateFile = profileDir(site.key) + '/storage-state.json';

fs.mkdirSync(logsDir(), { recursive: true });
const report = { site: siteKey, origin: site.origin, mode: flag('login') ? 'login' : 'check', startedAt: new Date().toISOString(), steps: [] };
const step = (name, data) => {
  report.steps.push({ name, ...data });
  console.log('[' + name + '] ' + JSON.stringify(data));
};

const ctx = await chromium.launchPersistentContext(profileDir(site.key), chromeLaunch());
const page = ctx.pages()[0] || (await ctx.newPage());

// 记录学时上报 / 在线心跳
const hits = [];
page.on('request', (req) => {
  const url = req.url();
  if (/\/user\/node\/study|\/user\/online/.test(url)) {
    hits.push({ url, method: req.method(), body: (req.postData() || '').slice(0, 200) });
  }
});

try {
  if (flag('login')) {
    await page.goto(site.origin + '/user/login', { waitUntil: 'domcontentloaded' });
    console.log('浏览器已打开，请在窗口里登录（验证码手打）。登录成功后会自动校验并保存会话。');
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      const url = page.url();
      if (url.includes('/user') && !url.includes('/user/login')) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    // 等页面把 token / localStorage 写完，再实际访问一次「我的课程」验证
    await new Promise((r) => setTimeout(r, 6000));
    await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2000));
    const loggedIn = page.url().includes('/user/index');
    const cookies = (await ctx.cookies()).map((c) => ({ name: c.name, expires: c.expires, len: String(c.value || '').length }));
    step('login', { ok: page.url().includes('/user'), verified: loggedIn, url: page.url(), profile: profileDir(site.key), cookies });
    await page.screenshot({ path: `${logsDir()}/${siteKey}-after-login.png` }).catch(() => {});
    // 会话快照：会话级 cookie 也能在下次启动时恢复
    try {
      await ctx.storageState({ path: stateFile });
      step('state', { saved: stateFile });
    } catch (e) { step('state', { saved: false, err: String(e && e.message || e) }); }
  } else {
    // 恢复上次的会话快照（cookie + localStorage），再进我的课程
    if (fs.existsSync(stateFile)) {
      try {
        const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (saved.cookies && saved.cookies.length) await ctx.addCookies(saved.cookies);
        if (saved.origins) {
          for (const o of saved.origins) {
            if (!o.origin.startsWith(site.origin)) continue;
            await page.addInitScript((items) => {
              for (const it of items) { try { localStorage.setItem(it.name, it.value); } catch (e) {} }
            }, o.localStorage || []);
          }
        }
        step('state', { restored: stateFile });
      } catch (e) { step('state', { restored: false, err: String(e && e.message || e) }); }
    }
    await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (page.url().includes('/user/login')) {
      step('login', { ok: false, needLogin: true });
      console.log('未登录。先运行：node scripts/diagnostics/probe.mjs ' + siteKey + ' --login');
      await ctx.close();
      process.exit(2);
    }

    const courses = await page.evaluate(() => {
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
          title: a.textContent.trim().slice(0, 60),
          progress: (txt.match(/学习进度：\s*([\d.]+%)/) || [])[1] || '',
          recordHref: (box && box.querySelector('a[href*="/user/study_record"]') || {}).getAttribute
            ? box.querySelector('a[href*="/user/study_record"]').getAttribute('href') : '',
        });
      }
      return out;
    });
    step('courses', { count: courses.length, courses });

    const unfinished = courses.filter((c) => parseFloat(c.progress) < 100);
    const pick = (onlyCourse && courses.find((c) => c.courseId === onlyCourse)) || unfinished[0] || courses[0];
    step('pick', pick ? { courseId: pick.courseId, title: pick.title, progress: pick.progress } : { none: true });

    if (pick) {
      await page.goto(site.origin + '/user/course?courseId=' + pick.courseId, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const cont = await page.evaluate(() => {
        const a = document.querySelector('a.btn1[href*="/user/node?nodeId="]');
        return a ? { href: a.getAttribute('href'), text: a.textContent.replace(/\s+/g, ' ').trim() } : null;
      });
      step('course', { courseId: pick.courseId, continueLink: cont });

      if (cont) {
        await page.goto(new URL(cont.href, site.origin).href, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForSelector('video', { timeout: 30000 });
        const node = await page.evaluate(() => {
          const v = document.querySelector('video');
          const val = (id) => { const el = document.getElementById(id); return el ? el.value : null; };
          return {
            url: location.href,
            src: (v.currentSrc || '').slice(0, 160),
            duration: v.duration, readyState: v.readyState,
            nodeId: val('video-nodeId'), studyState: val('study-state'), declaredDuration: val('video-duration'),
            captchaVisible: !!(document.getElementById('video-captcha') || {}).children?.length,
          };
        });
        step('node', node);

        const play = await page.evaluate(async () => {
          const v = document.querySelector('video');
          v.muted = true;
          let err = null;
          try { await v.play(); } catch (e) { err = String(e && e.name || e); }
          await new Promise((r) => setTimeout(r, 8000));
          return { err, paused: v.paused, currentTime: v.currentTime, advanced: v.currentTime > 1 };
        });
        step('play', play);
        await page.screenshot({ path: `${logsDir()}/${siteKey}-node.png` }).catch(() => {});
        step('reports', { count: hits.length, hits: hits.slice(0, 6) });
      }
    }
  }
} catch (e) {
  step('error', { message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 800) });
} finally {
  fs.writeFileSync(`${logsDir()}/probe-${siteKey}.json`, JSON.stringify(report, null, 2));
  console.log('完成：logs/probe-' + siteKey + '.json');
  await ctx.close().catch(() => {});
}