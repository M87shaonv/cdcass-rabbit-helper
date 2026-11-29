// 构建前清理：dist 里只允许留下「最新版文件夹 + 对应 zip」，旧版本/临时产物一律删掉。
//
// 关键约束：账号与登录态存在 exe 同级的「小兔助手数据」里（config.json / Local State / .profiles）。
// 如果是在 dist\win-unpacked 里试跑（很常见），数据就落在 win-unpacked 下面，而这里会把整个
// win-unpacked 删掉重建 —— 等于把账号一起删了。所以删任何目录前先「抢救」：
//   · 把里面的数据目录搬到 dist\小兔助手数据
//   · dist 根下已有同名目录时，按 config.json 的修改时间保留较新的那份，另一份挪到
//     .userdata\data-rescue 留底（不删除）
//   · 搬不动就不删，直接报错停下，绝不用删除来"解决"占用问题
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const KEEP = new Set(['小兔助手数据', '课程助手数据']);
const DATA_NAMES = ['小兔助手数据', '课程助手数据'];
// 删不掉时先挪走再删：Windows 上文件被占用、或安全软件拦截批量删除时，
// 直接把旧目录留在 dist 里会让 electron-builder 的清理失败、打包中断。
// 垃圾桶必须和 dist 同一个盘：跨盘 rename 会 EXDEV 失败
const trashRoot = path.join(root, '.userdata', 'dist-trash');
const rescueRoot = path.join(root, '.userdata', 'data-rescue');

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function moveTo(from, to) {
  try {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    return true;
  } catch (e) {
    // 跨盘或文件被占用时退回「复制 + 删除」
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, force: true });
      fs.rmSync(from, { recursive: true, force: true });
      return true;
    } catch (e2) {
      try { fs.rmSync(to, { recursive: true, force: true }); } catch (e3) {}
      return false;
    }
  }
}

function cfgTime(dir) {
  try { return fs.statSync(path.join(dir, 'config.json')).mtimeMs; } catch (e) { return 0; }
}

// 返回 false = 里面有账号数据但搬不走，调用方必须放弃删除这个目录
function rescueInside(dir) {
  for (const name of DATA_NAMES) {
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) continue;
    const hasData = fs.existsSync(path.join(src, 'config.json')) || fs.existsSync(path.join(src, '.profiles'));
    if (!hasData) continue; // 只有浏览器缓存的空壳，删了没影响
    const dst = path.join(dist, name);
    if (!fs.existsSync(dst)) {
      if (moveTo(src, dst)) {
        console.log('[clean] 已把 ' + path.relative(root, src) + ' 里的账号数据搬到 ' + path.relative(root, dst));
        continue;
      }
      console.log('[clean] 账号数据搬不走，不能删这个目录：' + src);
      return false;
    }
    // 两边都有：config.json 较新的那份留下，另一份挪到 data-rescue 留底
    const srcNewer = cfgTime(src) >= cfgTime(dst);
    const parkDir = srcNewer ? dst : src;
    const park = path.join(rescueRoot, name + '-' + stamp() + (srcNewer ? '-old' : '-stale'));
    if (!moveTo(parkDir, park)) {
      console.log('[clean] 旧数据挪不走，停止：' + parkDir);
      return false;
    }
    if (srcNewer && !moveTo(src, dst)) {
      console.log('[clean] 较新的账号数据回填失败，停止：' + src);
      return false;
    }
    console.log('[clean] 发现两份 ' + name + '，保留较新的那份，另一份留在 ' + path.relative(root, park));
  }
  return true;
}

function rm(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
    return true;
  } catch (e) {
    try {
      fs.mkdirSync(trashRoot, { recursive: true });
      const to = path.join(trashRoot, path.basename(p) + '-' + Math.random().toString(36).slice(2, 6));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(p, to);
      try { fs.rmSync(to, { recursive: true, force: true }); } catch (e2) {}
      console.log('[clean] 已移出并清理：' + path.basename(p));
      return true;
    } catch (e3) {
      console.log('[clean] 删除失败（可能仍被占用）：' + p + ' · ' + (e && e.message || e));
      return false;
    }
  }
}

function dirSize(dir) {
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try {
      const st = fs.lstatSync(p);
      total += st.isDirectory() ? dirSize(p) : st.size;
    } catch (e) {}
  }
  return total;
}

if (!fs.existsSync(dist)) {
  console.log('[clean] dist 不存在，跳过');
  process.exit(0);
}

let n = 0;
let mb = 0;
const failed = [];
for (const name of fs.readdirSync(dist)) {
  if (KEEP.has(name)) { console.log('[clean] 保留数据目录 ' + name); continue; }
  const p = path.join(dist, name);
  let isDir = false;
  try {
    const st = fs.lstatSync(p);
    isDir = st.isDirectory();
    mb += (isDir ? dirSize(p) : st.size) / 1048576;
  } catch (e) {}
  // 目录里可能藏着正在使用的账号数据，先搬到 dist 根再删
  if (isDir && !rescueInside(p)) { failed.push(name + '（含账号数据）'); continue; }
  if (rm(p)) n += 1;
  else failed.push(name);
}
console.log('[clean] 清理 ' + n + ' 项，约 ' + mb.toFixed(0) + ' MB');

if (failed.length) {
  console.log('[clean] 有 ' + failed.length + ' 项删不掉：' + failed.join('、'));
  console.log('[clean] 原因通常是文件被占用：正在运行的小兔助手.exe，或上一次打包还没结束。');
  console.log('[clean] 关掉程序（任务管理器里结束 小兔助手.exe），确认没有其他打包进程后重试。');
  // 立刻停下：继续打包只会在 electron-builder 那里报 EBUSY，看不出真正原因
  process.exit(1);
}
