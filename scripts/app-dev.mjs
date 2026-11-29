// 开发启动器：某些终端/IDE 会注入 ELECTRON_RUN_AS_NODE=1（Qoder、VS Code 终端等），
// 会让 electron.exe 以纯 Node 运行。这里去掉该变量再启动真正的 Electron。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronPath, ['.', ...process.argv.slice(2)], { stdio: 'inherit', env });
child.on('exit', (code) => process.exit(code == null ? 0 : code));
child.on('error', (e) => {
  console.error('启动 Electron 失败：' + e.message);
  process.exit(1);
});