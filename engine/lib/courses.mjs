// 课程列表 / 目录顺序读取（run-course 与 records 共用）
//
// 课程首页是服务端渲染的卡片列表：<a href="/user/course?courseId=123">课程名</a>，
// 卡片文案里有「学习进度：xx%」。这里只做 DOM 读取，不依赖接口——
// 平台没有"课程列表 JSON"接口，卡片是唯一来源。

// 课程列表：[{ courseId, title, progress }]
export async function readCourses(p) {
  return p.evaluate(() => {
    const out = [];
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href*="/user/course?courseId="]')) {
      const id = (a.getAttribute('href').match(/courseId=(\d+)/) || [])[1];
      if (!id || seen.has(id) || !a.textContent.trim()) continue;
      seen.add(id);
      let box = a.closest('li') || a.parentElement;
      for (let i = 0; i < 4 && box && !/学习进度/.test(box.innerText || ''); i++) box = box.parentElement;
      const txt = (box && box.innerText || '').replace(/\s+/g, ' ');
      out.push({
        courseId: id,
        title: a.textContent.trim().slice(0, 80),
        progress: parseFloat((txt.match(/学习进度：\s*([\d.]+)%/) || [])[1] || '0'),
      });
    }
    return out;
  });
}

// 目录顺序：节点页左侧列表的 nodeId 顺序，用来决定补学先后（和学习记录接口返回顺序无关）
export async function readCatalogOrder(p) {
  return p.evaluate(() => Array.from(document.querySelectorAll('.detmain-navlist a[href*="/user/node"]'))
    .map((a) => ((a.getAttribute('href') || '').match(/nodeId=(\d+)/) || [])[1])
    .filter(Boolean));
}
