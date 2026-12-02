// Windows 浏览器窗口隐身：常驻 PowerShell 守护进程，持续把目标浏览器的窗口去掉任务栏按钮
// 并钉在屏幕外。只改窗口样式与位置，不 SW_HIDE，页面可见性与视频播放不受影响。
//
// 关键点（实测踩坑）：
// - 仅 WS_EX_TOOLWINDOW 只能阻止“之后”出现的任务栏按钮；窗口已出现时必须用 ITaskbarList.DeleteTab 摘掉；
// - 隐藏前记录 rect，show 时恢复原位置（而不是固定 120,80）；
// - show 后轮询 IsWindowVisible，不可见就重试（SW_RESTORE → SW_SHOW → SWP_SHOWWINDOW）；
// - 目标进程 = profile 命令行匹配（WMI，慢/可能失败）∪ 引擎进程的直接子进程（parent，稳定）。
// - 多账号：一个守护进程可同时服务多个客户端（按 id 区分 path/parent/pid 与 hide/show 模式），
//   主进程只拉起一份 PowerShell；每个引擎子进程不再各拉一份。
// 协议：stdin 每行一条命令，stdout 每行一条回复（"ok <n>" / "none" / "warn ..."）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function powershell() {
  const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(p) ? p : 'powershell';
}

