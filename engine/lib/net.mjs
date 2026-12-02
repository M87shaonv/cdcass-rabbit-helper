// 纯 HTTP 通道：用会话快照里的 cookie 直接请求平台，不启动浏览器。
//
// 平台的登录态本质上就是一条 token cookie，浏览器只是把它带着走。学习记录、考试安排
// 这类只读数据完全可以直接发 HTTP：省掉一次 Chrome 启动（几百 MB 内存），也不会因为
// profile 正被刷课引擎占用而抢不到、或者两个进程同时开同一套 profile 打架。
//
// 传输优先 HTTPS：账号密码、会话 cookie 都走加密连接。
// 只有该域名 HTTPS 完全连不上（握手失败/端口不通）时，才回退 HTTP 重试一次，
// 并对这个域名记住；证书过期/链不全不算"连不上"，只在 HTTPS 内部放宽校验。
// 用 node:https 而不是全局 fetch，图三件事：
//   1. 证书默认严格校验，异常时按浏览器那条链路的 ignoreHTTPSErrors 降级，并按域名记住；
//   2. 登录是表单 POST，还要读 Set-Cookie 数组；
//   3. 重定向要自己跟，并且每跳一次重新算 cookie。
import http from 'node:http';
import https from 'node:https';
import { loadState, saveState } from './session.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const REDIRECT = new Set([301, 302, 303, 307, 308]);
// 证书有问题的域名（学校平台证书过期/链不全），降级一次后就记住，后续请求不再试错
const relaxedHosts = new Set();
// HTTPS 连不上的域名：才允许回退明文 HTTP
const httpHosts = new Set();
// 拒绝把 POST 降级到 HTTP 的域名：只记一次日志，别每次请求都刷屏
const noDowngradeLogged = new Set();
// 证书/握手类的错误：先放宽校验，不要急着降级到明文
const TLS_ERR_RE = /CERT|certificate|self.signed|altname|UNABLE_TO_VERIFY|ERR_TLS|EPROTO|SSL/i;

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return ''; }
}

// 按域名 + 过期时间挑出该请求要带的 cookie
export function cookieHeader(cookies, url) {
  const host = hostOf(url);
  const now = Math.floor(Date.now() / 1000);
  const pick = new Map();
  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    const d = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!d) continue;
    if (host !== d && !host.endsWith('.' + d)) continue;
    if (c.expires && Number(c.expires) > 0 && Number(c.expires) < now) continue;
    pick.set(c.name, c.name + '=' + c.value);
  }
  return Array.from(pick.values()).join('; ');
}

// 把响应里的 Set-Cookie 合并回快照，会话能靠这个自然续期
function applySetCookies(cookies, lines, url) {
  const host = hostOf(url);
  for (const line of lines || []) {
    const parts = String(line || '').split(';');
    const pair = parts.shift() || '';
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (!name) continue;
    let domainAttr = '';
    let path = '/';
    let expires = -1;
    let httpOnly = false;
    // 默认跟随请求协议：https 下发的 cookie 就是 secure 的
    let secure = /^https:/i.test(url);
    let sameSite = 'Lax';
    for (const a of parts) {
      const j = a.indexOf('=');
      const k = (j < 0 ? a : a.slice(0, j)).trim().toLowerCase();
      const v = j < 0 ? '' : a.slice(j + 1).trim();
      if (k === 'domain' && v) domainAttr = v.toLowerCase();
      else if (k === 'path' && v) path = v;
      else if (k === 'max-age' && v) expires = Math.floor(Date.now() / 1000) + (Number(v) || 0);
      else if (k === 'expires' && v && expires < 0) {
        const t = Date.parse(v);
        if (Number.isFinite(t)) expires = Math.floor(t / 1000);
      } else if (k === 'httponly') httpOnly = true;
      else if (k === 'secure') secure = true;
      else if (k === 'samesite' && v) {
        const v2 = v.toLowerCase();
        sameSite = v2 === 'strict' ? 'Strict' : v2 === 'none' ? 'None' : 'Lax';
      }
    }
    // 服务端给的是父域（domain=duxingkej.com）时必须存成 .duxingkej.com：
    // Playwright / 浏览器把不带点的 domain 当 host-only，cdcas 子域就不会带上这条登录态。
    const hostLower = host.toLowerCase();
    const cleanDomain = domainAttr ? domainAttr.replace(/^\./, '') : '';
    const savedDomain = !cleanDomain
      ? hostLower
      : (cleanDomain === hostLower ? cleanDomain : '.' + cleanDomain);
    const hit = cookies.find((c) => c.name === name
      && String(c.domain || '').replace(/^\./, '').toLowerCase() === (cleanDomain || hostLower)
      && (c.path || '/') === path);
    if (hit) {
      hit.value = value;
      hit.expires = expires;
      hit.domain = savedDomain;
      hit.httpOnly = httpOnly;
      hit.secure = secure;
      hit.sameSite = sameSite;
    } else {
      // 属性照服务端原样留下：写回快照后浏览器 addCookies 才能正确复用这条登录态
      cookies.push({ name, value, domain: savedDomain, path, expires, httpOnly, secure, sameSite });
    }
  }
}

