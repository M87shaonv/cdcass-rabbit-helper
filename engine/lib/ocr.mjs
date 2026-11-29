// 本机 OCR 服务（ddddocr）：/health 探测、/ocr 识别、静默拉起与就绪等待。
// 桌面端由主进程在启动时统一拉起并常驻；登录 / 连播引擎只探测，不重复启动。
// 拉起一律经过 ocr_host.py：父进程退出（stdin 关闭）时服务自行结束，不会留下孤儿进程。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OCR_HOST = path.join(ROOT, 'engine', 'ocr', 'ocr_host.py');
const DEFAULT_PORT = 8899;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ocrBase() {
  const b = String(process.env.CDCAS_OCR || '').trim();
  return /^https?:\/\//.test(b) ? b.replace(/\/+$/, '') : 'http://127.0.0.1:' + DEFAULT_PORT;
}

export function ocrToken() {
  return String(process.env.CDCAS_OCR_TOKEN || '').trim();
}

// 本机服务也要鉴权：任意网页/程序都能访问 127.0.0.1，没 token 就等于把验证码识别接口公开
function ocrHeaders(extra) {
  const h = Object.assign({}, extra || {});
  const t = ocrToken();
  if (t) h['X-OCR-Token'] = t;
  return h;
}

export async function ocrHealth(base = ocrBase(), timeoutMs = 2000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(base + '/health', { headers: ocrHeaders(), signal: ctrl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    // 只认 JSON 里明确 ok:true 的 ddddocr 服务；随便回个 true 的端口不算。
    // 带 token 时还要求响应里有 X-OCR-Auth 标记：确认是我们拉起、且真的校验了 token 的实例。
    const needAuth = !!ocrToken();
    const authed = !needAuth || r.headers.get('x-ocr-auth') === '1';
    const ok = r.ok && !!json && json.ok === true && authed;
    return { ok, status: r.status, text: text.slice(0, 120), json, authed };
  } catch (e) {
    return { ok: false, status: 0, text: String(e && e.message || e), json: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function ocrImage(b64, timeoutMs = 15000) {
  if (!b64) return '';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(ocrBase() + '/ocr', {
      method: 'POST',
      headers: ocrHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ image: b64 }),
      signal: ctrl.signal,
    });
    if (!r.ok) return '';
    const j = await r.json();
    return String(j.code ?? j.text ?? j.result ?? '').replace(/[^0-9a-zA-Z]/g, '');
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

export function serverAt(base) {
  return !!(base && fs.existsSync(path.join(base, 'ddddocr_server.py')));
}

export function pythonAt(base) {
  const names = [
    path.join('python', 'pythonw.exe'),
    path.join('python', 'python.exe'),
    path.join('.venv', 'Scripts', 'pythonw.exe'),
    path.join('.venv', 'Scripts', 'python.exe'),
  ];
  for (const n of names) {
    const p = path.join(base, n);
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return '';
}

export function ocrHomeUsable(dir) {
  return !!dir && serverAt(dir) && !!pythonAt(dir);
}

// 开发态：从 build/ocr-runtime.zip 解压到 .userdata/ocr-dev/<版本>，之后直接复用
function extractDevRuntime() {
  const zip = path.join(ROOT, 'build', 'ocr-runtime.zip');
  if (!fs.existsSync(zip)) return '';
  let ver = 'dev';
  try { ver = fs.readFileSync(path.join(ROOT, 'build', 'ocr-runtime.version'), 'utf8').trim() || ver; } catch (e) {}
  ver = ver.replace(/[^a-z0-9._-]/gi, '').slice(0, 40);
  if (!ver || ver === '.' || ver === '..' || ver.startsWith('.')) ver = 'dev';
  const base = path.resolve(ROOT, '.userdata', 'ocr-dev');
  const dest = path.resolve(base, ver);
  if (!dest.startsWith(base + path.sep)) return '';
  if (ocrHomeUsable(dest)) return dest;
  fs.mkdirSync(dest, { recursive: true });
  const tmp = dest + '.tmp';
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(tmp, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const attempts = [
    [fs.existsSync(tar) ? tar : 'tar', ['-xf', zip, '-C', tmp]],
    ['powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Expand-Archive -LiteralPath \'' + zip.replace(/'/g, "''") + '\' -DestinationPath \'' + tmp.replace(/'/g, "''") + '\' -Force']],
  ];
  for (const [bin, args] of attempts) {
    try {
      spawnSync(bin, args, { windowsHide: true, stdio: 'ignore' });
    } catch (e) {}
    if (ocrHomeUsable(tmp)) {
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch (e) {}
      fs.renameSync(tmp, dest);
      return dest;
    }
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  return '';
}

// OCR 运行时目录：环境变量指定 → 仓库 ocr/（含 venv）→ 开发态解压目录
export function resolveOcrHome() {
  if (process.env.CDCAS_OCR_HOME) return ocrHomeUsable(process.env.CDCAS_OCR_HOME) ? process.env.CDCAS_OCR_HOME : '';
  const local = path.join(ROOT, 'ocr');
  if (ocrHomeUsable(local)) return local;
  return extractDevRuntime();
}

// 默认端口空着就用默认端口（命令行工具、其它程序默认连它）；被占用时让系统分配一个空闲端口
export function freePort(host = '127.0.0.1', preferred = DEFAULT_PORT) {
  const tryListen = (port) => new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, host, () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  return tryListen(preferred).catch(() => tryListen(0));
}

// 自己拉起的 OCR 子进程：收尾时先关掉 stdin 管道再结束进程（管道句柄挂着会让进程退出时报 libuv 断言）
const children = new Map();

export function killPid(pid) {
  if (!pid) return;
  const c = children.get(pid);
  if (c) { try { c.stdin.destroy(); } catch (e) {} }
  try { process.kill(pid, 'SIGKILL'); } catch (e) {}
}

function openLog(dataHome) {
  const file = path.join(dataHome, 'logs', 'ocr-server.log');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.truncateSync(file, 0);
    return { fd: fs.openSync(file, 'a'), file };
  } catch (e) {
    return { fd: 'ignore', file: '' };
  }
}

// 拉起 OCR 并等到 /health 就绪。冷启动要先加载 onnx 模型，首次解压后还会被杀毒软件扫一遍，默认等 60 秒。
// 运行时自检：真跑一次 import，把 Python 的报错原样留下来。
// 打包到干净机器上最常见的失败是缺 VC++ 运行库（0xC0000135 / ImportError: DLL load failed），
// 这时 python 进程可能连 stderr 都写不出来，所以两条路都试：先跑 import，跑不起来再报退出码。
export function probeRuntime(home) {
  const py = pythonAt(home);
  if (!py) return Promise.resolve({ ok: false, out: '', err: '没有 python.exe' });
  const code = "import sys, onnxruntime, ddddocr; ddddocr.DdddOcr(show_ad=False, beta=True); print('PYOK', sys.version.split()[0])";
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      try { if (child && child.pid) child.kill(); } catch (e) {}
      resolve(r);
    };
    try {
      child = spawn(py, ['-c', code], {
        cwd: home,
        windowsHide: true,
        env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', NO_COLOR: '1', PYTHONNOUSERSITE: '1' }),
      });
    } catch (e) {
      resolve({ ok: false, out: '', err: '启动失败：' + (e && e.message || e) });
      return;
    }
    const timer = setTimeout(() => finish({ ok: false, out, err: (err + ' 自检超时').trim() }), 90000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, out, err: (err + ' ' + (e && e.message || e)).trim() }); });
    child.on('exit', (code2) => {
      clearTimeout(timer);
      if (code2 === 0) return finish({ ok: out.includes('PYOK'), out, err });
      const hint = code2 === 3221225781 ? '（缺少 VC++ 运行库 / DLL，0xC0000135）'
        : code2 === 3221225595 ? '（缺少 DLL 或被杀软拦截，0xC000007B）' : '';
      finish({ ok: false, out, err: (err || '退出码 ' + code2 + hint).trim(), status: code2 });
    });
  });
}

