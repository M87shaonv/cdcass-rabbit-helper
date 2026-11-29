// 打包后裁剪：去掉 Electron 里这个应用用不到的 Chromium 组件与多余语言包。
const fs = require('node:fs');
const path = require('node:path');

const DROP_FILES = [
  'dxcompiler.dll',
  'electron_wer.dll',
];

const KEEP_LOCALES = new Set(['en-US.pak', 'zh-CN.pak']);

function removeFile(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return 0;
    fs.rmSync(file, { force: true });
    return st.size;
  } catch (e) {
    return 0;
  }
}

module.exports = async function afterPack(context) {
  const dir = context.appOutDir;
  let freed = 0;
  for (const name of DROP_FILES) freed += removeFile(path.join(dir, name));

  const locales = path.join(dir, 'locales');
  try {
    for (const name of fs.readdirSync(locales)) {
      if (!name.endsWith('.pak') || KEEP_LOCALES.has(name)) continue;
      freed += removeFile(path.join(locales, name));
    }
  } catch (e) {}

  console.log('[after-pack] trimmed ' + (freed / 1048576).toFixed(1) + ' MB');
};