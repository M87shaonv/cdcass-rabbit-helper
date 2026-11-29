// 窗口预览：把 Playwright 页面截图节流写成 logs/preview-<key>.jpg，桌面端轮询展示。
// 不抓屏（最小化也能用），走 CDP Page.captureScreenshot。
import fs from 'node:fs';
import path from 'node:path';
import { logsDir, previewKey } from '../sites.mjs';

export function makePreview(page, siteKey) {
  const file = path.join(logsDir(), 'preview-' + previewKey(siteKey) + '.jpg');
  const tmp = file + '.tmp';
  let busy = false;
  let last = 0;

  return async function capture(minGap = 2500) {
    if (busy) return;
    const now = Date.now();
    if (now - last < minGap) return;
    last = now;
    busy = true;
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality: 65, animations: 'disabled', caret: 'hide' });
      fs.mkdirSync(logsDir(), { recursive: true });
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
    } catch (e) {
      // 导航中或页面关闭时截图会失败，忽略
    } finally {
      busy = false;
    }
  };
}