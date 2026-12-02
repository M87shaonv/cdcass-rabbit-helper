// Electron 主进程：多平台/多账号配置（safeStorage 加密）、OCR 预启动、按平台顺序编排登录/连播引擎
import { app, BrowserWindow, ipcMain, safeStorage, screen, dialog } from 'electron';
import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ocrBase, ocrHealth, freePort, startOcrServer, resolveOcrHome, killPid, ocrHomeUsable, probeRuntime } from '../engine/lib/ocr.mjs';
import { createCloak } from '../engine/lib/winwindow.mjs';
import { killOrphanBrowsers } from '../engine/lib/orphans.mjs';
import { stateAge } from '../engine/lib/session.mjs';
import { SITES, previewKey, siteHost } from '../engine/sites.mjs';
import { AI_PRESETS, callAI, listModels, AI_ERROR_TEXT } from '../engine/lib/ai.mjs';
import { ANSWER_STYLES } from '../engine/lib/ai-prompt.mjs';
import { APP_NAME, DATA_DIR_NAME, LEGACY_DATA_DIRS, resolveDataHome, legacyAppDataDirs } from './datahome.mjs';
import { keyCandidates, probeDecrypt, runVaultProbe, readKeyOf } from './vault.mjs';

// 打包后没有控制台：启动早期关键节点落到临时文件，排查“双击没反应”
function bootLog(msg) {
  try { fs.appendFileSync(path.join(os.tmpdir(), 'xiaotu-boot.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch (e) {}
}
// 兜底：主进程任何漏网的异常都只记日志、不退出。桌面端"窗口突然消失"大多来自这类问题
// （例如子进程退出后管道 EPIPE、平台页面偶发时序错误），对使用者来说等于软件崩了。
process.on('uncaughtException', (e) => { bootLog('uncaught ' + ((e && e.stack) || e)); });
process.on('unhandledRejection', (e) => { bootLog('unhandled ' + ((e && e.stack) || e)); });

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const engineDir = path.join(root, 'engine');
const INDEX_FILE = path.join(here, 'renderer', 'index.html');
const PET_FILE = path.join(here, 'renderer', 'pet.html');
const INDEX_URL = pathToFileURL(INDEX_FILE).href;
const PET_URL = pathToFileURL(PET_FILE).href;
const SMOKE = process.argv.includes('--smoke') && (!app.isPackaged || process.env.CDCAS_ALLOW_SMOKE === '1');
// 账号密码保险箱探针子进程：只解密、回传、退出，不进正常启动流程
const PROBE = !!process.env.CDCAS_VAULT_PROBE;
// 只读考试探查：列出账号下的考试入口与页面结构，不点开始考试、不提交答案
const EXAM_PROBE = process.argv.includes('--exam-probe') || process.env.CDCAS_EXAM_PROBE === '1';
bootLog('module root=' + root + ' packaged=' + app.isPackaged + ' smoke=' + SMOKE + ' probe=' + PROBE);

try { app.name = APP_NAME; } catch (e) { bootLog('setName fail ' + (e && e.message)); }
try { app.setAppUserModelId('com.xiaotu.helper'); } catch (e) { bootLog('setAppUserModelId fail ' + (e && e.message)); }

// ---- GPU 兼容与自愈 ----
// 目标：绝大多数电脑照常用硬件加速，不做无谓限制；只有 GPU 进程真的反复挂掉时才逐级降级。
// 失败现象：双击后窗口一闪就退，boot 日志里是 FATAL "GPU process isn't usable. Goodbye."。
// 起因是 GPU 进程创建 GPUPersistentCache\DawnGraphiteCache 被拒绝访问（0x20），连续 5 次失败后
// Chromium 直接放弃启动。安全软件、AppContainer 策略、显卡驱动更新后都可能触发，
// 与业务代码无关（同机一个空白 Electron Hello World 也会崩）。
// 降级阶梯（只在崩溃计数达标后自动生效，记录写在数据目录，24 小时内保持，不会反复试错）：
//   0 默认：硬件加速全开，只关掉 GPU 进程自身的沙箱（渲染进程/网络进程的沙箱不受影响）
//   1 GPU 并入浏览器进程（--in-process-gpu），绕开 GPU 子进程创建
//   2 最后手段：关掉 Chromium 沙箱（Electron 只渲染本地页面，不加载外部网页）
// 手动覆盖：CDCAS_GPU_LEVEL=0|1|2 强制级别；CDCAS_GPU_SANDBOX=1 保持严格沙箱（原生行为）
const gpuGuardFile = () => path.join(dataHome, '.gpu-guard.json');
function readGpuGuard() {
  try { return JSON.parse(fs.readFileSync(gpuGuardFile(), 'utf8')) || {}; } catch (e) { return {}; }
}
function writeGpuGuard(o) {
  try { fs.writeFileSync(gpuGuardFile(), JSON.stringify(o)); } catch (e) {}
}
let gpuLevel = 0;
const GPU_LEVEL_NAMES = ['默认', '进程内GPU', '无沙箱'];
function applyGpuLevel() {
  const forced = process.env.CDCAS_GPU_LEVEL;
  const g = readGpuGuard();
  if (forced != null && forced !== '') gpuLevel = Math.max(0, Math.min(Number(forced) || 0, 2));
  else if (g.levelUntil && Date.now() < g.levelUntil && g.level > 0) gpuLevel = Math.min(Number(g.level) || 0, 2);
  if (process.env.CDCAS_DISABLE_GPU === '1') gpuLevel = Math.max(gpuLevel, 1);
  const keepSandbox = process.env.CDCAS_GPU_SANDBOX === '1';
  if (gpuLevel === 0 && keepSandbox) {
    bootLog('gpu level=0 严格沙箱（未做任何兼容处理）');
    return;
  }
  try {
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  } catch (e) { bootLog('appendSwitch fail ' + (e && e.message)); }
  if (gpuLevel >= 1) {
    try {
      app.commandLine.appendSwitch('in-process-gpu');
      app.commandLine.appendSwitch('disable-gpu-compositing');
    } catch (e) {}
  }
  if (gpuLevel >= 2) {
    try {
      app.commandLine.appendSwitch('no-sandbox');
      app.commandLine.appendSwitch('disable-setuid-sandbox');
    } catch (e) {}
  }
  bootLog('gpu level=' + gpuLevel + '(' + GPU_LEVEL_NAMES[gpuLevel] + ') stored=' + (g.level || 0) + ' until=' + (g.levelUntil || 0));
}
// GPU 进程反复挂掉 → 记录并降级重启（最多降两级，之后不再动，避免重启循环）
let gpuGone = 0;
let escalating = false;
// 统一升级入口：GPU 子进程崩、渲染进程崩、窗口迟迟画不出来，都走这里
function escalateGpu(reason) {
  if (escalating || quitting || closing) return false;
  const next = Math.min(gpuLevel + 1, 2);
  if (next <= gpuLevel) { bootLog('gpu 已到最后一级，保持 ' + gpuLevel + '（' + reason + '）'); return false; }
  escalating = true;
  writeGpuGuard({ level: next, levelUntil: Date.now() + 24 * 3600 * 1000, at: new Date().toISOString(), reason });
  bootLog('escalate gpu ' + gpuLevel + '->' + next + '(' + GPU_LEVEL_NAMES[next] + ') reason=' + reason);
  try {
    const args = process.argv.slice(1).filter((a) => a !== '--gpu-retry');
    args.push('--gpu-retry');
    app.relaunch({ args });
  } catch (err) {}
  setTimeout(() => app.exit(0), 150);
  return true;
}
app.on('child-process-gone', (e, d) => {
  try {
    if (!d || d.type !== 'GPU' || d.reason === 'clean-exit') return;
    gpuGone += 1;
    bootLog('gpu gone ' + JSON.stringify(d) + ' count=' + gpuGone + ' level=' + gpuLevel);
    if (gpuGone >= 2) escalateGpu('gpu-gone');
  } catch (err) {}
});
app.on('render-process-gone', (e, wc, d) => {
  try {
    bootLog('renderer gone ' + JSON.stringify(d));
    if (!d || d.reason === 'clean-exit') return;
    if (win && !win.isDestroyed() && wc === win.webContents) escalateGpu('renderer-gone');
  } catch (err) {}
});
let dataHome = path.join(root, '.userdata', 'dev');
if (PROBE) {
  runVaultProbe();
} else if (app.isPackaged) {
  // 打包版数据目录：放在 exe 同级（便携版取 PORTABLE_EXECUTABLE_DIR）的「小兔助手数据」；
  // 旧目录「课程助手数据」原地改名，Local State（safeStorage 主密钥）跟着走，账号密码才解得开。
  // exe 所在目录不可写（如 Program Files）时回退 %APPDATA%/小兔助手。
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
  const res = resolveDataHome({
    exeDir,
    appData: app.getPath('appData'),
    envHome: process.env.CDCAS_DATA_HOME || '',
    log,
  });
  dataHome = res.dir || app.getPath('userData');
  for (const m of res.carried) bootLog('carried ' + m);
  try { app.setPath('userData', dataHome); } catch (e) { bootLog('setPath userData fail ' + (e && e.message)); }
  bootLog('packaged data home=' + dataHome + ' portable=' + res.portable);
} else if (SMOKE) {
  // 冒烟测试用独立 userData，避免与正在运行的正式实例抢单实例锁
  dataHome = process.env.CDCAS_SMOKE_HOME ? path.resolve(process.env.CDCAS_SMOKE_HOME) : path.join(root, '.userdata', 'smoke');
  fs.mkdirSync(dataHome, { recursive: true });
  app.setPath('userData', dataHome);
} else if (process.env.CDCAS_DATA_HOME) {
  dataHome = path.resolve(process.env.CDCAS_DATA_HOME);
  fs.mkdirSync(dataHome, { recursive: true });
  app.setPath('userData', dataHome);
} else {
  // 开发态：数据与密钥都落在仓库内 .userdata/dev（已被 .gitignore 排除）
  dataHome = path.join(root, '.userdata', 'dev');
  fs.mkdirSync(dataHome, { recursive: true });
  app.setPath('userData', dataHome);
}
try { app.setPath('sessionData', app.getPath('userData')); } catch (e) {}
process.env.CDCAS_DATA_HOME = dataHome;
// 数据目录确定后才能读/写降级记录（必须早于 app.whenReady）
applyGpuLevel();

const ACTIVE_PHASES = ['preparing', 'login', 'starting', 'running', 'stopping', 'exam'];
const PET_BASE = { w: 324, h: 356 };
// 关于/赞赏内容与程序绑定：删除或改写这三行文字、两张赞赏码，程序会拒绝启动。
// 说明：这是客户端完整性校验，能挡住误删和普通篡改；源码可见的项目无法做到绝对不可绕过。
const ABOUT_LINES = [
  '如果这个项目帮到了你，欢迎请我喝一杯奶茶。打赏完全自愿，不影响任何功能。',
  '该软件完全免费，若付费使用，立即退款投诉。',
  '如有反馈或其他项目需求，欢迎咨询邮箱：2703966790@qq.com',
];
const ABOUT_TEXT = ABOUT_LINES.join('\n');
const ABOUT_IMAGES = [
  { file: 'wechat-tip-qr.png', sha256: 'fdc8841bed698a191fc9d2818ac5a813e394c3391607b9c787e19a17763a5810' },
  { file: 'alipay-tip.jpg', sha256: '8c8e40a9c47f213e89502478b3a359f1e408db2cc726478868bd46fa1724a25a' },
];
let integrityFailed = false;
let aboutVerified = false;
let aboutRetry = 0;         // 渲染层没回报时的重试次数，只用于容错，不参与完整性判定

let win = null;
let firstPaintOk = false;   // 主窗口是否已成功加载出界面（用于判断"窗口空白/没反应"）
let petWin = null;
let quitting = false;
let closing = false;
let startedAt = 0;
let bundledOcr = '';      // 随包 OCR 解压后的目录
// OCR 生命周期由主进程统一管理：state = off | starting | ready | error
// owned 表示这个服务是本进程拉起的（退出时才关它；复用外部服务时不碰）
let ocrState = { state: 'off', base: '', home: '', reason: '', pid: 0, owned: false };
let ocrPromise = null;
const lockedKeys = new Set();    // 密码解不开的账号 runKey（数据目录变更导致密钥不匹配）

const runs = new Map();          // runKey -> { platform, accountId, label, engine, loginProc, phase, ... }
const statusCache = new Map();   // runKey -> { raw, obj }
const lastFrameAt = new Map();   // runKey -> ms
const lastFilePreview = new Map();
const windowShown = new Set();
const pendingQueue = [];         // 等待并发名额的账号 [{ platform, accountId }]
let focusKey = '';               // 当前预览的 runKey；只有它的画面帧会转发
let lastFocusKey = '';           // 主窗口最小化前的焦点，恢复时还原
let lastDone = { at: 0, label: '' };

// 会话快照信任期：这段时间内再次启动账号，直接进入连播引擎（引擎自己校验登录态），
// 不再额外拉起一个 login 进程做"预检"——每次启动两个 Chrome 既慢，也更容易被平台判成异常登录。
// 快照由登录进程和连播引擎共同续写（引擎启动时、运行中每 5 分钟、退出前各落一次）。
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
// OCR 鉴权：每次启动随机生成，只通过环境变量下发给我们自己拉起的子进程
const OCR_TOKEN = crypto.randomBytes(16).toString('hex');
// 主进程与引擎子进程之间的本地 RPC（会话加密、OCR token 等）；只监听 127.0.0.1 + 随机 token
let hub = { url: '', token: '' };
// 全应用唯一的隐身守护进程：所有账号共用一份 PowerShell，不再每个引擎各拉一份
let cloak = null;
const cloakOf = () => {
  if (process.platform !== 'win32') return null;
  if (!cloak) cloak = createCloak({ log });
  return cloak;
};
const profileDirOf = (runKey) => path.join(dataHome, '.profiles', runKey);
function cloakTarget(runKey, patch) {
  const c = cloakOf();
  if (!c) return Promise.resolve(null);
  return c.target(runKey, patch).catch(() => null);
}
function cloakHide(runKey) {
  const c = cloakOf();
  if (!c) return Promise.resolve(null);
  return c.hide(runKey).catch(() => null);
}

function startHub() {
  return new Promise((resolve) => {
    const token = crypto.randomBytes(24).toString('hex');
    const want = Buffer.from(token);
    const same = (got) => {
      try {
        const b = Buffer.from(String(got || ''));
        return b.length === want.length && crypto.timingSafeEqual(b, want);
      } catch (e) { return false; }
    };
    const srv = http.createServer((req, res) => {
      const deny = (code) => { try { res.writeHead(code, { 'content-type': 'application/json' }).end('{"ok":false}'); } catch (e) {} };
      if (req.method !== 'POST' || req.url !== '/rpc') return deny(404);
      if (!same(req.headers['x-xt-token'])) return deny(403);
      let body = '';
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) { req.destroy(); return; }
        body += c;
      });
      req.on('end', () => {
        let out = { ok: false, reason: 'bad-request' };
        try {
          const p = JSON.parse(body || '{}');
          const text = String(p.data == null ? '' : p.data);
          if (p.op === 'encrypt') {
            if (!safeStorage.isEncryptionAvailable()) out = { ok: false, reason: 'no-safe-storage' };
            else out = { ok: true, data: safeStorage.encryptString(text).toString('base64') };
          } else if (p.op === 'decrypt') {
            try { out = { ok: true, data: safeStorage.decryptString(Buffer.from(text, 'base64')) }; }
            catch (e) { out = { ok: false, reason: 'decrypt-failed' }; }
          }
        } catch (e) { out = { ok: false, reason: String(e && e.message || e) }; }
        try { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out)); } catch (e) {}
      });
    });
    srv.on('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      hub = { url: 'http://127.0.0.1:' + srv.address().port, token };
      bootLog('hub ' + hub.url);
      resolve(hub);
    });
  });
}

async function runCmd(bin, args) {
  return new Promise((resolve) => {
    try {
      const child = spawn(bin, args, { windowsHide: true, stdio: 'ignore' });
      child.on('exit', (code) => resolve(code == null ? 1 : code));
      child.on('error', () => resolve(-1));
    } catch (e) { resolve(-1); }
  });
}

async function extractZip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  await runCmd(fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', dest]);
  if (fs.existsSync(path.join(dest, 'ddddocr_server.py'))) return '';
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  await runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath ' + q(zip) + ' -DestinationPath ' + q(dest) + ' -Force']);
  if (fs.existsSync(path.join(dest, 'ddddocr_server.py'))) return '';
  return '解压失败';
}

// 随包 OCR：首次启动解压到 dataHome/ocr-runtime/<版本>，之后直接复用；旧版本目录顺手清掉
async function ensureBundledOcr() {
  if (!app.isPackaged) return;
  const zip = path.join(process.resourcesPath, 'ocr-runtime.zip');
  if (!fs.existsSync(zip)) return;
  let version = 'current';
  try { version = fs.readFileSync(path.join(process.resourcesPath, 'ocr-runtime.version'), 'utf8').trim() || version; } catch (e) {}
  version = version.replace(/[^a-z0-9._-]/gi, '').slice(0, 40);
  if (!version || version === '.' || version === '..' || version.startsWith('.')) version = 'current';
  const base = path.resolve(dataHome, 'ocr-runtime');
  const target = path.resolve(base, version);
  if (!target.startsWith(base + path.sep)) {
    bootLog('ocr version rejected ' + version);
    return;
  }
  const started = Date.now();
  if (!fs.existsSync(path.join(target, 'ddddocr_server.py'))) {
    const tmp = target + '.tmp';
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    const err = await extractZip(zip, tmp);
    if (err) {
      bootLog('ocr extract failed ' + err);
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
      return;
    }
    try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) {}
    fs.renameSync(tmp, target);
    bootLog('ocr extracted ' + version + ' in ' + (Date.now() - started) + 'ms');
    try {
      for (const d of fs.readdirSync(base)) if (d !== version) fs.rmSync(path.join(base, d), { recursive: true, force: true });
    } catch (e) {}
  }
  bundledOcr = target;
  bootLog('ocr bundled=' + bundledOcr);
}

function send(channel, data) {
  try { if (win && !win.isDestroyed()) win.webContents.send(channel, data); } catch (e) {}
}
function sendPet(channel, data) {
  try { if (petWin && !petWin.isDestroyed()) petWin.webContents.send(channel, data); } catch (e) {}
}
function normalizeAboutLines(lines) {
  return (Array.isArray(lines) ? lines : [])
    .map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}
