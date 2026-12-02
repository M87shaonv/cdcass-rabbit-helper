// 大模型接口适配：一份调用，兼容三种主流请求格式。
//
//   openai     POST {base}/chat/completions        Authorization: Bearer
//              覆盖 OpenAI、DeepSeek、通义千问、智谱、Kimi、硅基流动、豆包方舟、
//              Ollama / LM Studio / one-api 等一切 OpenAI 兼容网关
//   anthropic  POST {base}/v1/messages             x-api-key + anthropic-version
//   gemini     POST {base}/v1beta/models/{model}:generateContent?key=
//
// 只做一件事：把 system + user 变成一段文本。不在这里拼考试提示词（那是 ai-prompt.mjs），
// 也不在这里保存 key（key 只在内存里从主进程传到引擎，不落盘）。

export const AI_FORMATS = ['openai', 'anthropic', 'gemini'];

// 预设只提供「接口地址 + 当前在售模型」的默认值，用户随时可改。
// 模型名核对于 2026-12-01：各平台这两年换得很勤，老名字（deepseek-chat、gpt-4o、
// moonshot-v1-32k…）已经下线或即将下线，写死旧名会让人一上手就报 404。
// 国内平台基本都提供 OpenAI 兼容端点，所以默认走 openai 格式。
// 列表按各家官方文档 2026-12-01 的「在售文本模型」抄的，只留当前能调通的；
// 换上新模型后旧的会静默路由到新版本或直接下线，所以配好后建议点一次「测试连通」，
// 会把该账号真实的模型列表拉回来（见 listModels），以后列表以接口返回为准。
export const AI_PRESETS = [
  {
    id: 'deepseek', label: 'DeepSeek 深度求索', format: 'openai',
    baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  {
    id: 'qwen', label: '通义千问 阿里云', format: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max',
    models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'],
  },
  {
    id: 'zhipu', label: '智谱 GLM', format: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.4',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.2', 'glm-4.7-flash'],
  },
  {
    id: 'moonshot', label: '月之暗面 Kimi', format: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
  },
  {
    id: 'doubao', label: '豆包 火山方舟', format: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-pro-260915',
    models: ['doubao-seed-2-1-pro-260915', 'doubao-seed-2-1-lite-260915', 'doubao-seed-2-1-turbo-260628', 'doubao-seed-evolving'],
  },
  {
    id: 'openai', label: 'OpenAI', format: 'openai',
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-astra',
    models: ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  },
  {
    id: 'anthropic', label: 'Anthropic Claude', format: 'anthropic',
    baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5',
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  {
    id: 'gemini', label: 'Google Gemini', format: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-4-hydrogen',
    models: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-3.8-flash'],
  },
  {
    id: 'ollama', label: '本地 Ollama', format: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', models: [],
  },
  { id: 'siliconflow', label: '硅基流动', format: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: '', models: [] },
  { id: 'custom', label: '自定义 / 中转', format: 'openai', baseUrl: '', model: '', models: [] },
];

export function presetOf(id) {
  return AI_PRESETS.find((p) => p.id === id) || AI_PRESETS[AI_PRESETS.length - 1];
}

const trimSlash = (s) => String(s || '').trim().replace(/\/+$/, '');
const hostOf = (u) => { try { return new URL(u).hostname; } catch (e) { return ''; } };

// 有些中转站把完整路径写在 baseUrl 里（…/chat/completions），不要重复拼
function chatUrl(base) {
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v1$/i.test(base) || /\/api\/v3$/i.test(base) || /\/v4$/i.test(base) || /\/compatible-mode\/v1$/i.test(base)) {
    return base + '/chat/completions';
  }
  return base + '/chat/completions';
}

function pickText(format, j) {
  if (!j || typeof j !== 'object') return '';
  if (format === 'anthropic') {
    const parts = Array.isArray(j.content) ? j.content : [];
    return parts.map((p) => (p && (p.text || '')) || '').join('').trim();
  }
  if (format === 'gemini') {
    const cands = Array.isArray(j.candidates) ? j.candidates : [];
    const parts = (cands[0] && cands[0].content && cands[0].content.parts) || [];
    return parts.map((p) => (p && (p.text || '')) || '').join('').trim();
  }
  const ch = (Array.isArray(j.choices) && j.choices[0]) || null;
  const c = ch && (ch.message || ch.delta || {});
  if (!c) return '';
  if (typeof c.content === 'string') return c.content.trim();
  if (Array.isArray(c.content)) return c.content.map((p) => (p && (p.text || '')) || '').join('').trim();
  // 部分推理模型把正文放在 reasoning_content 里
  return String(c.reasoning_content || '').trim();
}