// 登录页判定：平台会话失效时会直接渲染登录表单
export function looksLoginPage(html) {
  const t = String(html || '');
  if (!t) return false;
  if (/name=["']?(username|password)["']?/i.test(t) && /登录|登陆/.test(t)) return true;
  return /<form[^>]+action=["'][^"']*\/user\/login/i.test(t);
}

function once(url, method, body, opts) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new URL(url); } catch (e) { u = null; }
    if (!u) return resolve({ status: 0, headers: {}, buf: Buffer.alloc(0), error: 'bad url' });
    const mod = u.protocol === 'http:' ? http : https;
    const headers = {
      'user-agent': UA,
      accept: opts.xhr
        ? 'application/json, text/javascript, */*; q=0.01'
        : (opts.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
      'accept-language': 'zh-CN,zh;q=0.9',
    };
    const ref = opts.referer === undefined ? opts.origin + '/user/index?kind=run' : opts.referer;
    if (ref) headers.referer = ref;
    const ck = cookieHeader(opts.cookies, url);
    if (ck) headers.cookie = ck;
    if (opts.xhr) headers['x-requested-with'] = 'XMLHttpRequest';
    if (body != null) {
      headers['content-type'] = opts.contentType || 'application/x-www-form-urlencoded; charset=UTF-8';
      headers['content-length'] = Buffer.byteLength(body);
    }
    Object.assign(headers, opts.headers || {});

    const req = mod.request(u, {
      method,
      headers,
      // 默认校验证书；只有确认是证书问题（过期/链不全）才降级，见下方 request
      rejectUnauthorized: opts.insecure !== true,
      timeout: opts.timeout || 20000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode || 0, headers: res.headers, buf, url });
      });
    });
    req.on('error', (e) => resolve({ status: 0, headers: {}, buf: Buffer.alloc(0), error: String((e && e.message) || e) }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, headers: {}, buf: Buffer.alloc(0), error: 'timeout' });
    });
    if (body != null) req.write(body);
    req.end();
  });
}

