// 学习记录（/user/study_record）读取与补学计划。
//
// 平台"课程 100%"以视频学习记录为准：每个视频节点有
//   视频时长 videoDuration("00:10:28") / 已计学时 duration(秒) / 进度 progress("1.00") / 状态(已学|未学完|未学)
// 页面里的表格是 AJAX 渲染的，但数据接口是现成的 JSON：
//   GET /user/study_record.json?courseId=<id>&page=<n>[&state=0|1|2][&name=<章节名子串>]
//   → { list: [{ id(节点), chapterId, courseId, videoDuration, duration, progress, state, url, lock, ... }],
//       pageInfo: { page, pageCount, recordsCount, pageSize }, status, msg }
// 相比解析 DOM，接口更稳（分页/筛选都能直接用），本模块只用它，不依赖表格结构。

const REC_API = '/user/study_record.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

// "00:10:28" / "10:28" / 628 → 秒
export function parseHms(v) {
  if (typeof v === 'number') return Math.max(0, Math.round(v));
  const t = String(v == null ? '' : v).trim();
  if (!t) return 0;
  if (/^\d+(\.\d+)?$/.test(t)) return Math.max(0, Math.round(Number(t)));
  const parts = t.split(':').map((n) => Number(n));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return 0;
  return Math.max(0, Math.round(parts.reduce((a, n) => a * 60 + n, 0)));
}