function errorText(j, raw) {
  const e = j && (j.error || j.Error);
  if (e) return String(e.message || e.msg || e.code || e).slice(0, 240);
  if (j && (j.message || j.msg)) return String(j.message || j.msg).slice(0, 240);
  return String(raw || '').replace(/\s+/g, ' ').slice(0, 240);
}

/**
 * 调用模型
 * @param {object} o {format, baseUrl, model, key, system, user, temperature, maxTokens, timeoutMs}
 * @returns {Promise<{ok:boolean, text?:string, ms:number, reason?:string, message?:string, model?:string}>}
 */
export async function callAI(o = {}) {
  const t0 = Date.now();
  const format = AI_FORMATS.includes(o.format) ? o.format : 'openai';
  const base = trimSlash(o.baseUrl);
  const model = String(o.model || '').trim();
  const key = String(o.key || '').trim();
  const system = String(o.system || '');
  const user = String(o.user || '');
  const temperature = Number.isFinite(Number(o.temperature)) ? Number(o.temperature) : 0.7;
  const maxTokens = Math.max(64, Math.min(8192, Number(o.maxTokens) || 1600));
  const timeoutMs = Math.max(5000, Math.min(180000, Number(o.timeoutMs) || 60000));
  const done = (extra) => Object.assign({ ms: Date.now() - t0, model }, extra);

  if (!base) return done({ ok: false, reason: 'no-base', message: '缺少接口地址' });
  if (!model) return done({ ok: false, reason: 'no-model', message: '缺少模型名称' });
  if (!user) return done({ ok: false, reason: 'no-input', message: '没有要发送的内容' });

  let url = '';
  let headers = { 'content-type': 'application/json' };
  let body = null;

  if (format === 'anthropic') {
    url = (/\/v1$/i.test(base) ? base : base + '/v1') + '/messages';
    if (!key) return done({ ok: false, reason: 'no-key', message: '缺少 API Key' });
    headers['x-api-key'] = key;
    headers['anthropic-version'] = String(o.version || '2023-06-01');
    // Claude 5.x 开始不再接受 temperature/top_p，带上会直接 400
    body = {
      model,
      max_tokens: maxTokens,
      // system 按缓存块发：一场考试几十题，提示词不必每次重新计费；
      // 不支持数组的兼容层会在 400 降级里还原成字符串再试
      system: system ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : undefined,
      messages: [{ role: 'user', content: user }],
    };
  } else if (format === 'gemini') {
    const root = base.replace(/\/v1beta$/i, '');
    url = root + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent' + (key ? '?key=' + encodeURIComponent(key) : '');
    body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: {
        temperature: Math.max(0, Math.min(2, temperature)),
        maxOutputTokens: maxTokens,
      },
    };
  } else {
    url = chatUrl(base);
    if (key) headers.authorization = 'Bearer ' + key;
    const officialOpenAI = /(^|\.)openai\.com$/i.test(hostOf(base));
    body = {
      model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        { role: 'user', content: user },
      ],
      stream: false,
    };
    // 新版 OpenAI 模型用 max_completion_tokens，旧的 OpenAI 兼容网关只认 max_tokens
    if (officialOpenAI) body.max_completion_tokens = maxTokens;
    else { body.temperature = temperature; body.max_tokens = maxTokens; }
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const tm = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  // 外部中断：停止、暂停、重新答题时不用干等超时
  const outer = o.signal;
  const onOuter = () => { try { ctrl.abort(); } catch (e) {} };
  if (outer) {
    if (outer.aborted) onOuter();
    else if (typeof outer.addEventListener === 'function') outer.addEventListener('abort', onOuter);
  }
  // 退避等待也要能被外部中断，否则点了停止还要等满 8 秒
  const sleepMs = (ms) => new Promise((r) => {
    const t = setTimeout(r, ms);
    if (outer) outer.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
  });
  // 偶发限流/网关 5xx 值得等一会儿再试一次，不该直接空一题
  const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
  const retryDelay = (res, i) => {
    const ra = Number(res && res.headers && res.headers.get && res.headers.get('retry-after'));
    if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 8000);
    return Math.min(700 * Math.pow(2, i) + Math.random() * 500, 8000);
  };
  try {
    const attempt = async (payload) => {
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal });
      const t = await r.text().catch(() => '');
      let jj = null;
      try { jj = t ? JSON.parse(t) : null; } catch (e) { jj = null; }
      return { r, t, jj };
    };
    let out = null;
    for (let i = 0; i <= 2; i++) {
      try {
        out = await attempt(body);
      } catch (e) {
        // 网络抖动再试；被主动取消或已经用满次数就交给外层
        if (ctrl.signal.aborted || i === 2) throw e;
        await sleepMs(600 * Math.pow(2, i) + Math.random() * 400);
        continue;
      }
      if (!RETRY_STATUS.has(out.r.status) || i === 2) break;
      await sleepMs(retryDelay(out.r, i));
    }
    let { r: res, t: raw, jj: j } = out;
    // 各家的可选参数一直在变（温度、max_tokens 的名字）：400 且提示参数问题时，去掉可选参数再试一次
    if (!res.ok && res.status === 400) {
      const msg = errorText(j, raw);
      if (/temperature|top_p|top_k|max_tokens|max_completion_tokens|unsupported|not supported|invalid|unknown field/i.test(msg)) {
        const lean = JSON.parse(JSON.stringify(body));
        delete lean.temperature; delete lean.top_p; delete lean.top_k;
        delete lean.max_tokens; delete lean.max_completion_tokens;
        // 兼容层不认数组形式的 system：还原成纯文本
        if (Array.isArray(lean.system)) lean.system = lean.system.map((p) => (p && p.text) || '').join('\n');
        if (lean.generationConfig) { delete lean.generationConfig.temperature; delete lean.generationConfig.maxOutputTokens; }
        out = await attempt(lean);
        res = out.r; raw = out.t; j = out.jj;
      }
    }
    if (!res.ok) {
      const reason = res.status === 401 || res.status === 403 ? 'auth'
        : res.status === 404 ? 'not-found'
          : res.status === 429 ? 'rate-limit'
            : 'http-' + res.status;
      return done({ ok: false, reason, message: errorText(j, raw) || ('HTTP ' + res.status) });
    }
    const text = pickText(format, j);
    if (!text) return done({ ok: false, reason: 'empty', message: errorText(j, raw) || '模型返回为空' });
    return done({ ok: true, text });
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message)));
    if (outer && outer.aborted) return done({ ok: false, reason: 'aborted', message: '已取消' });
    return done({
      ok: false,
      reason: aborted ? 'timeout' : 'network',
      message: aborted ? (timedOut ? '请求超时' : '请求被中断') : String((e && e.message) || e).slice(0, 200),
    });
  } finally {
    clearTimeout(tm);
    if (outer && typeof outer.removeEventListener === 'function') outer.removeEventListener('abort', onOuter);
  }
}

