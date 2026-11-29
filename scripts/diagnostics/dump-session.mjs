// 诊断：打印当前 profile 的 cookie 与 localStorage（有头）
import { chromium } from 'playwright';
import { profileDir, chromeLaunch, resolveSite } from '../../engine/sites.mjs';

const site = resolveSite(process.argv[2] || 'duxingkej');
const ctx = await chromium.launchPersistentContext(profileDir(site.key), chromeLaunch());
const page = ctx.pages()[0] || await ctx.newPage();
await page.goto(site.origin + '/index', { waitUntil: 'domcontentloaded' }).catch(() => {});
const cookies = await ctx.cookies();
const ls = await page.evaluate(() => ({ keys: Object.keys(localStorage), remember: localStorage.getItem('remember'), userName: localStorage.getItem('userName'), hasPwd: !!localStorage.getItem('passWord'), schoolId: localStorage.getItem('schoolId'), onlineTime: localStorage.getItem('online_time') })).catch((e) => ({ err: String(e) }));
console.log(JSON.stringify({ cookies: cookies.map((c) => ({ name: c.name, expires: c.expires, domain: c.domain, httpOnly: c.httpOnly })), localStorage: ls }, null, 2));
await ctx.close();
