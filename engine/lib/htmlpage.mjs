// 服务端渲染 HTML 的轻量解析：课程卡片、课程目录、考试信息卡。
//
// 这些都来自首屏 HTML（不是 AJAX 填充的），所以纯 HTTP 拿到的文本里字段是全的。
// 解析只做"够用"的程度：宁可少解析一项，也不做脆弱的深层 DOM 假设。

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decode(s) {
  return String(s == null ? '' : s).replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, k) => {
    if (k[0] === '#') {
      const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return Number.isFinite(n) ? String.fromCharCode(n) : m;
    }
    const v = ENT[k.toLowerCase()];
    return v == null ? m : v;
  });
}

// 去标签 + 压空白
export function strip(html) {
  return decode(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// 课程卡片：<a href="/user/course?courseId=123">课程名</a>，进度在卡片里
export function parseCourses(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']*\/user\/course\?[^"']*\bcourseId=(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of String(html || '').matchAll(re)) {
    const id = m[2];
    const title = strip(m[3]).slice(0, 80);
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    // 进度可能写成「学习进度：100%」，也可能只体现在进度条宽度上。
    // 宽度只认「学习进度」后面的那条 line，别被封面图之类的 width:100% 带偏。
    const tail = html.slice(m.index, m.index + 3200);
    const pm = tail.match(/学习进度[：:]\s*([\d.]+)\s*%/)
      || tail.match(/学习进度[\s\S]{0,300}?class=["'][^"']*\bline\b[^"']*["'][\s\S]{0,120}?width:\s*([\d.]+)\s*%/)
      || tail.match(/>\s*([\d.]+)\s*%\s*</);
    out.push({ courseId: id, title, progress: parseFloat((pm && pm[1]) || '0') || 0 });
  }
  return out;
}

// 从某个 <div 起点截取与之配对的整个元素，避免把后面的播放器 DOM 也算进这一组
function divElementAt(html, from) {
  if (!/^<div\b/i.test(html.slice(from, from + 5))) return '';
  let depth = 0;
  const re = /<div\b|<\/div>/gi;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth -= 1;
      if (depth === 0) return html.slice(from, m.index + 6);
    } else {
      depth += 1;
    }
  }
  return html.slice(from);
}

// 课程目录：<div class="group">...<div class="name">考试</div>...<a href="/user/node?nodeId=1">..</a>
export function parseCatalog(html) {
  const src = String(html || '');
  const nav = src.indexOf('detmain-navlist');
  const body = nav >= 0 ? src.slice(nav) : src;
  const groups = [];
  const re = /<div\b[^>]*class=["'][^"']*\bgroup\b[^"']*["'][^>]*>/gi;
  for (const hit of body.matchAll(re)) {
    const c = divElementAt(body, hit.index);
    if (!c) continue;
    const name = strip((c.match(/class=["'][^"']*\bname\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '');
    const links = [];
    const seen = new Set();
    const linkRe = /<a\b[^>]*href=["'][^"']*\/user\/node\?[^"']*\bnodeId=(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;
    for (const m of c.matchAll(linkRe)) {
      const text = strip(m[2]);
      if (!text || seen.has(m[1])) continue;
      seen.add(m[1]);
      links.push({ nodeId: m[1], text: text.slice(0, 60) });
    }
    groups.push({ name: name.slice(0, 30), links });
  }
  return groups;
}

// 目录里属于考试的节点：分组名命中，或节点名本身命中
export function pickExamNodes(groups) {
  const out = [];
  const seen = new Set();
  for (const g of groups || []) {
    const byGroup = /考试|测验|考核|测评|测试/.test(g.name);
    for (const l of g.links || []) {
      if (!byGroup && !/考试|测验|考核|测评|测试/.test(l.text)) continue;
      if (seen.has(l.nodeId)) continue;
      seen.add(l.nodeId);
      out.push({ nodeId: l.nodeId, text: l.text, group: g.name });
    }
  }
  return out;
}

const pad = (n) => String(n).padStart(2, '0');

export function toIso(text, fallbackDate) {
  const t = String(text || '');
  const m = t.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?[ T]*(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]) + 'T' + pad(m[4]) + ':' + m[5] + ':' + (m[6] || '00');
  const d = t.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/);
  if (d) return d[1] + '-' + pad(d[2]) + '-' + pad(d[3]) + 'T' + (fallbackDate || '00:00:00');
  return '';
}

function cut(v) {
  return String(v || '')
    .split(/\s*(?:未开始|进行中|考试中|已结束|已完成|已交卷|继续考试|总分|开始时间|结束时间)\s*[:：]?/)[0]
    .trim();
}

// 考试信息卡：节点页首屏就有标题、起止时间、总分、状态与 examId
export function parseExamCard(html) {
  const src = String(html || '');
  if (!/考试标题|试卷名称/.test(src)) return null;

  const titleRaw = (src.match(/class=["'][^"']*detmain-title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1]
    || (src.match(/(?:考试标题|试卷名称)\s*[:：]\s*([^<\n]+)/) || [])[1]
    || '';
  const title = cut(strip(titleRaw).replace(/^(考试标题|试卷名称)\s*[:：]\s*/, ''));

  const startText = strip((src.match(/(?:开始时间|开放时间)\s*[:：]\s*([0-9]{4}[^<]{0,30})/) || [])[1] || '');
  const endText = strip((src.match(/(?:结束时间|截止时间)\s*[:：]\s*([0-9]{4}[^<]{0,30})/) || [])[1] || '');
  const score = ((src.match(/总分\s*[:：]\s*([\d.]+)/) || [])[1] || '').trim();
  // 状态按钮所在的那一块：有的平台按钮是 <a>，有的是纯文字，统一取容器文本再判断
  const starIdx = src.search(/class=["'][^"']*detmain-stard/i);
  const starBox = starIdx >= 0 ? strip(src.slice(starIdx, starIdx + 900)) : '';
  const linkText = strip((src.match(/class=["'][^"']*detmain-stard[^"']*["'][\s\S]{0,700}?<a\b[^>]*>([\s\S]*?)<\/a>/i) || [])[1] || '');
  const statusText = (linkText || starBox.slice(0, 20)).trim();
  const href = ((src.match(/href=["'](\/user\/exam\?[^"']+)["']/i) || [])[1] || '').replace(/&amp;/g, '&');

  const startAt = toIso(startText);
  const endAt = toIso(endText, '23:59:59');
  // 成绩：交完卷、平台批完之后卡片上会多一行「成绩：85」之类的文本
  const gradeBox = strip(starBox);
  const grade = ((src.match(/(?:成绩|得分)\s*[:：]\s*([\d.]+)/) || [])[1] || '').trim()
    || ((gradeBox.match(/(?:成绩|得分)\s*[:：]?\s*([\d.]+)/) || [])[1] || '').trim();
  const btn = (statusText + ' ' + starBox.slice(0, 260)).replace(/\s+/g, '');
  const now = Date.now();
  let status = 'unknown';
  // 交过卷的按钮文案各平台不一样：已完成 / 已交卷 / 待批阅 / 考试回顾 / 查看成绩
  if (/已完成|已交卷|已阅卷|已考试|已参加|待批阅|考试回顾|查看成绩|查看解析|查看试卷|再次考试|重新考试|已提交/.test(btn)) status = 'done';
  else if (/继续考试|继续作答|考试中|进行中/.test(btn)) status = 'ongoing';
  else if (/未开始|未开放|尚未开始/.test(btn)) status = 'pending';
  else if (/已结束|已截止|已关闭/.test(btn)) status = 'closed';
  else if (startAt && now < Date.parse(startAt)) status = 'pending';
  else if (endAt && now > Date.parse(endAt)) status = 'closed';
  else if (startAt && endAt) status = 'open';

  // 三个字段全空说明命中的是空壳模板（视频节点页也有这个容器），不算考试
  if (!title && !startAt && !/\/user\/exam\?/.test(src)) return null;

  return { title, startAt, endAt, startText, endText, score, grade, status, statusText, href };
}
