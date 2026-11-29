// 组装随包 OCR 运行时：嵌入版 Python 3.10 + 精简 ddddocr 依赖 → build/ocr-runtime.zip
// 源目录默认本仓库 ocr/（可用 CDCAS_OCR_SRC 覆盖）；已构建过则直接复用，--force 重建。
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const stage = path.join(buildDir, 'ocr-stage');
const cacheDir = path.join(buildDir, 'cache');
const src = process.env.CDCAS_OCR_SRC || path.join(root, 'ocr');
const outZip = path.join(buildDir, 'ocr-runtime.zip');
const outVer = path.join(buildDir, 'ocr-runtime.version');

const PY_NAME = 'python-3.10.11-embed-amd64.zip';
const pyZip = path.join(cacheDir, PY_NAME);
const pyUrls = [
  process.env.CDCAS_PY_EMBED_URL,
  'https://registry.npmmirror.com/-/binary/python/3.10.11/' + PY_NAME,
  'https://www.python.org/ftp/python/3.10.11/' + PY_NAME,
].filter(Boolean);

// 只保留分类识别链路的依赖：cv2 只在检测/滑块路径用到，sympy/mpmath 只在 onnxruntime 工具脚本里，pip/setuptools 运行时不需要
const SKIP_TOP = new Set(['pip', 'setuptools', 'pkg_resources', 'sympy', 'mpmath', 'cv2', '__pycache__']);
const SKIP_MODELS = new Set(['common_old.onnx', 'common_det.onnx']);

const log = (m) => console.log('[ocr] ' + m);
const fail = (m) => { console.error('[ocr] ' + m); process.exit(1); };

function run(bin, args, opts = {}) {
  const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.status !== 0) throw new Error(((r.stderr || r.stdout || '').trim()) || (bin + ' 退出 ' + r.status));
  return r;
}

function sysTar() {
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return fs.existsSync(p) ? p : 'tar';
}

function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  try {
    run(sysTar(), ['-xf', zip, '-C', dest]);
    return;
  } catch (e) {
    log('tar 解压失败，改用 Expand-Archive（' + e.message + '）');
  }
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Expand-Archive -LiteralPath ' + q(zip) + ' -DestinationPath ' + q(dest) + ' -Force']);
}

async function download(url, dest) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 1024 * 1024) throw new Error('文件过小 ' + buf.length);
  fs.writeFileSync(dest, buf);
}

function copyTree(from, to, rel = '') {
  fs.mkdirSync(to, { recursive: true });
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    const relPath = rel ? rel + '/' + ent.name : ent.name;
    const s = path.join(from, ent.name);
    const d = path.join(to, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === '__pycache__') continue;
      if (!rel && SKIP_TOP.has(ent.name)) continue;
      copyTree(s, d, relPath);
    } else {
      if (/\.pyc$/i.test(ent.name)) continue;
      if (relPath.startsWith('ddddocr/') && SKIP_MODELS.has(ent.name)) continue;
      fs.copyFileSync(s, d);
    }
  }
}

async function main() {
  if (fs.existsSync(outZip) && !process.argv.includes('--force')) {
    log('复用已有 ' + outZip + '（需要重建请加 --force）');
    return;
  }
  if (!fs.existsSync(path.join(src, 'ddddocr_server.py')) || !fs.existsSync(path.join(src, '.venv', 'Lib', 'site-packages', 'ddddocr'))) {
    fail('找不到 OCR 源目录或 venv：' + src + '（可用 CDCAS_OCR_SRC 指定，或保留 build/ocr-runtime.zip 复用）');
  }
  if (!fs.existsSync(pyZip)) {
    fs.mkdirSync(cacheDir, { recursive: true });
    for (const url of pyUrls) {
      try {
        log('下载嵌入版 Python：' + url);
        await download(url, pyZip);
        break;
      } catch (e) {
        log('下载失败（' + url + '）：' + e.message);
      }
    }
  }
  if (!fs.existsSync(pyZip)) fail('缺少嵌入版 Python，请手动放到 ' + pyZip);

  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  unzip(pyZip, path.join(stage, 'python'));
  copyTree(path.join(src, '.venv', 'Lib', 'site-packages'), path.join(stage, 'python', 'Lib', 'site-packages'));
  fs.copyFileSync(path.join(src, 'ddddocr_server.py'), path.join(stage, 'ddddocr_server.py'));
  // 嵌入版默认不加载 site-packages，这里打开；路径相对 python.exe，随包可迁移
  fs.writeFileSync(path.join(stage, 'python', 'python310._pth'), 'python310.zip\n.\nLib\\site-packages\nimport site\n');

  const hash = crypto.createHash('sha1');
  hash.update(fs.readFileSync(path.join(src, 'ddddocr_server.py')));
  const ddInfo = fs.readdirSync(path.join(src, '.venv', 'Lib', 'site-packages')).find((n) => /^ddddocr-.*\.dist-info$/.test(n));
  if (ddInfo) hash.update(fs.readFileSync(path.join(src, '.venv', 'Lib', 'site-packages', ddInfo, 'METADATA')));
  hash.update(PY_NAME);
  const version = 'ocr-' + hash.digest('hex').slice(0, 10);
  fs.writeFileSync(path.join(stage, 'bundle.json'), JSON.stringify({ version, python: '3.10.11', builtAt: new Date().toISOString() }, null, 2) + '\n');

  // 自检：从无关的 cwd 起一个全新进程，验证嵌入运行时能加载 ddddocr 并建模型
  const pyExe = path.join(stage, 'python', 'python.exe');
  const code = "import sys, ddddocr; ddddocr.DdddOcr(show_ad=False, beta=True); print('ok', sys.version.split()[0])";
  const r = spawnSync(pyExe, ['-c', code], {
    cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true,
    env: Object.assign({}, process.env, { PYTHONDONTWRITEBYTECODE: '1' }),
  });
  if (r.status !== 0) fail('自检失败：' + ((r.stderr || r.stdout || '').trim() || 'exit ' + r.status));
  log('自检通过：' + (r.stdout || '').trim());

  fs.rmSync(outZip, { force: true });
  // 不带 "./" 根条目：Windows tar 解压时会对它报 chmod 权限错误，容易误判失败
  run(sysTar(), ['-a', '-cf', outZip, '-C', stage, ...fs.readdirSync(stage)]);
  fs.writeFileSync(outVer, version + '\n');
  const mb = (fs.statSync(outZip).size / 1048576).toFixed(1);
  log('产物：' + outZip + '（' + mb + ' MB，' + version + '）');
  if (!process.argv.includes('--keep')) fs.rmSync(stage, { recursive: true, force: true });
}

main().catch((e) => fail(e && e.stack || String(e)));
