// 租户结构体检：验证任意域名是否与现有流程同构（登录表单、验证码、脚本），不登录。
// 用法：
//   node scripts/diagnostics/check-site.mjs cdcass.taiskeji.com
//   node scripts/diagnostics/check-site.mjs https://cdcas.duxingkej.com --keep
// 结果写在 logs/check-site-<host>.json；同构退出 0，否则退出 2。
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { chromeLaunch, logsDir, resolveSite, profileDir } from '../../engine/sites.mjs';

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('--'));
if (!input) {
  console.error('用法：node scripts/diagnostics/check-site.mjs <站点 key 或域名或完整 URL> [--keep]');
  process.exit(1);
}
const keep = args.includes('--keep');

let site;
try {
  site = resolveSite(input);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const origin = site.origin;
const host = new URL(origin).hostname;
const dir = profileDir('_sitecheck-' + host.replace(/[^a-z0-9.-]/gi, '_'));
fs.mkdirSync(dir, { recursive: true });

const report = { origin, checkedAt: new Date().toISOString(), login: null, courses: null, ok: false };
const ctx = await chromium.launchPersistentContext(dir, chromeLaunch());
const page = ctx.pages()[0] || (await ctx.newPage());

try {
  await page.goto(origin + '/user/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#loginForm', { timeout: 15000 }).catch(() => {});
  // 验证码行由 /static/login/js/user.js 在 DOM 就绪后动态插入，要等它出现
  await page.waitForSelector('#code', { timeout: 6000 }).catch(() => {});
  report.login = await page.evaluate(() => {
    const form = document.querySelector('form#loginForm');
    const img = document.getElementById('codeImg');
    return {
      url: location.href,
      title: document.title,
      form: !!form,
      dataMode: form ? form.getAttribute('data-mode') : '',
      username: !!document.getElementById('username'),
      password: !!document.getElementById('password'),
      code: !!document.getElementById('code'),
      remember: !!document.getElementById('remember'),
      codeImg: !!img,
      codeImgSrc: img ? img.getAttribute('src') : '',
      submit: !!document.querySelector('input.btn[type=submit]'),
    };
  });
  await page.goto(origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  report.courses = { url: page.url(), needLogin: page.url().includes('/user/login') };
} catch (e) {
  report.error = String(e && e.message || e);
} finally {
  fs.mkdirSync(logsDir(), { recursive: true });
  fs.writeFileSync(path.join(logsDir(), 'check-site-' + host + '.json'), JSON.stringify(report, null, 2));
  await ctx.close().catch(() => {});
  if (!keep) fs.rmSync(dir, { recursive: true, force: true });
}

const l = report.login || {};
const core = ['form', 'username', 'password', 'code', 'codeImg', 'submit'];
const missing = core.filter((k) => !l[k]);
report.ok = missing.length === 0 && !!(report.courses && report.courses.needLogin);
console.log('[check] ' + origin + ' → ' + (report.ok ? '同构，可直接复用现有流程' : '结构有差异：' + (missing.length ? '缺少 ' + missing.join(', ') : '未按预期跳登录页')));
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 2);