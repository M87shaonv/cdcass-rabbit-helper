// 登录验证码交互：错误弹窗识别、换一张、OCR 多试、手打多轮
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ERROR_RE = /(错误|不正确|有误|失效|过期|失败|不存在|已过期)/;

export async function layerText(page) {
  return page.evaluate(() => {
    const texts = [];
    for (const layer of document.querySelectorAll('.layui-layer')) {
      const el = layer.querySelector('.layui-layer-content');
      const t = el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
      if (t) texts.push(t);
    }
    return texts.length ? texts[texts.length - 1].slice(0, 200) : '';
  }).catch(() => '');
}

// captcha / credentials / other / ''
export function classifyLayerText(text) {
  const t = String(text || '');
  if (!t || !ERROR_RE.test(t)) return '';
  if (/(验证码|校验码|图形码)/.test(t)) return 'captcha';
  if (/(账号|账户|用户名|学号|密码)/.test(t)) return 'credentials';
  return 'other';
}

export async function captchaErrorText(page) {
  const t = await layerText(page);
  return classifyLayerText(t) === 'captcha' ? t : '';
}

export async function credentialsErrorText(page) {
  const t = await layerText(page);
  return classifyLayerText(t) === 'credentials' ? t : '';
}

// confirm=false 时只点右上角 X：成功后的「修改密码」提示不能点确定（会跳转）
export async function closeLayers(page, opts = {}) {
  const selector = opts.confirm === false ? '.layui-layer-close' : '.layui-layer-btn0, .layui-layer-close';
  await page.evaluate((sel) => {
    for (const el of document.querySelectorAll(sel)) {
      try { el.click(); } catch (e) {}
    }
  }, selector).catch(() => {});
}

export async function captchaSrc(page) {
  return page.getAttribute('#codeImg', 'src').catch(() => '');
}

async function waitCaptchaImage(page, timeout = 5000) {
  await page.waitForFunction(() => {
    const img = document.getElementById('codeImg');
    return !img || (img.complete && img.naturalWidth > 0);
  }, { timeout }).catch(() => {});
}

export async function clearCaptcha(page) {
  await page.click('#code').catch(() => {});
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
}

// 点图换一张（站点自带 onclick），没有反应就手动改 src
export async function refreshCaptcha(page) {
  const before = await captchaSrc(page);
  await page.click('#codeImg').catch(() => {});
  await sleep(150);
  let after = await captchaSrc(page);
  if (!after || after === before) {
    await page.evaluate(() => {
      const img = document.getElementById('codeImg');
      if (img) img.src = '/service/code?r=' + Math.random();
    }).catch(() => {});
    after = await captchaSrc(page);
  }
  await waitCaptchaImage(page);
  await clearCaptcha(page);
  return after;
}

export async function fillCaptcha(page, code) {
  await clearCaptcha(page);
  await page.keyboard.type(String(code || ''), { delay: 110 });
}

export async function submitLogin(page) {
  await page.click('input.btn[type=submit]').catch(() => {});
}

// 等跳转或错误弹窗；无关弹窗（广告/提示）不算失败
export async function waitLoginOrError(page, isLoginPage, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isLoginPage()) return { ok: true, layer: '' };
    const t = await layerText(page);
    if (classifyLayerText(t)) return { ok: false, layer: t };
    await sleep(400);
  }
  return { ok: false, layer: '' };
}

// OCR 连续尝试；验证码错误就关弹窗、换图再来，账号密码错误则立即停止
export async function solveCaptchaWithOcr(page, opts) {
  const { readCode, isLoginPage, checkStop, log = () => {}, maxTries = 4, onAttempt, onResult } = opts;
  let tries = 0;
  for (let i = 1; i <= maxTries; i++) {
    checkStop();
    const code = String(await readCode() || '').replace(/[^0-9a-zA-Z]/g, '');
    if (!code) return { ok: false, reason: 'ocr-empty', tries };
    tries = i;
    if (onAttempt) onAttempt({ try: i, code });
    log('验证码 OCR（第 ' + i + ' 次）= ' + code);
    await fillCaptcha(page, code);
    const src = await captchaSrc(page);
    await submitLogin(page);
    const r = await waitLoginOrError(page, isLoginPage, 12000);
    if (onResult) onResult({ try: i, code, ok: r.ok, layer: r.layer });
    if (r.ok) return { ok: true, tries };
    if (r.layer) log('第 ' + i + ' 次未通过：' + r.layer);
    let kind = classifyLayerText(r.layer);
    if (!kind) kind = (await captchaErrorText(page)) ? 'captcha' : ((await credentialsErrorText(page)) ? 'credentials' : 'other');
    await closeLayers(page);
    if (kind === 'credentials') return { ok: false, reason: 'credentials', message: r.layer, tries };
    if (kind !== 'captcha') return { ok: false, reason: 'unknown', message: r.layer, tries };
    // 站点失败时一般自己换了验证码；没换才手动换
    if ((await captchaSrc(page)) === src) await refreshCaptcha(page);
    else await clearCaptcha(page);
    await sleep(500);
  }
  return { ok: false, reason: 'exhausted', tries };
}

// 手打验证码：输入 4 位自动提交；错误弹窗自动清理，可一直重输直到超时
export async function manualCaptchaLogin(page, opts) {
  const { isLoginPage, checkStop, log = () => {}, timeoutMs = 300000 } = opts;
  log('请在 Chrome 窗口输入验证码（4 位后自动提交，错了可以重新输入）');
  const end = Date.now() + timeoutMs;
  let lastSubmitted = '';
  let handled = '';
  while (Date.now() < end) {
    checkStop();
    if (!isLoginPage()) return true;
    const t = await layerText(page);
    const kind = classifyLayerText(t);
    const val = await page.$eval('#code', (el) => (el.value || '').trim()).catch(() => '');

    if (kind === 'captcha') {
      await closeLayers(page);
      if (val) {
        // 用户已经在弹窗未消时输入了新的验证码：保留输入，交给下面的提交逻辑
        handled = t;
        lastSubmitted = '';
        await sleep(300);
        continue;
      }
      if (t !== handled) {
        handled = t;
        const src = await captchaSrc(page);
        await sleep(250);
        if ((await captchaSrc(page)) === src) await refreshCaptcha(page);
        else await clearCaptcha(page);
        log('验证码不正确（' + t + '），已准备好新验证码，请重新输入');
        lastSubmitted = '';
      }
      await sleep(300);
      continue;
    }
    if (!t) handled = '';
    if (kind === 'credentials') {
      await closeLayers(page);
      log('账号或密码错误：' + t);
      return false;
    }

    if (val.length >= 4 && val !== lastSubmitted) {
      lastSubmitted = val;
      await submitLogin(page);
      const r = await waitLoginOrError(page, isLoginPage, 12000);
      if (r.ok) return true;
      await sleep(400);
    }
    await sleep(600);
  }
  return false;
}