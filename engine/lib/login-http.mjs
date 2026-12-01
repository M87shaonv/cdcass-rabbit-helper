// 纯 HTTP 登录：表单 POST + 验证码 OCR，全程不开浏览器。
//
// 平台登录页是 yee 框架的 ajax 表单（/user/login），验证码图在 /service/code，
// 关键点：验证码存在服务端会话里，所以取图和提交必须用同一套 cookie。
// 第一次 GET /service/code 时服务端会下发一条 token（sid.*），登录成功后这条 cookie
// 就地升级成登录态——也就是说整个登录不需要浏览器参与。
import { ocrImage } from './ocr.mjs';
import { looksLoginPage } from './net.mjs';
import { sleep } from './util.mjs';

const CODE_RE = /验证码|校验码|图形码/;
const CRED_RE = /密码|账号|账户|用户名|学号|不存在|未注册/;

async function fetchCaptcha(client) {
  const r = await client.get('/service/code?r=' + Math.random(), {
    referer: client.origin + '/user/login',
    accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    timeout: 15000,
  });
  if (!r.ok || !r.buf || !r.buf.length) return { ok: false };
  return { ok: true, b64: r.buf.toString('base64') };
}

// 判定一次登录响应：成功 / 验证码错 / 账号密码错 / 说不清
function classify(res) {
  let j = null;
  try { j = JSON.parse(res.text); } catch (e) { j = null; }
  if (j) {
    if (j.status === true || j.status === 1) return { kind: 'ok', json: j };
    const msg = String(j.msg || j.message || '').replace(/\s+/g, ' ').trim();
    if (CODE_RE.test(msg)) return { kind: 'captcha', message: msg };
    if (CRED_RE.test(msg)) return { kind: 'credentials', message: msg };
    return { kind: 'other', message: msg || ('HTTP ' + res.status) };
  }
  // 没返回 JSON：如果是登录页，说明提交没被接受（多半验证码过期）
  if (looksLoginPage(res.text)) return { kind: 'captcha', message: '登录页未通过' };
  if (res.status >= 400) return { kind: 'other', message: 'HTTP ' + res.status };
  return { kind: 'unknown', message: '' };
}

// opts: { user, pass, ocr, log, maxTries, origin }
export async function httpLogin(client, opts = {}) {
  const { user, pass, ocr, log = () => {}, maxTries = 5 } = opts;
  if (!user || !pass) return { ok: false, reason: 'need-login', message: '没有可用的账号密码' };

  // 先打开登录页，拿到页面会话（也顺便确认站点可达）
  const page = await client.get('/user/login', { referer: '' });
  if (!page.status) return { ok: false, reason: 'network', message: '打不开登录页' };

  // 先不带验证码试一次：有的部署确实不需要；需要的话服务端会明确回“请填写验证码”，
  // 再切到 OCR 流程。这样两种登录页都不用猜 HTML 里有没有 code 字段
  // （这套平台的验证码是 JS 后来插进去的，页面源码里根本搜不到）。
  const probe = await client.postForm('/user/login', { username: user, password: pass, redirect: '' }, {
    referer: client.origin + '/user/login', timeout: 25000,
  });
  if (probe.status) {
    const pc = classify(probe);
    if (pc.kind === 'ok') return { ok: true, tries: 1, json: pc.json || null };
    if (pc.kind === 'credentials') {
      log('账号或密码不正确：' + pc.message);
      return { ok: false, reason: 'credentials', message: pc.message };
    }
    if (pc.kind !== 'captcha') return { ok: false, reason: 'login-failed', message: pc.message || '登录未通过' };
    log('登录需要验证码，改用验证码重试');
  }

  let lastMessage = '';
  for (let i = 1; i <= maxTries; i++) {
    const cap = await fetchCaptcha(client);
    if (!cap.ok) return { ok: false, reason: 'network', message: '取不到验证码' };

    let code = '';
    if (ocr && !ocr.disabled) {
      code = String(await ocrImage(cap.b64, 15000).catch(() => '') || '').replace(/[^0-9a-zA-Z]/g, '');
    }
    if (!code) {
      log('验证码识别为空（第 ' + i + ' 次）');
      await sleep(300);
      continue;
    }
    log('验证码 OCR（第 ' + i + ' 次）= ' + code);

    const res = await client.postForm('/user/login', {
      username: user,
      password: pass,
      code,
      redirect: '',
    }, { referer: client.origin + '/user/login', timeout: 25000 });

    if (!res.status) return { ok: false, reason: 'network', message: '提交登录失败' };
    const c = classify(res);
    if (c.kind === 'ok') return { ok: true, tries: i, json: c.json || null };
    lastMessage = c.message || lastMessage;
    if (c.kind === 'credentials') {
      log('账号或密码不正确：' + c.message);
      return { ok: false, reason: 'credentials', message: c.message };
    }
    log('第 ' + i + ' 次登录未通过：' + (c.message || c.kind));
    // 验证码错：服务端一般已经换了图，直接再取一张；其它情况稍等一下再试
    await sleep(c.kind === 'captcha' ? 200 : 600);
  }
  return { ok: false, reason: 'login-failed', message: lastMessage || '登录未通过' };
}
