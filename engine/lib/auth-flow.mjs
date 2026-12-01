// 自动登录（可被 login.mjs / run-course.mjs 复用）
//
// 目标：只要账号密码在，登录就全自动——选学校 → 填表 → 识别验证码 → 提交 → 校验 → 落盘。
// 覆盖这几种平台脾气：
//   · 登录页有必填的「选择学校」下拉（不选永远提示"请选择学校"），而且用 selectOption
//     赋值会被页面校验重置，必须在提交前用 JS 直接写 value + 派发 change
//   · 同一账号只在某一所学校下存在，其它学校会回"学生信息不存在"——可以据此自动换学校
//   · 验证码行是 JS 后插入的，出现得比表单慢（不能固定等 2 秒就下结论）
//   · 同一张验证码会被浏览器缓存（src 里的 {time()} 没渲染成时间戳），必须强制换图
//   · OCR 偶发空识别/错识别：换图重试，不要一失败就把用户丢去手打
//   · OCR 彻底不可用时，退回"手打 + 定时再用 OCR 试一次"的混合模式，窗口不隐藏时可直接输
import { sleep } from './util.mjs';
import { ocrImage, ensureOcr } from './ocr.mjs';
import {
  closeLayers, refreshCaptcha, submitLogin, waitLoginOrError, layerText,
  classifyLayerText, manualCaptchaLogin, captchaSrc,
} from './captcha.mjs';

export const isLoginUrl = (url) => String(url || '').includes('/user/login');

// 平台把人踢下线时的几种措辞
const KICK_RE = /强制下线|强制退出|重新登录|请登录|登录已失效|登录失效|登录超时|会话过期|已在其他|其他设备|异地登录|被挤下线/;
// 不该被当成"可以关掉的广告弹窗"的提示
const CAPTCHA_RE = /验证码|校验码|图形码/;
// 学校选错时平台的措辞：可以安全地换下一所学校再试
const NO_STUDENT_RE = /学生信息不存在|用户不存在|账号不存在|无此学生|无此用户|该学生不存在|账号信息不存在/;
// 学校必填但没选
const NEED_SCHOOL_RE = /请选择学校/;
// 这套平台默认服务的学校：没有历史记录时优先试它，省得从第一所慢慢试
export const DEFAULT_SCHOOL_RE = /成都文理学院/;

export async function readLayerText(page) {
  return layerText(page).catch(() => '');
}

// 判断当前会话是否已经不能继续：跳登录页 / 被强制下线的弹窗
export async function sessionProblem(page) {
  let url = '';
  try { url = page.url(); } catch (e) {}
  if (isLoginUrl(url)) return { kind: 'login', text: '' };
  const t = await readLayerText(page);
  if (t && KICK_RE.test(t)) return { kind: 'kicked', text: t };
  const body = await page.evaluate(() => {
    const el = document.querySelector('.layui-layer-content')
      || document.querySelector('.layui-layer')
      || document.querySelector('.layui-layer-page');
    if (!el) return '';
    const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return txt.length <= 200 ? txt : '';
  }).catch(() => '');
  if (body && KICK_RE.test(body)) return { kind: 'kicked', text: body };
  return { kind: '', text: '' };
}

// 关掉挡路的普通弹窗（保留验证码/账号密码提示，那些要交给登录逻辑）
export async function dismissPopups(page) {
  const text = await readLayerText(page);
  if (text && CAPTCHA_RE.test(text)) return false;
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('.layui-layer-btn0, .layui-layer-close')) {
      const layer = el.closest('.layui-layer');
      const t = layer ? (layer.textContent || '') : '';
      if (/验证码|校验码|图形码/.test(t)) continue;
      try { el.click(); } catch (e) {}
    }
  }).catch(() => {});
  return true;
}

async function waitFor(page, selector, timeout) {
  return page.waitForSelector(selector, { timeout, state: 'visible' }).then(() => true).catch(() => false);
}

