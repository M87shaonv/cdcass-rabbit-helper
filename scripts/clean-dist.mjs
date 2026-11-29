// 构建前清理：dist 里只允许留下「最新版文件夹 + 对应 zip」，旧版本的 exe / zip / 解包目录一律删掉。
// 不碰「小兔助手数据」：那是测试/真实运行的账号数据（config.json、.profiles、Local State），
// 删了等于把账号密码和登录态一起清空。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const KEEP = new Set(['小兔助手数据', '课程助手数据']);
// 删不掉时先挪走再删：Windows 上文件被占用、或安全软件拦截批量删除时，
// 直接把旧目录留在 dist 里会让 electron-builder 的清理失败、打包中断。
// 垃圾桶必须和 dist 同一个盘：跨盘 rename 会 EXDEV 失败
const trashRoot = path.join(root, '.userdata', 'dist-trash');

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
  try {
    const st = fs.lstatSync(p);
    if (st.isFile()) mb += st.size / 1048576;
    else if (st.isDirectory()) mb += dirSize(p) / 1048576;
  } catch (e) {}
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
