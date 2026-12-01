import os from 'node:os';
import path from 'node:path';

// 同一平台的多套部署；登录/课程/播放页结构一致，引擎按 origin 复用。
// 新增租户：在这里加一行，或直接传域名给各工具（见 resolveSite 的任意域名分支）。
export const SITES = {
  duxingkej: { origin: 'https://cdcas.duxingkej.com', name: '读行科技' },
  chaoxiankeji: { origin: 'https://cdcas.chaoxiankeji.com', name: '超贤科技' },
  taiskeji: { origin: 'https://cdcass.taiskeji.com', name: '泰诗科技' },
};

export function siteHost(origin) {
  try { return new URL(origin).hostname; } catch (e) { return String(origin || ''); }
}

export function resolveSite(key) {
  const input = String(key || '').trim();
  const site = SITES[input];
  if (site) return Object.assign({ key: input }, site);

  // 任意租户：接受域名或完整 URL，key 用域名，profile / 会话按域名分开
  let url = null;
  try {
    url = new URL(/^https?:\/\//i.test(input) ? input : 'https://' + input);
  } catch (e) { url = null; }
  if (url && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) {
    return { key: url.hostname, origin: url.origin, name: url.hostname };
  }

  throw new Error('未知站点：' + input + '，可选：' + Object.keys(SITES).join(' / ') + '，或直接传域名');
}

// 打包后由桌面端指定数据目录（profile / logs 不能写进安装目录）；运行时读取，便于主进程启动后再设置。
// 命令行单独跑诊断脚本时，默认落在仓库内的 .userdata/dev（已被 .gitignore 排除，不会带账号上传）。
const dataHome = () => process.env.CDCAS_DATA_HOME || path.join(process.cwd(), '.userdata', 'dev');

export function profileDir(key) {
  return path.join(dataHome(), '.profiles', key);
}

export function logsDir() {
  return path.join(dataHome(), 'logs');
}

export function previewKey(siteKey) {
  return String(siteKey).replace(/[^a-z0-9.-]/gi, '_');
}

// 每个站点一套停止标志与状态文件，双平台并行时互不干扰
export function runPaths(siteKey) {
  const k = previewKey(siteKey);
  return {
    stopFlag: path.join(logsDir(), 'stop-' + k + '.flag'),
    statusFile: path.join(logsDir(), 'status-' + k + '.json'),
  };
}

export const defaultViewport = { width: 1280, height: 800 };
// 一律有头（headless 特征太多，平台可能在登录/验证码环节判定）
// 隐身：窗口先放到屏幕外并禁止遮挡节流，画面仍走 CDP screencast；任务栏按钮由 winwindow.mjs 的守护进程摘掉。
export const HIDDEN_ARGS = [
  '--window-position=-32000,-32000',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];
// 多账号时每个 profile 都是一套独立 Chrome：关掉组件更新/后台联网/翻译等纯浪费的后台任务。
// 后半段全部是"别在屏幕上冒东西"：崩溃恢复气泡、恢复上次页面、默认浏览器提示、权限询问、
// 搜索选择页、错误对话框。程序异常退出后重启，屏幕上不该出现任何 Chrome 自己的窗口。
const BASE_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--disable-breakpad',
  '--no-pings',
  '--disable-domain-reliability',
  '--disable-client-side-phishing-detection',
  '--metrics-recording-only',
  '--disk-cache-size=52428800',
  '--disable-session-crashed-bubble',
  '--hide-crash-restore-bubble',
  '--disable-infobars',
  '--disable-search-engine-choice-screen',
  '--disable-crash-reporter',
  '--noerrdialogs',
  '--deny-permission-prompts',
  // 静音时不走硬件输出的 AudioContext 需要能自行 resume（没有用户手势）
  '--autoplay-policy=no-user-gesture-required',
];
const BASE_FEATURES = [
  'Translate', 'MediaRouter', 'OptimizationHints', 'InterestFeedContentSuggestions', 'AutofillServerCommunication',
  'DialMediaRouteProvider', 'GlobalMediaControls', 'PasswordLeakDetection', 'PrivacySandboxSettings4', 'ChromeWhatsNewUI',
];

export const chromeLaunch = (opts = {}) => {
  const { hidden = false, args = [], ...rest } = opts;
  const features = BASE_FEATURES.concat(hidden ? ['CalculateNativeWinOcclusion'] : []);
  // 浏览器进程不需要我们的密钥：默认 env 会把 CDCAS_HUB_TOKEN 这类变量原样传给 Chrome，
  // 而同用户的任意进程都能读到 Chrome 的环境块。这里逐个拷贝并剔除敏感项。
  const SECRET_ENV = new Set(['CDCAS_HUB_TOKEN', 'CDCAS_PASS', 'CDCAS_USER', 'CDCAS_OCR_TOKEN']);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v == null || SECRET_ENV.has(k)) continue;
    env[k] = v;
  }
  return Object.assign({
    channel: 'chrome',          // 用系统 Chrome：自带 Chromium 缺 H.264，视频可能播不了
    headless: false,
    chromiumSandbox: true,      // 不关闭沙箱：Chrome 会弹“不受支持的命令行标记 --no-sandbox”
    viewport: defaultViewport,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    // 学校平台常有证书过期/证书链不全（如 taiskeji 的 ERR_CERT_DATE_INVALID），
    // 这套 profile 只访问该平台，忽略证书错误比直接打不开更有用
    ignoreHTTPSErrors: true,
    env,
    args: BASE_ARGS
      .concat(['--disable-features=' + features.join(',')])
      .concat(hidden ? HIDDEN_ARGS : [], args),
  }, rest);
};

// 供日志使用
export const hostInfo = () => os.platform() + ' ' + os.release();