// 取验证码：优先 canvas，取到空白帧再用元素截图兜底
export async function readCaptchaCode(page, selector = '#codeImg') {
  const b64 = await page.evaluate((sel) => {
    const img = document.querySelector(sel);
    if (!img) return '';
    try {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth || img.width;
      c.height = img.naturalHeight || img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      return String(c.toDataURL('image/png')).split(',')[1] || '';
    } catch (e) { return ''; }
  }, selector).catch(() => '');
  let code = b64 ? String(await ocrImage(b64) || '').replace(/[^0-9a-zA-Z]/g, '') : '';
  if (!code) {
    const shot = await page.locator(selector).first().screenshot({ type: 'png' }).catch(() => null);
    if (shot && shot.length) code = String(await ocrImage(shot.toString('base64')) || '').replace(/[^0-9a-zA-Z]/g, '');
  }
  return code;
}

async function typeField(page, selector, text) {
  const loc = page.locator(selector).first();
  await loc.click({ timeout: 5000, force: true }).catch(() => {});
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.type(String(text || ''), { delay: 12 });
  // 少数控件不吃键盘输入：兜底直接写 value 并派发 input 事件
  const v = await loc.inputValue().catch(() => '');
  if (String(v) !== String(text)) {
    await page.evaluate(({ sel, val }) => {
      const el = document.querySelector(sel);
      if (!el) return;
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, { sel: selector, val: String(text || '') }).catch(() => {});
  }
}

async function fillLoginForm(page, user, pass) {
  await typeField(page, '#username', user);
  await typeField(page, '#password', pass);
  if (await page.locator('#remember').count()) {
    await page.locator('#remember').first().check({ timeout: 3000 }).catch(() => {});
  }
}

// —— 学校选择 ——
// 平台登录页有必选的学校下拉；selectOption 会被页面校验框架重置，只能直接写 value 再派发事件
// 下拉的选项可能是异步渲染的：waitMs > 0 时等到有选项或超时再返回
export async function readSchools(page, waitMs = 0) {
  const end = Date.now() + waitMs;
  for (;;) {
    const v = await page.evaluate(() => {
      const sel = document.querySelector('#schoolId');
      if (!sel) return null;
      return Array.from(sel.options)
        .filter((o) => o.value)
        .map((o) => ({ id: String(o.value), name: (o.textContent || '').replace(/\s+/g, ' ').trim() }));
    }).catch(() => null);
    if ((v && v.length) || Date.now() >= end) return v;
    await sleep(300);
  }
}

export async function setSchool(page, id) {
  if (!id) return '';
  const write = () => page.evaluate((v) => {
    const s = document.querySelector('#schoolId');
    if (!s) return '';
    s.value = String(v);
    s.dispatchEvent(new Event('input', { bubbles: true }));
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return s.value;
  }, String(id)).catch(() => '');
  let now = await write();
  if (now === String(id)) return now;
  // 有的租户给 select 套了框架/校验，直接赋值被回滚：退回原生 selectOption 再写一次
  await page.locator('#schoolId').selectOption(String(id), { timeout: 3000 }).catch(() => {});
  now = await page.evaluate(() => (document.querySelector('#schoolId') || {}).value || '').catch(() => '');
  if (now !== String(id)) now = await write();
  const stuck = await page.evaluate(() => (document.querySelector('#schoolId') || {}).value || '').catch(() => '');
  return stuck;
}

// 从下拉里选出要用的学校 id：优先上次成功的，其次成都文理学院，再不行按顺序
export function pickSchoolId(schools, savedId = '') {
  if (!schools || !schools.length) return '';
  const ids = schools.map((s) => s.id);
  const prefer = String(savedId || '').trim();
  if (prefer && ids.includes(prefer)) return prefer;
  const def = schools.find((s) => DEFAULT_SCHOOL_RE.test(s.name));
  return def ? def.id : ids[0];
}

// 识别服务"按需拉起"：只在真的要认验证码时才调用，成功就把 ok 写回传入的 ocr 对象
async function pullOcrOnDemand(ocr, log = () => {}, waitMs = 8000) {
  if (ocr && ocr.ok) return true;
  try {
    const again = await ensureOcr({ waitMs });
    if (again && again.ok) {
      if (ocr) Object.assign(ocr, again);
      log('识别服务已就绪，验证码改回自动识别');
      return true;
    }
  } catch (e) {}
  return false;
}

// 提交后是否已离开登录页
async function waitLoggedIn(page, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isLoginUrl(page.url())) return true;
    await sleep(400);
  }
  return false;
}

