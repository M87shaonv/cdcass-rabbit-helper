// 自动登录：优先复用会话；会话失效时用保存的账号密码 + 本机 OCR 自动过验证码。
// 用法：
//   node engine/login.mjs duxingkej                       # 用环境变量 CDCAS_USER / CDCAS_PASS
//   node engine/login.mjs duxingkej --config=config.json  # 明文配置（本地调试用）
// 退出码：0 已登录或登录成功；2 未登录且没有凭据；3 登录失败；4 收到停止请求
import fs from 'node:fs';
import path from 'node:path';
import { resolveSite, profileDir, logsDir, runPaths, previewKey } from './sites.mjs';
import { launchHeaded } from './lib/browser.mjs';
import { createCloak } from './lib/winwindow.mjs';
import { loadState, saveState } from './lib/session.mjs';
import { ensureOcr, ocrImage } from './lib/ocr.mjs';
import { startLive } from './lib/live.mjs';
import { closeLayers, refreshCaptcha, submitLogin, solveCaptchaWithOcr, manualCaptchaLogin } from './lib/captcha.mjs';
import { sleep } from './lib/util.mjs';

const args = process.argv.slice(2);
const siteKey = args.find((a) => !a.startsWith('--')) || 'duxingkej';
const opt = (name) => {
  const p = '--' + name + '=';
  const hit = args.find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : null;
};

const site = resolveSite(siteKey);
const profileName = process.env.CDCAS_PROFILE || site.key;
const hidden = process.env.CDCAS_HIDDEN === '1';
const { stopFlag } = runPaths(profileName);
const log = (m) => console.log('[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + m);
// 隐身守护：桌面端由主进程统一持有（所有账号共用一份 PowerShell），引擎不再各拉一份
const cloak = process.env.CDCAS_CLOAK_MAIN === '1' ? null : createCloak({ log });
async function setWindow(mode) {
  if (!cloak || process.platform !== 'win32') return;
  try { await (mode === 'show' ? cloak.show() : cloak.hide()); } catch (e) {}
}

let user = process.env.CDCAS_USER || '';
let pass = process.env.CDCAS_PASS || '';
// 桌面端通过 IPC 管道下发凭据：不写文件、不进环境变量，Chrome 也就继承不到
async function readAuthFromParent() {
  if (typeof process.send !== 'function') return null;
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; clearTimeout(tm); resolve(v); } };
    const tm = setTimeout(() => fin(null), 5000);
    process.on('message', (m) => {
      if (m && m.t === 'auth') fin({ user: String(m.user || ''), pass: String(m.pass || '') });
    });
    try { process.send({ t: 'auth-ready' }); } catch (e) { fin(null); }
  });
}
const auth = await readAuthFromParent();
if (auth) { user = auth.user || user; pass = auth.pass || pass; }
const cfgPath = opt('config');
if (cfgPath && fs.existsSync(cfgPath)) {
  try {
    const j = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    user = j.username || user;
    pass = j.password || pass;
  } catch (e) { log('读取配置失败：' + (e && e.message || e)); }
}

const report = { site: site.key, profile: profileName, startedAt: new Date().toISOString(), ocr: null, attempts: [], ok: false };
const writeReport = () => {
  try {
    fs.mkdirSync(logsDir(), { recursive: true });
    fs.writeFileSync(path.join(logsDir(), 'login-report-' + previewKey(profileName) + '.json'), JSON.stringify(report, null, 2));
  } catch (e) {}
};

class StopError extends Error {
  constructor() { super('stop'); this.name = 'StopError'; }
}
const checkStop = () => { if (fs.existsSync(stopFlag)) throw new StopError(); };

try { fs.rmSync(stopFlag, { force: true }); } catch (e) {}

// 父进程看门狗：桌面端被强杀时没人写停止标记，登录进程自己发现父进程没了就退出，
// 否则会留着一个停在验证码页的 Chrome。
const PARENT_PID = process.ppid;
const parentWatch = setInterval(() => {
  try { process.kill(PARENT_PID, 0); } catch (e) {
    try { fs.writeFileSync(stopFlag, 'parent-gone'); } catch (err) {}
    clearInterval(parentWatch);
  }
}, 5000);
if (parentWatch.unref) parentWatch.unref();