function verifyAboutAssets() {
  const dir = path.join(here, 'renderer', 'assets', 'tips');
  for (const item of ABOUT_IMAGES) {
    try {
      const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, item.file))).digest('hex');
      if (h !== item.sha256) return '赞赏码被修改：' + item.file;
    } catch (e) {
      return '赞赏码缺失：' + item.file;
    }
  }
  return '';
}
function verifyAboutHtml() {
  try {
    const html = fs.readFileSync(INDEX_FILE, 'utf8');
    if (!html.includes('id="about-card"')) return '关于卡片缺失';
    const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, '');
    for (const line of ABOUT_LINES) {
      if (!text.includes(line.replace(/\s+/g, ''))) return '关于文案缺失';
    }
    return '';
  } catch (e) {
    return '无法读取界面文件';
  }
}
function failIntegrity(reason) {
  if (integrityFailed) return;
  integrityFailed = true;
  bootLog('integrity fail: ' + reason);
  try {
    dialog.showErrorBox('小兔助手 完整性校验失败',
      '“关于与支持”的内容或赞赏码被修改/删除，程序无法继续使用。\n请恢复原始文件后重试。');
  } catch (e) {}
  setTimeout(() => { try { app.quit(); } catch (e) {} }, 300);
}
function cleanupOldLogs() {
  const dir = path.join(dataHome, 'logs');
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  // 顶层只清自己写的日志；子目录（考试留档：试卷 DOM、题目、答案、截图）整目录一起清，
  // 那些比日志敏感得多，不能长期留在磁盘上
  const PAT = /^(status-|preview-|login-report-|login-fail-|run-|exam-|live-|ocr-server\.log$|ocr-diag\.log$)/;
  let removed = 0;
  let freed = 0;
  const sweep = (d, deep) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (deep < 3) sweep(full, deep + 1);
        continue;
      }
      if (!deep && !PAT.test(ent.name)) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile() || st.mtimeMs >= cutoff) continue;
        freed += st.size;
        fs.rmSync(full, { force: true });
        removed += 1;
      } catch (e) {}
    }
  };
  sweep(dir, 0);
  if (removed) bootLog('logs cleanup removed=' + removed + ' bytes=' + freed);
}

function log(line) {
  const text = String(line == null ? '' : line).trimEnd();
  if (!text) return;
  console.log('[app] ' + text);
}
function logsPath(name) { return path.join(dataHome, 'logs', name); }
function stopFlagFor(runKey) { return logsPath('stop-' + previewKey(runKey) + '.flag'); }

function siteLabel(key) {
  if (SITES[key]) return SITES[key].name;
  const c = (loadConfig().customSites || {})[key];
  return (c && c.name) || key;
}
function siteOrigin(key) { return (SITES[key] && SITES[key].origin) || ('https://' + key); }
function validPlatform(key) {
  if (Object.prototype.hasOwnProperty.call(SITES, key)) return true;
  // 允许自定义租户域名，但拒绝以 - 开头的参数样式，避免被引擎当成命令行选项
  return !String(key).startsWith('-') && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(String(key));
}

function clamp(v, min, max) { return Math.min(max, Math.max(min, Number(v))); }
function newAccountId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function runKeyOf(platform, acc) { return previewKey((acc && acc.profile) || (platform + '__' + ((acc && acc.id) || 'default'))); }

function accountsOf(cfg, platform) {
  const list = cfg && cfg.accounts && cfg.accounts[platform];
  return Array.isArray(list) ? list : [];
}
function accountOf(cfg, platform, accountId) {
  return accountsOf(cfg, platform).find((a) => a.id === accountId) || null;
}
function platformKeys(cfg) {
  const keys = Object.keys(SITES);
  const push = (k) => {
    if (!k || keys.indexOf(k) >= 0) return;
    if (!validPlatform(k)) return;
    keys.push(k);
  };
  for (const k of Object.keys((cfg && cfg.customSites) || {})) push(k);
  for (const k of Object.keys((cfg && cfg.accounts) || {})) {
    if (accountsOf(cfg, k).length) push(k);
  }
  return keys;
}

function runOf(runKey, meta = {}) {
  let r = runs.get(runKey);
  if (!r) {
    r = {
      engine: null, loginProc: null, phase: 'idle', restarts: 0, stopping: false,
      startedAt: 0, phaseAt: 0, reason: '', platform: '', accountId: '', label: '', username: '',
    };
    runs.set(runKey, r);
  }
  for (const k of Object.keys(meta)) if (meta[k] !== undefined) r[k] = meta[k];
  return r;
}
function activeRun(runKey) {
  const r = runs.get(runKey);
  return !!(r && (r.engine || r.loginProc));
}
function activeKeys() {
  const out = [];
  for (const [key] of runs) if (activeRun(key)) out.push(key);
  return out;
}

// 让正在刷课的引擎把当前浏览器会话立刻落盘，供记录/考试直接复用。
// 这样运行中的账号永远是拿最新 cookie 读数据，不用另开浏览器、也不会互踢。
function dumpRunState(runKey, timeoutMs = 5000) {
  const r = runs.get(runKey);
  const child = r && r.engine;
  if (!child || typeof child.send !== 'function') return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      try { child.off('message', onMsg); } catch (e) {}
      resolve(v);
    };
    const onMsg = (m) => { if (m && m.t === 'state-dumped') fin(!!m.ok); };
    const tm = setTimeout(() => fin(false), timeoutMs);
    try { child.on('message', onMsg); } catch (e) { fin(false); return; }
    try { child.send({ t: 'dump-state' }); } catch (e) { fin(false); }
  });
}

function petSummary() {
  const items = [];
  for (const [runKey, r] of runs) {
    const active = ACTIVE_PHASES.includes(r.phase);
    const alert = r.phase === 'need-login' || r.phase === 'error';
    if (!active && !alert) continue;
    if (!active && r.phaseAt && Date.now() - r.phaseAt > 20 * 60000) continue;
    const st = (statusCache.get(runKey) || {}).obj || null;
    const ex = examRuns.get(runKey) || null;
    items.push({
      runKey,
      platform: r.platform,
      platformLabel: siteLabel(r.platform),
      account: r.label || r.username || '',
      phase: r.phase,
      state: ex ? 'exam' : ((st && st.state) || ''),
      course: (st && st.course) || null,
      node: (st && st.node) || null,
      exam: ex ? {
        title: ex.title || '',
        phase: (ex.state && ex.state.phase) || '',
        done: (ex.state && ex.state.done) || 0,
        total: (ex.state && ex.state.total) || 0,
        submitted: !!(ex.state && ex.state.submitted),
      } : null,
      updatedAt: (st && st.updatedAt) || '',
    });
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const hasError = items.some((i) => i.phase === 'error');
  const hasAlert = items.some((i) => i.phase === 'need-login' || i.state === 'captcha');
  const hasOffline = items.some((i) => i.state === 'offline');
  const count = items.length;
  const doneFresh = !count && lastDone.at && Date.now() - lastDone.at < 90000;
  return {
    state: count ? 'active' : doneFresh ? 'done' : 'idle',
    mood: hasError ? 'sad'
      : hasAlert ? 'alert'
        : hasOffline ? 'dizzy'
          : count ? 'busy' : doneFresh ? 'happy' : 'sleep',
    title: doneFresh ? '看完啦' : '',
    doneLabel: doneFresh ? lastDone.label : '',
    items: items.slice(0, 6),
    count,
    hideWindow: loadConfig().hideWindow !== false,
    updatedAt: new Date().toISOString(),
  };
}

function pushPet() { sendPet('pet:status', petSummary()); }

function setPhase(runKey, next, extra = {}) {
  const r = runOf(runKey);
  r.phase = next;
  r.phaseAt = Date.now();
  send('app:phase', Object.assign({ key: runKey, platform: r.platform, accountId: r.accountId, label: r.label, phase: next }, extra));
  pushPet();
}

function configPath() { return path.join(dataHome, 'config.json'); }
let cfgCache = null;
let cfgMtime = 0;
let cfgCheckedAt = 0;

function normalizeHost(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ? u.hostname : '';
  } catch (e) { return ''; }
}

function writeConfigFile(cfg) {
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  } catch (e) { bootLog('config write fail ' + (e && e.message)); }
}

// 旧版“每平台单账号 + 时长”迁移成 accounts[platform] = [{ id, profile, username, remark, ... }]
// 迁移出的账号沿用旧 profile 目录，之前的登录会话不丢。
function migrateConfig(cfg) {
  let changed = false;
  const old = cfg.accounts;
  const next = {};
  if (old && typeof old === 'object' && !Array.isArray(old)) {
    for (const [rawKey, val] of Object.entries(old)) {
      if (Array.isArray(val)) { next[rawKey] = val; continue; }
      changed = true;
      if (!val || typeof val !== 'object') continue;
      let platform = SITES[rawKey] ? rawKey : '';
      if (!platform) {
        for (const [sk, sv] of Object.entries(SITES)) {
          try { if (new URL(sv.origin).hostname === rawKey) platform = sk; } catch (e) {}
        }
      }
      if (!platform) platform = rawKey;
      const list = next[platform] = next[platform] || [];
      if (list.some((a) => a.profile === rawKey)) continue;
      list.push({
        id: 'legacy',
        profile: rawKey,
        username: val.username || '',
        passwordEnc: val.passwordEnc,
        passwordPlain: val.passwordPlain,
        remark: '',
      });
    }
    for (const [key, list] of Object.entries(next)) {
      const seen = new Set();
      for (const acc of list) {
        if (!acc.id || seen.has(acc.id)) { acc.id = newAccountId(); changed = true; }
        seen.add(acc.id);
        if (!acc.profile) { acc.profile = previewKey(key + '__' + acc.id); changed = true; }
      }
    }
    cfg.accounts = next;
  } else {
    cfg.accounts = {};
    changed = true;
  }
  for (const k of ['site', 'origin', 'minutes', 'username', 'passwordEnc', 'passwordPlain']) {
    if (k in cfg) { delete cfg[k]; changed = true; }
  }
  if (changed) writeConfigFile(cfg);
  return cfg;
}

function applyDefaults(cfg) {
  if (cfg.pet === undefined) cfg.pet = true;
  if (cfg.hideWindow === undefined) cfg.hideWindow = true;
  if (!['auto', 'chrome', 'msedge'].includes(cfg.browser)) cfg.browser = 'auto';
  const size = Number(cfg.petSize);
  cfg.petSize = Number.isFinite(size) ? clamp(size, 0.7, 1.5) : 1;
  const op = Number(cfg.petOpacity);
  cfg.petOpacity = Number.isFinite(op) ? clamp(op, 0.3, 1) : 1;
  const script = cfg.script && typeof cfg.script === 'object' ? cfg.script : {};
  cfg.script = {
    autoPlay: script.autoPlay !== false,
    autoNext: script.autoNext !== false,
    muted: script.muted !== false,
  };
  if (cfg.ocrAuto === undefined) cfg.ocrAuto = true;
  cfg.ocrAuto = cfg.ocrAuto !== false;
  // 登录学校：{ 平台: { id, name } }，首次自动登录成功后记住（登录页学校下拉是必填项）
  if (!cfg.schools || typeof cfg.schools !== 'object') cfg.schools = {};
  // 自定义域名：{ 域名: { name } }，和内置平台同一套读行逻辑，只是换了 origin
  if (!cfg.customSites || typeof cfg.customSites !== 'object') cfg.customSites = {};
  for (const k of Object.keys(cfg.customSites)) {
    const v = cfg.customSites[k] || {};
    const name = String(v.name || '').trim().slice(0, 24);
    cfg.customSites[k] = { name: name || k };
  }
  // 自动答题的模型配置：key 走 safeStorage 加密，明文只可能出现在没有 DPAPI 的机器上
  const ai = cfg.ai && typeof cfg.ai === 'object' ? cfg.ai : {};
  cfg.ai = {
    preset: String(ai.preset || 'deepseek'),
    format: ['openai', 'anthropic', 'gemini'].includes(ai.format) ? ai.format : 'openai',
    baseUrl: String(ai.baseUrl || ''),
    model: String(ai.model || ''),
    keyEnc: String(ai.keyEnc || ''),
    keyPlain: String(ai.keyPlain || ''),
    autoSubmit: ai.autoSubmit === true,          // 默认不自动交卷：先让人看一眼再交
    style: ANSWER_STYLES.some((x) => x.id === ai.style) ? ai.style : 'plain',
    human: ai.human !== false,                   // 真人节奏：随机停顿、逐字输入
    qMin: clamp(Number(ai.qMin) || 5, 2, 300),
    qMax: clamp(Number(ai.qMax) || 30, 3, 600),
    temperature: clamp(Number(ai.temperature) || 0.72, 0, 1.3),
    // 测试连通拉回来的真实模型列表要留在配置里，否则重启就退回写死的老名字
    models: Array.isArray(ai.models) ? ai.models.filter((s) => typeof s === 'string' && s).slice(0, 300) : [],
    modelsAt: Number(ai.modelsAt) || 0,
  };
  if (cfg.ai.qMax < cfg.ai.qMin) cfg.ai.qMax = cfg.ai.qMin;
  return cfg;
}

function loadConfig() {
  // 配置只由本进程写，10 秒内直接吃缓存：以前每次 statSync，被萌宠/状态推送带着每秒跑好几遍
  if (cfgCache && Date.now() - cfgCheckedAt < 10000) return cfgCache;
  cfgCheckedAt = Date.now();
  let mtime = 0;
  try { mtime = fs.statSync(configPath()).mtimeMs; } catch (e) {}
  if (cfgCache && mtime && mtime === cfgMtime) return cfgCache;
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch (e) { cfg = {}; }
  cfg = applyDefaults(migrateConfig(cfg));
  cfgCache = cfg;
  try { cfgMtime = fs.statSync(configPath()).mtimeMs; } catch (e) { cfgMtime = 0; }
  return cfg;
}

function saveConfig(patch) {
  const cfg = Object.assign({}, loadConfig(), patch);
  writeConfigFile(cfg);
  cfgCache = cfg;
  cfgCheckedAt = Date.now();
  try { cfgMtime = fs.statSync(configPath()).mtimeMs; } catch (e) { cfgMtime = 0; }
  return cfg;
}

function decryptAccount(acc) {
  if (!acc) return '';
  if (acc.passwordEnc) {
    try { return safeStorage.decryptString(Buffer.from(acc.passwordEnc, 'base64')); } catch (e) { return ''; }
  }
  return acc.passwordPlain || '';
}
function hasAccountPassword(acc) { return !!(acc && (acc.passwordEnc || acc.passwordPlain)); }

// —— 模型配置 ——
function encryptSecret(s) {
  const text = String(s || '');
  if (!text) return { keyEnc: '', keyPlain: '' };
  try {
    if (safeStorage.isEncryptionAvailable()) return { keyEnc: safeStorage.encryptString(text).toString('base64'), keyPlain: '' };
  } catch (e) { bootLog('ai key encrypt fail ' + (e && e.message)); }
  return { keyEnc: '', keyPlain: text };
}
function decryptSecret(ai) {
  if (!ai) return '';
  if (ai.keyEnc) {
    try { return safeStorage.decryptString(Buffer.from(ai.keyEnc, 'base64')); } catch (e) { return ''; }
  }
  return ai.keyPlain || '';
}
// 以前 DPAPI 不可用时留下的明文密码/Key：现在可用了就立刻加密并删掉明文字段
function migratePlainSecrets() {
  if (!safeStorage.isEncryptionAvailable()) return;
  const cfg = loadConfig();
  let changed = false;
  const accounts = cfg.accounts || {};
  for (const platform of Object.keys(accounts)) {
    const list = Array.isArray(accounts[platform]) ? accounts[platform] : [];
    for (const acc of list) {
      const plain = String(acc.passwordPlain || '');
      if (!plain) continue;
      try {
        acc.passwordEnc = safeStorage.encryptString(plain).toString('base64');
        delete acc.passwordPlain;
        changed = true;
      } catch (e) {}
    }
  }
  const ai = cfg.ai || {};
  if (String(ai.keyPlain || '')) {
    try {
      ai.keyEnc = safeStorage.encryptString(String(ai.keyPlain)).toString('base64');
      ai.keyPlain = '';
      changed = true;
    } catch (e) {}
  }
  if (changed) {
    saveConfig({ accounts, ai });
    bootLog('plain secrets migrated to dpapi');
  }
}
// 本地模型（Ollama / LM Studio）通常不校验 key，这种情况不算“没配置”
function aiConfigured(ai) {
  if (!ai || !ai.baseUrl || !ai.model) return false;
  if (decryptSecret(ai)) return true;
  return /^(https?:\/\/)?(127\.0\.0\.1|localhost)\b/i.test(String(ai.baseUrl));
}
function aiForRenderer() {
  const ai = loadConfig().ai;
  return {
    preset: ai.preset,
    format: ai.format,
    baseUrl: ai.baseUrl,
    model: ai.model,
    hasKey: !!decryptSecret(ai),
    autoSubmit: ai.autoSubmit,
    style: ai.style,
    human: ai.human,
    qMin: ai.qMin,
    qMax: ai.qMax,
    ready: aiConfigured(ai),
    presets: AI_PRESETS,
    // 一个月前的列表参考价值不大，各家的在售模型换得快
    models: (Array.isArray(ai.models) && ai.models.length
      && (!ai.modelsAt || Date.now() - ai.modelsAt < 30 * 86400000)) ? ai.models : [],
    styles: ANSWER_STYLES.map((s) => ({ id: s.id, label: s.label })),
    formats: [
      { id: 'openai', label: 'OpenAI 兼容' },
      { id: 'anthropic', label: 'Anthropic' },
      { id: 'gemini', label: 'Gemini' },
    ],
  };
}

// 登录学校：这套平台只对应成都文理学院，记住一次后面都用它（登录页有必选的下拉）
function schoolOf(platform) {
  const cfg = loadConfig();
  const hit = cfg.schools && cfg.schools[platform];
  return hit && hit.id ? String(hit.id) : '';
}
function saveSchool(platform, id, name) {
  if (!platform || !id) return;
  const cfg = loadConfig();
  const schools = Object.assign({}, cfg.schools || {});
  const old = schools[platform] || {};
  if (String(old.id || '') === String(id) && String(old.name || '') === String(name || '')) return;
  schools[platform] = { id: String(id), name: String(name || ''), at: new Date().toISOString() };
  saveConfig({ schools });
  log('[' + platform + '] 已记住登录学校：' + (name || id) + '（' + id + '）');
}

function childEnv(extra = {}) {
  const ocr = ocrState.state === 'ready' ? ocrState.base : '0';
  return Object.assign({}, process.env, {
    ELECTRON_RUN_AS_NODE: '1',
    CDCAS_DATA_HOME: dataHome,
    CDCAS_OCR: ocrEnabled() ? ocr : '0',
    CDCAS_OCR_MANAGED: '1',
    CDCAS_OCR_HOME: ocrState.home || '',
    CDCAS_CLOAK_MAIN: '1',              // 隐身守护由主进程统一持有，引擎不再各拉一份 PowerShell
    CDCAS_HUB: hub.url,                  // 本地 RPC：会话快照加解密
    CDCAS_HUB_TOKEN: hub.token,
  }, extra);
}

function onFrame(key, payload) {
  try {
    // 非焦点账号的帧不解析：base64 一帧几十 KB，JSON.parse 纯属白烧 CPU。
    // 子进程那边已经收到 @@live 0 停了推流，这里只是兜住切换瞬间迟到的几帧。
    if (key !== focusKey) {
      lastFrameAt.set(key, Date.now());
      return;
    }
    const f = JSON.parse(payload);
    if (!f || !f.b64) return;
    lastFrameAt.set(key, Date.now());
    // 转成二进制再发：Electron 结构克隆直接传 Uint8Array，比 base64 字符串少 1/3 体积，
    // 渲染端也用 Blob + createImageBitmap 解码，不再每帧拼 data URL / 重新布局 <img>。
    const bytes = Buffer.from(f.b64, 'base64');
    send('app:frame', { key, w: f.w || 0, h: f.h || 0, bytes, at: Date.now() });
  } catch (e) {}
}