export const AI_ERROR_TEXT = {
  auth: 'API Key 不对或没有权限',
  'no-key': '缺少 API Key',
  'no-model': '缺少模型名称',
  'no-base': '缺少接口地址',
  'not-found': '接口地址或模型名不对',
  'rate-limit': '调用太频繁，被限流',
  timeout: '请求超时',
  network: '网络不通',
  empty: '模型没有返回内容',
  aborted: '已取消',
};

// 向平台要一份当前可用的模型列表。各家的模型名改得比文档快，配完后拉一次最准。
// 只取纯文本对话模型，向量/图像/语音那些放进下拉只会碍事。
const NOT_CHAT = /embed|rerank|whisper|tts|asr|image|video|vision-only|moderation|dall|audio|realtime|transcribe/i;

export async function listModels(o = {}) {
  const format = String(o.format || 'openai');
  const base = trimSlash(o.baseUrl);
  const key = String(o.key || '').trim();
  if (!base) return { ok: false, reason: 'no-base', models: [] };
  let url = '';
  const headers = {};
  if (format === 'anthropic') {
    if (!key) return { ok: false, reason: 'no-key', models: [] };
    url = (/\/v1$/i.test(base) ? base : base + '/v1') + '/models?limit=200';
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (format === 'gemini') {
    url = (/\/v1beta$/i.test(base) ? base : base + '/v1beta') + '/models?pageSize=200';
    if (key) headers['x-goog-api-key'] = key;
  } else {
    url = (/\/v1$/i.test(base) ? base : base + '/v1') + '/models';
    if (key) headers.authorization = 'Bearer ' + key;
  }
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    const raw = await r.text().catch(() => '');
    let j = null;
    try { j = raw ? JSON.parse(raw) : null; } catch (e) { j = null; }
    if (!r.ok) return { ok: false, reason: 'http-' + r.status, models: [] };
    let ids = [];
    if (Array.isArray(j && j.data)) ids = j.data.map((x) => (x && (x.id || x.name)) || '');
    else if (Array.isArray(j && j.models)) ids = j.models.map((x) => (x && (x.name || x.id)) || '');
    else if (Array.isArray(j)) ids = j.map((x) => (typeof x === 'string' ? x : (x && (x.id || x.name)) || ''));
    ids = ids
      .map((s) => String(s || '').replace(/^models\//, '').trim())
      .filter((s) => s && !NOT_CHAT.test(s));
    // 去重并按名字排序，前端直接铺开
    ids = Array.from(new Set(ids)).sort();
    return { ok: ids.length > 0, models: ids };
  } catch (e) {
    return { ok: false, reason: 'network', models: [] };
  } finally {
    clearTimeout(tm);
  }
}
