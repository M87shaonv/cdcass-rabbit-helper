// 孤儿进程清扫：程序被强杀、崩溃、断电后，引擎拉起的 Chrome 与引擎自身会留在系统里。
// 它们没有窗口守护，窗口就停在屏幕左上角，还带着恢复气泡一类的提示——用户看到的就是
// "关掉软件之后屏幕上还冒出来一堆东西"。下次启动先把上一轮残留收干净，再开始干活。
//
// 只认自己的特征，绝不碰用户日常浏览器：
//   浏览器 = chrome.exe / msedge.exe，且命令行里带我们数据目录下的 .profiles
//   引擎   = 命令行里带本程序 engine 目录，且脚本名是 run-course / records / login
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function powershell() {
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(p) ? p : 'powershell';
}

const PS = `
$ErrorActionPreference = 'SilentlyContinue'
$raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__CFG__'))
$cfg = $raw | ConvertFrom-Json
$me = $PID
$targets = New-Object System.Collections.Generic.List[int]
$profileNeedle = [string]$cfg.profileNeedle
$engineNeedle = [string]$cfg.engineNeedle
$before = 0
try { $before = [double]$cfg.before } catch {}
function TooNew($p) {
  if ($before -le 0) { return $false }
  try {
    $ct = $p.CreationDate
    if (-not $ct) { return $false }
    $ms = ([DateTime]$ct).ToUniversalTime().Subtract([DateTime]::UnixEpoch).TotalMilliseconds
    return ($ms -gt $before)
  } catch { return $false }
}
if ($profileNeedle) {
  foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'")) {
    $cl = [string]$p.CommandLine
    if (-not $cl) { continue }
    if ($cl.IndexOf($profileNeedle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if (TooNew $p) { continue }
    $targets.Add([int]$p.ProcessId)
  }
}
if ($engineNeedle) {
  foreach ($p in @(Get-CimInstance Win32_Process)) {
    if ($p.ProcessId -eq $me) { continue }
    $cl = [string]$p.CommandLine
    if (-not $cl) { continue }
    if ($cl.IndexOf($engineNeedle, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    if ($cl -notmatch 'run-course\.mjs|records\.mjs|login\.mjs') { continue }
    if (TooNew $p) { continue }
    $targets.Add([int]$p.ProcessId)
  }
}
$n = 0
foreach ($id in @($targets | Sort-Object -Unique)) {
  try { Stop-Process -Id $id -Force -ErrorAction Stop; $n++ } catch {}
}
[Console]::Out.WriteLine('killed ' + $n)
`;

// opts: { dataHome, engineDir, onlyProfile, before, log, timeout }
// before = 毫秒时间戳：只清理创建时间早于它的进程（启动清理时传启动时刻，防止误杀本次新开的浏览器）
// onlyProfile 给定时只清这一个账号的浏览器（某个引擎崩了，不影响别的账号）
export function killOrphanBrowsers(opts = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: true, killed: 0 });
    const log = opts.log || (() => {});
    const dataHome = String(opts.dataHome || '');
    const engineDir = String(opts.engineDir || '');
    const onlyProfile = String(opts.onlyProfile || '');
    const profileNeedle = onlyProfile || (dataHome ? path.join(dataHome, '.profiles') : '');
    if (!profileNeedle && !engineDir) return resolve({ ok: true, killed: 0 });
    // before：只清早于这个时刻的进程，避免清掉本次刚拉起来的浏览器
    const cfg = Buffer.from(JSON.stringify({
      profileNeedle,
      engineNeedle: engineDir,
      before: Number(opts.before) || 0,
    }), 'utf8').toString('base64');
    const script = PS.replace('__CFG__', cfg);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let child = null;
    let done = false;
    let out = '';
    const fin = (r) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      resolve(r);
    };
    const tm = setTimeout(() => {
      try { if (child) child.kill(); } catch (e) {}
      fin({ ok: false, killed: 0, reason: 'timeout' });
    }, opts.timeout || 12000);
    try {
      child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch (e) {
      return fin({ ok: false, killed: 0, reason: e.message });
    }
    child.stdout.on('data', (d) => { out += String(d); });
    child.on('error', (e) => fin({ ok: false, killed: 0, reason: e.message }));
    child.on('exit', () => {
      const m = /killed\s+(\d+)/i.exec(out);
      const n = m ? Number(m[1]) : 0;
      if (n) log('已清理上一轮残留进程：浏览器/引擎 ' + n + ' 个');
      fin({ ok: true, killed: n });
    });
  });
}