export async function startOcrServer(opts) {
  const home = opts.home;
  const port = opts.port || DEFAULT_PORT;
  const waitMs = opts.waitMs || 60000;
  const py = pythonAt(home);
  const server = path.join(home, 'ddddocr_server.py');
  if (!py || !fs.existsSync(server)) return { ok: false, reason: '未找到 OCR 运行时：' + home };
  const base = 'http://127.0.0.1:' + port;
  const { fd, file } = openLog(opts.dataHome || ROOT);
  let child;
  try {
    // 只给 OCR 进程它需要的变量：主进程的本地 RPC token、账号密码都不该出现在它的环境里
    const env = Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', NO_COLOR: '1', PYTHONNOUSERSITE: '1', PYTHONUNBUFFERED: '1' });
    for (const k of ['CDCAS_HUB_TOKEN', 'CDCAS_PASS', 'CDCAS_USER']) delete env[k];
    child = spawn(py, [OCR_HOST, server, String(port)], {
      cwd: home,
      stdio: ['pipe', fd, fd],
      windowsHide: true,
      // PYTHONUNBUFFERED：pythonw 下日志走文件，不设缓冲会导致进程被杀时日志全丢
      env,
    });
  } catch (e) {
    if (fd !== 'ignore') { try { fs.closeSync(fd); } catch (err) {} }
    return { ok: false, reason: 'OCR 启动失败：' + (e && e.message || e) };
  }
  // 不让这个常驻子进程拖住本进程退出；真正的清理由调用方 killPid / stdin 关闭完成
  child.unref();
  child.stdin.on('error', () => {});
  let exited = null;
  let spawnErr = '';
  // spawn 失败（文件被杀软删了、没有执行权限）只会 emit 'error'，不挂监听会在主进程里抛出
  child.on('error', (e) => { spawnErr = (e && e.message) || String(e); });
  child.on('exit', (code) => { exited = code == null ? -1 : code; children.delete(child.pid); });
  const pid = child.pid || 0;
  if (pid) children.set(pid, child);
  const started = Date.now();
  const result = (r) => {
    if (fd !== 'ignore') { try { fs.closeSync(fd); } catch (e) {} }
    return Object.assign({ base, port, home, pid, logFile: file, ms: Date.now() - started }, r);
  };
  // 留一点时间让 spawn 的 error / 立即退出暴露出来，否则会白等一次健康检查
  await sleep(250);
  while (Date.now() - started < waitMs) {
    if (spawnErr) return result({ ok: false, reason: 'OCR 进程无法启动：' + spawnErr });
    if (exited != null) return result({ ok: false, reason: 'OCR 进程启动后退出（退出码 ' + exited + '）' });
    const h = await ocrHealth(base, 1500);
    if (h.ok) return result({ ok: true, started: true });
    await sleep(500);
  }
  killPid(pid);
  return result({ ok: false, reason: 'OCR 服务 ' + Math.round(waitMs / 1000) + ' 秒内未就绪' });
}

// 引擎入口（登录 / 连播）用：已有就绪的服务就直接连；桌面端托管时只等待就绪，命令行单独跑时自己拉起。
export async function ensureOcr(opts = {}) {
  const base = ocrBase();
  const h = await ocrHealth(base, 1200);
  if (h.ok) return { ok: true, started: false, base, health: h };
  if (process.env.CDCAS_OCR_MANAGED === '1') {
    const end = Date.now() + (opts.waitMs || 30000);
    while (Date.now() < end) {
      await sleep(700);
      const h2 = await ocrHealth(base, 1200);
      if (h2.ok) return { ok: true, started: false, base, health: h2 };
    }
    return { ok: false, started: false, base, reason: 'OCR 服务未就绪（' + base + '）' };
  }
  const home = resolveOcrHome();
  if (!home) return { ok: false, started: false, reason: '未找到 OCR 运行时' };
  const port = await freePort();
  const r = await startOcrServer({ home, port, dataHome: opts.dataHome || process.env.CDCAS_DATA_HOME || ROOT, waitMs: opts.waitMs || 60000 });
  if (r.ok) {
    process.env.CDCAS_OCR = r.base;
    process.on('exit', () => killPid(r.pid));
  }
  return r;
}