if (hidden && cloak) {
  cloak.path(profileDir(profileName)).catch(() => {});
  // 浏览器是本进程直接拉起的：按父进程 PID 匹配最稳（profile 命令行匹配作为兜底）
  cloak.parent(process.pid).catch(() => {});
  // 启动前就进入隐藏模式：窗口一出现（哪怕只有一帧）就会被守护进程钉到屏幕外
  cloak.hide().catch(() => {});
}
const ctx = await launchHeaded(profileDir(profileName), {
  hidden,
  browser: process.env.CDCAS_BROWSER || 'auto',
});
if (hidden) setWindow('hide');
const page = ctx.pages()[0] || (await ctx.newPage());
const onLoginPage = () => page.url().includes('/user/login');
const live = process.env.CDCAS_PREVIEW === '0'
  ? { ok: false, stop: () => {} }
  : await startLive(page, profileName, log, { cloak });

async function restoreSession() {
  const saved = await loadState(profileName);
  if (!saved) return;
  try {
    if (saved.cookies && saved.cookies.length) await ctx.addCookies(saved.cookies);
    for (const o of saved.origins || []) {
      if (!o.origin.startsWith(site.origin)) continue;
      await page.addInitScript((items) => {
        for (const it of items) { try { localStorage.setItem(it.name, it.value); } catch (e) {} }
      }, o.localStorage || []);
    }
  } catch (e) { log('会话快照恢复失败：' + (e && e.message || e)); }
}

async function persistSession() {
  try {
    const st = await ctx.storageState();
    const how = await saveState(profileName, st);
    log(how === 'enc' ? '会话快照已加密保存' : '会话快照已保存（未加密：主程序未运行）');
  } catch (e) { log('会话快照保存失败：' + (e && e.message || e)); }
}

async function verifyCourses() {
  await page.goto(site.origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  return !onLoginPage();
}

async function readCaptcha() {
  await page.waitForFunction(() => {
    const img = document.getElementById('codeImg');
    return !img || (img.complete && img.naturalWidth > 0);
  }, { timeout: 4000 }).catch(() => {});
  const b64 = await page.evaluate(() => {
    const img = document.getElementById('codeImg');
    if (!img) return '';
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      return String(c.toDataURL('image/png')).split(',')[1] || '';
    } catch (e) { return ''; }
  }).catch(() => '');
  let code = b64 ? String(await ocrImage(b64) || '').replace(/[^0-9a-zA-Z]/g, '') : '';
  // canvas 取图偶尔会拿到空白帧（图片刚换、DPR 重建），OCR 必然失败。
  // 这时退回 CDP 元素截图再识别一次，别直接把用户丢到"手打验证码"。
  if (!code) {
    const shot = await page.locator('#codeImg').screenshot({ type: 'png' }).catch(() => null);
    if (shot && shot.length) {
      code = String(await ocrImage(shot.toString('base64')) || '').replace(/[^0-9a-zA-Z]/g, '');
    }
  }
  return code;
}

async function typeField(selector, text) {
  const loc = page.locator(selector).first();
  await loc.click({ timeout: 5000 }).catch(() => {});
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.type(String(text || ''), { delay: 10 });
}

async function fillForm() {
  await typeField('#username', user);
  await typeField('#password', pass);
  if (await page.locator('#remember').count()) await checkRemember('#remember');
}
async function checkRemember(sel) {
  try { await page.locator(sel).first().check({ timeout: 3000 }); } catch (e) {}
}

async function waitLoginDone(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    checkStop();
    const u = page.url();
    if (u.includes('/user') && !u.includes('/user/login')) return true;
    await sleep(500);
  }
  return false;
}

async function finish(ok) {
  if (ok) {
    await sleep(700);
    await closeLayers(page, { confirm: false });
    const verified = await verifyCourses();
    await persistSession();
    report.ok = verified;
    if (!verified) log('登录回调完成，但课程页校验未通过');
    return verified;
  }
  return false;
}

