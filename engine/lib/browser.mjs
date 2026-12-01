// 有头浏览器启动：优先 Chrome，缺失时自动回退 Edge（两者都是 Chromium，CDP/截图一致）。
// 不用 headless：平台在登录与验证码环节对无头特征很敏感；隐身由窗口层解决。
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { chromeLaunch } from '../sites.mjs';

function envDir(name) {
  return process.env[name] || '';
}
function chromeExe() {
  const bases = [envDir('ProgramFiles'), envDir('ProgramFiles(x86)'), envDir('LOCALAPPDATA')].filter(Boolean);
  for (const b of bases) {
    const p = path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe');
    if (fs.existsSync(p)) return p;
  }
  return '';
}
function edgeExe() {
  const bases = [envDir('ProgramFiles(x86)'), envDir('ProgramFiles'), envDir('LOCALAPPDATA')].filter(Boolean);
  for (const b of bases) {
    const p = path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(p)) return p;
  }
  return '';
}

export function browserOrder(pref) {
  const want = String(pref || 'auto').toLowerCase();
  const hasChrome = !!chromeExe();
  const hasEdge = !!edgeExe();
  if (want === 'msedge') return hasEdge ? ['msedge'] : (hasChrome ? ['chrome'] : ['msedge']);
  if (want === 'chrome') return hasChrome ? ['chrome'] : (hasEdge ? ['msedge'] : ['chrome']);
  if (hasChrome) return ['chrome'];
  if (hasEdge) return ['msedge'];
  return ['chrome'];
}

export function browserLabel(pref) {
  const first = browserOrder(pref)[0];
  return first === 'msedge' ? 'Edge' : 'Chrome';
}

// Chrome 会把上次窗口位置写进 profile 的 Default/Preferences（browser.window_placement），
// 复用 profile 启动时它会覆盖 --window-position，导致“隐身”窗口先在屏幕内闪一下。
// 启动前直接改这个字段：隐藏模式钉到 -32000；非隐藏模式若发现残留在屏外则拉回可见区域。
function pinWindowPlacement(userDataDir, hidden) {
  try {
    const file = path.join(userDataDir, 'Default', 'Preferences');
    if (!fs.existsSync(file)) return false;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return false;
    const json = JSON.parse(raw);
    const browser = json && json.browser;
    if (!browser || typeof browser !== 'object') return false;
    const wp = browser.window_placement;
    if (!wp || typeof wp !== 'object') return false;
    const left = Number(wp.left);
    const top = Number(wp.top);
    const right = Number(wp.right);
    const bottom = Number(wp.bottom);
    let w = right - left;
    let h = bottom - top;
    if (!Number.isFinite(w) || w < 400) w = 1280;
    if (!Number.isFinite(h) || h < 300) h = 860;
    const off = Number.isFinite(left) && left <= -20000;
    if (hidden) {
      wp.left = -32000;
      wp.top = -32000;
      wp.right = -32000 + w;
      wp.bottom = -32000 + h;
      wp.maximized = false;
      wp.work_area_left = -32000;
      wp.work_area_top = -32000;
      wp.work_area_right = -32000 + w;
      wp.work_area_bottom = -32000 + h;
    } else if (off) {
      wp.left = 120;
      wp.top = 80;
      wp.right = 120 + w;
      wp.bottom = 80 + h;
      wp.maximized = false;
    } else {
      return false;
    }
    const tmp = file + '.xt-tmp';
    fs.writeFileSync(tmp, JSON.stringify(json));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    return false;
  }
}

// 上次是被强杀/断电/程序崩溃时，Chrome 会在 Preferences 里留下 exit_type=Crashed，
// 下次启动就会弹「恢复页面」气泡，甚至把上次的旧标签页拉回来（脚本会认错页面）。
// 启动前把它改成正常退出：这条是抑制恢复气泡最直接的办法，比命令行开关可靠。
function markCleanExit(userDataDir) {
  try {
    const file = path.join(userDataDir, 'Default', 'Preferences');
    if (!fs.existsSync(file)) return false;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return false;
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object') return false;
    const prof = json.profile && typeof json.profile === 'object' ? json.profile : (json.profile = {});
    if (prof.exit_type === 'Normal' && prof.exited_cleanly === true) return false;
    prof.exit_type = 'Normal';
    prof.exited_cleanly = true;
    const tmp = file + '.xt-tmp';
    fs.writeFileSync(tmp, JSON.stringify(json));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    return false;
  }
}

// 返回 Playwright 的 persistent context；调用方负责 close。
export async function launchHeaded(userDataDir, opts = {}) {
  const pref = opts.browser || process.env.CDCAS_BROWSER || 'auto';
  const hidden = opts.hidden != null ? !!opts.hidden : process.env.CDCAS_HIDDEN === '1';
  markCleanExit(userDataDir);
  pinWindowPlacement(userDataDir, hidden);
  const order = browserOrder(pref);
  let lastErr = null;
  for (const channel of order) {
    try {
      return await chromium.launchPersistentContext(userDataDir, chromeLaunch({ hidden, channel }));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('没有可用的 Chrome / Edge');
}