const CS = `
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
namespace CdasWin {
[ComImport, Guid("56FDF342-FD6D-11d0-958A-006097C9A090"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ITaskbarList {
  void HrInit();
  void AddTab(IntPtr hwnd);
  void DeleteTab(IntPtr hwnd);
  void ActivateTab(IntPtr hwnd);
  void SetActiveAlt(IntPtr hwnd);
}
[ComImport, Guid("56FDF344-FD6D-11d0-958A-006097C9A090")]
public class CTaskbarList { }
public static class Native {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int idx);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int idx, int val);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr hWnd, IntPtr rect, IntPtr rgn, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, out RECT rect, uint winIni);
  [DllImport("ole32.dll")] public static extern int CoInitializeEx(IntPtr reserved, uint coInit);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  const uint SWP_NOSIZE = 0x1, SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_FRAMECHANGED = 0x20, SWP_SHOWWINDOW = 0x40;

  static HashSet<uint> hideSet = new HashSet<uint>();
  static HashSet<uint> showSet = new HashSet<uint>();
  static Dictionary<long, RECT> saved = new Dictionary<long, RECT>();
  static ITaskbarList bar = null;

  public static string InitBar() {
    if (bar != null) return "ok";
    try {
      CoInitializeEx(IntPtr.Zero, 0x2);
      bar = (ITaskbarList)new CTaskbarList();
      bar.HrInit();
      return "ok";
    } catch (Exception e) {
      bar = null;
      return "fail:" + e.Message;
    }
  }

  // 每个客户端给出两组进程号：要隐藏的、要恢复显示的；同一 pid 只会在其中一组
  public static void SetModes(int[] hide, int[] show) {
    hideSet.Clear();
    showSet.Clear();
    if (hide != null) foreach (int p in hide) { if (p > 0) hideSet.Add((uint)p); }
    if (show != null) foreach (int p in show) { if (p > 0) showSet.Add((uint)p); }
  }

  static void BarTab(IntPtr h, bool add) {
    try {
      if (bar == null) InitBar();
      if (bar == null) return;
      if (add) bar.AddTab(h); else bar.DeleteTab(h);
    } catch {}
  }

  static RECT DefaultRect(RECT cur) {
    RECT wa;
    if (!SystemParametersInfo(0x30, 0, out wa, 0) || wa.Right <= wa.Left) {
      wa.Left = 0; wa.Top = 0; wa.Right = 1920; wa.Bottom = 1080;
    }
    int w = cur.Right - cur.Left;
    int h = cur.Bottom - cur.Top;
    if (w < 400) w = 1280;
    if (h < 300) h = 860;
    RECT r;
    r.Left = wa.Left + Math.Max(0, (wa.Right - wa.Left - w) / 2);
    r.Top = wa.Top + Math.Max(0, (wa.Bottom - wa.Top - h) / 2);
    r.Right = r.Left + w;
    r.Bottom = r.Top + h;
    return r;
  }

  public static int ApplyMixed(bool barAction) {
    int n = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      StringBuilder cls = new StringBuilder(128);
      GetClassName(h, cls, 128);
      if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      bool hide = hideSet.Contains(pid);
      bool show = showSet.Contains(pid);
      if (!hide && !show) return true;
      StringBuilder title = new StringBuilder(256);
      GetWindowText(h, title, 256);
      if (title.Length == 0) return true;
      int ex = GetWindowLong(h, -20);
      if (hide) {
        if (!IsWindowVisible(h)) return true;
        // 最小化也要处理：以前这里直接 return，结果最小化的窗口留着任务栏按钮，
        // 用户看到"明明隐身了，任务栏还有个窗口"。最小化时不能挪位置（系统不认），
        // 但可以打上工具窗口样式 + 删任务栏按钮，效果一样。
        if (IsIconic(h)) {
          if ((ex & 0x80) == 0) SetWindowLong(h, -20, (ex | 0x80));
          if (barAction) BarTab(h, false);
          if (bar == null) ShowWindow(h, 0);
          n++;
          return true;
        }
        RECT r; GetWindowRect(h, out r);
        long key = h.ToInt64();
        // 已经在屏外且已是工具窗口：只复核任务栏按钮，不再反复挪窗
        if ((ex & 0x80) != 0 && r.Left <= -20000) {
          if (barAction) BarTab(h, false);
          n++;
          return true;
        }
        if (r.Left > -20000 && r.Right - r.Left > 300 && r.Bottom - r.Top > 200) {
          saved[key] = r;
        } else if (!saved.ContainsKey(key)) {
          saved[key] = DefaultRect(r);
        }
        if ((ex & 0x80) == 0) SetWindowLong(h, -20, (ex | 0x80));
        SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        if (barAction) BarTab(h, false);
        // ITaskbarList 起不来时，单靠工具窗口样式不一定能把已有的按钮摘掉：
        // 用一次 hide/show 逼资源管理器重建按钮（窗口仍在屏外，用户看不到）
        if (barAction && bar == null) {
          ShowWindow(h, 0);
          ShowWindow(h, 4);
          SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        n++;
      } else {
        RECT r; GetWindowRect(h, out r);
        // 已经正常显示：不再重复挪窗/抢焦点
        if (IsWindowVisible(h) && !IsIconic(h) && r.Left > -20000 && (ex & 0x80) == 0) { n++; return true; }
        long key = h.ToInt64();
        RECT t = saved.ContainsKey(key) ? saved[key] : DefaultRect(r);
        if ((ex & 0x80) != 0) SetWindowLong(h, -20, (ex & ~0x80));
        int w = t.Right - t.Left, hh = t.Bottom - t.Top;
        SetWindowPos(h, IntPtr.Zero, t.Left, t.Top, w, hh, SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
        if (barAction) BarTab(h, true);
        ShowWindow(h, 9);
        if (!IsWindowVisible(h)) {
          ShowWindow(h, 5);
          SetWindowPos(h, IntPtr.Zero, t.Left, t.Top, w, hh, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
        SetForegroundWindow(h);
        // 窗口之前在屏幕外(-32000)待过，Chromium 会把它当成不可见、停掉合成，
        // 直接 ShowWindow 常常是一块白板/文字全没。强制重画一次，让页面立刻重新上屏。
        RedrawWindow(h, IntPtr.Zero, IntPtr.Zero, 0x1 | 0x80 | 0x100 | 0x400); // INVALIDATE|ALLCHILDREN|UPDATENOW|FRAME
        if (IsWindowVisible(h)) n++;
      }
      return true;
    }, IntPtr.Zero);
    return n;
  }

  public static int VisibleFor(int[] pids) {
    HashSet<uint> set = new HashSet<uint>();
    if (pids != null) foreach (int p in pids) { if (p > 0) set.Add((uint)p); }
    if (set.Count == 0) return 0;
    int n = 0;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      StringBuilder cls = new StringBuilder(128);
      GetClassName(h, cls, 128);
      if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!set.Contains(pid)) return true;
      StringBuilder title = new StringBuilder(256);
      GetWindowText(h, title, 256);
      if (title.Length == 0) return true;
      // 只看“真的显示在屏幕上”的窗口：隐身窗口只是被挪到 -32000，IsWindowVisible 仍为真
      RECT r; GetWindowRect(h, out r);
      if (IsWindowVisible(h) && !IsIconic(h) && r.Left > -20000) n++;
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
}
`;

