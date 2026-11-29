# 流程记录：登录（2026-11-27，duxingkej）

以 `https://cdcas.duxingkej.com` 为基准记录。其余两个站点（chaoxiankeji / taiskeji）待验证是否一致。

## 页面

- 首页 `https://cdcas.duxingkej.com/`：公开课/课程卡片，导航有「学生登录」→ `/user/login`、「教师登录」→ `/manage/index`
- 登录页 `https://cdcas.duxingkej.com/user/login`
  - `document.title` = 海南读行科技有限公司（各租户标题不同，不能用作判定）
  - 表单：`form#loginForm[method=post][data-mode=2]`，action 为空（JS 提交）
  - 字段：
    | 选择器 | name | 说明 |
    |---|---|---|
    | `#username` | `username` | 学号 |
    | `#password` | `password` | 密码 |
    | `#code` | `code` | 验证码 |
    | `#remember` | — | 保持登录状态（checkbox） |
    | `#redirect` | `redirect` | hidden |
    | `input.btn[type=submit]` | — | 登录按钮 |
  - 验证码图：`img#codeImg`，`src=/service/code?r={time()}`（和课程内验证码同一套 `/service/code`，本地 ddddocr 可直接用）
  - **注意**：验证码行不在原始 HTML 里，由 `/static/login/js/user.js` 在 DOM 就绪后动态插入 `#code_row`。自动化必须先 `waitForSelector('#code')` 再判断是否需要验证码；个别租户没有验证码则直接提交。
  - 实测 `cdcas.duxingkej.com` 与 `cdcass.taiskeji.com` 登录页结构一致（字段、验证码、提交与错误提示），同一套自动登录可直接复用。
  - 脚本：`/yeeui/third/jquery-3.3.1.min.js`、`/yeeui/yee.js`、`/static/login/js/user.js`、`/yeeui/layer/layer.js`

## 实测（2026-11-27 已跑通一次）

- 登录触发：`POST /user/login`（xhr，响应 200）→ 跳转 `/user`（会员中心）
- 登录成功后 cookie 只有 `token`（会话级 `expires=-1`、**非** HttpOnly）
- 站点自己往 localStorage 写：`userName`、`passWord`（明文）、`remember`、`schoolId`、`online_time`
- 未改默认密码时，`/user` 会弹「修改密码」提示框；确定按钮会跳到 `/user/member/pwd`，自动化里应点 `.layui-layer-close` 或不处理
- 已改过密码的账号不弹框，两种都要兼容

## 桌面端登录策略

1. **有头真 Chrome**（不用无头：headless 特征明显，平台可能在登录/验证码环节判定）。窗口后续做成移到屏幕外/最小化。
2. 登录 `POST /user/login`，成功后 `token` 是会话级 cookie。浏览器进程一关，token 即失效——实测第二次启动直接访问 `/user/index?kind=run` 会跳回登录页。
3. 登录成功后保存 `storage-state.json`（cookie + localStorage），下次启动用 `addCookies` + `addInitScript` 恢复。已验证：重启后能直接进「我的课程」。
4. 站点自己把 `userName`/`passWord`/`remember=1` 写进 localStorage，但**没有**用它自动登录（访问首页不会恢复登录态），不能依赖。
5. 若 storage-state 也失效（服务端踢下线），回落到登录页 + 本地 OCR 识别 `#codeImg`，识别不了就等用户手打。
6. 「保持登录状态」只影响站点写入的 `remember`，对会话 cookie 没帮助；勾不勾都要保存快照。

## 自动登录实现（engine/login.mjs，2026-11-27）

- 凭据来源：桌面端用 safeStorage 加密保存在 `config.json`，由 Electron 主进程解密后用环境变量传给登录进程；命令行可用 `--config=config.json` 读明文。
- 流程：恢复快照 → 访问「我的课程」验证 → 已登录直接退出 0；未登录则依次：确保 OCR → 打开 `/user/login` → 键入账号密码（CDP 真键盘事件）→ 勾「保持登录状态」→ 截图 `#codeImg` 送 OCR → 提交。
- 验证码重试（2026-11-28）：提交后同时监听跳转与 layui 弹窗；「验证码错误」则关闭弹窗、保留账号密码，有需要时点 `#codeImg` 换一张（站点失败时通常已自动刷新），再 OCR，最多 4 次。仍失败则转手打：输入满 4 位自动提交；弹窗错误时自动清理并换图，可反复重输直到 5 分钟超时。识别到「账号或密码错误」立即停止，提示更新密码。
- OCR 不可用：表单已填好，直接在窗口里手打验证码，同样支持输错重输。
- 成功后等 4 秒、关闭默认密码提示框、再访问一次「我的课程」验证，然后保存 `storage-state.json`。
- 登录页验证码实测可识别（同一套 `/service/code`，ddddocr 返回 4 位字母数字）。
- 退出码：0 成功；2 未登录且无凭据；3 登录失败；4 收到停止请求（桌面端按站点写 `logs/stop-<站点>.flag`）。

## 会话复用（2026-11-29 调整，减少重复登录触发风控）

早先的路径是：每次启动先起一个 `login.mjs` 进程验证登录态，再用 `run-course.mjs` 起第二个 Chrome。
即使 cookie 完全有效，也是两次浏览器冷启动；快照只要超过 30 分钟就重走一遍。

现在的路径：

1. 主进程判断 `stateAge(runKey) < 7 天` 且没有强制重登 → **直接起连播引擎**，不再开 `login.mjs` 预检
2. 引擎开头访问 `/user/index?kind=run` 校验；有效就继续刷课，并把当前 `storageState()` 重新落盘（cookie 续期）
3. 运行中每 5 分钟落一次快照，退出前再落一次（`finally`）
4. 引擎判定未登录会以退出码 3 退出，主进程置 `forceLogin` 后走完整登录（这一次才会真的提交账号密码）
5. 登录页验证码：canvas 取图 OCR 失败时退回 CDP 元素截图再识别一次，减少无谓的「手打验证码」
6. Chrome profile 本身也保留 cookie（persistent context），快照只是把会话级 `token` 跨重启带过去

> 课程/播放/上报流程见 [flow-course.md](flow-course.md)。