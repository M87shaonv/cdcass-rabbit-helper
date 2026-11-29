// 账号密码保险箱自检：safeStorage 的主密钥在 <userData>/Local State，数据目录/应用名一变，旧密文就解不开。
// 启动时逐个账号试解；解不开的，用历史数据目录里的旧 Local State（临时拉一个探针 Electron 进程，userData 指向
// 放了旧 Local State 的临时目录）解回明文，再用当前密钥重新加密写回。明文只在内存与本机管道里，不落盘、不记日志。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import { spawn } from 'node:child_process';

export function readKeyOf(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8'));
    const k = j && j.os_crypt && j.os_crypt.encrypted_key;
    return typeof k === 'string' && k ? k : '';
  } catch (e) { return ''; }
}

// 去重：同一把密钥只试一次
export function keyCandidates(dirs) {
  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    if (!d) continue;
    const key = readKeyOf(d);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ dir: d, key });
  }
  return out;
}

// 探针子进程入口：main.mjs 启动时发现 CDCAS_VAULT_PROBE 就跳到这儿，不进正常流程。
// 密文数组（base64）经环境变量 CDCAS_VAULT_INPUT 传入（Electron 主进程在 Windows 上读不到管道 stdin），
// stdout 回明文数组（解不开的为 null）。
export function runVaultProbe() {
  const dir = process.env.CDCAS_VAULT_PROBE;
  try { app.setPath('userData', dir); app.setPath('sessionData', dir); } catch (e) {}
  app.whenReady().then(() => {
    let list = [];
    try { list = JSON.parse(process.env.CDCAS_VAULT_INPUT || '[]'); } catch (e) {}
    const out = list.map((b64) => {
      try { return safeStorage.decryptString(Buffer.from(String(b64), 'base64')); } catch (e) { return null; }
    });
    process.stdout.write(JSON.stringify(out) + '\n', () => app.exit(0));
    setTimeout(() => app.exit(0), 500);
  }).catch(() => app.exit(1));
}

export function probeDecrypt(localStatePath, ciphers, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let tmp = '';
    try {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaotu-vault-'));
      fs.copyFileSync(localStatePath, path.join(tmp, 'Local State'));
    } catch (e) { return resolve(null); }
    let done = false;
    let out = '';
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
      resolve(r);
    };
    const env = Object.assign({}, process.env, { CDCAS_VAULT_PROBE: tmp, CDCAS_VAULT_INPUT: JSON.stringify(ciphers) });
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, app.isPackaged ? [] : [app.getAppPath()], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const tm = setTimeout(() => { try { child.kill(); } catch (e) {} finish(null); }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', () => {});
    child.on('error', () => finish(null));
    child.on('exit', () => {
      try { const r = JSON.parse(out.trim()); finish(Array.isArray(r) && r.length === ciphers.length ? r : null); } catch (e) { finish(null); }
    });
  });
}