async function verifyLogin(page, origin) {
  await dismissPopups(page);
  await page.goto(origin + '/user/index?kind=run', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(600);
  return !isLoginUrl(page.url());
}

// 手打 + 定时 OCR 混合：既给用户机会，也继续自动尝试
async function manualWithOcrRetry(page, opts) {
  const { log, ocr, isLoginPage, checkStop, timeoutMs = 240000, schoolId = '' } = opts;
  const end = Date.now() + timeoutMs;
  let round = 0;
  while (Date.now() < end) {
    round += 1;
    if (!isLoginPage()) return true;
    if (schoolId) await setSchool(page, schoolId);   // 手打前也确认学校没被清掉
    log('验证码等待手动输入（第 ' + round + ' 轮，可直接在预览里输入）…');
    const okManual = await manualCaptchaLogin(page, { isLoginPage, checkStop, log, timeoutMs: 45000 }).catch(() => false);
    if (okManual) return true;
    if (!isLoginPage()) return true;
    // 手打等待期间也按需重拉识别服务：起来了就立刻自动接管，不用一直靠人守
    if (!ocr || !ocr.ok) {
      if (!(await pullOcrOnDemand(ocr, log, 4000))) continue;
    }
    // 再用 OCR 试两次（换图，避免缓存同一张）
    for (let i = 0; i < 2 && Date.now() < end; i++) {
      if (schoolId) await setSchool(page, schoolId);
      await refreshCaptcha(page).catch(() => {});
      const code = await readCaptchaCode(page);
      if (!code) continue;
      log('再用 OCR 试一次：' + code);
      await page.keyboard.type(code, { delay: 30 }).catch(() => {});
      await submitLogin(page);
      const r = await waitLoginOrError(page, isLoginPage, 12000);
      if (r.ok) return true;
      const kind = classifyLayerText(r.layer);
      await closeLayers(page).catch(() => {});
      if (kind === 'credentials') return false;
    }
  }
  return !isLoginPage();
}

/**
 * 全自动登录。
 * @returns {{ok:boolean, reason:string, message?:string}}
 */
export async function autoLogin(page, opts) {
  const {
    origin, user, pass, ocr, log = () => {}, checkStop = () => {}, writeStatus = () => {},
    maxOcrTries = 5, waitFormMs = 25000, waitCodeMs = 12000, manualMs = 240000,
    schoolId = '', onSchool = () => {},
  } = opts;
  const isLoginPage = () => isLoginUrl(page.url());
  if (!user || !pass) return { ok: false, reason: 'no-credentials' };

  // 登录页可能被弹窗挡着，先清掉
  await dismissPopups(page).catch(() => {});
  for (let i = 0; i < 3; i++) {
    checkStop();
    try {
      await page.goto(origin + '/user/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
      break;
    } catch (e) {
      log('打开登录页失败（' + String(e.message || e).split('\n')[0].slice(0, 80) + '）' + (i < 2 ? '，稍后重试' : ''));
      if (i === 2) return { ok: false, reason: 'goto-failed' };
      await sleep(3000 * (i + 1));
    }
  }
  if (!(await waitFor(page, '#username', waitFormMs))) {
    // 已经是登录态（平台直接回课程页）也算成功
    if (!isLoginPage()) return { ok: true, reason: 'already' };
    return { ok: false, reason: 'no-form' };
  }

  // 学校：有下拉就选对，没有就直接登录（个别租户没有这个字段，不能因此卡住）
  let schools = await readSchools(page, 4000);
  const schoolName = (id) => {
    const hit = (schools || []).find((s) => s.id === String(id));
    return hit ? hit.name : '';
  };
  let candidates = [''];
  let pinned = '';
  if (schools && schools.length) {
    const prefer = String(schoolId || '').trim();
    const ids = schools.map((s) => s.id);
    const chosen = pickSchoolId(schools, prefer);
    pinned = chosen;
    // 上次成功过的就直接锁定；没有记录时锁定成都文理学院，其后才按页面顺序兜底
    if (prefer && ids.includes(prefer)) {
      candidates = [prefer];
    } else if (schools.some((s) => DEFAULT_SCHOOL_RE.test(s.name))) {
      candidates = [chosen].concat(ids.filter((id) => id !== chosen));
    } else {
      candidates = ids;
    }
    log('登录页有学校选择（共 ' + schools.length + ' 所），使用：' + (schoolName(pinned) || pinned));
  } else {
    log('登录页没有学校选择，直接登录');
  }

  let lastRes = { ok: false, reason: 'failed' };
  for (let si = 0; si < candidates.length; si++) {
    checkStop();
    const sid = candidates[si];
    if (sid) {
      const now = await setSchool(page, sid);
      if (now !== String(sid)) {
        // 选不中也不直接放弃：有些页面用自绘下拉，值写在隐藏域里，照样能提交
        log('学校下拉没能选中（' + sid + '），仍按当前状态试一次');
      } else if (si > 0) {
        log('尝试学校：' + (schoolName(sid) || sid) + '（第 ' + (si + 1) + ' 个）');
      }
    }
    const res = await tryLoginOnSchool(page, {
      origin, user, pass, ocr, log, checkStop, writeStatus,
      isLoginPage, maxOcrTries, waitCodeMs, manualMs, schoolId: sid,
    });
    if (res.ok) {
      if (res.schoolId) {
        try { onSchool(res.schoolId, schoolName(res.schoolId)); } catch (e) {}
      }
      return res;
    }
    lastRes = res;
    if (res.reason === 'credentials') return res;         // 密码问题，换学校没用
    if (res.reason === 'manual-failed') return res;       // 手打也没成，别再换学校折腾
    if (res.reason === 'need-school') {
      // 一开始没读到学校下拉（异步加载慢），现在补读一次再试
      if (!sid) {
        schools = await readSchools(page, 3000);
        if (schools && schools.length) {
          const pick = pickSchoolId(schools, schoolId);
          log('补读到 ' + schools.length + ' 所学校，改用：' + (schools.find((s) => s.id === pick) || {}).name);
          const extra = await tryLoginOnSchool(page, {
            origin, user, pass, ocr, log, checkStop, writeStatus,
            isLoginPage, maxOcrTries, waitCodeMs, manualMs, schoolId: pick,
          });
          if (extra.ok) {
            try { onSchool(pick, (schools.find((s) => s.id === pick) || {}).name || ''); } catch (e) {}
            return extra;
          }
          lastRes = extra;
        }
      }
      continue;
    }
    if (res.reason === 'no-student') {                    // 这所学校没有这个账号：换下一所
      log('这所学校下没有该账号，换下一所');
      continue;
    }
    if (res.reason === 'no-form' || res.reason === 'goto-failed') return res;
  }
  if (schools && schools.length > 1) log('所有学校都试过了，仍未登录成功');
  return lastRes;
}

// 在某一所学校下尝试登录（含验证码多轮换图）
async function tryLoginOnSchool(page, opts) {
  const {
    origin, user, pass, ocr, log, checkStop, writeStatus, isLoginPage, maxOcrTries, waitCodeMs, manualMs, schoolId,
  } = opts;
  let needSchoolHits = 0;
  await setSchool(page, schoolId);
  await fillLoginForm(page, user, pass);

  // 验证码行由页面 JS 后插入：给足时间，别用 2 秒判死
  const hasCode = await waitFor(page, '#code', waitCodeMs);
  if (!hasCode) {
    log('登录页没有验证码输入框，直接提交');
    await setSchool(page, schoolId);
    await submitLogin(page);
    if (await waitLoggedIn(page, 15000)) {
      return (await verifyLogin(page, origin)) ? { ok: true, reason: 'direct', schoolId } : { ok: false, reason: 'verify-failed' };
    }
    const t = await readLayerText(page);
    if (NEED_SCHOOL_RE.test(t)) return { ok: false, reason: 'need-school', message: t };
    if (NO_STUDENT_RE.test(t)) return { ok: false, reason: 'no-student', message: t };
    const late = await waitFor(page, '#code', 8000);
    if (!late) {
      if (classifyLayerText(t) === 'credentials') return { ok: false, reason: 'credentials', message: t };
      return { ok: false, reason: 'direct-failed', message: t };
    }
    log('提交后才出现验证码，改为自动识别');
    await closeLayers(page).catch(() => {});
    await fillLoginForm(page, user, pass);
  }

  if (!ocr || !ocr.ok) {
    // 验证码真出现了才去拉识别服务（按需拉起，不预先空等）
    if (await pullOcrOnDemand(ocr, log)) { /* 已就绪，继续走自动识别 */ }
    else {
      log('OCR 不可用，改用手打 + 定时重试');
      writeStatus({ state: 'captcha', message: '验证码需要手动输入（可在预览里直接打）' });
      const ok = await manualWithOcrRetry(page, { log, ocr, isLoginPage, checkStop, timeoutMs: manualMs, schoolId });
      if (!ok) return { ok: false, reason: 'manual-failed' };
      return (await verifyLogin(page, origin)) ? { ok: true, reason: 'manual', schoolId } : { ok: false, reason: 'verify-failed' };
    }
  }

  for (let i = 1; i <= maxOcrTries; i++) {
    checkStop();
    // 每次提交前都把学校再写一遍：页面校验/重渲染会把它清空
    await setSchool(page, schoolId);
    const code = await readCaptchaCode(page);
    if (!code) {
      log('验证码识别为空（第 ' + i + ' 次），换一张再试');
      // 认不出多半是识别服务不健康：当场重拉一次，而不是等下一轮
      if (i % 2 === 1) await pullOcrOnDemand(ocr, log, 5000);
      await refreshCaptcha(page).catch(() => {});
      await sleep(600);
      continue;
    }
    log('验证码 OCR（第 ' + i + ' 次）= ' + code);
    await page.locator('#code').first().click({ timeout: 4000 }).catch(() => {});
    await page.keyboard.type(code, { delay: 40 }).catch(() => {});
    const src = await captchaSrc(page).catch(() => '');
    await submitLogin(page);
    const r = await waitLoginOrError(page, isLoginPage, 12000);
    if (r.ok) {
      const ok = await verifyLogin(page, origin);
      return ok ? { ok: true, reason: 'ocr', schoolId } : { ok: false, reason: 'verify-failed' };
    }
    if (r.layer) log('第 ' + i + ' 次未通过：' + r.layer);
    await closeLayers(page).catch(() => {});
    // 先按"平台说的话"分流，再看是不是验证码问题
    if (NEED_SCHOOL_RE.test(r.layer)) {
      needSchoolHits += 1;
      if (needSchoolHits > 3) return { ok: false, reason: 'need-school', message: r.layer };
      const list = await readSchools(page, 1500);
      const next = schoolId || pickSchoolId(list);
      if (next) { await setSchool(page, next); log('平台提示请选择学校，已补选：' + ((list || []).find((s) => s.id === next) || {}).name); }
      await sleep(500);
      continue;
    }
    if (NO_STUDENT_RE.test(r.layer)) return { ok: false, reason: 'no-student', message: r.layer };
    const kind = classifyLayerText(r.layer);
    if (kind === 'credentials') return { ok: false, reason: 'credentials', message: r.layer };
    // 换图：站点自己换了就不动，否则强制加时间戳绕缓存
    if ((await captchaSrc(page).catch(() => '')) === src) await refreshCaptcha(page).catch(() => {});
    await sleep(500);
  }

  log('OCR 连续 ' + maxOcrTries + ' 次未通过，转手动（期间仍会定时自动再试）');
  writeStatus({ state: 'captcha', message: '验证码需要手动输入（可在预览里直接打）' });
  const ok = await manualWithOcrRetry(page, { log, ocr, isLoginPage, checkStop, timeoutMs: manualMs, schoolId });
  if (!ok) return { ok: false, reason: 'manual-failed' };
  return (await verifyLogin(page, origin)) ? { ok: true, reason: 'manual', schoolId } : { ok: false, reason: 'verify-failed' };
}