// 打开一个使用该 profile 会话的 HTTP 客户端。
// 没有快照（从未登录过）时 hasCookies 为 false，调用方应该走一次 HTTP 登录。
export async function openSession(profile, origin) {
  // 传输优先 HTTPS：origin 写成 http 的也先按 https 打，连不上再回退
  const originIsHttp = /^http:\/\//i.test(origin);
  const base = originIsHttp ? origin.replace(/^http:/i, 'https:') : origin;
  // 没有快照时也要能保存：一次成功的 HTTP 登录就靠这里把新会话写回去
  const state = (await loadState(profile)) || { cookies: [], origins: [] };
  const cookies = Array.isArray(state.cookies) ? state.cookies.slice() : [];
  let dirty = false;

  const client = {
    origin: base,
    hasCookies: cookies.length > 0,
    cookies,

    // opts: { method, body, xhr, referer, timeout, accept, headers, contentType }
    async request(path, opts = {}) {
      let url = /^https?:/i.test(path) ? path : base + path;
      let method = String(opts.method || 'GET').toUpperCase();
      let body = opts.body == null ? null : String(opts.body);
      for (let hop = 0; hop <= 5; hop++) {
        const host = hostOf(url);
        if (httpHosts.has(host)) url = url.replace(/^https:/i, 'http:');
        let relaxed = relaxedHosts.has(host);
        let r = await once(url, method, body, Object.assign({ cookies, origin: base }, opts, { insecure: relaxed }));
        // 证书过期/链不全的学校平台：和浏览器的 ignoreHTTPSErrors 对齐，在 HTTPS 内部放宽校验
        if (!r.status && !relaxed && TLS_ERR_RE.test(r.error || '')) {
          relaxed = true;
          relaxedHosts.add(host);
          r = await once(url, method, body, Object.assign({ cookies, origin: base }, opts, { insecure: true }));
        }
        // HTTPS 整体连不上（握手/端口不通）才回退 HTTP。只有 GET、或者站点本身就配成 http
        // 的才降级；从 https 掉到 http 的 POST 等于把密码和 cookie 明文发出去，宁可失败。
        const canDowngrade = method === 'GET' || originIsHttp;
        if (!r.status && url.startsWith('https:') && !httpHosts.has(host) && canDowngrade) {
          const alt = url.replace(/^https:/i, 'http:');
          const r2 = await once(alt, method, body, Object.assign({ cookies, origin: base }, opts, { insecure: true }));
          if (r2.status) {
            httpHosts.add(host);
            url = alt;
            r = r2;
            console.log('[net] ' + host + ' 的 HTTPS 不可用，已回退 HTTP');
          }
        } else if (!r.status && url.startsWith('https:') && !canDowngrade) {
          if (!noDowngradeLogged.has(host)) {
            noDowngradeLogged.add(host);
            console.log('[net] ' + host + ' 的 HTTPS 不可用，POST 不降级');
          }
        }
        if (r.headers && r.headers['set-cookie']) {
          applySetCookies(cookies, r.headers['set-cookie'], url);
          dirty = true;
        }
        if (REDIRECT.has(r.status) && r.headers && r.headers.location) {
          try { url = new URL(r.headers.location, url).toString(); } catch (e) { break; }
          // 303、以及 POST 遇到 301/302：按浏览器惯例改成 GET
          if (r.status === 303 || (method !== 'GET' && r.status !== 307 && r.status !== 308)) {
            method = 'GET';
            body = null;
          }
          continue;
        }
        return {
          status: r.status,
          ok: r.status >= 200 && r.status < 400,
          url,
          headers: r.headers || {},
          buf: r.buf,
          text: r.buf ? r.buf.toString('utf8') : '',
          type: (r.headers && r.headers['content-type']) || '',
          error: r.error || '',
        };
      }
      return { status: 0, ok: false, url, headers: {}, buf: Buffer.alloc(0), text: '', type: '', error: 'too many redirects' };
    },

    get(path, opts) {
      return this.request(path, Object.assign({}, opts, { method: 'GET' }));
    },

    postForm(path, data, opts) {
      const body = new URLSearchParams(data || {}).toString();
      return this.request(path, Object.assign({}, opts, {
        method: 'POST',
        body,
        xhr: true,
        contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
      }));
    },

    // 服务端续期过的 cookie 写回快照；没变化就不动磁盘
    async save() {
      if (!dirty) return;
      try {
        await saveState(profile, Object.assign({}, state, { cookies }));
        dirty = false;
      } catch (e) {}
    },
  };
  return client;
}
