// 基础时间/随机工具。拟人节奏由注入脚本在页面内完成，Node 侧只在页面跳转等真实等待处使用 sleep。
export const rand = (a, b) => a + Math.random() * (b - a);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