const PS = `
$ErrorActionPreference = 'Continue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
${CS}
'@
function Out([string]$s) { if ($script:curId) { $s = "$($script:curId) $s" }; [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
$script:curId = ''
$barMsg = [CdasWin.Native]::InitBar()
if ($barMsg -ne 'ok') { Out ('warn taskbar ' + $barMsg) }
$clients = @{}
$pending = $null
$tick = 0
$hideList = New-Object 'System.Collections.Generic.List[int]'
$showList = New-Object 'System.Collections.Generic.List[int]'

function GetClient([string]$id) {
  if (-not $clients.ContainsKey($id)) {
    $clients[$id] = @{
      path = ''; pathPids = @(); lastPath = [DateTime]::MinValue
      parent = 0; parentPids = @(); lastParent = [DateTime]::MinValue
      pids = @(); mode = 'idle'
    }
  }
  return $clients[$id]
}
function Lookup([string]$part) {
  $res = @()
  try {
    $all = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe'" -ErrorAction Stop
    foreach ($p in $all) {
      if ($p.CommandLine -and $p.CommandLine.IndexOf($part, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $res += [int]$p.ProcessId }
    }
  } catch {}
  return $res
}
function LookupParent([int]$ppid) {
  $res = @()
  try {
    $all = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ppid" -ErrorAction Stop
    foreach ($p in $all) { if ($p.Name -eq 'chrome.exe' -or $p.Name -eq 'msedge.exe') { $res += [int]$p.ProcessId } }
  } catch {}
  return $res
}
function Resolve($c) {
  $pathAge = ([DateTime]::Now - $c.lastPath).TotalMilliseconds
  $pathGap = 30000
  if (@($c.pathPids).Count -eq 0) { $pathGap = 2500 }
  # 父进程 PID 已找到 Chrome 时不再做全量 WMI 命令行匹配（多账号时省很多 WMI）
  if ($c.path -and @($c.parentPids).Count -eq 0 -and $pathAge -gt $pathGap) {
    $c.pathPids = @(Lookup $c.path)
    $c.lastPath = [DateTime]::Now
  }
  $parentAge = ([DateTime]::Now - $c.lastParent).TotalMilliseconds
  $parentGap = 5000
  if (@($c.parentPids).Count -eq 0) { $parentGap = 600 }
  if ($c.parent -gt 0 -and $parentAge -gt $parentGap) {
    $c.parentPids = @(LookupParent $c.parent)
    $c.lastParent = [DateTime]::Now
  }
}
function BuildSets() {
  $hideList.Clear()
  $showList.Clear()
  foreach ($id in @($clients.Keys)) {
    $c = $clients[$id]
    if ($c.mode -ne 'hide' -and $c.mode -ne 'show') { continue }
    Resolve $c
    $list = $hideList
    if ($c.mode -eq 'show') { $list = $showList }
    foreach ($v in @($c.pids)) { if ($v) { $list.Add([int]$v) } }
    foreach ($v in @($c.pathPids)) { if ($v) { $list.Add([int]$v) } }
    foreach ($v in @($c.parentPids)) { if ($v) { $list.Add([int]$v) } }
  }
  [CdasWin.Native]::SetModes($hideList.ToArray(), $showList.ToArray())
}
function ClientPids($c) {
  $arr = New-Object 'System.Collections.Generic.List[int]'
  foreach ($v in @($c.pids)) { if ($v) { $arr.Add([int]$v) } }
  foreach ($v in @($c.pathPids)) { if ($v) { $arr.Add([int]$v) } }
  foreach ($v in @($c.parentPids)) { if ($v) { $arr.Add([int]$v) } }
  return $arr.ToArray()
}

while ($true) {
  $line = $null
  try {
    if ($pending -eq $null) { $pending = [Console]::In.ReadLineAsync() }
    if ($pending -ne $null -and $pending.Wait(250)) {
      $line = $pending.Result
      $pending = $null
      if ($line -eq $null) { break }
      $line = $line.Trim()
      # 命令前面带 #<序号>，回复原样带回来：一条命令超时后，晚到的回复不会顶掉下一条
      $script:curId = ''
      if ($line -match '^#([0-9]+) ') { $script:curId = $Matches[1]; $line = $line.Substring($Matches[1].Length + 2) }
      if ($line -eq 'quit') { $script:curId = ''; Out 'bye'; break }
      if ($line.StartsWith('target ')) {
        $j = $null
        try { $j = $line.Substring(7) | ConvertFrom-Json } catch { $j = $null }
        if ($j -and $j.id) {
          $c = GetClient ([string]$j.id)
          if ($null -ne $j.path) {
            $c.path = [string]$j.path
            $c.pathPids = @()
            $c.lastPath = [DateTime]::MinValue
          }
          if ($null -ne $j.parent) {
            $c.parent = [int]$j.parent
            $c.parentPids = @()
            $c.lastParent = [DateTime]::MinValue
          }
          if ($null -ne $j.pids) {
            $arr = @()
            foreach ($p in @($j.pids)) { $arr += [int]$p }
            $c.pids = $arr
          }
        }
        Out 'ok 0'
        continue
      }
      if ($line.StartsWith('drop ')) {
        [void]$clients.Remove($line.Substring(5).Trim())
        Out 'ok 0'
        continue
      }
      if ($line.StartsWith('hide ')) {
        $c = GetClient ($line.Substring(5).Trim())
        $c.mode = 'hide'
        $c.lastPath = [DateTime]::MinValue
        $c.lastParent = [DateTime]::MinValue
        BuildSets
        $n = [CdasWin.Native]::ApplyMixed($true)
        if ($n -gt 0) { Out ('ok ' + $n) } else { Out 'none' }
        continue
      }
      if ($line.StartsWith('scan ')) {
        $c = GetClient ($line.Substring(5).Trim())
        BuildSets
        [void][CdasWin.Native]::ApplyMixed($false)
        $pids = @(ClientPids $c)
        $vis = [CdasWin.Native]::VisibleFor([int[]]$pids)
        $n = [CdasWin.Native]::ApplyMixed($false)
        if (@($pids).Count -gt 0) { Out ('ok ' + $vis) } else { Out 'none' }
        continue
      }
      if ($line.StartsWith('show ')) {
        $c = GetClient ($line.Substring(5).Trim())
        $c.mode = 'show'
        $c.lastPath = [DateTime]::MinValue
        $c.lastParent = [DateTime]::MinValue
        $ok = $false
        for ($i = 0; $i -lt 12; $i++) {
          BuildSets
          [void][CdasWin.Native]::ApplyMixed(($i -eq 0))
          $pids = @(ClientPids $c)
          $vis = [CdasWin.Native]::VisibleFor([int[]]$pids)
          if ($vis -gt 0) { $ok = $true; break }
          Start-Sleep -Milliseconds 180
        }
        if ($ok) {
          $pids = @(ClientPids $c)
          $vis = [CdasWin.Native]::VisibleFor([int[]]$pids)
          Out ('ok ' + $vis + ' visible=' + $vis)
        } else { Out 'none' }
        continue
      }
    }
  } catch { $pending = $null }
  $tick++
  BuildSets
  # 任务栏按钮每秒复核一次就够，不必每 250ms 调 COM
  [void][CdasWin.Native]::ApplyMixed((($tick % 4) -eq 0))
}
`;