// 子进程回传：@@frame 画面；@@win 显示/隐藏窗口的结果（守护进程执行完才回复）；其余当日志
const winWaiters = new Map();   // runKey -> [{ resolve, reject }]
const childTails = new Map();   // runKey -> 最近几行输出（异常退出时打到日志，方便定位）
function wireChild(proc, key) {
  if (proc.stdout) proc.stdout.setEncoding('utf8');
  if (proc.stderr) proc.stderr.setEncoding('utf8');
  // 子进程退出后管道会 EPIPE：写 stdin / 读 stdout 都必须挂 error 处理，
  // 否则会变成一个未捕获异常把主进程带崩（表现为"开着开着整个窗口消失"）
  const swallow = (where) => (e) => { try { bootLog(where + ' ' + (e && e.message)); } catch (err) {} };
  if (proc.stdin) proc.stdin.on('error', swallow('child stdin error'));
  if (proc.stdout) proc.stdout.on('error', swallow('child stdout error'));
  if (proc.stderr) proc.stderr.on('error', swallow('child stderr error'));
  let buf = '';
  const onData = (chunk) => {
    buf += chunk;
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith('@@frame ')) onFrame(key, line.slice(8));
      else if (line.startsWith('@@win ')) {
        const ok = line.slice(6).trim() === 'ok';
        const q = winWaiters.get(key);
        if (q && q.length) q.shift().resolve(ok);
      }
      else if (line.trim()) {
        log('[' + key + '] ' + line.trim());
        const tail = childTails.get(key) || [];
        tail.push(line.trim().slice(0, 200));
        while (tail.length > 6) tail.shift();
        childTails.set(key, tail);
      }
    }
    if (buf.length > 2 * 1024 * 1024) buf = '';
  };
  if (proc.stdout) proc.stdout.on('data', onData);
  if (proc.stderr) proc.stderr.on('data', onData);
  proc.on('exit', () => {
    const q = winWaiters.get(key);
    if (q && q.length) { q.splice(0).forEach((w) => w.resolve(false)); }
  });
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  else { try { process.kill(pid, 'SIGKILL'); } catch (e) {} }
}

function writeProc(proc, line) {
  try { if (proc && proc.stdin && proc.stdin.writable) proc.stdin.write(line + '\n'); } catch (e) {}
}
function setLive(runKey, on) {
  const r = runs.get(runKey);
  const ex = examRuns.get(runKey);
  const proc = (ex && ex.child) || (r && (r.engine || r.loginProc));
  if (proc) writeProc(proc, '@@live ' + (on ? '1' : '0'));
}
// 预览焦点：只有当前选中的账号持续推流，其余账号暂停 screencast，省 CPU/内存/IPC
function setFocus(key) {
  key = String(key || '');
  if (key === focusKey) return;
  focusKey = key;
  if (key) lastFocusKey = key;
  for (const k of runs.keys()) setLive(k, k === key);
}

function ocrEnabled() { return loadConfig().ocrAuto !== false; }

// OCR 起不来时把 Python 的真实报错留下来：干净机器上最常见的是缺 VC++ 运行库，
// 这时进程连 stderr 都不会有，只有退出码（0xC0000135）。诊断结果写进 logs/ocr-diag.log，
// 界面上也能直接看到第一行，不用再猜"是不是少东西"。
async function diagnoseOcr(home) {
  if (!home) return '';
  try {
    const p = await probeRuntime(home);
    const text = [
      'time: ' + new Date().toISOString(),
      'home: ' + home,
      'ok: ' + p.ok,
      'stdout: ' + String(p.out || '').trim(),
      'stderr: ' + String(p.err || '').trim(),
      '',
    ].join('\n');
    fs.mkdirSync(path.join(dataHome, 'logs'), { recursive: true });
    fs.appendFileSync(path.join(dataHome, 'logs', 'ocr-diag.log'), text + '\n');
    bootLog('ocr diag ok=' + p.ok + ' err=' + String(p.err || '').replace(/\s+/g, ' ').slice(0, 180));
    if (p.ok) return '';
    const lines = String(p.err || p.out || '').trim().split(/\r?\n/).filter(Boolean);
    return (lines[lines.length - 1] || '').slice(0, 180);
  } catch (e) {
    bootLog('ocr diag fail ' + (e && e.message));
    return '';
  }
}

function setOcrState(patch) {
  ocrState = Object.assign({}, ocrState, patch);
  bootLog('ocr state=' + ocrState.state + ' base=' + ocrState.base + ' reason=' + (ocrState.reason || ''));
  send('app:ocr', { state: ocrState.state, base: ocrState.base, reason: ocrState.reason });
}

// OCR 运行时目录：随包解压目录优先；开发态由 ocr.mjs 决定（仓库 ocr/ 或从 build zip 解压到 .userdata/ocr-dev）
function ocrHome() {
  if (process.env.CDCAS_OCR_HOME && ocrHomeUsable(process.env.CDCAS_OCR_HOME)) return process.env.CDCAS_OCR_HOME;
  if (bundledOcr && ocrHomeUsable(bundledOcr)) return bundledOcr;
  return resolveOcrHome() || '';
}

// 软件一打开就拉起 OCR，登录/连播时直接可用：
// 1) 默认端口已有健康服务（外部启动的、或上次没退干净）→ 直接复用，不托管、退出时不关
// 2) 否则解压随包运行时，挑一个空闲端口（默认 8899 被占就换）拉起服务，等 /health 就绪
// 失败不缓存：下次启动账号或点「重试」时再来一遍
async function startOcr(force = false) {
  if (!ocrEnabled()) {
    setOcrState({ state: 'off', base: '', home: '', reason: 'disabled', pid: 0, owned: false });
    return { ok: false, disabled: true };
  }
  if (ocrPromise && !force) return ocrPromise;
  // 已经就绪就直接复用：重复走一遍健康检查会把 owned/pid 覆盖成“外部服务”，退出时就不关自己拉起的服务了
  if (!force && ocrState.state === 'ready' && ocrState.base) {
    return { ok: true, base: ocrState.base, started: false, owned: !!ocrState.owned };
  }
  setOcrState({ state: 'starting', reason: '' });
  ocrPromise = (async () => {
    try {
      if (app.isPackaged) await ensureBundledOcr();
      const base = ocrBase();
      const health = await ocrHealth(base, 1500);
      // 只复用确认是 ddddocr 且通过鉴权的服务：任何在本机“碰巧”回 true 的端口都不认
      if (health.ok && health.json && health.json.engine === 'ddddocr') {
        process.env.CDCAS_OCR = base;
        setOcrState({ state: 'ready', base, home: ocrState.home || process.env.CDCAS_OCR_HOME || '', reason: '', pid: 0, owned: false });
        log('OCR：已连接 ' + base + '（外部服务，复用）');
        return { ok: true, base, started: false };
      }
      const home = ocrHome();
      if (!home) {
        setOcrState({ state: 'error', base: '', reason: '缺少 OCR 运行时（ocr-runtime.zip）' });
        log('OCR：缺少运行时，自动验证码不可用');
        return { ok: false, reason: 'missing-runtime' };
      }
      const port = await freePort('127.0.0.1', 8899);
      const r = await startOcrServer({ home, port, waitMs: 90000, dataHome });
      if (!r.ok) {
        const why = await diagnoseOcr(home);
        const reason = (r.reason || '启动失败') + (why ? '：' + why : '');
        setOcrState({ state: 'error', base: r.base, home, reason, pid: 0, owned: false });
        log('OCR：启动失败（' + reason + '），详细见 logs/ocr-diag.log');
        return Object.assign({}, r, { reason });
      }
      process.env.CDCAS_OCR = r.base;
      process.env.CDCAS_OCR_HOME = home;
      setOcrState({ state: 'ready', base: r.base, home, reason: '', pid: r.pid || 0, owned: true });
      log('OCR：已启动 ' + r.base + '（' + Math.round((r.ms || 0) / 1000) + ' 秒）' + (port !== 8899 ? '，默认端口被占用，已换端口' : ''));
      return r;
    } catch (e) {
      setOcrState({ state: 'error', reason: 'exception: ' + (e && e.message || e), pid: 0, owned: false });
      log('OCR：异常 ' + (e && e.message || e));
      return { ok: false, reason: 'exception' };
    } finally {
      ocrPromise = null;
    }
  })();
  return ocrPromise;
}

function stopOcr() {
  if (ocrState.owned && ocrState.pid) killPid(ocrState.pid);
  ocrPromise = null;
  setOcrState({ state: 'off', base: '', home: '', reason: 'disabled', pid: 0, owned: false });
  delete process.env.CDCAS_OCR;
  log('OCR：已关闭');
}

function ocrForRenderer() {
  return { state: ocrState.state, base: ocrState.base, reason: ocrState.reason };
}

// 启动自检：逐个账号试解密码。解不开的（数据目录/应用名变更导致密钥不匹配），用历史数据目录里的
// 旧 Local State 当密钥解回明文，再用当前密钥重新加密写回——账号、登录记录、备注全部保留。
async function selfCheckVault() {
  if (!safeStorage.isEncryptionAvailable()) return;
  const cfg = loadConfig();
  const locked = [];
  for (const [platform, list] of Object.entries(cfg.accounts || {})) {
    for (const acc of list || []) {
      if (!acc || !acc.passwordEnc) continue;
      try { safeStorage.decryptString(Buffer.from(acc.passwordEnc, 'base64')); }
      catch (e) { locked.push({ platform, acc }); }
    }
  }
  let recovered = 0;
  const currentKey = readKeyOf(app.getPath('userData'));
  if (locked.length) {
    const exeDir = path.dirname(app.getPath('exe'));
    const dirs = [dataHome, path.join(exeDir, DATA_DIR_NAME), ...LEGACY_DATA_DIRS.map((n) => path.join(exeDir, n)), ...legacyAppDataDirs(app.getPath('appData'))];
    const candidates = keyCandidates(dirs).filter((c) => c.key !== currentKey);
    bootLog('vault: ' + locked.length + ' 个账号密码解不开，候选密钥 ' + candidates.length + ' 个');
    for (const c of candidates) {
      const plain = await probeDecrypt(path.join(c.dir, 'Local State'), locked.map((l) => l.acc.passwordEnc));
      if (!plain) continue;
      const still = [];
      locked.forEach((l, i) => {
        const p = plain[i];
        if (p == null || !p) { still.push(l); return; }
        try {
          l.acc.passwordEnc = safeStorage.encryptString(p).toString('base64');
          delete l.acc.passwordPlain;
          recovered += 1;
        } catch (e) { still.push(l); }
      });
      locked.length = 0;
      locked.push(...still);
      if (!locked.length) break;
    }
    if (recovered) {
      writeConfigFile(cfg);
      log('账号密码已按旧密钥自动恢复（' + recovered + ' 个），账号无需重录');
    }
    if (locked.length) {
      log('有 ' + locked.length + ' 个账号的旧密码解不开，沿用已保存的登录记录继续运行；需要时在账号设置里重录密码');
    }
  }
  for (const l of locked) lockedKeys.add(runKeyOf(l.platform, l.acc));
  bootLog('vault: locked=' + locked.length + ' recovered=' + recovered);
  if (locked.length || recovered) send('app:refresh', {});
}