export function plainState(html) {
  return String(html || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

// 统一字段：秒数一律用数字，状态用 done / partial / unlearned
export function normalizeItem(raw) {
  if (!raw || raw.id == null) return null;
  const nodeId = String(raw.id);
  const videoSeconds = parseHms(raw.videoDuration);
  const studied = parseHms(raw.duration);
  let progress = Number(raw.progress);
  if (!Number.isFinite(progress)) progress = videoSeconds ? studied / videoSeconds : 0;
  progress = Math.max(0, Math.min(1, progress));
  const stateText = plainState(raw.state);
  const done = stateText === '已学' || progress >= 0.999;
  return {
    nodeId,
    chapterId: String(raw.chapterId == null ? '' : raw.chapterId),
    courseId: String(raw.courseId == null ? '' : raw.courseId),
    name: String(raw.name == null ? '' : raw.name).replace(/\s+/g, ' ').trim(),
    url: String(raw.url || `/user/node?courseId=${raw.courseId}&chapterId=${raw.chapterId}&nodeId=${nodeId}`),
    videoSeconds,
    studiedSeconds: studied,
    viewedSeconds: parseHms(raw.viewedDuration),
    progress: done ? 1 : progress,
    stateText: done ? '已学' : (stateText || (studied > 0 ? '未学完' : '未学')),
    state: done ? 'done' : (studied > 0 || progress > 0 ? 'partial' : 'unlearned'),
    done,
    locked: String(raw.lock) === '1',
    viewCount: Number(raw.viewCount) || 0,
    sort: Number(raw.sort) || 0,
    remaining: Math.max(0, videoSeconds - studied),
    raw,
  };
}

function recordQuery(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  return REC_API + '?' + qs.toString();
}

// 把接口响应统一成 { list, pageInfo }；会话失效时抛出带"登录"字样的错误，方便上层判定
function parseRecordBody(status, text) {
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (!json) {
    const looksHtml = /<\s*(!doctype|html|head|body)/i.test(String(text || ''));
    if (looksHtml) throw new Error('学习记录接口返回的不是 JSON（登录可能已失效）');
    throw new Error('学习记录接口不可用' + (status ? '（HTTP ' + status + '）' : ''));
  }
  if (json.status === false) throw new Error('学习记录接口返回失败：' + (json.msg || ''));
  return {
    list: Array.isArray(json.list) ? json.list.map(normalizeItem).filter(Boolean) : [],
    pageInfo: json.pageInfo || {},
  };
}

// 浏览器内调用（登录/会话刚在浏览器里刷新过时的用）
async function callApi(page, params) {
  const url = recordQuery(params);
  const data = await page.evaluate(async (u) => {
    const r = await fetch(u, {
      credentials: 'include',
      headers: { 'x-requested-with': 'XMLHttpRequest' },
      cache: 'no-store',
    });
    const text = await r.text();
    try {
      const j = JSON.parse(text);
      return { ok: r.ok, status: r.status, json: j };
    } catch (e) {
      return { ok: false, status: r.status, text: text.slice(0, 200) };
    }
  }, url).catch(() => null);
  if (!data) throw new Error('学习记录接口不可用');
  if (!data.json) {
    const looksHtml = !!(typeof data.text === 'string' && /<\s*(!doctype|html|head|body)/i.test(data.text));
    if (looksHtml) throw new Error('学习记录接口返回的不是 JSON（登录可能已失效）');
    throw new Error('学习记录接口不可用' + (data.status ? '（HTTP ' + data.status + '）' : ''));
  }
  if (data.json.status === false) throw new Error('学习记录接口返回失败：' + (data.json.msg || ''));
  return {
    list: Array.isArray(data.json.list) ? data.json.list.map(normalizeItem).filter(Boolean) : [],
    pageInfo: data.json.pageInfo || {},
  };
}

// 纯 HTTP 调用：直接用 cookie 请求接口，不需要浏览器
export async function fetchRecordPageHttp(client, courseId, opts = {}) {
  const url = recordQuery({ courseId, page: opts.page, state: opts.state, name: opts.name });
  const r = await client.get(url, {
    xhr: true,
    referer: client.origin + '/user/course?courseId=' + courseId,
  });
  if (!r.ok) {
    if (!r.status) throw new Error('学习记录接口不可用（网络错误）');
    throw new Error('学习记录接口不可用（HTTP ' + r.status + '）');
  }
  return parseRecordBody(r.status, r.text);
}

export async function fetchCourseRecordHttp(client, courseId, opts = {}) {
  const first = await fetchRecordPageHttp(client, courseId, { page: 1 });
  const out = new Map();
  const add = (items) => { for (const it of items) out.set(it.nodeId, it); };
  add(first.list);
  const pages = Math.min(50, Math.max(1, Number(first.pageInfo && first.pageInfo.pageCount) || 1));
  for (let p = 2; p <= pages; p++) {
    await sleep(rand(80, 200));
    const r = await fetchRecordPageHttp(client, courseId, { page: p });
    add(r.list);
  }
  const list = Array.from(out.values());
  return { list, total: list.length, pageInfo: first.pageInfo };
}

// 单页：默认 20 条/页，平台不认 pageSize
export function fetchRecordPage(page, courseId, opts = {}) {
  return callApi(page, {
    courseId,
    page: opts.page,
    state: opts.state,
    name: opts.name,
  });
}

// 全量：跟着 pageInfo.pageCount 翻完；顺带按 nodeId 去重
// 结果按课程缓存几秒：一节课的检查点会连着问好几次，每次翻 20 页太亏
const courseCache = new Map();   // courseId -> { at, data }
const COURSE_CACHE_MS = 5000;

export async function fetchCourseRecord(page, courseId, opts = {}) {
  const key = String(courseId);
  const hit = courseCache.get(key);
  if (!opts.fresh && hit && Date.now() - hit.at < COURSE_CACHE_MS) return hit.data;
  const first = await fetchRecordPage(page, courseId, { page: 1 });
  const out = new Map();
  const add = (items) => { for (const it of items) out.set(it.nodeId, it); };
  add(first.list);
  const pages = Math.min(50, Math.max(1, Number(first.pageInfo && first.pageInfo.pageCount) || 1));
  for (let p = 2; p <= pages; p++) {
    await sleep(rand(120, 320));
    const r = await fetchRecordPage(page, courseId, { page: p });
    add(r.list);
  }
  const list = Array.from(out.values());
  const data = { list, total: list.length, pageInfo: first.pageInfo };
  if (courseCache.size > 60) courseCache.clear();
  courseCache.set(key, { at: Date.now(), data });
  return data;
}

// 单个节点最新状态：用章节名做服务端筛选，通常只回 1–2 行，比翻全量便宜
export async function fetchNodeRecord(page, courseId, nodeId, name, opts = {}) {
  if (name) {
    const r = await fetchRecordPage(page, courseId, { name });
    const hit = r.list.find((x) => x.nodeId === String(nodeId));
    if (hit) return hit;
  }
  // 名字被改过或筛选不到：退回全量
  const all = await fetchCourseRecord(page, courseId, opts);
  return all.list.find((x) => x.nodeId === String(nodeId)) || null;
}

export function summarize(items) {
  let done = 0, partial = 0, unlearned = 0, remaining = 0, totalSeconds = 0;
  for (const it of items) {
    if (it.done) done += 1;
    else if (it.state === 'partial') { partial += 1; remaining += it.remaining; }
    else { unlearned += 1; remaining += it.videoSeconds; }
    totalSeconds += it.videoSeconds;
  }
  return { total: items.length, done, partial, unlearned, remaining, totalSeconds };
}

// 按目录顺序排（nodeLinks 的 nodeId 数组）；目录里没有的排到最后，按 chapterId + sort
export function orderByCatalog(items, orderIds) {
  const pos = new Map();
  (orderIds || []).forEach((id, i) => { if (!pos.has(String(id))) pos.set(String(id), i); });
  return items.slice().sort((a, b) => {
    const ia = pos.has(a.nodeId) ? pos.get(a.nodeId) : Infinity;
    const ib = pos.has(b.nodeId) ? pos.get(b.nodeId) : Infinity;
    if (ia !== ib) return ia - ib;
    if (a.chapterId !== b.chapterId) return Number(a.chapterId) - Number(b.chapterId);
    return a.sort - b.sort;
  });
}

// 从哪一秒继续：已计学时往前留 2 秒，最多留到结尾前 8 秒（保证还能触发一次完整上报）
export function resumePosition(item) {
  const total = item.videoSeconds || 0;
  if (!total) return 0;
  const studied = Math.max(0, item.studiedSeconds || 0);
  if (studied <= 2) return 0;
  return Math.max(0, Math.min(studied - 2, total - 8));
}
