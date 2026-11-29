// 生成打包图标：离屏渲染粉色垂耳兔萌宠到 build/icon.png（electron-builder 会转 .ico）
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const svg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <pattern id="gingham" width="8" height="8" patternUnits="userSpaceOnUse">
      <rect width="8" height="8" fill="#F3B3C8"/>
      <rect width="4" height="8" fill="#FFFDF9" opacity=".6"/>
      <rect width="8" height="4" fill="#FFFDF9" opacity=".6"/>
    </pattern>
  </defs>
  <rect x="10" y="10" width="492" height="492" rx="116" fill="#FBE7EE" stroke="#EAD3DA" stroke-width="4"/>
  <g transform="translate(-34,40) scale(2.9)">
    <ellipse cx="100" cy="141" rx="43" ry="5.5" fill="rgba(43,38,34,.10)"/>
    <g>
      <path d="M64 60 C52 72 45 94 47 114 C48 123 55 128 62 122 C67 104 68 82 67 64 Z" fill="#F7C2D3"/>
      <path d="M62 68 C53 82 48 102 50 114 C51 121 55 123 59 118 C62 104 63 86 63 70 Z" fill="#EC9DB8"/>
      <path d="M136 60 C148 72 155 94 153 114 C152 123 145 128 138 122 C133 104 132 82 133 64 Z" fill="#F7C2D3"/>
      <path d="M138 68 C147 82 152 102 150 114 C149 121 145 123 141 118 C138 104 137 86 137 70 Z" fill="#EC9DB8"/>
    </g>
    <path d="M96 42 C106 30 124 20 139 16 C142 24 141 34 137 42 Z" fill="#EE9BB8"/>
    <circle cx="145" cy="13.5" r="6.5" fill="#FFF6F2"/>
    <ellipse cx="100" cy="118" rx="33" ry="22" fill="#F9D6E0"/>
    <ellipse cx="100" cy="130" rx="17" ry="8" fill="#FCE4EA" opacity=".65"/>
    <path d="M73 115 C68 120 66 126 68 131" stroke="#FFF0F3" stroke-width="8" stroke-linecap="round" fill="none"/>
    <path d="M127 115 C132 120 134 126 132 131" stroke="#FFF0F3" stroke-width="8" stroke-linecap="round" fill="none"/>
    <ellipse cx="91" cy="139" rx="6" ry="3.6" fill="#FFF0F3"/>
    <ellipse cx="109" cy="139" rx="6" ry="3.6" fill="#FFF0F3"/>
    <circle cx="100" cy="126" r="2.6" fill="#D96A86"/>
    <circle cx="100" cy="131.5" r="2.6" fill="#E8B44A"/>
    <circle cx="100" cy="137" r="2.6" fill="#C96A8E"/>
    <path d="M100 38 C127 38 142 55 142 84 C142 103 137 115 130 119 L70 119 C63 115 58 103 58 84 C58 55 73 38 100 38 Z" fill="#FFEFF2"/>
    <ellipse cx="100" cy="82" rx="35" ry="29" fill="#FFE3D9"/>
    <ellipse cx="100" cy="82" rx="36" ry="30" fill="none" stroke="#FFFDF9" stroke-width="6" stroke-linecap="round" stroke-dasharray="0.1 7"/>
    <circle cx="96" cy="44" r="1.3" fill="#3A2E2A"/>
    <circle cx="104" cy="44" r="1.3" fill="#3A2E2A"/>
    <path d="M98.4 46.2 L101.6 46.2 L100 48.5 Z" fill="#E589A4"/>
    <path d="M66 107 Q100 116 134 107 L134 115 Q100 124 66 115 Z" fill="url(#gingham)"/>
    <g>
      <path d="M119 110 L132 114 L128 131 C126.5 135 121 135 120 131 Z" fill="url(#gingham)"/>
      <g stroke="#F09FB3" stroke-width="1.2" stroke-linecap="round">
        <path d="M121.5 133 L121.5 136"/>
        <path d="M125 134 L125 137"/>
        <path d="M128.5 133 L128.5 136"/>
      </g>
    </g>
    <ellipse cx="84" cy="86" rx="4.8" ry="5.2" fill="#3A2E2A"/>
    <ellipse cx="116" cy="86" rx="4.8" ry="5.2" fill="#3A2E2A"/>
    <ellipse cx="82.2" cy="83.8" rx="1.9" ry="2.1" fill="#FFFDF9"/>
    <ellipse cx="114.2" cy="83.8" rx="1.9" ry="2.1" fill="#FFFDF9"/>
    <circle cx="85.6" cy="88.2" r="0.9" fill="#FFFDF9" opacity=".85"/>
    <circle cx="117.6" cy="88.2" r="0.9" fill="#FFFDF9" opacity=".85"/>
    <ellipse cx="74" cy="95" rx="5.5" ry="3.6" fill="#F09FB3" opacity=".6"/>
    <ellipse cx="126" cy="95" rx="5.5" ry="3.6" fill="#F09FB3" opacity=".6"/>
    <path d="M97.8 91.2 Q100 90 102.2 91.2 Q101 93.6 100 94.4 Q99 93.6 97.8 91.2 Z" fill="#E589A4"/>
    <path d="M100 94.4 L100 96.6" stroke="#3A2E2A" stroke-width="1.6" stroke-linecap="round"/>
    <path d="M96.6 97.2 Q100 100.6 103.4 97.2" stroke="#3A2E2A" stroke-width="1.9" fill="none" stroke-linecap="round"/>
  </g>
</svg>`;

async function main() {
  const win = new BrowserWindow({
    width: 512,
    height: 512,
    show: false,
    frame: false,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${svg}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 500));
  let img = null;
  for (let i = 0; i < 5; i++) {
    img = await win.webContents.capturePage();
    if (!img.isEmpty()) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!img || img.isEmpty()) throw new Error('截图为空');
  img = img.crop({ x: 0, y: 0, width: 512, height: 512 });
  fs.mkdirSync(path.join(root, 'build'), { recursive: true });
  const out = path.join(root, 'build', 'icon.png');
  fs.writeFileSync(out, img.toPNG());
  console.log('[icon] ' + out + ' ' + JSON.stringify(img.getSize()));
  app.quit();
}

app.whenReady().then(main).catch((e) => {
  console.error('[icon] 失败：' + (e && e.message || e));
  app.exit(1);
});