function parseReply(line) {
  if (line === 'none') return { ok: false, count: 0, reason: 'window-not-found' };
  const m = /^ok (\d+)(?: visible=(\d+))?$/.exec(line);
  if (m) return { ok: true, count: Number(m[1]), visible: m[2] == null ? undefined : Number(m[2]) };
  return { ok: false, reason: line || 'no-reply' };
}

const DEFAULT_ID = '__default';

// Windows 命令行上限 32767 字符：脚本整体 gzip 后走一段解压引导，避免 -EncodedCommand 超长
let cachedEncoded = '';
function encodedScript() {
  if (cachedEncoded) return cachedEncoded;
  const gz = zlib.gzipSync(Buffer.from(PS, 'utf8'), { level: 9 }).toString('base64');
  const boot = "$ErrorActionPreference='Stop';"
    + "$b=[Convert]::FromBase64String('" + gz + "');"
    + '$m=New-Object System.IO.MemoryStream(,$b);'
    + '$g=New-Object System.IO.Compression.GzipStream($m,[System.IO.Compression.CompressionMode]::Decompress);'
    + '$r=New-Object System.IO.StreamReader($g,[System.Text.Encoding]::UTF8);'
    + '$c=$r.ReadToEnd();$r.Close();'
    + 'Invoke-Expression $c';
  cachedEncoded = Buffer.from(boot, 'utf16le').toString('base64');
  return cachedEncoded;
}

