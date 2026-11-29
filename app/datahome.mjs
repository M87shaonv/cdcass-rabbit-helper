// 数据目录决策：必须在 app.setPath('userData') 之前、模块加载阶段跑完。
// 便携版：<exe 目录>/小兔助手数据；旧目录「课程助手数据」原地改名——Electron 的 Local State 跟着走，
// 里面是 safeStorage 的主密钥，丢了它账号密码就解不开（旧版只复制 config.json/.profiles 导致升级后必须重录密码）。
// exe 目录不可写（如 Program Files）时回退 %APPDATA%/小兔助手。
import fs from 'node:fs';
import path from 'node:path';

export const APP_NAME = '小兔助手';
export const DATA_DIR_NAME = '小兔助手数据';
export const LEGACY_DATA_DIRS = ['课程助手数据'];
// 历史版本的默认 userData（productName / package name 不同），里面可能有账号与密钥
export const LEGACY_APPDATA_NAMES = ['课程助手', 'cdcas-course-helper-desktop', 'cdcas-desktop'];
// 升级/迁移时必须一起带走的文件：config.json 存账号（密文），Local State 存解密主密钥，.profiles 存登录会话
export const CARRY_FILES = ['config.json', '.profiles', 'Local State'];

export function writableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return true;
  } catch (e) { return false; }
}

export function legacyAppDataDirs(appData) {
  return LEGACY_APPDATA_NAMES.map((n) => path.join(appData, n));
}

// 从旧目录补齐缺失文件（绝不覆盖已有的）：返回实际复制的说明
export function carryInto(target, sources, log = () => {}) {
  const carried = [];
  for (const src of sources) {
    if (!src || path.resolve(src) === path.resolve(target)) continue;
    if (!fs.existsSync(path.join(src, 'config.json'))) continue;
    for (const name of CARRY_FILES) {
      const from = path.join(src, name);
      const to = path.join(target, name);
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      try {
        fs.cpSync(from, to, { recursive: true, force: true });
        carried.push(name);
        log('已从 ' + src + ' 带入 ' + name);
      } catch (e) {
        log('带入 ' + name + ' 失败：' + (e && e.message || e));
      }
    }
  }
  return carried;
}

export function resolveDataHome(opts) {
  const exeDir = opts.exeDir || '';
  const appData = opts.appData || '';
  const log = opts.log || (() => {});
  if (opts.envHome) {
    const dir = path.resolve(opts.envHome);
    if (writableDir(dir)) return { dir, portable: false, carried: [] };
    log('CDCAS_DATA_HOME 不可写 ' + dir);
  }
  const target = path.join(exeDir, DATA_DIR_NAME);
  if (!fs.existsSync(target)) {
    for (const old of LEGACY_DATA_DIRS) {
      const from = path.join(exeDir, old);
      if (!fs.existsSync(from)) continue;
      try { fs.renameSync(from, target); log('数据目录改名 ' + from + ' -> ' + target); break; }
      catch (e) { log('数据目录改名失败 ' + (e && e.message || e)); }
    }
  }
  let dir = target;
  let portable = true;
  if (!writableDir(dir)) {
    dir = path.join(appData, APP_NAME);
    portable = false;
    if (!writableDir(dir)) {
      log('数据目录不可用 ' + dir);
      return { dir: '', portable: false, carried: [] };
    }
  }
  const sources = legacyAppDataDirs(appData);
  for (const old of LEGACY_DATA_DIRS) {
    const from = path.join(exeDir, old);
    if (fs.existsSync(from)) sources.unshift(from);
  }
  const carried = carryInto(dir, sources, log);
  return { dir, portable, carried };
}