function runLogin(platform, acc, pass, runKey) {
  return new Promise((resolve) => {
    const r = runOf(runKey);
    const cfg = loadConfig();
    const env = childEnv({
      CDCAS_PROFILE: runKey,
      CDCAS_HIDDEN: cfg.hideWindow !== false ? '1' : '0',
      CDCAS_BROWSER: cfg.browser || 'auto',
      CDCAS_SCHOOL: schoolOf(platform),
    });
    // stdio 带 ipc：账号密码走匿名管道，不写文件、不进环境变量（Chrome 也就继承不到）
    const child = spawn(process.execPath, [path.join(engineDir, 'login.mjs'), platform], {
      cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    r.loginProc = child;
    wireChild(child, runKey);
    setLive(runKey, runKey === focusKey);
    cloakTarget(runKey, { parent: child.pid }).then(() => {
      if (hiddenNow()) cloakHide(runKey);
    });
    child.on('message', (m) => {
      if (!m) return;
      if (m.t === 'school') { saveSchool(platform, m.id, m.name); return; }
      if (m.t !== 'auth-ready') return;
      try { child.send({ t: 'auth', user: (acc && acc.username) || '', pass: pass || '', school: schoolOf(platform) }); } catch (e) {}
    });
    // 登录进程卡死（例如验证码页一直没人处理）时不能无限挂着：10 分钟强制收尾
    const watchdog = setTimeout(() => {
      if (r.loginProc !== child) return;
      log('[' + runKey + '] 登录超过 10 分钟未完成，结束登录进程重试');
      try { killTree(child.pid); } catch (e) {}
    }, 10 * 60 * 1000);
    child.on('exit', (code) => { clearTimeout(watchdog); r.loginProc = null; resolve(code == null ? 1 : code); });
    child.on('error', (e) => { clearTimeout(watchdog); log('[' + runKey + '] 登录进程启动失败：' + e.message); r.loginProc = null; resolve(1); });
  });
}
function hiddenNow() { return loadConfig().hideWindow !== false; }

async function stopRecordsFor(runKey) {
  const child = recordsProc.get(runKey);
  if (!child) return;
  log('[' + runKey + '] 先停掉正在读取学习记录的进程，把浏览器让给刷课');
  recordsKilled.add(runKey);
  try { killTree(child.pid); } catch (e) {}
  for (let i = 0; i < 25 && recordsProc.has(runKey); i++) await new Promise((r) => setTimeout(r, 200));
}

async function beginRun(platform, accountId) {
  const cfg0 = loadConfig();
  const acc = accountOf(cfg0, platform, accountId);
  if (!acc) {
    log('[' + platform + '] 账号不存在，取消启动');
    return;
  }
  const runKey = runKeyOf(platform, acc);
  // 同一个账号的考试窗口开着时不能同时刷课：两个 Chrome 用一份 profile 会互相抢锁
  if (examRuns.has(runKey)) await stopExamRun(runKey, '开始刷课');
  await stopRecordsFor(runKey);
  const r = runOf(runKey, {
    platform,
    accountId,
    label: acc.remark || acc.username || '',
    username: acc.username || '',
  });
  try {
    if (r.stopping) { setPhase(runKey, 'idle'); finishRun(runKey); return; }
    r.startedAt = Date.now();
    setPhase(runKey, 'preparing');
    log('[' + runKey + '] 站点：' + platform);
    await startOcr();
    if (r.stopping) { setPhase(runKey, 'idle'); finishRun(runKey); return; }
    const accNow = accountOf(loadConfig(), platform, accountId);
    if (!accNow) { log('[' + runKey + '] 账号已被删除，取消启动'); setPhase(runKey, 'idle'); finishRun(runKey); return; }

    setPhase(runKey, 'login');
    // 密码解不开时不清账号：留空密码走「复用会话 / 在预览里手动登录」，登录记录仍在
    const pass = lockedKeys.has(runKey) ? '' : decryptAccount(accNow);
    // 有会话快照就直接复用：引擎（反正要启动）会先访问课程页校验登录态，
    // 真失效会以退出码 3 回来，那时 forceLogin 已置位，再走完整登录。
    // 不再因为"快照超过 30 分钟"就多开一个 login 进程——那等于每次启动都冷启两次 Chrome。
    const reuseSession = !r.forceLogin && stateAge(runKey) < SESSION_TTL;
    if (reuseSession) {
      log('[' + runKey + '] 会话快照较新，跳过登录窗口');
      setPhase(runKey, 'starting');
    } else {
      log('[' + runKey + '] 检查登录状态…');
      await cloakTarget(runKey, { path: profileDirOf(runKey) });
      if (hiddenNow()) cloakHide(runKey);
      const code0 = await runLogin(platform, accNow, pass, runKey);
      let code = code0;
      if (r.stopping || code === 4) { setPhase(runKey, 'idle'); finishRun(runKey); return; }
      // 登录失败（验证码抖动、页面慢）先自己再试一次，别急着把用户叫来处理
      if (code === 3 && pass) {
        log('[' + runKey + '] 首次登录未成功，10 秒后自动再试一次');
        for (let i = 0; i < 10 && !r.stopping; i++) await new Promise((rr) => setTimeout(rr, 1000));
        if (!r.stopping) code = await runLogin(platform, accNow, pass, runKey);
        if (r.stopping || code === 4) { setPhase(runKey, 'idle'); finishRun(runKey); return; }
      }
      if (code !== 0) {
        r.reason = lockedKeys.has(runKey) ? '密码需要重新输入（数据目录变更），账号和登录记录都保留' : '自动登录未完成';
        setPhase(runKey, 'need-login', { code });
        log('[' + runKey + '] 自动登录未完成（' + code + '）');
        finishRun(runKey, code);
        return;
      }
      r.forceLogin = false;
    }

    try { fs.rmSync(stopFlagFor(runKey), { force: true }); } catch (e) {}
    setPhase(runKey, 'starting');
    const cfg = loadConfig();
    r.engine = spawn(process.execPath, [
      path.join(engineDir, 'run-course.mjs'), platform,
    ], {
      cwd: root,
      env: childEnv({
        CDCAS_PROFILE: runKey,
        CDCAS_HIDDEN: cfg.hideWindow !== false ? '1' : '0',
        CDCAS_BROWSER: cfg.browser || 'auto',
        CDCAS_SCRIPT_CFG: JSON.stringify(cfg.script || {}),
        CDCAS_SCHOOL: schoolOf(platform),
      }),
      windowsHide: true,
      // stdio 带 ipc：引擎在运行中发现登录失效时，可以向主进程要一次账号密码就地重登
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    wireChild(r.engine, runKey);
    r.engine.on('message', (m) => {
      if (!m) return;
      if (m.t === 'school') { saveSchool(platform, m.id, m.name); return; }
      if (m.t !== 'auth-ready') return;
      const c = loadConfig();
      const a = accountOf(c, platform, accountId);
      const p = (a && !lockedKeys.has(runKey) && decryptAccount(a)) || '';
      try { r.engine.send({ t: 'auth', user: (a && a.username) || '', pass: p, school: schoolOf(platform) }); } catch (e) {}
    });
    setLive(runKey, runKey === focusKey);
    cloakTarget(runKey, { path: profileDirOf(runKey), parent: r.engine.pid }).then(() => {
      if (hiddenNow()) cloakHide(runKey);
    });
    r.engine.on('exit', (exitCode) => {
      r.engine = null;
      log('[' + runKey + '] 连播引擎退出（' + exitCode + '）');
      if (exitCode) {
        const tail = childTails.get(runKey) || [];
        if (tail.length) log('[' + runKey + '] 退出前的输出：' + tail.join(' / '));
      }
      childTails.delete(runKey);
      if (r.stopping) { r.stopping = false; setPhase(runKey, 'idle'); finishRun(runKey, -1); return; }
      if (exitCode === 3 && r.restarts < 3) {
        r.restarts += 1;
        r.forceLogin = true;   // 会话确实失效：下一次必须完整登录，不能再跳
        log('[' + runKey + '] 登录态失效，自动重登后继续（第 ' + r.restarts + ' 次）');
        const c = loadConfig();
        const a = accountOf(c, platform, accountId);
        if (hasAccountPassword(a) && decryptAccount(a)) setTimeout(() => { if (!r.stopping) beginRun(platform, accountId); }, 2500);
        else { setPhase(runKey, 'need-login'); finishRun(runKey, exitCode); }
        return;
      }
      setPhase(runKey, exitCode === 0 ? 'idle' : 'error', { code: exitCode });
      if (exitCode === 0) lastDone = { at: Date.now(), label: r.label || r.username || '' };
      finishRun(runKey, exitCode);
    });
    r.engine.on('error', (e) => {
      log('[' + runKey + '] 引擎启动失败：' + e.message);
      r.engine = null;
      setPhase(runKey, 'error', { code: -1 });
      finishRun(runKey, -1);
    });
    setPhase(runKey, 'running');
    log('[' + runKey + '] 已启动连播引擎');
  } catch (e) {
    log('[' + runKey + '] 启动失败：' + (e && e.message || e));
    setPhase(runKey, 'error', { code: -1 });
    finishRun(runKey, -1);
  }
}

// 不设并发上限：账号数量由用户自己决定，排队逻辑保留但永不触发
function maxConcurrent() {
  return Infinity;
}
function busyCount() {
  let n = 0;
  for (const r of runs.values()) {
    if (r.engine || r.loginProc) { n += 1; continue; }
    if (r.phase === 'preparing' || r.phase === 'login' || r.phase === 'starting' || r.phase === 'running' || r.phase === 'stopping') n += 1;
  }
  return n;
}
function queueIndex(platform, accountId) {
  return pendingQueue.findIndex((x) => x.platform === platform && x.accountId === accountId);
}
function drainQueue() {
  const cap = maxConcurrent();
  while (pendingQueue.length && busyCount() < cap) {
    const item = pendingQueue.shift();
    const acc = accountOf(loadConfig(), item.platform, item.accountId);
    if (!acc) continue;
    const runKey = runKeyOf(item.platform, acc);
    const r = runs.get(runKey);
    if (!r || r.stopping || r.phase !== 'queued') continue;
    startAccount(item.platform, item.accountId, { fromQueue: true });
  }
}

function startAccount(platform, accountId, opts = {}) {
  const cfg = loadConfig();
  const acc = accountOf(cfg, platform, accountId);
  if (!acc) return { ok: false, error: '账号不存在' };
  const runKey = runKeyOf(platform, acc);
  const cur = runs.get(runKey);
  if (cur && (cur.phase === 'queued' || activeRun(runKey) || (ACTIVE_PHASES.includes(cur.phase) && !cur.stopping))) {
    return { ok: false, busy: true };
  }
  // 同平台允许不同账号各开一个窗口；同一个学号只允许跑一份
  const dup = [...runs].find(([k, rr]) => k !== runKey
    && rr.platform === platform
    && rr.username && acc.username
    && rr.username.toLowerCase() === acc.username.toLowerCase()
    && (rr.engine || rr.loginProc || (ACTIVE_PHASES.includes(rr.phase) && !rr.stopping)));
  if (dup) {
    log('[' + runKey + '] 同平台同学号已在运行，拒绝重复启动');
    return { ok: false, duplicate: true, error: '同平台同学号已在运行' };
  }
  if (!acc.username || !hasAccountPassword(acc)) {
    const r = runOf(runKey, { platform, accountId, label: acc.remark || acc.username || '', username: acc.username || '' });
    r.phase = 'need-account';
    r.phaseAt = Date.now();
    r.reason = '请先保存学号和密码';
    send('app:phase', { key: runKey, platform, accountId, phase: 'need-account', reason: r.reason });
    pushPet();
    return { ok: false, needAccount: true, platform, accountId };
  }
  // 密钥不匹配（数据目录变更）时不要求删账号：保留账号与登录记录，先按已有会话跑；会话失效再在预览里手动登录
  if (!decryptAccount(acc)) lockedKeys.add(runKey);
  else lockedKeys.delete(runKey);
  const r = runOf(runKey, {
    platform,
    accountId,
    label: acc.remark || acc.username || '',
    username: acc.username || '',
  });
  r.stopping = false;
  r.restarts = 0;
  r.forceLogin = false;
  r.reason = '';
  // 不限制并发：每个账号各开一个窗口，想同时跑几个就跑几个
  setPhase(runKey, 'preparing');
  beginRun(platform, accountId);
  return { ok: true, runKey };
}

// 全部运行：同平台的每个账号各开一个窗口并发（平台只禁止同一个学号重复开）
function startAll(platform) {
  const cfg = loadConfig();
  const accounts = accountsOf(cfg, platform);
  if (!accounts.length) return { ok: false, needAccount: true, platform, empty: true };
  let started = 0;
  let skipped = 0;
  let busy = 0;
  let queued = 0;
  for (const acc of accounts) {
    if (!acc.username || !hasAccountPassword(acc)) { skipped += 1; continue; }
    const res = startAccount(platform, acc.id);
    if (res.ok) { started += 1; if (res.queued) queued += 1; }
    else if (res.busy) busy += 1;
    else skipped += 1;
  }
  if (!started && !busy) {
    const noPass = accounts.find((a) => !a.username || !hasAccountPassword(a));
    return { ok: false, needAccount: true, platform, accountId: noPass ? noPass.id : '' };
  }
  return { ok: true, started, skipped, busy, queued };
}

function finishRun(runKey, exitCode) {
  const r = runs.get(runKey);
  if (!r) return;
  windowShown.delete(runKey);
  const c = cloak;
  if (c) c.drop(runKey).catch(() => {});
  if (exitCode === 0) lastDone = { at: Date.now(), label: r.label || r.username || '' };
  // 引擎可能没走完收尾就被系统结束（崩溃/任务管理器/断电）：这个账号的浏览器若还在，
  // 它就没人管了，窗口会停在屏幕左上角。这里按 profile 精确清一次，不动别的账号。
  killOrphanBrowsers({ onlyProfile: profileDirOf(runKey), log: bootLog })
    .then((res) => { if (res && res.killed) log('[' + runKey + '] 已清理残留浏览器 ' + res.killed + ' 个'); })
    .catch(() => {});
  pushPet();
  flushPendingRecords(runKey);
  setTimeout(drainQueue, 0);
}

function stopRun(runKey) {
  const r = runs.get(runKey);
  // 考试窗口独立于刷课引擎：点停止就是明确要关掉它
  if (examRuns.has(runKey)) {
    stopExamRun(runKey, '手动停止');
    if (r) { r.stopping = false; setPhase(runKey, 'idle'); }
    return;
  }
  if (!r) return;
  const qi = pendingQueue.findIndex((x) => x.runKey === runKey);
  if (qi >= 0) pendingQueue.splice(qi, 1);
  if (r.phase === 'queued' && !r.engine && !r.loginProc) {
    r.stopping = true;
    setPhase(runKey, 'idle');
    log('[' + runKey + '] 已取消排队');
    finishRun(runKey, -1);
    return;
  }
  if (!activeRun(runKey)) {
    // 进程还没起来也要能取消：beginRun 在 await 之后会检查 stopping
    r.stopping = true;
    setPhase(runKey, 'idle');
    return;
  }
  r.stopping = true;
  setPhase(runKey, 'stopping');
  const stopFlag = stopFlagFor(runKey);
  const writeFlag = () => {
    try {
      fs.mkdirSync(path.dirname(stopFlag), { recursive: true });
      fs.writeFileSync(stopFlag, '1');
    } catch (e) {}
  };
  writeFlag();
  // 子进程启动时会清掉旧的停止标志；停止期间持续重写，避免启动瞬间的竞态
  const keepFlag = setInterval(() => {
    if (!r.stopping) { clearInterval(keepFlag); return; }
    writeFlag();
  }, 500);
  log('[' + runKey + '] 已请求停止，等待浏览器关闭…');
  setTimeout(() => {
    clearInterval(keepFlag);
    if (r.engine) { log('[' + runKey + '] 优雅停止超时，强制结束引擎'); killTree(r.engine.pid); }
    if (r.loginProc) { log('[' + runKey + '] 优雅停止超时，强制结束登录进程'); killTree(r.loginProc.pid); }
  }, 15000);
}

function stopAll(platform) {
  let stopped = 0;
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i].platform === platform) pendingQueue.splice(i, 1);
  }
  for (const [runKey, r] of runs) {
    if (r.platform !== platform) continue;
    if (r.phase === 'queued') { stopped += 1; stopRun(runKey); continue; }
    if (r.engine || r.loginProc || (ACTIVE_PHASES.includes(r.phase) && !r.stopping)) {
      stopped += 1;
      stopRun(runKey);
    }
  }
  // 考试窗口一起收掉（它的浏览器是隐藏的，不点停止会一直挂着）
  for (const [runKey, ex] of [...examRuns]) {
    if (ex.platform !== platform) continue;
    stopped += 1;
    stopExamRun(runKey, '全部停止');
  }
  return { ok: true, stopped };
}

function stopAccount(platform, accountId) {
  const acc = accountOf(loadConfig(), platform, accountId);
  if (!acc) return { ok: true };
  const runKey = runKeyOf(platform, acc);
  const r = runs.get(runKey);
  if (r && (r.phase === 'queued' || activeRun(runKey) || (ACTIVE_PHASES.includes(r.phase) && !r.stopping))) stopRun(runKey);
  // 考试交完卷后按钮也是「停止」：这里把它那个隐藏的浏览器一起收掉
  if (examRuns.has(runKey)) stopExamRun(runKey, '手动停止');
  return { ok: true };
}

function startFlow(p) {
  const platform = String((p && p.platform) || '');
  if (!platform) return { ok: false, error: '缺少平台' };
  if (!validPlatform(platform)) return { ok: false, error: '不支持的平台' };
  if (p.accountId) return startAccount(platform, p.accountId);
  return startAll(platform);
}

function stopFlow(p) {
  const platform = String((p && p.platform) || '');
  if (!platform) return { ok: false, error: '缺少平台' };
  if (!validPlatform(platform)) return { ok: false, error: '不支持的平台' };
  if (p.accountId) return stopAccount(platform, p.accountId);
  return stopAll(platform);
}

function pollStatus() {
  let files = [];
  try { files = fs.readdirSync(path.join(dataHome, 'logs')).filter((f) => /^status-.+\.json$/.test(f)); } catch (e) { return; }
  let changed = false;
  for (const f of files) {
    const full = logsPath(f);
    const key = f.replace(/^status-/, '').replace(/\.json$/, '');
    let st = null;
    try { st = fs.statSync(full); } catch (e) { continue; }
    const cached = statusCache.get(key);
    if (cached && cached.mtime === st.mtimeMs) continue;
    let raw = '';
    try { raw = fs.readFileSync(full, 'utf8'); } catch (e) { continue; }
    if (cached && cached.raw === raw) { cached.mtime = st.mtimeMs; continue; }
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { continue; }
    const r = runs.get(key);
    if (r && r.startedAt && Date.parse(data.updatedAt || 0) < r.startedAt - 5000) continue;
    // 引擎已经正常播起来了，说明这一轮登录是好的：把"自动重登次数"清零，
    // 否则一天里断断续续失效三次后就再也不会自动重登了
    if (r && r.restarts && /^(playing|course-record|node-done|course-done|course-partial)$/.test(String(data.state || ''))) {
      r.restarts = 0;
    }
    statusCache.set(key, { raw, obj: data, mtime: st.mtimeMs });
    send('app:status', { key, data });
    changed = true;
  }
  if (changed) pushPet();
}

// —— 学习记录（真实抓取）——
// 引擎跑完就关浏览器，"全部完成"只是引擎自己的判定。这里另开一个短线进程，
// 用同一个 profile 的登录态回平台把「学习记录」原样抓回来，界面才有据可查。
const recordsCache = new Map();      // runKey -> { at, data }
const recordsLoading = new Map();    // runKey -> { since, stage, i, total, text }
const recordsProc = new Map();       // runKey -> child
const recordsWanted = new Set();     // 界面打开过的账号：跑完自动刷新
const recordsPending = new Set();    // 运行中的账号：等引擎退了再抓（profile 被占用）
const recordsQueue = [];             // 并发上限外的排队（纯 HTTP 很轻，只有回退浏览器才吃内存）
const recordsKilled = new Set();     // 被主动停掉的抓取（开跑前让路，不算失败）
const recordsFailAt = new Map();     // runKey -> 上次失败时间：失败后 15 秒内不自动重试，别把平台刷成风控
const RECORDS_MAX = Infinity;        // 不限并发：账号之间互不相干，一个账号也就几门课，排队只会更慢

const recordsFile = (runKey) => logsPath('records-' + previewKey(runKey) + '.json');

function accountByRunKey(runKey) {
  const cfg = loadConfig();
  for (const platform of platformKeys(cfg)) {
    for (const acc of accountsOf(cfg, platform)) {
      if (runKeyOf(platform, acc) === runKey) return { platform, acc };
    }
  }
  return null;
}

function loadRecordsDisk(runKey) {
  if (recordsCache.has(runKey)) return recordsCache.get(runKey);
  try {
    const data = JSON.parse(fs.readFileSync(recordsFile(runKey), 'utf8'));
    const rec = { at: Date.parse(data.fetchedAt || 0) || fs.statSync(recordsFile(runKey)).mtimeMs, data };
    recordsCache.set(runKey, rec);
    return rec;
  } catch (e) { return null; }
}

// —— 引擎实时快照（logs/live-<runKey>.json）——
// 引擎每读一次学习记录就把课程快照写盘，这里合并进缓存：面板显示的永远是
// 正在跑的那个浏览器里的真实数据，不需要另开浏览器，也就不会同账号互踢。
const liveMtimes = new Map();
const liveWrites = new Map();     // runKey -> 上次把 live 结果落盘的时间（避免每节都写文件）
// 只认平台卡片上的「学习进度」，不再自己按节数折算——平台显示才是权威
function summarizeRecords(courses) {
  const full = courses.filter((c) => c && c.ok !== false && Number(c.cardProgress) >= 100).length;
  return {
    courses: courses.length,
    fullCourses: full,
    complete: courses.length > 0 && full === courses.length,
  };
}

function mergeLiveRecords(runKey, live) {
  const cur = recordsCache.get(runKey);
  const base = cur && cur.data && Array.isArray(cur.data.courses) ? cur.data : null;
  const map = new Map();
  for (const c of (base ? base.courses : [])) map.set(String(c.courseId), c);
  for (const c of live.courses || []) map.set(String(c.courseId), c);
  const courses = Array.from(map.values());
  const summary = summarizeRecords(courses);
  const data = Object.assign({}, base || {}, {
    ok: true,
    live: true,
    platform: live.platform,
    platformName: live.platformName,
    origin: live.origin,
    account: live.account,
    fetchedAt: live.fetchedAt || new Date().toISOString(),
    summary,
    courses,
  });
  const rec = { at: Date.parse(data.fetchedAt) || Date.now(), data };
  recordsCache.set(runKey, rec);
  // 顺手落盘（最多 30 秒一次）：重启后不用再开浏览器也能看到最近一次的真实进度
  const last = liveWrites.get(runKey) || 0;
  if (Date.now() - last > 30000) {
    liveWrites.set(runKey, Date.now());
    try { fs.writeFileSync(recordsFile(runKey), JSON.stringify(data)); } catch (e) {}
  }
  send('records:update', { runKey, at: rec.at, data, live: true });
  return rec;
}

function pollLiveRecords() {
  let files = [];
  try { files = fs.readdirSync(path.join(dataHome, 'logs')).filter((f) => /^live-.+\.json$/.test(f)); } catch (e) { return; }
  for (const f of files) {
    const full = logsPath(f);
    const key = f.replace(/^live-/, '').replace(/\.json$/, '');
    let st = null;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (liveMtimes.get(key) === st.mtimeMs) continue;
    let live = null;
    try { live = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { continue; }
    liveMtimes.set(key, st.mtimeMs);
    if (!live || !live.ok || !Array.isArray(live.courses) || !live.courses.length) continue;
    mergeLiveRecords(key, live);
  }
}

// 已经全部学完的账号不必再抓：平台记录不会因为"再抓一次"变多，白跑还给平台添流量
function recordsAllDone(runKey) {
  const rec = loadRecordsDisk(runKey);
  const sum = rec && rec.data && rec.data.summary;
  return !!(sum && sum.courses > 0 && sum.complete);
}

function recordsState(runKey) {
  const loading = recordsLoading.get(runKey);
  return {
    runKey,
    loading: !!loading,
    progress: loading ? { stage: loading.stage, i: loading.i, total: loading.total, text: loading.text } : null,
    queued: recordsPending.has(runKey) || recordsQueue.indexOf(runKey) >= 0,
    at: (loadRecordsDisk(runKey) || {}).at || 0,
  };
}

// 抓取一个账号：纯 HTTP，不占浏览器；运行中先让引擎把会话落盘
async function refreshRecords(runKey, opts = {}) {
  if (!runKey) return;
  if (process.env.CDCAS_DEBUG_RECORDS === '1') {
    const st = (new Error().stack || '').split('\n').slice(2, 4).map((x) => x.trim()).join(' <- ');
    bootLog('[records] refresh ' + runKey + ' why=' + (opts.why || '') + ' ' + st);
  }
  if (recordsProc.has(runKey)) return;                 // 已经在抓了
  if (!opts.force && Date.now() - (recordsFailAt.get(runKey) || 0) < 15000) return;
  const hit = accountByRunKey(runKey);
  if (!hit) return;
  // 已全部学完：不再自动抓（用户手动点刷新才算强制）
  if (!opts.force && recordsAllDone(runKey)) return;
  // 运行中也能读：先让引擎把当前会话落盘，再走纯 HTTP，不碰 profile
  const running = activeRun(runKey);
  if (running) await dumpRunState(runKey);
  recordsPending.delete(runKey);
  // 每个账号一个独立进程，彼此不阻塞；只有账号特别多时才排到上限
  if (recordsProc.size >= RECORDS_MAX) {
    if (recordsQueue.indexOf(runKey) < 0) recordsQueue.push(runKey);
    send('records:state', recordsState(runKey));
    return;
  }
  const qi = recordsQueue.indexOf(runKey);
  if (qi >= 0) recordsQueue.splice(qi, 1);
  const cfg = loadConfig();
  const acc = hit.acc;
  const pass = lockedKeys.has(runKey) ? '' : decryptAccount(acc);
  recordsLoading.set(runKey, { since: Date.now(), stage: 'start', i: 0, total: 0, text: '准备抓取' });
  send('records:state', recordsState(runKey));

  let child = null;
  try {
    child = spawn(process.execPath, [path.join(engineDir, 'records.mjs'), hit.platform, '--account=' + (acc.username || '')], {
      cwd: root,
      env: childEnv({
        CDCAS_PROFILE: runKey,
        CDCAS_HIDDEN: '1',                 // 抓记录不弹窗：一律隐身
        CDCAS_BROWSER: cfg.browser || 'auto',
        CDCAS_RUNNING: running ? '1' : '0',    // 运行中：只读会话，不自己登录（会挤掉正在跑的）
        CDCAS_SCHOOL: schoolOf(hit.platform),
      }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
  } catch (e) {
    recordsLoading.delete(runKey);
    send('records:error', { runKey, reason: 'spawn-failed', message: String(e && e.message || e) });
    return;
  }
  recordsProc.set(runKey, child);
  let done = false;
  let payload = null;
  const finish = (err) => {
    if (done) return;
    done = true;
    clearTimeout(tm);
    recordsProc.delete(runKey);
    recordsLoading.delete(runKey);
    try { child.kill(); } catch (e) {}
    if (payload && payload.ok) {
      recordsFailAt.delete(runKey);
      const rec = { at: Date.parse(payload.fetchedAt || 0) || Date.now(), data: payload };
      recordsCache.set(runKey, rec);
      try { fs.writeFileSync(recordsFile(runKey), JSON.stringify(payload)); } catch (e) {}
      const sm = payload.summary || {};
      log('[' + runKey + '] 学习记录已更新：' + (sm.fullCourses || 0) + '/' + (sm.courses || 0) + ' 门课程 100%');
      send('records:update', { runKey, at: rec.at, data: payload });
    } else if (recordsKilled.has(runKey)) {
      recordsKilled.delete(runKey);
      // 主动让路给刷课引擎：界面保持原样，不弹错误
    } else {
      recordsFailAt.set(runKey, Date.now());
      const reason = (payload && payload.reason) || err || 'failed';
      const message = (payload && payload.message) || '';
      // 运行中会话还没刷新好：等这一轮跑完再抓
      if (activeRun(runKey) && /need-login|busy|already in use|正在使用/i.test(String(message) + reason)) recordsPending.add(runKey);
      if (reason !== 'busy') log('[' + runKey + '] 学习记录抓取失败：' + (message || reason));
      send('records:error', { runKey, reason, message, state: recordsState(runKey) });
    }
    send('records:state', recordsState(runKey));
    // 队列里还有账号：让出名额后接着抓
    if (recordsQueue.length) {
      const next = recordsQueue.shift();
      setTimeout(() => { refreshRecords(next, { why: '排队补读' }); }, 200);
    }
  };
  // 抓取最多 3 分钟：平台很慢时不至于一直占着 profile
  const tm = setTimeout(() => finish('timeout'), 180000);

  child.on('message', (m) => {
    if (!m) return;
    if (m.t === 'school') { saveSchool(hit.platform, m.id, m.name); return; }
    if (m.t !== 'auth-ready') return;
    try { child.send({ t: 'auth', user: acc.username || '', pass, school: schoolOf(hit.platform) }); } catch (e) {}
  });

  const onLine = (line) => {
    if (line.startsWith('@@prog ')) {
      try {
        const p = JSON.parse(line.slice(7));
        const cur = recordsLoading.get(runKey);
        if (cur) Object.assign(cur, { stage: p.stage, i: p.i, total: p.total, text: p.text });
        send('records:state', recordsState(runKey));
      } catch (e) {}
    } else if (line.startsWith('@@records ')) {
      try { payload = JSON.parse(line.slice(10)); } catch (e) { payload = null; }
      finish(null);
    } else if (line.trim()) {
      log('[' + runKey + '/记录] ' + line.trim());
    }
  };
  let buf = '';
  let rawOut = '';    // 调试用：子进程原始输出（截断保留）
  const pump = (chunk) => {
    if (process.env.CDCAS_DEBUG_RECORDS === '1') {
      rawOut += chunk;
      if (rawOut.length > 4000) rawOut = rawOut.slice(-4000);
    }
    buf += chunk;
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine(line);
    }
    if (buf.length > 1024 * 1024) buf = '';
  };
  if (child.stdout) { child.stdout.setEncoding('utf8'); child.stdout.on('data', pump); }
  if (child.stderr) { child.stderr.setEncoding('utf8'); child.stderr.on('data', pump); }
  child.on('error', (e) => finish(String(e && e.message || e)));
  // close 在 stdout/stderr 都读完才触发：用 exit 会抢在管道读完之前，把结果丢掉
  child.on('close', (code, signal) => setTimeout(() => {
    if (process.env.CDCAS_DEBUG_RECORDS === '1' && !payload) {
      bootLog('[records] child exit code=' + code + ' signal=' + signal + ' raw=' + JSON.stringify(rawOut.slice(0, 800)));
    }
    finish(code === 0 ? null : 'exit-' + code);
  }, 30));
}

// 跑完之后：把挂起的账号补抓一遍（"同步更新"就靠这里）
function flushPendingRecords(runKey) {
  if (!runKey) return;
  if (!recordsPending.has(runKey) && !recordsWanted.has(runKey)) return;
  if (activeRun(runKey)) return;
  setTimeout(() => {
    if (activeRun(runKey)) return;
    // 引擎刚跑完时 live 快照已经是最新的：全部学完就别再开浏览器抓一遍
    if (recordsAllDone(runKey)) {
      recordsPending.delete(runKey);
      send('records:state', recordsState(runKey));
      return;
    }
    refreshRecords(runKey, { why: '跑完自动' });
  }, 1500);
}

// —— 考试时间（只读，不进入答题）——
// 读的是课程目录最下方「考试」节点里的信息卡：标题、起止时间、总分、状态。
// 同一时间只开一个抓取浏览器：一次要点开每门课的目录，开多了既慢又容易被平台限流。
const examsCache = new Map();      // runKey -> { at, data }
const examsLoading = new Map();    // runKey -> { stage, i, total, text }
const examsProc = new Map();       // runKey -> child
const examsQueue = [];             // 等待抓取的账号（保留队列，平常用不到）
const examsFailAt = new Map();     // runKey -> 上次失败时间
const EXAMS_MAX = Infinity;        // 纯 HTTP，不占浏览器：所有账号一起读，不排队

const examsFile = (runKey) => logsPath('exams-' + previewKey(runKey) + '.json');

function loadExamsDisk(runKey) {
  if (examsCache.has(runKey)) return examsCache.get(runKey);
  try {
    const data = JSON.parse(fs.readFileSync(examsFile(runKey), 'utf8'));
    const rec = { at: Date.parse(data.fetchedAt || 0) || 0, data };
    examsCache.set(runKey, rec);
    return rec;
  } catch (e) { return null; }
}

function examsState(runKey) {
  return {
    loading: examsLoading.has(runKey),
    queued: examsQueue.indexOf(runKey) >= 0,
    progress: examsLoading.get(runKey) || null,
  };
}

function refreshExams(runKey, opts = {}) {
  if (!runKey || examsProc.has(runKey)) return;
  if (examsQueue.indexOf(runKey) >= 0) return;
  const rec = loadExamsDisk(runKey);
  if (!opts.force && rec && Date.now() - rec.at < 10 * 60000) return;
  if (!opts.force && Date.now() - (examsFailAt.get(runKey) || 0) < 20000) return;
  if (!accountByRunKey(runKey)) return;
  // 纯 HTTP 不占浏览器：账号正在刷课也照样能读，不会抢 profile
  examsQueue.push(runKey);
  send('exams:state', Object.assign({ runKey }, examsState(runKey)));
  pumpExams();
}

function pumpExams() {
  // started 是这一轮刚放出去、还没登记进 examsProc 的数量，避免一次把队列全放光
  let started = 0;
  while (examsQueue.length && examsProc.size + started < EXAMS_MAX) {
    const runKey = examsQueue.shift();
    if (examsProc.has(runKey) || !accountByRunKey(runKey)) continue;
    started += 1;
    runExams(runKey).then(() => pumpExams(), () => pumpExams());
  }
}

async function runExams(runKey) {
  if (activeRun(runKey)) await dumpRunState(runKey);
  return new Promise((resolve) => {
    const hit = accountByRunKey(runKey);
    if (!hit) return resolve();
    const cfg = loadConfig();
    const pass = lockedKeys.has(runKey) ? '' : decryptAccount(hit.acc);
    examsLoading.set(runKey, { stage: 'start', i: 0, total: 0, text: '准备读取' });
    send('exams:state', Object.assign({ runKey }, examsState(runKey)));

    let child = null;
    try {
      child = spawn(process.execPath, [path.join(engineDir, 'exams.mjs'), hit.platform], {
        cwd: root,
        env: childEnv({
          CDCAS_PROFILE: runKey,
          CDCAS_HIDDEN: '1',
          CDCAS_BROWSER: cfg.browser || 'auto',
          CDCAS_RUNNING: activeRun(runKey) ? '1' : '0',
          CDCAS_SCHOOL: schoolOf(hit.platform),
        }),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      });
    } catch (e) {
      examsLoading.delete(runKey);
      send('exams:error', { runKey, reason: 'spawn-failed', message: String(e && e.message || e) });
      return resolve();
    }
    examsProc.set(runKey, child);

    let done = false;
    let payload = null;
    let buf = '';
    let tail = '';
    let tm = null;

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      examsProc.delete(runKey);
      examsLoading.delete(runKey);
      try { child.kill(); } catch (e) {}
      if (payload && payload.ok) {
        examsFailAt.delete(runKey);
        const rec = { at: Date.parse(payload.fetchedAt || 0) || Date.now(), data: payload };
        examsCache.set(runKey, rec);
        try { fs.writeFileSync(examsFile(runKey), JSON.stringify(payload)); } catch (e) {}
        send('exams:update', { runKey, at: rec.at, data: payload });
      } else {
        examsFailAt.set(runKey, Date.now());
        if (!quitting) bootLog('[exams] ' + runKey + ' 失败 reason=' + ((payload && payload.reason) || err || 'failed') + ' tail=' + tail.slice(-1200));
        send('exams:error', {
          runKey,
          reason: (payload && payload.reason) || err || 'failed',
          message: (payload && payload.message) || '',
        });
      }
      send('exams:state', Object.assign({ runKey }, examsState(runKey)));
      resolve();
    };

    tm = setTimeout(() => finish('timeout'), 5 * 60 * 1000);

    child.stdout.on('data', (d) => {
      tail = (tail + String(d)).slice(-4000);
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('@@prog ')) {
          try {
            const j = JSON.parse(line.slice(7));
            examsLoading.set(runKey, j);
            send('exams:state', Object.assign({ runKey }, examsState(runKey)));
          } catch (e) {}
        } else if (line.startsWith('@@exams ')) {
          try { payload = JSON.parse(line.slice(8)); } catch (e) {}
        }
      }
    });
    child.stderr.on('data', (d) => { tail = (tail + String(d)).slice(-4000); });
    child.on('message', (m) => {
      if (!m || m.t !== 'auth-ready') return;
      try {
        child.send({
          t: 'auth',
          user: (hit.acc && hit.acc.username) || '',
          pass,
          school: schoolOf(hit.platform),
        });
      } catch (e) {}
    });
    child.on('error', (e) => finish(String(e && e.message || e)));
    // 用 close 而不是 exit：管道读完才触发，@@exams 不会丢
    child.on('close', (code) => finish(payload ? '' : 'exit-' + code));
  });
}

// —— 自动考试：看得见的窗口 + 模型逐题作答 ——
// 和刷课引擎分开管：它不写 status-*.json，不改学习进度，只把作答进度通过 IPC 推回来。
const examRuns = new Map();     // runKey -> { child, platform, nodeId, examId, title, at, state }
const examDoneFile = (runKey) => logsPath('exam-done-' + previewKey(runKey) + '.json');

function loadExamDone(runKey) {
  try { return JSON.parse(fs.readFileSync(examDoneFile(runKey), 'utf8')) || null; } catch (e) { return null; }
}
function saveExamDone(runKey, rec) {
  try { fs.writeFileSync(examDoneFile(runKey), JSON.stringify(rec)); } catch (e) {}
}
// 平台卡片有时仍显示「开始做题」，但这场我们确实交过卷了：以本地交卷记录为准
function markExamsDone(data, done) {
  if (!data || !Array.isArray(data.exams) || !done) return data;
  const ids = new Set((done.ids || []).map(String).filter(Boolean));
  if (!ids.size) return data;
  return Object.assign({}, data, {
    exams: data.exams.map((x) => {
      if (!(ids.has(String(x.examId)) || ids.has(String(x.nodeId)))) return x;
      // 平台还没批的时候我们本地已经有分数了，就以本地的为准
      const grade = x.grade || done.score || '';
      return Object.assign({}, x, { status: 'done', statusText: '已完成', grade, localDone: true });
    }),
  });
}
function examList() {
  return [...examRuns].map(([runKey, ex]) => ({
    runKey,
    platform: ex.platform,
    platformLabel: siteLabel(ex.platform),
    title: ex.title,
    nodeId: ex.nodeId,
    examId: ex.examId,
    at: ex.at,
    state: Object.assign({}, ex.state),
  }));
}

async function stopExamRun(runKey, why) {
  const ex = examRuns.get(runKey);
  if (!ex) return false;
  log('[' + runKey + '] 关闭考试窗口' + (why ? '（' + why + '）' : ''));
  try { if (ex.child) killTree(ex.child.pid); } catch (e) {}
  examRuns.delete(runKey);
  send('exam:state', { runKey, state: null, closed: true });
  pushPet();
  return true;
}

// 开考试：AI 没配就回来让界面引导；账号在刷课就先停刷课，窗口让给考试
async function startExamRun(p = {}) {
  const runKey = String(p.runKey || '');
  if (!runKey) return { ok: false, error: '缺少账号' };
  const hit = accountByRunKey(runKey);
  if (!hit) return { ok: false, error: '账号不存在' };
  const ai = loadConfig().ai;
  if (!aiConfigured(ai)) return { ok: false, needConfig: true, error: '需要先配置 AI' };
  if (examRuns.has(runKey)) return { ok: false, error: '这个账号的考试窗口已经开着' };

  if (activeRun(runKey)) {
    log('[' + runKey + '] 考试优先，先停止刷课');
    stopRun(runKey);
    const end = Date.now() + 20000;
    while (activeRun(runKey) && Date.now() < end) await new Promise((r) => setTimeout(r, 300));
    if (activeRun(runKey)) {
      const r = runs.get(runKey);
      try { if (r && r.engine) killTree(r.engine.pid); if (r && r.loginProc) killTree(r.loginProc.pid); } catch (e) {}
      await new Promise((r) => setTimeout(r, 800));
    }
    // 引擎刚退时 Chrome 可能还握着 profile 的锁：给它一点时间收尾
    await new Promise((r) => setTimeout(r, 900));
  }
  await stopRecordsFor(runKey).catch(() => {});

  const cfg = loadConfig();
  const acc = hit.acc;
  const pass = lockedKeys.has(runKey) ? '' : decryptAccount(acc);
  const title = String(p.title || '').slice(0, 60);
  const args = [path.join(engineDir, 'exam-auto.mjs'), hit.platform];
  if (p.nodeId) args.push('--node=' + String(p.nodeId));
  if (p.examId) args.push('--exam=' + String(p.examId));
  if (p.url) args.push('--url=' + String(p.url));
  if (title) args.push('--title=' + title);

  let child = null;
  try {
    child = spawn(process.execPath, args, {
      cwd: root,
      env: childEnv({
        CDCAS_PROFILE: runKey,
        CDCAS_HIDDEN: '1',                       // 和刷课一样：窗口不显示，只看预览
        CDCAS_BROWSER: cfg.browser || 'auto',
        CDCAS_SCHOOL: schoolOf(hit.platform),
        // 考试页字多，画面按高码率推：默认 58/1152 太糊
        CDCAS_PREVIEW_Q: '84',
        CDCAS_PREVIEW_W: '1600',
        CDCAS_PREVIEW_FPS: '30',
      }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }

  const rec = {
    child,
    platform: hit.platform,
    nodeId: String(p.nodeId || ''),
    examId: String(p.examId || ''),
    title,
    at: Date.now(),
    state: { phase: 'boot', total: 0, done: 0, submitted: false, error: '' },
  };
  examRuns.set(runKey, rec);
  wireChild(child, runKey);
  setFocus(runKey);
  runOf(runKey, { platform: hit.platform, accountId: acc.id, label: acc.remark || acc.username || '', username: acc.username || '' });
  setPhase(runKey, 'exam');
  const pushExamState = (extra) => send('exam:state', Object.assign({
    runKey,
    nodeId: rec.nodeId,
    examId: rec.examId,
    state: Object.assign({}, rec.state),
  }, extra || {}));
  pushExamState();
  pushPet();

  child.on('message', (m) => {
    if (!m || !m.t) return;
    if (m.t === 'ready') {
      try {
        child.send({
          t: 'boot',
          auth: { user: acc.username || '', pass, school: schoolOf(hit.platform) },
          ai: {
            format: ai.format,
            baseUrl: ai.baseUrl,
            model: ai.model,
            key: decryptSecret(ai),
            style: ai.style,
            temperature: ai.temperature,
          },
          autoSubmit: !!ai.autoSubmit,
          human: ai.human !== false,
          qMin: ai.human ? ai.qMin : 1,
          qMax: ai.human ? ai.qMax : 3,
        });
      } catch (e) {}
      return;
    }
    if (m.t === 'exam-questions') {
      rec.state.total = Array.isArray(m.questions) ? m.questions.length : 0;
      if (m.title && !rec.title) rec.title = String(m.title).slice(0, 60);
      pushExamState({ questions: m.questions || [] });
      return;
    }
    if (m.t === 'exam-state') {
      const st = Object.assign({}, m);
      delete st.t;
      Object.assign(rec.state, st);
      pushExamState();
      pushPet();
      return;
    }
    if (m.t === 'exam-done') {
      const ids = [rec.examId, rec.nodeId].map(String).filter(Boolean);
      if (m.score) rec.state.score = String(m.score);
      saveExamDone(runKey, {
        at: new Date().toISOString(),
        examId: rec.examId,
        nodeId: rec.nodeId,
        title: rec.title,
        url: m.url || '',
        score: rec.state.score || '',
        ids,
      });
      rec.state.submitted = true;
      // 交完卷就不再是「考试中」：主界面切到完成页，账号行的按钮也不再是停止
      setPhase(runKey, 'exam-done');
      log('[' + runKey + '] 考试已交卷' + (rec.title ? '：' + rec.title : ''));
      pushExamState();
      setTimeout(() => { try { refreshExams(runKey, { force: true }); } catch (e) {} }, 1500);
      return;
    }
  });

  const doneExit = (code) => {
    if (examRuns.get(runKey) !== rec) return;
    examRuns.delete(runKey);
    const r = runs.get(runKey);
    if (r) {
      r.stopping = false;
      if (!rec.state.submitted) r.reason = rec.state.error || '';
    }
    setPhase(runKey, 'idle');
    pushExamState({ closed: true, code });
    pushPet();
    log('[' + runKey + '] 考试窗口已关闭（' + code + '）');
  };
  child.on('close', doneExit);
  child.on('error', (e) => {
    log('[' + runKey + '] 考试进程启动失败：' + ((e && e.message) || e));
    rec.state.error = '考试窗口没能启动';
    doneExit(-1);
  });

  return { ok: true, runKey };
}

// 打开软件就先把各账号的记录与考试读一遍：面板点开时数据已经在，不用临时等。
// 按需：没密码的跳过、已全部完成的记录跳过、考试缓存还新也跳过。
function warmUpReads() {
  const cfg = loadConfig();
  const jobs = [];
  for (const platform of platformKeys(cfg)) {
    for (const acc of accountsOf(cfg, platform)) {
      const runKey = runKeyOf(platform, acc);
      if (!hasAccountPassword(acc) || lockedKeys.has(runKey)) continue;
      jobs.push(runKey);
    }
  }
  if (!jobs.length) return;
  log('[预热] 读取 ' + jobs.length + ' 个账号的学习记录与考试');
  // 仍然全部并发，只是按 80ms 错峰发出：一次性齐发会瞬间拉起一串登录进程，
  // 开屏那几秒反而被抢 CPU 和连接数，逐条发出总耗时几乎一样，界面更跟手
  let at = 0;
  for (const runKey of jobs) {
    setTimeout(() => refreshRecords(runKey, { why: '启动预读' }).catch(() => {}), at);
    at += 80;
  }
  at = 0;
  for (const runKey of jobs) {
    setTimeout(() => refreshExams(runKey, { why: '启动预读' }), at);
    at += 80;
  }
}

// screencast 是主通道；文件预览只在 screencast 不可用/超时时兜底
function pollPreview() {
  // 正常路径下 screencast 一直在出帧，这里每秒扫目录纯属浪费：
  // 只有焦点账号超过 8 秒没帧时才去翻文件兜底
  if (focusKey && lastFrameAt.has(focusKey) && Date.now() - lastFrameAt.get(focusKey) < 8000) return;
  let files = [];
  try { files = fs.readdirSync(path.join(dataHome, 'logs')).filter((f) => /^preview-.+\.jpg$/.test(f)); } catch (e) { return; }
  for (const f of files) {
    const full = logsPath(f);
    const key = f.replace(/^preview-/, '').replace(/\.jpg$/, '');
    if (key !== focusKey) continue;
    let st = null;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (Date.now() - st.mtimeMs > 20000) continue;
    if (lastFrameAt.has(key) && Date.now() - lastFrameAt.get(key) < 8000) continue;
    if (lastFilePreview.get(key) === st.mtimeMs) continue;
    lastFilePreview.set(key, st.mtimeMs);
    try {
      const buf = fs.readFileSync(full);
      send('app:preview', { key, dataUrl: 'data:image/jpeg;base64,' + buf.toString('base64'), at: st.mtimeMs });
    } catch (e) {}
  }
}

// 只允许应用自己的两个本地页面：防止把外部 HTML/文件拖进窗口后拿到 preload 特权桥
function cleanUrl(url) {
  return String(url || '').split('#')[0].split('?')[0];
}
function trustedUrl(url) {
  const u = cleanUrl(url);
  return u === INDEX_URL || u === PET_URL;
}
function trustedSender(e) {
  try { return !!(e && e.senderFrame && trustedUrl(e.senderFrame.url)); } catch (err) { return false; }
}
function lockZoom(wc) {
  try {
    const p = wc.setVisualZoomLevelLimits(1, 1);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) {}
}
function lockNavigation(wc) {
  wc.on('will-navigate', (e, url) => {
    if (trustedUrl(url)) return;
    e.preventDefault();
    bootLog('blocked navigation ' + url);
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-attach-webview', (e) => e.preventDefault());
  // 防止 Ctrl +/-/0 把整个界面缩放到非整数倍而发虚
  wc.on('before-input-event', (e, input) => {
    if (!input || !input.control) return;
    if (input.key === '+' || input.key === '=' || input.key === '-' || input.key === '0') e.preventDefault();
  });
}

function createWindow() {
  firstPaintOk = false;
  aboutRetry = 0;
  win = new BrowserWindow({
    width: 1040,
    height: 820,
    minWidth: 920,
    minHeight: 680,
    title: APP_NAME,
    backgroundColor: '#fff7ed',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
    },
  });
  lockNavigation(win.webContents);
  win.webContents.on('did-start-loading', () => { aboutVerified = false; });
  win.webContents.on('did-finish-load', () => {
    firstPaintOk = true;
    lockZoom(win.webContents);
    setTimeout(() => {
      if (aboutVerified || !win || win.isDestroyed()) return;
      // 渲染层一次 JS 异常或机器卡顿不该让程序直接退出：重载重试一次，仍无回报只记日志。
      // 真正判定失败只看文案/图片哈希不符（about:verify 里）。
      if (aboutRetry < 1) {
        aboutRetry += 1;
        bootLog('renderer did not verify about, reload once');
        try { win.webContents.reload(); } catch (e) {}
        return;
      }
      bootLog('renderer still did not verify about, continue');
    }, 10000);
  });
  win.webContents.on('did-fail-load', (e, code, desc) => {
    bootLog('did-fail-load ' + code + ' ' + desc);
    escalateGpu('did-fail-load');
  });
  // 30 秒还没画出界面：多半是渲染进程/合成器在这个环境起不来，降级重启
  setTimeout(() => {
    if (firstPaintOk || !win || win.isDestroyed()) return;
    bootLog('窗口 30 秒未完成首屏，尝试降级');
    escalateGpu('no-first-paint');
  }, 30000);
  win.loadFile(INDEX_FILE);
  if (SMOKE) {
    win.webContents.on('console-message', (e, level, message) => {
      console.log('[renderer:' + level + '] ' + message);
    });
  }
  win.on('minimize', () => {
    if (focusKey) lastFocusKey = focusKey;
    setFocus('');
  });
  win.on('restore', () => { if (lastFocusKey) setFocus(lastFocusKey); });
  win.on('focus', () => { if (!focusKey && lastFocusKey) setFocus(lastFocusKey); });
  win.on('closed', () => {
    win = null;
    if (!quitting) app.quit();
  });
}

function createPetWindow() {
  if (petWin) {
    if (!petWin.isVisible()) petWin.show();
    return;
  }
  const cfg = loadConfig();
  const area = screen.getPrimaryDisplay().workArea;
  const size = clamp(cfg.petSize || 1, 0.7, 1.5);
  const width = Math.round(PET_BASE.w * size);
  const height = Math.round(PET_BASE.h * size);
  const saved = cfg.petPos || {};
  const x = Number.isFinite(saved.x) ? saved.x : area.x + area.width - width - 24;
  const y = Number.isFinite(saved.y) ? saved.y : area.y + area.height - height - 24;
  petWin = new BrowserWindow({
    width, height, x, y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    title: APP_NAME,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  petWin.setAlwaysOnTop(true, 'floating');
  petWin.setOpacity(clamp(cfg.petOpacity || 1, 0.3, 1));
  lockNavigation(petWin.webContents);
  petWin.loadFile(PET_FILE, { query: { s: String(size) } });
  petWin.webContents.on('did-finish-load', () => {
    lockZoom(petWin.webContents);
    try { petWin.webContents.setZoomFactor(1); } catch (e) {}
    applyPetStyle();
    pushPet();
  });
  const createdAt = Date.now();
  let moveTimer = null;
  let dragTimer = null;
  petWin.on('move', () => {
    if (Date.now() - createdAt > 800) {
      sendPet('pet:dragging', { active: true });
      clearTimeout(dragTimer);
      dragTimer = setTimeout(() => sendPet('pet:dragging', { active: false }), 450);
    }
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      if (!petWin) return;
      const [px, py] = petWin.getPosition();
      saveConfig({ petPos: { x: px, y: py } });
    }, 600);
  });
  petWin.on('closed', () => { petWin = null; });
}

function applyPetStyle() {
  if (!petWin || petWin.isDestroyed()) return;
  const cfg = loadConfig();
  const size = clamp(cfg.petSize || 1, 0.7, 1.5);
  const opacity = clamp(cfg.petOpacity || 1, 0.3, 1);
  const width = Math.round(PET_BASE.w * size);
  const height = Math.round(PET_BASE.h * size);
  const b = petWin.getBounds();
  petWin.setOpacity(opacity);
  try { petWin.webContents.setZoomFactor(1); } catch (e) {}
  petWin.setBounds({ x: b.x + (b.width - width), y: b.y + (b.height - height), width, height });
  sendPet('pet:style', { size, opacity });
}

function platformEntries() {
  const cfg = loadConfig();
  return platformKeys(cfg).map((key) => ({
    key,
    builtin: Object.prototype.hasOwnProperty.call(SITES, key),
    label: siteLabel(key),
    origin: siteOrigin(key),
    host: siteHost(siteOrigin(key)),
    accounts: accountsOf(cfg, key).map((acc) => {
      const runKey = runKeyOf(key, acc);
      const r = runs.get(runKey);
      const st = statusCache.get(runKey);
      return {
        id: acc.id,
        runKey,
        username: acc.username || '',
        remark: acc.remark || '',
        hasPassword: hasAccountPassword(acc),
        passLocked: lockedKeys.has(runKey),
        phase: (r && r.phase) || 'idle',
        reason: (r && r.reason) || '',
        status: (st && st.obj) || null,
        active: activeRun(runKey),
      };
    }),
  }));
}

function registerIpc() {
  // 所有 IPC 只接受应用自己的两个本地页面，防止外部页面拿到 preload 桥
  const register = ipcMain.handle.bind(ipcMain);
  const ipcHandle = (channel, fn) => register(channel, (e, ...args) => {
    if (!trustedSender(e)) { bootLog('ipc denied ' + channel); return { ok: false, error: 'forbidden' }; }
    return fn(e, ...args);
  });
  ipcHandle('config:get', () => {
    const cfg = loadConfig();
    return {
      version: app.getVersion(),
      pet: cfg.pet !== false,
      petSize: cfg.petSize,
      petOpacity: cfg.petOpacity,
      hideWindow: cfg.hideWindow !== false,
      browser: cfg.browser || 'auto',
      script: cfg.script,
      ocrAuto: cfg.ocrAuto !== false,
      platforms: platformEntries(),
      ocr: ocrForRenderer(),
      ai: aiForRenderer(),
      exams: examList(),
    };
  });

  ipcHandle('ocr:restart', async () => {
    const r = await startOcr(true);
    return Object.assign({ ok: !!r.ok }, ocrForRenderer());
  });

  // —— 学习记录：账号清单 + 抓取 ——
  // 数据全部来自平台 /user/study_record.json，不是本地估算，也不是状态文件里的旧值
  ipcHandle('records:accounts', () => {
    const cfg = loadConfig();
    const accounts = [];
    const domains = [];
    for (const platform of platformKeys(cfg)) {
      const list = accountsOf(cfg, platform);
      if (!list.length) continue;   // 学习记录只列有账号的域名
      domains.push({
        key: platform,
        label: siteLabel(platform),
        host: siteHost(siteOrigin(platform)),
        removable: !Object.prototype.hasOwnProperty.call(SITES, platform),
        accounts: list.length,
      });
      for (const acc of list) {
        const runKey = runKeyOf(platform, acc);
        const rec = loadRecordsDisk(runKey);
        accounts.push({
          runKey,
          platform,
          platformLabel: siteLabel(platform),
          accountId: acc.id,
          username: acc.username || '',
          remark: acc.remark || '',
          phase: (runs.get(runKey) || {}).phase || 'idle',
          active: activeRun(runKey),
          hasPassword: hasAccountPassword(acc),
          at: rec ? rec.at : 0,
          summary: rec && rec.data ? rec.data.summary : null,
          live: !!(rec && rec.data && rec.data.live),
          auto: ((statusCache.get(runKey) || {}).obj || {}).auto || null,
          state: recordsState(runKey),
        });
      }
    }
    return { ok: true, accounts, domains };
  });

  // —— 考试（只读）——
  ipcHandle('exams:accounts', () => {
    const cfg = loadConfig();
    const accounts = [];
    const domains = [];
    for (const platform of platformKeys(cfg)) {
      const list = accountsOf(cfg, platform);
      if (!list.length) continue;
      domains.push({ key: platform, label: siteLabel(platform), host: siteHost(siteOrigin(platform)) });
      for (const acc of list) {
        const runKey = runKeyOf(platform, acc);
        const rec = loadExamsDisk(runKey);
        const data = rec && rec.data ? markExamsDone(rec.data, loadExamDone(runKey)) : null;
        const ex = examRuns.get(runKey);
        accounts.push({
          runKey,
          platform,
          platformLabel: siteLabel(platform),
          username: acc.username || '',
          remark: acc.remark || '',
          active: activeRun(runKey),
          at: rec ? rec.at : 0,
          exams: data ? data.exams : null,
          exam: ex ? Object.assign({ runKey, title: ex.title, nodeId: ex.nodeId, examId: ex.examId }, ex.state) : null,
          state: examsState(runKey),
        });
      }
    }
    return { ok: true, domains, accounts };
  });

  ipcHandle('exams:load', (e, p) => {
    const runKey = String((p && p.runKey) || '');
    if (!runKey) return { ok: false, error: '缺少账号' };
    const force = !!(p && p.force);
    const rec = loadExamsDisk(runKey);
    const st = examsState(runKey);
    if (!st.loading && !st.queued) {
      // 没有缓存就自动读一次；缓存超过 10 分钟就顺手刷新，避免看到过期的考试时间
      if (!rec || force || Date.now() - rec.at > 10 * 60000) refreshExams(runKey, { force });
    }
    const ex = examRuns.get(runKey);
    return {
      ok: true,
      at: rec ? rec.at : 0,
      data: rec ? markExamsDone(rec.data, loadExamDone(runKey)) : null,
      state: st,
      exam: ex ? Object.assign({ runKey, title: ex.title, nodeId: ex.nodeId, examId: ex.examId }, ex.state) : null,
    };
  });

  // —— 模型配置：key 加密存盘，只回传“有没有配”，不回传明文 ——
  ipcHandle('ai:save', (e, p) => {
    const cur = loadConfig().ai;
    const next = Object.assign({}, cur);
    // 换了服务商或接口地址：旧 Key 可能属于旧平台，别默默发到新地址去
    const switched = (typeof p?.preset === 'string' && p.preset && p.preset !== cur.preset)
      || (p && 'baseUrl' in p && String(p.baseUrl || '').trim() !== String(cur.baseUrl || '').trim());
    const gaveKey = !!(p && typeof p.key === 'string' && p.key.trim());
    if (p && typeof p === 'object') {
      if ('preset' in p) next.preset = String(p.preset || 'custom').slice(0, 40);
      if ('format' in p) next.format = ['openai', 'anthropic', 'gemini'].includes(p.format) ? p.format : 'openai';
      if ('baseUrl' in p) next.baseUrl = String(p.baseUrl || '').trim().slice(0, 300);
      if ('model' in p) next.model = String(p.model || '').trim().slice(0, 120);
      if ('autoSubmit' in p) next.autoSubmit = !!p.autoSubmit;
      if ('style' in p) next.style = ANSWER_STYLES.some((x) => x.id === p.style) ? p.style : 'plain';
      if ('human' in p) next.human = p.human !== false;
      if ('qMin' in p) next.qMin = clamp(Number(p.qMin) || 5, 2, 300);
      if ('qMax' in p) next.qMax = clamp(Number(p.qMax) || 30, 3, 600);
      if (next.qMax < next.qMin) next.qMax = next.qMin;
      if (p.clearKey) { next.keyEnc = ''; next.keyPlain = ''; }
      // 换了接口地址，之前拉回来的模型列表就不作数了
      if ('baseUrl' in p && String(p.baseUrl || '').trim() !== String(cur.baseUrl || '')) { next.models = []; next.modelsAt = 0; }
      if (typeof p.key === 'string' && p.key.trim()) {
        const enc = encryptSecret(p.key.trim());
        next.keyEnc = enc.keyEnc;
        next.keyPlain = enc.keyPlain;
      }
    }
    saveConfig({ ai: next });
    const out = Object.assign({ ok: true }, aiForRenderer());
    // 只提示不强制清空：同一家的中转地址换域名时，旧 Key 往往还能用
    out.needKey = !!(switched && !gaveKey && out.hasKey);
    return out;
  });

  // 连通性测试用当前表单里的值（还没保存也能试），key 留空就用已存的
  ipcHandle('ai:test', async (e, p) => {
    const cur = loadConfig().ai;
    const pick = (k, d) => (p && p[k] != null && p[k] !== '' ? String(p[k]) : d);
    const key = p && typeof p.key === 'string' && p.key.trim() ? p.key.trim() : decryptSecret(cur);
    const use = {
      format: pick('format', cur.format),
      baseUrl: pick('baseUrl', cur.baseUrl),
      model: pick('model', cur.model),
      key,
    };
    const r = await callAI({
      format: use.format,
      baseUrl: use.baseUrl,
      model: use.model,
      key: use.key,
      system: '你是接口连通性检测助手。',
      user: '只回复两个字：正常',
      maxTokens: 32,
      temperature: 0,
      timeoutMs: 30000,
    });
    // 只有主调用成功才去拉模型列表：失败还等 12 秒，用户只会以为程序卡住
    let models = [];
    if (r.ok) {
      try {
        const lm = await listModels({ format: use.format, baseUrl: use.baseUrl, key: use.key });
        if (lm && lm.ok) models = lm.models;
      } catch (err) {}
      if (models.length) {
        const cfg = loadConfig();
        cfg.ai = Object.assign({}, cfg.ai, { models, modelsAt: Date.now() });
        saveConfig(cfg);
      }
    }
    if (r.ok) return { ok: true, ms: r.ms, message: '连接正常，用时 ' + r.ms + ' 毫秒', sample: String(r.text).slice(0, 20), model: use.model, models };
    return {
      ok: false,
      ms: r.ms,
      message: (AI_ERROR_TEXT[r.reason] || '调用失败') + (r.message ? '（' + r.message + '）' : ''),
      model: use.model,
      models,
    };
  });

  // 只有用户点「查看」时把明文交回界面（本机渲染层，可信来源），不进日志、不进配置
  ipcHandle('ai:reveal', () => ({ ok: true, key: decryptSecret(loadConfig().ai) }));

  // —— 自动考试 ——
  ipcHandle('exam:start', (e, p) => startExamRun(p || {}));
  ipcHandle('exam:cmd', (e, p) => {
    const runKey = String((p && p.runKey) || '');
    const ex = examRuns.get(runKey);
    if (!ex || !ex.child || typeof ex.child.send !== 'function') return { ok: false, error: '没有进行中的考试' };
    try { ex.child.send({ t: 'cmd', cmd: String((p && p.cmd) || '') }); } catch (err) { return { ok: false, error: '指令没有送到' }; }
    return { ok: true };
  });
  ipcHandle('exam:stop', async (e, p) => {
    const runKey = String((p && p.runKey) || '');
    const ok = await stopExamRun(runKey, '手动关闭');
    return ok ? { ok: true } : { ok: false, error: '没有正在进行的考试' };
  });
  ipcHandle('exam:list', () => ({ ok: true, runs: examList() }));

  ipcHandle('records:load', (e, p) => {
    const runKey = String((p && p.runKey) || '');
    const force = !!(p && p.force);
    if (!runKey) return { ok: false, error: '缺少账号' };
    recordsWanted.add(runKey);
    const cached = loadRecordsDisk(runKey);
    const fresh = cached && Date.now() - cached.at < 60000;
    const allDone = recordsAllDone(runKey);
    // 缓存够新、或已经全部学完：直接给缓存，不再开浏览器（省流量也避免被平台限流）
    if (!force && (fresh || allDone)) {
      return { ok: true, cached: true, allDone, at: cached.at, data: cached.data, state: recordsState(runKey) };
    }
    if (activeRun(runKey)) {
      // 运行中：引擎会把 live 快照推过来，先显示已有的
      recordsPending.add(runKey);
      return { ok: true, queued: true, reason: 'running', at: cached ? cached.at : 0, data: cached ? cached.data : null, state: recordsState(runKey) };
    }
    refreshRecords(runKey, { force, why: force ? '手动刷新' : '按需读取' });
    const st = recordsState(runKey);
    return {
      ok: true,
      loading: st.loading,
      queued: st.queued,
      reason: st.queued ? 'busy' : '',
      at: cached ? cached.at : 0,
      data: cached ? cached.data : null,
      state: st,
    };
  });

  // 一键刷新所有空闲账号（运行中的会排队）
  ipcHandle('records:refresh-all', (e, p) => {
    const cfg = loadConfig();
    const only = String((p && p.platform) || '');   // 只刷新某个域名下的账号
    let n = 0;
    for (const platform of platformKeys(cfg)) {
      if (only && platform !== only) continue;
      for (const acc of accountsOf(cfg, platform)) {
        const runKey = runKeyOf(platform, acc);
        recordsWanted.add(runKey);
        refreshRecords(runKey, { force: true, why: '刷新本站' });
        n += 1;
      }
    }
    return { ok: true, count: n };
  });

  // 自定义域名：只要登录/课程页结构和读行同一套，就能加进来用同一套逻辑
  ipcHandle('site:add', (e, p) => {
    let host = String((p && p.host) || '').trim();
    let name = String((p && p.name) || '').trim().slice(0, 24);
    if (!host) return { ok: false, error: '请填写域名' };
    if (!/^[a-z0-9.-]+$/i.test(host)) {
      try { host = new URL(/^https?:\/\//i.test(host) ? host : 'https://' + host).hostname; } catch (err) { return { ok: false, error: '域名格式不对' }; }
    }
    host = host.toLowerCase();
    if (!validPlatform(host)) return { ok: false, error: '域名格式不对' };
    if (Object.prototype.hasOwnProperty.call(SITES, host)) return { ok: false, error: '这是内置平台，不用重复添加' };
    const cfg = loadConfig();
    const sites = Object.assign({}, cfg.customSites || {});
    sites[host] = { name: name || host };
    saveConfig({ customSites: sites });
    log('已添加自定义域名：' + host + (name ? '（' + name + '）' : ''));
    return { ok: true, key: host, platforms: platformEntries() };
  });
  ipcHandle('site:remove', (e, p) => {
    const key = String((p && p.key) || '').trim();
    const force = !!(p && p.force);
    const cfg = loadConfig();
    if (Object.prototype.hasOwnProperty.call(SITES, key)) return { ok: false, error: '内置平台不能移除' };
    const list = accountsOf(cfg, key);
    if (list.length && !force) {
      return { ok: false, error: '这个域名下还有 ' + list.length + ' 个账号', needConfirm: true, count: list.length };
    }
    // 还有账号在跑就不删：正在写状态文件的账号突然没了会留下垃圾
    for (const acc of list) {
      const runKey = runKeyOf(key, acc);
      if (activeRun(runKey)) return { ok: false, error: '这个域名下还有账号在运行，先停止再删' };
    }
    if (list.length) {
      const accounts = Object.assign({}, cfg.accounts || {});
      delete accounts[key];
      saveConfig({ accounts });
      for (const acc of list) {
        const runKey = runKeyOf(key, acc);
        recordsCache.delete(runKey);
        recordsPending.delete(runKey);
        try { fs.rmSync(recordsFile(runKey), { force: true }); } catch (err) {}
        try { fs.rmSync(logsPath('live-' + previewKey(runKey) + '.json'), { force: true }); } catch (err) {}
      }
      log('已删除域名 ' + key + ' 下的 ' + list.length + ' 个账号');
    }
    const sites = Object.assign({}, cfg.customSites || {});
    delete sites[key];
    saveConfig({ customSites: sites });
    log('已移除自定义域名：' + key);
    return { ok: true, platforms: platformEntries() };
  });

  ipcHandle('account:save', (e, p) => {
    const platform = String((p && p.platform) || '');
    if (!platform) return { ok: false, error: '缺少平台' };
    if (!validPlatform(platform)) return { ok: false, error: '不支持的平台' };
    const cfg = loadConfig();
    const list = accountsOf(cfg, platform).slice();
    const username = String((p && p.username) || '').trim();
    if (!username) return { ok: false, error: '请填写学号' };
    const password = p && p.password ? String(p.password) : '';
    let acc = null;
    if (p && p.id) {
      acc = list.find((a) => a.id === p.id) || null;
      if (!acc) return { ok: false, error: '账号不存在' };
    } else {
      if (!password) return { ok: false, error: '请填写密码' };
      const id = newAccountId();
      acc = { id, profile: previewKey(platform + '__' + id), username, remark: '', createdAt: new Date().toISOString() };
    }
    const dup = list.find((a) => a !== acc && String(a.username || '').trim().toLowerCase() === username.toLowerCase());
    if (dup) return { ok: false, error: '该平台已有这个学号，不能重复添加' };
    if (!list.includes(acc)) list.push(acc);
    acc.username = username;
    acc.remark = String((p && p.remark) || '').trim().slice(0, 30);
    if (password) {
      if (safeStorage.isEncryptionAvailable()) {
        acc.passwordEnc = safeStorage.encryptString(password).toString('base64');
        delete acc.passwordPlain;
      } else {
        acc.passwordPlain = password;
      }
    }
    cfg.accounts[platform] = list;
    saveConfig({ accounts: cfg.accounts });
    const runKey = runKeyOf(platform, acc);
    lockedKeys.delete(runKey);
    runOf(runKey, { platform, accountId: acc.id, label: acc.remark || acc.username, username: acc.username });
    runOf(runKey).reason = '';
    log('账号配置已保存（' + platform + ' · ' + acc.username + '）');
    return { ok: true, id: acc.id, runKey, hasPassword: hasAccountPassword(acc) };
  });

  ipcHandle('account:delete', (e, p) => {
    const platform = String((p && p.platform) || '');
    const id = String((p && p.id) || '');
    if (!platform || !id) return { ok: false, error: '参数不完整' };
    const cfg = loadConfig();
    const acc = accountOf(cfg, platform, id);
    if (!acc) return { ok: false, error: '账号不存在' };
    const runKey = runKeyOf(platform, acc);
    const rr = runs.get(runKey);
    if (activeRun(runKey) || (rr && ACTIVE_PHASES.includes(rr.phase) && !rr.stopping)) {
      return { ok: false, error: '账号正在运行，请先停止' };
    }
    const list = accountsOf(cfg, platform).filter((a) => a.id !== id);
    cfg.accounts[platform] = list;
    saveConfig({ accounts: cfg.accounts });
    runs.delete(runKey);
    statusCache.delete(runKey);
    windowShown.delete(runKey);
    lastFrameAt.delete(runKey);
    lastFilePreview.delete(runKey);
    log('账号已删除（' + platform + ' · ' + acc.username + '）');
    return { ok: true };
  });

  ipcHandle('prefs:set', (e, p) => {
    const before = loadConfig();
    const patch = {};
    if (p && typeof p === 'object') {
      if ('hideWindow' in p) patch.hideWindow = !!p.hideWindow;
      if ('browser' in p) patch.browser = ['auto', 'chrome', 'msedge'].includes(p.browser) ? p.browser : 'auto';
      if ('petSize' in p) patch.petSize = clamp(p.petSize, 0.7, 1.5);
      if ('petOpacity' in p) patch.petOpacity = clamp(p.petOpacity, 0.3, 1);
      if ('ocrAuto' in p) patch.ocrAuto = !!p.ocrAuto;
      if (p.script && typeof p.script === 'object') {
        patch.script = {
          autoPlay: p.script.autoPlay !== false,
          autoNext: p.script.autoNext !== false,
          muted: p.script.muted !== false,
        };
      }
    }
    const cfg = saveConfig(patch);
    if ('petSize' in patch || 'petOpacity' in patch) applyPetStyle();
    // 隐身开关改了：正在跑的账号立刻跟着隐藏/显示，不用等下次启动
    if ('hideWindow' in patch) {
      for (const runKey of runs.keys()) {
        if (!runs.get(runKey) || !(runs.get(runKey).engine || runs.get(runKey).loginProc)) continue;
        if (cfg.hideWindow) { cloakHide(runKey); windowShown.delete(runKey); send('app:window', { run: runKey, visible: false }); }
        else if (cloak) cloak.show(runKey).then(() => { windowShown.add(runKey); send('app:window', { run: runKey, visible: true }); }).catch(() => {});
      }
    }
    if ('ocrAuto' in patch) {
      if (!cfg.ocrAuto) stopOcr();
      else if (before.ocrAuto === false) startOcr();
    }
    return {
      ok: true,
      hideWindow: cfg.hideWindow !== false,
      browser: cfg.browser,
      petSize: cfg.petSize,
      petOpacity: cfg.petOpacity,
      script: cfg.script,
      ocrAuto: cfg.ocrAuto !== false,
      ocr: ocrForRenderer(),
    };
  });

  ipcHandle('flow:start', (e, p) => startFlow(p));
  ipcHandle('flow:stop', (e, p) => stopFlow(p));

  // 显示/隐藏浏览器原生窗口：由主进程唯一持有的隐身守护执行（所有账号共用一个 PowerShell）
  ipcHandle('window:toggle', async (e, p) => {
    const runKey = String((p && p.run) || '');
    const r = runs.get(runKey);
    if (!r || !(r.engine || r.loginProc)) return { ok: false, error: '账号未在运行', visible: windowShown.has(runKey) };
    const c = cloakOf();
    if (!c) return { ok: false, error: '仅支持 Windows', visible: false };
    // 以窗口的真实可见性为准，不再只看内存里的 Set：隐身/显示可能被系统、任务栏或
    // 守护进程自己改过（比如窗口被最小化后又恢复），Set 一落后按钮就会反过来动作。
    let visible = windowShown.has(runKey);
    try {
      const st = await c.scan(runKey);
      if (st && st.ok) visible = Number(st.count) > 0;
    } catch (err) {}
    const show = !visible;
    let res = null;
    try { res = show ? await c.show(runKey) : await c.hide(runKey); } catch (err) { res = null; }
    let ok = !!(res && res.ok);
    if (ok) {
      // show 的回复里带 visible=，以它为准；hide 成功就是不可见
      visible = show ? (res.visible == null ? true : Number(res.visible) > 0) : false;
      if (visible) windowShown.add(runKey);
      else windowShown.delete(runKey);
    } else {
      // 操作失败也别让界面停在猜测状态：再问一次真实可见性
      try {
        const st = await c.scan(runKey);
        if (st && st.ok) visible = Number(st.count) > 0;
      } catch (err) {}
    }
    send('app:window', { run: runKey, visible });
    return { ok, visible, reason: ok ? '' : (res && res.reason) || 'window-not-found' };
  });

  ipcMain.on('app:input', (e, p) => {
    if (!trustedSender(e)) return;
    if (!p || !p.run) return;
    const r = runs.get(p.run);
    const ex = examRuns.get(p.run);
    // 考试窗口也吃预览上的点击/键盘：它没有 engine，走考试子进程的 stdin
    const proc = (ex && ex.child) || (r && (r.engine || r.loginProc));
    if (!proc || !proc.stdin || !proc.stdin.writable) return;
    try { proc.stdin.write('@@in ' + JSON.stringify(p.ev || {}) + '\n'); } catch (err) {}
  });

  ipcMain.on('preview:focus', (e, key) => {
    if (!trustedSender(e)) return;
    setFocus(String(key || ''));
  });

  ipcHandle('about:verify', (e, p) => {
    const text = normalizeAboutLines(p && p.lines);
    if (text !== ABOUT_TEXT || !(p && p.images)) {
      failIntegrity('renderer about mismatch');
      return { ok: false, error: 'integrity' };
    }
    aboutVerified = true;
    return { ok: true };
  });

  ipcHandle('pet:state', () => ({ status: petSummary() }));

  ipcHandle('pet:toggle', () => {
    const visible = !!(petWin && petWin.isVisible());
    if (visible) petWin.hide();
    else createPetWindow();
    saveConfig({ pet: !visible });
    return { visible: !visible };
  });
}

// 退出分两段：先写停止标记让引擎自己收尾（存登录态、关浏览器），最多等 10 秒；
// 超时才强杀进程树。等待期间用户再点关闭不能直接退，否则子进程会变成孤儿继续跑。
let hardExit = false;
function onBeforeQuit(e) {
  if (hardExit) return;
  e.preventDefault();
  if (quitting) return;
  const keys = activeKeys();
  if (!keys.length) { hardExit = true; app.quit(); return; }
  quitting = true;
  log('正在关闭浏览器进程…');
  for (const key of keys) {
    try { fs.writeFileSync(stopFlagFor(key), '1'); } catch (err) {}
  }
  let waited = 0;
  const timer = setInterval(() => {
    waited += 500;
    if (!activeKeys().length || waited >= 10000) {
      clearInterval(timer);
      for (const key of activeKeys()) {
        const r = runs.get(key);
        if (r.engine) killTree(r.engine.pid);
        if (r.loginProc) killTree(r.loginProc.pid);
      }
      hardExit = true;
      setTimeout(() => app.quit(), 400);
    }
  }, 500);
}

// 考试只读探查：把考试入口、页面结构、JSON 接口写进 logs/exam-probe.json。
// 严格不点「开始考试」、不提交答案，跑完直接退出。
function runExamProbe() {
  return new Promise((resolve) => {
    const cfg = loadConfig();
    const keys = platformKeys(cfg);
    const platform = process.env.CDCAS_EXAM_PLATFORM || keys[0] || 'duxingkej';
    const list = accountsOf(cfg, platform);
    const acc = list.find((a) => a.username && hasAccountPassword(a)) || list[0] || {};
    const runKey = acc && acc.id ? runKeyOf(platform, acc) : platform;
    const pass = acc && !lockedKeys.has(runKey) ? decryptAccount(acc) : '';
    const file = path.join(dataHome, 'logs', 'exam-probe.json');
    let buf = '';
    let child = null;
    try {
      const script = process.env.CDCAS_EXAM_SCRIPT || 'exam.mjs';
      // 探查脚本的额外参数（--course=、--enter 等），诊断入口专用
      const extra = String(process.env.CDCAS_EXAM_ARGS || '').split(/\s+/).filter(Boolean);
      child = spawn(process.execPath, [path.join(engineDir, script), platform, ...extra], {
        cwd: root,
        env: childEnv({
          CDCAS_PROFILE: runKey,
          CDCAS_HIDDEN: '1',
          CDCAS_BROWSER: cfg.browser || 'auto',
          CDCAS_SCHOOL: schoolOf(platform),
        }),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    } catch (e) {
      bootLog('exam probe spawn fail ' + (e && e.message));
      console.log('[exam] spawn fail ' + (e && e.message));
      return resolve();
    }
    child.on('message', (m) => {
      if (!m || m.t !== 'auth-ready') return;
      try { child.send({ t: 'auth', user: (acc && acc.username) || '', pass, school: schoolOf(platform) }); } catch (e) {}
    });
    child.stdout.on('data', (d) => { buf += String(d); });
    child.stderr.on('data', (d) => { buf += String(d); });
    child.on('close', (code) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf);
      } catch (e) {}
      const m = buf.match(/@@exams? (.*)/);
      console.log('[exam] exit ' + code + ' saved ' + file);
      if (m) console.log('[exam] ' + m[1].slice(0, 6000));
      resolve();
    });
  });
}

function runSmoke() {
  console.log('[smoke] ready');
  const dataDir = path.join(dataHome, 'logs');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code);
  async function waitFor(code, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try { if (await js(code)) return true; } catch (e) {}
      await sleep(200);
    }
    return false;
  }
  async function shot(name, target = win) {
    for (let i = 0; i < 5; i++) {
      try {
        if (target === win) { win.moveTop(); win.focus(); }
        target.webContents.invalidate();
        await sleep(350);
        const img = await target.webContents.capturePage();
        fs.writeFileSync(path.join(dataDir, name), img.toPNG());
        return true;
      } catch (e) {
        await sleep(400);
      }
    }
    console.log('[smoke] shot failed ' + name);
    return false;
  }
  const measure = `(() => {
    const all = Array.from(document.querySelectorAll('body *'));
    const fonts = all.map((el) => parseFloat(getComputedStyle(el).fontSize)).filter((v) => v > 0);
    return {
      innerWidth, innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      minFont: Math.min.apply(null, fonts),
    };
  })()`;

  setTimeout(async () => {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      win.show();
      win.moveTop();
      win.focus();
      const ocr = await startOcr();
      console.log('[smoke] ocr ' + JSON.stringify({ ok: !!ocr.ok, base: ocrState.base, state: ocrState.state, reason: ocrState.reason, owned: ocrState.owned }));
      await waitFor(`document.querySelectorAll('.platform-card').length >= 3`);
      await js(`window.cdas.saveAccount({ platform: 'duxingkej', username: 'duxing', remark: '主号', password: 'demo-pass' })`);
      await js(`window.cdas.saveAccount({ platform: 'duxingkej', username: 'duxing2', remark: '小号', password: 'demo-pass' })`);
      await js(`window.cdas.saveAccount({ platform: 'chaoxiankeji', username: 'cx001', remark: '', password: 'demo-pass' })`);
      win.webContents.reload();
      await waitFor(`document.querySelectorAll('.platform-card').length >= 3`);
      await sleep(400);
      const cfg = await js(`window.cdas.getConfig()`);
      console.log('[smoke] platforms ' + JSON.stringify(cfg.platforms.map((p) => ({
        key: p.key,
        accounts: p.accounts.map((a) => ({ user: a.username, remark: a.remark, hasPass: a.hasPassword })),
      }))));
      // 自定义域名：加一个看卡片是否出现，再移除
      await js(`document.getElementById('add-site').click()`);
      await sleep(280);
      await shot('smoke-ui-site.png');
      console.log('[smoke] site-dialog ' + JSON.stringify(await js(`(() => {
        const d = document.querySelector('#site-layer .dialog');
        const b = d.getBoundingClientRect();
        return { open: !document.getElementById('site-layer').hidden, w: Math.round(b.width), h: Math.round(b.height), focused: document.activeElement && document.activeElement.id };
      })()`)));
      await js(`(() => {
        document.getElementById('site-host').value = 'cdcas.example.edu.cn';
        document.getElementById('site-name').value = '测试域名';
        document.getElementById('site-save').click();
      })()`);
      await sleep(1000);
      console.log('[smoke] site-add ' + JSON.stringify(await js(`(() => {
        const c = document.querySelector('.platform-card[data-key="cdcas.example.edu.cn"]');
        return { card: !!c, name: c ? c.querySelector('.platform-title').textContent : '', removable: !!(c && c.querySelector('[data-act="remove-site"]')) };
      })()`)));
      await js(`(() => { const b = document.querySelector('.platform-card[data-key="cdcas.example.edu.cn"] [data-act="remove-site"]'); if (b) b.click(); })()`);
      await sleep(1000);
      console.log('[smoke] site-remove ' + JSON.stringify(await js(`({ card: !!document.querySelector('.platform-card[data-key="cdcas.example.edu.cn"]') })`)));

      await shot('smoke-ui.png');

      const dux = cfg.platforms.find((p) => p.key === 'duxingkej');
      const cx = cfg.platforms.find((p) => p.key === 'chaoxiankeji');
      const accA = dux && dux.accounts[0];
      const accB = cx && cx.accounts[0];
      if (!accA || !accB) throw new Error('smoke account missing');
      const runA = accA.runKey;
      const runB = accB.runKey;

      // 两个平台各一个账号：验证多账号独立进度、独立状态
      const now = new Date().toISOString();
      const stA = { updatedAt: now, state: 'playing', course: { title: '大学生国家安全教育', progress: 42 }, node: { index: 3, total: 62, nodeTitle: '2.3 总体国家安全观的基本特点', currentTime: 128, duration: 523, next: {} } };
      const stB = { updatedAt: now, state: 'playing', course: { title: '形势与政策', progress: 12 }, node: { index: 1, total: 40, nodeTitle: '1.1 课程导学', currentTime: 35, duration: 600, next: {} } };
      runs.set(runA, Object.assign(runOf(runA, { platform: 'duxingkej', accountId: accA.id, label: '主号', username: 'duxing' }), { phase: 'running', startedAt: Date.now() - 60000 }));
      runs.set(runB, Object.assign(runOf(runB, { platform: 'chaoxiankeji', accountId: accB.id, label: 'cx001', username: 'cx001' }), { phase: 'running', startedAt: Date.now() - 60000 }));
      statusCache.set(runA, { raw: JSON.stringify(stA), obj: stA });
      statusCache.set(runB, { raw: JSON.stringify(stB), obj: stB });
      send('app:status', { key: runA, data: stA });
      send('app:status', { key: runB, data: stB });
      send('app:phase', { key: runA, platform: 'duxingkej', accountId: accA.id, phase: 'running' });
      send('app:phase', { key: runB, platform: 'chaoxiankeji', accountId: accB.id, phase: 'running' });
      const accC = dux.accounts[1] || null;
      const runC = accC ? accC.runKey : '';
      if (accC) {
        const stC = { updatedAt: now, state: 'playing', course: { title: '大学生国家安全教育', progress: 38 }, node: { index: 12, total: 62, nodeTitle: '3.2 重点领域国家安全', currentTime: 64, duration: 481, next: {} } };
        runs.set(runC, Object.assign(runOf(runC, { platform: 'duxingkej', accountId: accC.id, label: '小号', username: 'duxing2' }), { phase: 'running', startedAt: Date.now() - 30000 }));
        statusCache.set(runC, { raw: JSON.stringify(stC), obj: stC });
        send('app:status', { key: runC, data: stC });
        send('app:phase', { key: runC, platform: 'duxingkej', accountId: accC.id, phase: 'running' });
      }
      pushPet();

      const demo = path.join(root, '.userdata', 'smoke-fixture.jpg');
      const pushDemoFrame = () => {
        if (!fs.existsSync(demo)) return;
        // 走生产链路：Uint8Array → 渲染层 Blob → createImageBitmap → canvas
        send('app:frame', { key: runA, w: 1280, h: 800, bytes: fs.readFileSync(demo), at: Date.now() });
      };
      await js(`document.querySelector('.account-row[data-run="${runA}"]').click()`);
      await sleep(150);
      pushDemoFrame();
      await sleep(700);
      console.log('[smoke] ui ' + JSON.stringify(await js(`(() => ({
        current: (document.querySelector('.account-row[aria-current="true"]') || {}).dataset?.run || null,
        chip: document.getElementById('preview-chip').textContent,
        imgHidden: document.getElementById('frame').hidden,
        rowBars: document.querySelectorAll('.account-row .account-bar i').length,
        loadedAt: window.__uiLoadedAt,
      }))()`)));
      await shot('smoke-ui-preview.png');
      if (accC) {
        const qv = await js(`(() => {
          const r = document.querySelector('.account-row[data-run="${runC}"]');
          return { state: r && r.querySelector('.account-state').textContent, btn: r && r.querySelector('.mini').textContent, pct: r && r.querySelector('[data-role="pct"]').textContent };
        })()`);
        console.log('[smoke] parallel ' + JSON.stringify(qv));
      }
      console.log('[smoke] preview pushed');

      // 完成态：账号学完后进程停下，预览区立刻换成小兔子，账号行变成可再次开始
      send('app:status', { key: runB, data: { updatedAt: new Date().toISOString(), state: 'done', allDone: true, courses: [] } });
      send('app:phase', { key: runB, phase: 'idle' });
      await js(`document.querySelector('.account-row[data-run="${runB}"]').click()`);
      await sleep(500);
      console.log('[smoke] done ' + JSON.stringify(await js(`(() => {
        const card = document.getElementById('stage-done');
        const row = document.querySelector('.account-row[data-run="${runB}"]');
        return {
          rabbit: !card.hidden,
          title: card.hidden ? '' : document.getElementById('done-title').textContent,
          chip: document.getElementById('preview-chip').textContent,
          rowState: row && row.querySelector('.account-state').textContent,
          rowBtn: row && row.querySelector('.mini').textContent,
        };
      })()`)));
      await shot('smoke-ui-done.png');
      await js(`document.querySelector('.account-row[data-run="${runA}"]').click()`);
      await sleep(200);

      // 输入链路：预览上的真实指针/键盘事件 → renderer → main → 引擎 stdin（用临时子进程回显验证）
      const echoPath = path.join(dataDir, 'input-echo.txt');
      try { fs.rmSync(echoPath, { force: true }); } catch (e) {}
      const echo = spawn(process.execPath, ['-e', [
        `const fs=require('fs');`,
        `process.stdin.setEncoding('utf8');`,
        `let all='';`,
        `process.stdin.on('data',(d)=>{all+=d;});`,
        `setTimeout(()=>{fs.writeFileSync(${JSON.stringify(echoPath)},all);process.exit(0);},1800);`,
      ].join('')], { cwd: root, env: childEnv(), windowsHide: true });
      wireChild(echo, runA);
      runOf(runA).engine = echo;
      await js(`window.cdas.input({ run: ${JSON.stringify(runA)}, ev: { type: 'click', x: 0.4, y: 0.5 } })`);
      await js(`(() => {
        const img = document.getElementById('frame');
        const r = img.getBoundingClientRect();
        const cx = r.left + r.width * 0.4, cy = r.top + r.height * 0.5;
        const opt = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerId: 1, button: 0, isPrimary: true };
        img.dispatchEvent(new PointerEvent('pointerdown', opt));
        img.dispatchEvent(new PointerEvent('pointermove', Object.assign({}, opt, { clientX: cx + 12 })));
        img.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, opt, { clientX: cx + 12 })));
        img.dispatchEvent(new WheelEvent('wheel', Object.assign({}, opt, { deltaY: 160 })));
        const ta = document.getElementById('stage-input');
        ta.focus();
        ta.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', code: 'KeyA' }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter', code: 'Enter' }));
        ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '验证码' }));
      })()`);
      await sleep(2300);
      const echoed = fs.existsSync(echoPath) ? fs.readFileSync(echoPath, 'utf8') : '';
      const types = echoed.split('\n').filter((l) => l.startsWith('@@in ')).map((l) => { try { const m = JSON.parse(l.slice(5)); return m.type + (m.text ? ':' + m.text : ''); } catch (e) { return '?'; } });
      console.log('[smoke] input ' + JSON.stringify({ types }));
      runOf(runA).engine = null;
      try { echo.kill(); } catch (e) {}
      await shot('smoke-ui-input.png');

      console.log('[smoke] metrics ' + JSON.stringify(await js(measure)));

      // 账号抽屉
      await js(`document.querySelector('.account-row[data-run="${runA}"] [data-act="edit"]').click()`);
      await sleep(500);
      await shot('smoke-ui-drawer.png');
      console.log('[smoke] drawer ' + JSON.stringify(await js(`(() => {
        const c = document.getElementById('d-ocr');
        return { ocr: c.textContent, tone: c.dataset.tone };
      })()`)));
      await js(`document.getElementById('drawer-close').click()`);
      await sleep(300);

      // 设置面板
      await js(`document.getElementById('pet-style').click()`);
      await sleep(320);
      console.log('[smoke] settings ' + JSON.stringify(await js(`(() => {
        const box = document.getElementById('style-pop');
        const b = box.getBoundingClientRect();
        return {
          open: !box.hidden,
          scrim: !document.getElementById('settings-scrim').hidden,
          box: { w: Math.round(b.width), h: Math.round(b.height) },
          rows: document.querySelectorAll('.opt-row').length,
          qr: document.querySelectorAll('#about-card .tip img').length,
        };
      })()`)));
      await shot('smoke-ui-style.png');
      // 点整行能不能切开关（label 包裹），切完还原
      console.log('[smoke] row-toggle ' + JSON.stringify(await js(`(() => {
        const input = document.getElementById('script-muted');
        const row = input.closest('.opt-row');
        const before = input.checked;
        row.querySelector('.opt-name').click();
        const after = input.checked;
        row.querySelector('.opt-name').click();
        return { before, after, restored: input.checked === before };
      })()`)));
      await js(`Array.from(document.querySelectorAll('#browser-seg .seg-btn')).find((b) => b.dataset.value === 'msedge').click()`);
      await sleep(400);
      const seg = await js(`(async () => {
        const c = await window.cdas.getConfig();
        return { browser: c.browser, on: (document.querySelector('#browser-seg .is-on') || {}).dataset?.value };
      })()`);
      console.log('[smoke] browser-seg ' + JSON.stringify(seg));
      await js(`document.getElementById('style-reset').click()`);
      await sleep(500);
      console.log('[smoke] reset ' + JSON.stringify(await js(`({
        size: document.getElementById('style-size').value,
        opacity: document.getElementById('style-opacity').value,
        browser: (document.querySelector('#browser-seg .is-on') || {}).dataset?.value,
      })`)));
      await js(`document.getElementById('style-close').click()`);
      await sleep(200);

      // 学习记录面板：能打开、能列出账号（真实抓取要真账号，冒烟里不等结果）
      await js(`document.getElementById('records-open').click()`);
      await sleep(600);
      console.log('[smoke] records ' + JSON.stringify(await js(`(() => {
        const box = document.getElementById('records-pop');
        const b = box.getBoundingClientRect();
        return {
          open: !document.getElementById('records-layer').hidden,
          box: { w: Math.round(b.width), h: Math.round(b.height) },
          domains: document.querySelectorAll('.records-domain').length,
          accounts: document.querySelectorAll('.rec-acc').length,
          refresh: !!document.getElementById('records-refresh-all'),
          overflowX: document.documentElement.scrollWidth - innerWidth,
        };
      })()`)));
      await shot('smoke-ui-records.png');
      await js(`document.getElementById('records-close').click()`);
      await sleep(200);

      // 放大
      await js(`document.getElementById('expand').click()`);
      await sleep(400);
      await shot('smoke-ui-zoom.png');
      await js(`document.getElementById('expand-close').click()`);
      console.log('[smoke] zoom ok');

      win.setSize(920, 680);
      await sleep(600);
      console.log('[smoke] narrow ' + JSON.stringify(await js(measure)));
      await shot('smoke-ui-narrow.png');

      if (petWin) {
        const petMetrics = await petWin.webContents.executeJavaScript(`(() => {
          const r = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
          return {
            iw: innerWidth, ih: innerHeight,
            bubble: r('.bubble'),
            rows: document.querySelectorAll('.acc-row').length,
            stage: r('.stage'),
            svg: r('svg'),
          };
        })()`);
        console.log('[smoke] pet ' + JSON.stringify(petMetrics));
        await shot('smoke-pet.png', petWin);
        // 断网状态：晕晕的动画 + 等网络文案
        petWin.webContents.send('pet:status', {
          state: 'active', count: 1, mood: 'dizzy', items: [{
            runKey: 'smoke', platform: 'duxingkej', platformLabel: '读行科技', account: '243817330117',
            phase: 'running', state: 'offline', updatedAt: new Date().toISOString(),
          }],
        });
        await sleep(400);
        const offline = await petWin.webContents.executeJavaScript(`(() => {
          const q = (s) => document.querySelector(s);
          return {
            mood: document.body.dataset.mood,
            title: (q('#title') || {}).textContent || '',
            sub: (q('#sub') || {}).textContent || '',
            row: (q('.acc-state') || {}).textContent || '',
            eyes: document.querySelectorAll('.eyes-dizzy .dizzy-eye').length,
            spin: q('.dizzy-eye') ? getComputedStyle(q('.dizzy-eye')).animationName : '',
          };
        })()`);
        console.log('[smoke] pet-offline ' + JSON.stringify(offline));
        await shot('smoke-pet-offline.png', petWin);
        pushPet();
        const poke = await petWin.webContents.executeJavaScript(`(() => { const b = document.getElementById('poke').getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; })()`);
        petWin.webContents.sendInputEvent({ type: 'mouseDown', x: poke.x, y: poke.y, button: 'left', clickCount: 1 });
        petWin.webContents.sendInputEvent({ type: 'mouseUp', x: poke.x, y: poke.y, button: 'left', clickCount: 1 });
        await sleep(450);
        await shot('smoke-pet-poke.png', petWin);

        await js(`window.cdas.prefsSet({ petSize: 1.2, petOpacity: 0.9 })`);
        await sleep(600);
        const style = await js(`window.cdas.getConfig()`);
        const bounds = petWin.getBounds();
        console.log('[smoke] pet-style ' + JSON.stringify({ size: style.petSize, opacity: style.petOpacity, bounds, zoom: petWin.webContents.getZoomFactor() }));
        await shot('smoke-pet-large.png', petWin);
      }
      const sp = await js(`window.cdas.prefsSet({ script: { autoPlay: false, autoNext: false, muted: false } })`);
      console.log('[smoke] script-prefs ' + JSON.stringify(sp.script));
      await js(`window.cdas.prefsSet({ script: { autoPlay: true, autoNext: true, muted: true } })`);
      const ocrOff = await js(`window.cdas.prefsSet({ ocrAuto: false })`);
      console.log('[smoke] ocr-off ' + JSON.stringify({ auto: ocrOff.ocrAuto, state: ocrOff.ocr && ocrOff.ocr.state }));
      console.log('[smoke] screenshots saved');
    } catch (e) {
      console.log('[smoke] failed: ' + e.message);
    }
    closing = true;
    app.quit();
  }, 2000);
}

process.on('uncaughtException', (e) => bootLog('uncaught ' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => bootLog('rejection ' + (e && e.stack || e)));

// 单实例锁：GPU 降级重启时上一个实例可能还没退干净，带 --gpu-retry 的新实例等它释放锁再抢
function acquireLock() {
  if (app.requestSingleInstanceLock()) return true;
  if (!process.argv.some((a) => a === '--gpu-retry')) return false;
  const sab = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    try { Atomics.wait(sab, 0, 0, 200); } catch (e) { break; }
    if (app.requestSingleInstanceLock()) return true;
  }
  return false;
}
const gotLock = PROBE || acquireLock();
bootLog('lock=' + gotLock);
if (PROBE) {
  // 探针子进程只等 runVaultProbe 解完退出：不建窗口、不起轮询和 OCR
} else if (!gotLock) {
  bootLog('quit: no lock');
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.on('before-quit', onBeforeQuit);
  // OCR 服务只关自己拉起的；外部启动的服务不碰（pythonw 还会靠 stdin 关闭/父进程监视自行退出）
  app.on('will-quit', () => {
    // 兜底：万一还有没退干净的引擎/登录进程，连同它拉起的 Chrome 一起收掉
    for (const r of runs.values()) {
      if (r.engine) { try { killTree(r.engine.pid); } catch (e) {} }
      if (r.loginProc) { try { killTree(r.loginProc.pid); } catch (e) {} }
    }
    for (const child of recordsProc.values()) { try { killTree(child.pid); } catch (e) {} }
    for (const ex of examRuns.values()) { try { if (ex.child) killTree(ex.child.pid); } catch (e) {} }
    if (ocrState.owned && ocrState.pid) killPid(ocrState.pid);
    if (cloak) cloak.stop();
  });
  app.on('window-all-closed', () => { if (!closing) app.quit(); });

  app.whenReady().then(async () => {
    startedAt = Date.now();
    bootLog('ready dataHome=' + dataHome + ' userData=' + app.getPath('userData'));
    // 记录真实 GPU 状态：以后用户反馈"卡/黑屏"时，这里能直接看出是硬件加速失效还是别的
    try {
      const f = app.getGPUFeatureStatus() || {};
      bootLog('gpu features ' + JSON.stringify(f));
      if (f.gpu_compositing && !/enabled/i.test(f.gpu_compositing)) bootLog('gpu compositing 未启用：' + f.gpu_compositing);
    } catch (e) { bootLog('gpu features fail ' + (e && e.message)); }
    fs.mkdirSync(path.join(dataHome, 'logs'), { recursive: true });
    // 上一轮如果是被强杀/崩溃/断电结束，引擎和它拉起的浏览器会留在系统里，窗口停在屏幕
    // 左上角还带着恢复气泡。开窗口之前先按自己的特征清干净（只认 .profiles 与 engine 目录）。
    const orphanSweep = killOrphanBrowsers({ dataHome, engineDir, before: Date.now(), log: bootLog }).catch(() => {});
    await startHub();
    // 只读探查是一次性进程：等清理做完再拉浏览器，避免自己的进程被上一轮的清扫扫到
    if (EXAM_PROBE) {
      await orphanSweep;
      await startOcr().catch(() => {});
      await runExamProbe();
      if (ocrState.owned && ocrState.pid) killPid(ocrState.pid);
      app.exit(0);
      return;
    }
    // OCR 鉴权 token：外部指定的服务（CDCAS_OCR）不归我们管；自己拉起的服务必须带 token
    if (String(process.env.CDCAS_OCR || '').trim()) delete process.env.CDCAS_OCR_TOKEN;
    else process.env.CDCAS_OCR_TOKEN = OCR_TOKEN;
    const aboutBad = verifyAboutAssets() || verifyAboutHtml();
    if (aboutBad) { failIntegrity(aboutBad); return; }
    cleanupOldLogs();
    if (SMOKE) {
      try { fs.rmSync(path.join(dataHome, 'config.json'), { force: true }); } catch (e) {}
      cfgCache = null; cfgMtime = 0; cfgCheckedAt = 0;
      try {
        for (const f of fs.readdirSync(path.join(dataHome, 'logs'))) {
          if (/^(status-|preview-|stop-)/.test(f)) fs.rmSync(path.join(dataHome, 'logs', f), { force: true });
        }
      } catch (e) {}
    }
    migratePlainSecrets();
    registerIpc();
    createWindow();
    if (SMOKE || loadConfig().pet !== false) createPetWindow();
    setInterval(pollStatus, 1000);
    setInterval(pollPreview, 1000);
    setInterval(pollLiveRecords, 1500);
    if (SMOKE) { runSmoke(); return; }
    // 打开软件就把 OCR 拉起来，并自检账号密码能否解开（解不开的用旧密钥自动恢复）
    selfCheckVault().catch((e) => bootLog('vault check fail ' + (e && e.message || e)));
    // 记录/考试若需重新登录，验证码要交给 OCR：等它起来再预读，免得白跑一次登录
    const ocrReady = loadConfig().ocrAuto !== false
      ? startOcr().catch(() => null)
      : Promise.resolve(setOcrState({ state: 'off', base: '', reason: 'disabled' }));
    ocrReady.then(() => setTimeout(warmUpReads, 600));
  });

  app.on('activate', () => { if (!win) createWindow(); });
}