// 常驻守护：spawn 一次 PowerShell，之后每条命令一行进去、一行回复出来（FIFO）。
// 一个守护进程可同时服务多个客户端（id 区分），主进程只拉起一份，多账号不再各拉一份。
// 目标可以同时有多个来源：profile 路径（path）、引擎进程 PID（parent）、显式进程号（pid）。
export function createCloak(opts = {}) {
  if (process.platform !== 'win32') {
    const dead = async () => ({ ok: false, reason: 'not-windows' });
    return {
      target: async () => ({ ok: true, reason: 'not-windows' }),
      path: dead, parent: dead, pid: dead, hide: dead, show: dead, scan: dead,
      drop: async () => ({ ok: true }),
      stop: () => {},
    };
  }
  const log = opts.log || (() => {});
  let child = null;
  let buf = '';
  let queue = [];
  let seq = 0;
  let stopped = false;
  const clients = new Map();   // id -> { path, parent, pids }

  function failAll(reason) {
    const q = queue; queue = [];
    q.forEach((p) => p.resolve({ ok: false, reason }));
  }
  function handleLine(line) {
    const t = line.trim();
    if (!t) return;
    // 回复带命令序号：只认对得上的那条，晚到的超时回复不会顶掉下一条命令
    const m = /^(\d+) ([\s\S]*)$/.exec(t);
    if (m) {
      const id = Number(m[1]);
      const at = queue.findIndex((x) => x.id === id);
      if (at >= 0) {
        const head = queue[at];
        queue.splice(at, 1);
        head.resolve(parseReply(m[2].trim()));
        return;
      }
      if (m[2] !== 'bye') log('cloak: ' + m[2]);
      return;
    }
    if (t !== 'bye') log('cloak: ' + t);
  }
  function spawnPs() {
    const encoded = encodedScript();
    child = spawn(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        handleLine(line);
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', (e) => { log('cloak 启动失败：' + e.message); failAll(e.message); });
    child.on('exit', (code) => {
      child = null;
      failAll('exit ' + code);
    });
  }
  function send(cmd, timeoutMs = 6000) {
    if (stopped) return Promise.resolve({ ok: false, reason: 'stopped' });
    if (!child) spawnPs();
    const c = child;
    const id = ++seq;
    return new Promise((resolve) => {
      let done = false;
      const fin = (r) => { if (!done) { done = true; clearTimeout(tm); resolve(r); } };
      const tm = setTimeout(() => {
        // 超时的这条从队列摘掉：它的回复晚到时按序号找不到，直接丢掉
        const at = queue.findIndex((x) => x.id === id);
        if (at >= 0) queue.splice(at, 1);
        fin({ ok: false, reason: 'timeout' });
      }, timeoutMs);
      queue.push({ id, resolve: fin });
      try { c.stdin.write('#' + id + ' ' + cmd + '\n'); } catch (e) { fin({ ok: false, reason: e.message }); }
    });
  }
  function payloadOf(id) {
    const c = clients.get(id);
    if (!c) return null;
    const p = { id };
    if (c.path) p.path = c.path;
    if (c.parent) p.parent = c.parent;
    if (c.pids && c.pids.length) p.pids = c.pids;
    return p;
  }
  async function flush(id) {
    const p = payloadOf(id);
    if (!p) return { ok: true };
    return send('target ' + JSON.stringify(p), 8000);
  }
  async function ready() {
    if (child) return;
    spawnPs();
    for (const id of clients.keys()) await flush(id);
  }

  return {
    // 登记/更新一个客户端的目标。path 只在浏览器还没起来时给，parent 在子进程起来后给。
    async target(id, patch = {}) {
      const key = String(id || DEFAULT_ID);
      const c = clients.get(key) || { path: '', parent: 0, pids: [] };
      if (patch.path != null) c.path = path.resolve(String(patch.path));
      if (patch.parent != null) c.parent = Number(patch.parent) || 0;
      if (patch.pids != null) c.pids = (patch.pids || []).map((n) => Number(n)).filter(Boolean);
      clients.set(key, c);
      if (!child) return { ok: true, deferred: true };
      return flush(key);
    },
    async drop(id) {
      const key = String(id || DEFAULT_ID);
      clients.delete(key);
      if (!child) return { ok: true };
      return send('drop ' + key, 4000);
    },
    async hide(id) { await ready(); return send('hide ' + String(id || DEFAULT_ID)); },
    async show(id) { await ready(); return send('show ' + String(id || DEFAULT_ID), 12000); },
    async scan(id) { await ready(); return send('scan ' + String(id || DEFAULT_ID), 6000); },
    // 兼容单客户端调用
    async path(dir) { return this.target(DEFAULT_ID, { path: dir }); },
    async parent(n) { return this.target(DEFAULT_ID, { parent: n }); },
    async pid(n) {
      const c = clients.get(DEFAULT_ID) || { path: '', parent: 0, pids: [] };
      const v = Number(n) || 0;
      if (v && c.pids.indexOf(v) < 0) c.pids.push(v);
      return this.target(DEFAULT_ID, { pids: c.pids });
    },
    async stop() {
      stopped = true;
      if (!child) return;
      const c = child;
      try { c.stdin.write('quit\n'); } catch (e) {}
      setTimeout(() => { try { c.kill(); } catch (e) {} }, 1500).unref();
    },
  };
}

// 一次性调用（诊断脚本用）：等到窗口出现再隐/显，然后退出守护进程。
export async function setWindowVisible(userDataDir, mode = 'hide', opts = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' };
  const waitMs = Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 1200;
  const cloak = createCloak({ log: opts.log });
  try {
    await cloak.path(userDataDir);
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      const r = await cloak.scan();
      if (r.ok) return mode === 'show' ? await cloak.show() : await cloak.hide();
      await new Promise((r2) => setTimeout(r2, 200));
    }
    return { ok: false, reason: 'window-not-found' };
  } finally {
    cloak.stop();
  }
}
