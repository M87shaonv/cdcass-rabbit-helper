// 登录会话快照（storage-state）的读写。
//
// 快照里是平台的真实 Cookie / token，明文落盘等于把账号会话写在磁盘上：
// 一旦用户把整个数据目录压缩分享出去就直接泄漏。桌面端由主进程用 safeStorage（Windows DPAPI）
// 加密后再写盘，文件名为 storage-state.enc；引擎子进程通过主进程的本地 RPC 加解密。
//
// 单独跑命令行（没有主进程）时没有 safeStorage，只能退回明文 storage-state.json，
// 并在日志里明确提示——这条路径只用于本地调试。
import fs from 'node:fs';
import path from 'node:path';
import { profileDir } from '../sites.mjs';

const ENC = 'storage-state.enc';
const PLAIN = 'storage-state.json';

function hubEndpoint() {
  const url = String(process.env.CDCAS_HUB || '').trim();
  const token = String(process.env.CDCAS_HUB_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, '') + '/rpc', token };
}

async function rpc(op, data, timeoutMs = 8000) {
  const h = hubEndpoint();
  if (!h) return null;
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(h.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-xt-token': h.token },
      body: JSON.stringify({ op, data }),
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.ok ? String(j.data == null ? '' : j.data) : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(tm);
  }
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// 快照年龄（毫秒）：加密文件优先，其次旧明文；都没有返回 Infinity
export function stateAge(profileName) {
  let best = Infinity;
  for (const f of [ENC, PLAIN]) {
    try {
      const age = Date.now() - fs.statSync(path.join(profileDir(profileName), f)).mtimeMs;
      if (age >= 0 && age < best) best = age;
    } catch (e) {}
  }
  return best;
}

export async function loadState(profileName) {
  const dir = profileDir(profileName);
  const encFile = path.join(dir, ENC);
  const plainFile = path.join(dir, PLAIN);

  if (fs.existsSync(encFile)) {
    let raw = '';
    try { raw = fs.readFileSync(encFile, 'utf8').trim(); } catch (e) { return null; }
    const plain = await rpc('decrypt', raw);
    if (plain) {
      try { return JSON.parse(plain); } catch (e) { return null; }
    }
    return null;
  }

  if (!fs.existsSync(plainFile)) return null;
  let obj = null;
  try { obj = JSON.parse(fs.readFileSync(plainFile, 'utf8')); } catch (e) { obj = null; }
  if (!obj) return null;
  // 旧版本留下的明文快照：立刻转成加密存储，saveState 会顺手删掉明文
  await saveState(profileName, obj);
  return obj;
}

export async function saveState(profileName, state) {
  const dir = profileDir(profileName);
  fs.mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(state);
  const enc = await rpc('encrypt', text);
  if (enc) {
    writeAtomic(path.join(dir, ENC), enc);
    // 以前加密失败留下的明文快照，加密成功后立刻删掉
    try { fs.rmSync(path.join(dir, PLAIN), { force: true }); } catch (e) {}
    return 'enc';
  }
  // 加密服务不可用时不写明文：这次就当没存上，调用方下次重新登录。
  // 本地调试要留明文时用 CDCAS_PLAIN_STATE=1 显式放行。
  if (process.env.CDCAS_PLAIN_STATE === '1') {
    writeAtomic(path.join(dir, PLAIN), text);
    return 'plain';
  }
  return 'none';
}
