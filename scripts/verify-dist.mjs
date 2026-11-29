// 打包产物自检：
// 1. dist 里只允许「最新版解包目录 + 同名 zip」，旧版本/临时目录一并报错
// 2. zip 必须是平铺结构（顶层直接是 小兔助手.exe），解压覆盖旧文件夹不会多套一层
// 3. zip 里不能出现账号/登录态/测试数据（config.json、小兔助手数据、.profiles、storage-state、logs）
// 4. --extract：真的解压到「已有旧版 + 已有数据」的临时目录，验证数据不被覆盖、exe 被更新
//
// 用法：node scripts/verify-dist.mjs [--extract]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const zipName = `${pkg.build.productName}-${version}-win.zip`;
const zipPath = path.join(dist, zipName);
const DATA_DIR = '小兔助手数据';
const problems = [];
const notes = [];
const fail = (m) => problems.push(m);
// 删不掉（被占用 / 安全软件拦截）就先移出 dist：目标是 dist 干净，不一定要当场抹掉
const trash = path.join(root, '.userdata', 'dist-trash');
function dispose(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch (e) {}
  try {
    fs.mkdirSync(trash, { recursive: true });
    fs.renameSync(p, path.join(trash, path.basename(p) + '-' + Date.now()));
    return true;
  } catch (e) { return false; }
}

// —— 极简 ZIP 中央目录读取（只看文件名，不依赖外部工具）——
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 66 * 1024);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('找不到 ZIP 目录尾记录（文件可能不完整）');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new Error('ZIP64 暂不支持自检');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const names = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 目录项损坏');
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      names.push(cd.toString('utf8', p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } finally {
    fs.closeSync(fd);
  }
}

// —— 1. dist 内容 ——
if (!fs.existsSync(dist)) fail('dist 目录不存在，先跑 npm run dist');
else {
  const allowed = new Set(['win-unpacked', zipName, DATA_DIR, '课程助手数据']);
  for (const name of fs.readdirSync(dist)) {
    if (allowed.has(name)) continue;
    // electron-builder 的临时产物：直接清掉，避免"dist 里剩一堆旧版本"
    if (dispose(path.join(dist, name))) notes.push('已清理临时产物 ' + name);
    else fail('dist 里有多余项且删不掉：' + name);
  }
}

// —— 2. zip 存在且结构正确 ——
let names = [];
if (!fs.existsSync(zipPath)) fail('缺少 ' + zipName);
else {
  const mb = fs.statSync(zipPath).size / 1048576;
  notes.push(zipName + ' · ' + mb.toFixed(0) + ' MB');
  try { names = zipEntries(zipPath); } catch (e) { fail('读取 zip 失败：' + (e && e.message || e)); }
  if (names.length) {
    const topDirs = new Set(names.filter((n) => n.includes('/') && !n.endsWith('/')).map((n) => n.split('/')[0]));
    const rootFiles = names.filter((n) => !n.endsWith('/') && !n.includes('/'));
    if (!rootFiles.includes('小兔助手.exe')) fail('zip 顶层没有 小兔助手.exe（不是平铺结构，解压会多套一层目录）');
    if (rootFiles.includes(zipName.replace(/\.zip$/, '') + '/')) fail('zip 里多了一层同名目录');
    if (topDirs.has(zipName.replace(/\.zip$/, ''))) fail('zip 里多了一层同名目录，解压覆盖会变成嵌套文件夹');
    // 允许的顶层目录只有 Electron 自身这些
    const okDirs = new Set(['locales', 'resources']);
    for (const d of topDirs) if (!okDirs.has(d)) fail('zip 顶层出现意外目录：' + d);
    for (const must of [
      '小兔助手.exe',
      'resources/app/package.json',
      'resources/app/app/main.mjs',
      'resources/app/engine/run-course.mjs',
      'resources/app/engine/lib/study.mjs',
      'resources/app/page/userscript.js',
      'resources/ocr-runtime.zip',
    ]) {
      if (!names.includes(must)) fail('zip 缺少 ' + must);
    }
    // 数据/账号/登录态绝不能进包
    const leaks = names.filter((n) =>
      /(^|\/)小兔助手数据\//.test(n) ||
      /(^|\/)\.profiles\//.test(n) ||
      /(^|\/)\.userdata\//.test(n) ||
      /(^|\/)logs\//.test(n) ||
      /(^|\/)storage-state\.(json|enc)$/.test(n) ||
      /(^|\/)config\.json$/.test(n) ||
      /(^|\/)Local State$/.test(n)
    );
    if (leaks.length) fail('zip 里出现账号/数据文件：' + leaks.slice(0, 5).join(', '));
  }
}

// —— 3. 解包目录版本一致 ——
const unpackedPkg = path.join(dist, 'win-unpacked', 'resources', 'app', 'package.json');
if (fs.existsSync(unpackedPkg)) {
  try {
    const v = JSON.parse(fs.readFileSync(unpackedPkg, 'utf8')).version;
    if (v !== version) fail('win-unpacked 版本 ' + v + ' 与 package.json ' + version + ' 不一致');
  } catch (e) { fail('win-unpacked/package.json 读不出来'); }
} else if (fs.existsSync(dist)) {
  fail('缺少 win-unpacked（最新版解包目录）');
}

// —— 4. 解压覆盖测试（可选）——
if (process.argv.includes('--extract') && fs.existsSync(zipPath)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-upgrade-'));
  try {
    const oldData = path.join(tmp, DATA_DIR);
    fs.mkdirSync(oldData, { recursive: true });
    const cfg = path.join(oldData, 'config.json');
    const sentinel = JSON.stringify({ accounts: { duxingkej: [{ username: 'keep-me' }] }, mark: 'old-data' });
    fs.writeFileSync(cfg, sentinel);
    fs.writeFileSync(path.join(tmp, '小兔助手.exe'), 'OLD-EXE');
    fs.writeFileSync(path.join(tmp, 'stale-file.txt'), 'old');
    // Windows 自带 Expand-Archive：-Force 覆盖同名文件
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`], { stdio: 'ignore' });
    if (fs.readFileSync(cfg, 'utf8') !== sentinel) fail('解压覆盖后 config.json 被改动了（账号会丢）');
    else notes.push('覆盖测试：数据目录里的 config.json 原样保留');
    const nested = path.join(tmp, zipName.replace(/\.zip$/, ''));
    if (fs.existsSync(nested)) fail('解压后生成了同名嵌套文件夹');
    const exeSize = fs.statSync(path.join(tmp, '小兔助手.exe')).size;
    if (exeSize < 1024) fail('小兔助手.exe 没有被新版本覆盖');
    else notes.push('覆盖测试：exe 已更新为 ' + (exeSize / 1048576).toFixed(0) + ' MB');
    if (!fs.existsSync(path.join(tmp, 'resources', 'app', 'engine', 'lib', 'study.mjs'))) fail('覆盖测试：新文件没有落到位');
    else notes.push('覆盖测试：新增文件已解压到位');
    const top = fs.readdirSync(tmp).filter((n) => fs.statSync(path.join(tmp, n)).isDirectory());
    if (top.includes('resources')) notes.push('覆盖测试：顶层目录正常（' + top.join(', ') + '）');
  } catch (e) {
    fail('解压覆盖测试失败：' + (e && e.message || e));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
}

for (const n of notes) console.log('[verify] ' + n);
if (problems.length) {
  for (const p of problems) console.error('[verify] ✗ ' + p);
  process.exit(1);
}
console.log('[verify] ✓ 版本 ' + version + ' 的 dist 与 zip 自检通过' + (process.argv.includes('--extract') ? '（含解压覆盖测试）' : ''));