try {
  await restoreSession();
  if (await verifyCourses()) {
    await persistSession();
    report.ok = true;
    log('已登录（复用上次会话）');
    await ctx.close();
    process.exit(0);
  }

  if (!user || !pass) {
    log('未登录，且没有保存账号密码。请在客户端预览里登录（最多 5 分钟）');
    const ok = await waitLoginDone(300000);
    const verified = await finish(ok);
    writeReport();
    log(verified ? '登录成功' : '等待超时，仍未登录');
    await ctx.close();
    process.exit(verified ? 0 : 2);
  }

  const ocrOff = process.env.CDCAS_OCR === '0';
  const ocr = ocrOff ? { ok: false, disabled: true } : await ensureOcr({ waitMs: 25000 });
  report.ocr = { ok: !!ocr.ok, started: !!ocr.started, reason: ocr.reason || '', disabled: !!ocr.disabled };
  if (ocrOff) log('自动验证码已关闭，登录验证码改为手动输入');
  else log('OCR 服务：' + (ocr.ok ? (ocr.started ? '已自动启动' : '已连接') : '未连接' + (ocr.reason ? '（' + ocr.reason + '）' : '')));

  await page.goto(site.origin + '/user/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('#username', { timeout: 30000 });
  await fillForm();

  // 验证码行由登录脚本动态插入，稍等片刻再判断；个别租户确实没有验证码则直接提交
  const hasCode = await page.waitForSelector('#code', { timeout: 2000 }).then(() => true).catch(() => false);
  let login = { ok: false, reason: '', message: '' };

  if (!hasCode) {
    log('登录页无验证码，直接提交');
    report.attempts.push({ attempt: 'direct', mode: 'direct', ok: false });
    await submitLogin(page);
    login = { ok: await waitLoginDone(12000), reason: 'direct-failed', message: '' };
    report.attempts[report.attempts.length - 1].ok = login.ok;
  } else if (ocr.ok) {
    login = await solveCaptchaWithOcr(page, {
      maxTries: 4,
      isLoginPage: onLoginPage,
      checkStop,
      log,
      readCode: readCaptcha,
      onAttempt: ({ try: n, code }) => report.attempts.push({ attempt: 'ocr-' + n, mode: 'ocr', code, ok: false }),
      onResult: ({ try: n, ok, layer }) => {
        const rec = report.attempts.find((a) => a.attempt === 'ocr-' + n);
        if (rec) { rec.ok = ok; if (layer) rec.layer = layer; }
      },
    });
    if (!login.ok && login.reason !== 'credentials') {
      log('OCR 未能通过（' + (login.reason === 'exhausted' ? '已试 ' + login.tries + ' 次' : login.reason) + '），转为手动输入验证码');
    }
  } else {
    log('OCR 不可用，直接手打验证码');
    login = { ok: false, reason: 'ocr-unavailable', message: '' };
  }

  // OCR 不可用/失败：表单还在，换一张验证码交给用户在客户端预览里手打；输错可重新输入，直到超时
  if (hasCode && !login.ok && login.reason !== 'credentials') {
    await closeLayers(page);
    await refreshCaptcha(page).catch(() => {});
    if (hidden) log('验证码改为手动输入：请在客户端预览里点验证码框直接输入（需要原生窗口可点「显示窗口」）');
    const manualOk = await manualCaptchaLogin(page, { isLoginPage: onLoginPage, checkStop, log, timeoutMs: 300000 });
    report.attempts.push({ attempt: 'manual', mode: 'manual', ok: manualOk });
    if (manualOk) login = { ok: true, reason: 'manual', message: '' };
  }

  report.login = { ok: !!login.ok, reason: login.reason || '', message: login.message || '' };

  if (login.ok) {
    const verified = await finish(true);
    writeReport();
    log(verified ? '登录成功，进入自动刷课' : '登录状态校验失败');
    await ctx.close();
    process.exit(verified ? 0 : 3);
  }

  if (login.reason === 'credentials') log('账号或密码错误，请在账号设置里更新密码后重试');
  else log('自动登录未成功，请稍后重试');
  await page.screenshot({ path: path.join(logsDir(), 'login-fail-' + previewKey(site.key) + '.png') }).catch(() => {});
  writeReport();
  await ctx.close();
  process.exit(3);
} catch (e) {
  if (e instanceof StopError) {
    log('收到停止请求，关闭浏览器');
    await ctx.close().catch(() => {});
    process.exit(4);
  }
  log('登录异常：' + (e && e.message || e));
  await page.screenshot({ path: path.join(logsDir(), 'login-fail-' + previewKey(site.key) + '.png') }).catch(() => {});
  writeReport();
  await ctx.close().catch(() => {});
  process.exit(3);
}