# 流程记录：登录后的课程与播放（2026-11-27，duxingkej）

基线：`https://cdcas.duxingkej.com`。个人数据（姓名/学号/uid）不写入仓库。

## 1. 登录成功后的落地

- 登录 `POST /user/login`（xhr，body 含 `username` / `password` / `code` / `remember`）→ 200，跳转 `/user`（会员中心）
- Cookie 只有一个 `token`（HttpOnly，浏览器脚本读不到值）
- 站点自己会把 `userName`、`passWord`、`remember`、`schoolId`、`online_time` 写进 localStorage（明文密码，站点行为，不是我们的）

## 2. 首次登录 / 默认密码提示框

未改过密码时，`/user` 页面会弹 layui dialog：

```html
<div class="layui-layer layui-layer-dialog">
  <div class="layui-layer-title">信息</div>
  <div class="layui-layer-content">注意: 您可能是第一次登录系统...</div>
  <a class="layui-layer-ico layui-layer-close layui-layer-close1"></a>
  <div class="layui-layer-btn"><a class="layui-layer-btn0">确定</a></div>
</div>
```

**注意：「确定」不是关闭，是指向 `/user/member/pwd` 的跳转。** 自动化里要么点右上角 `.layui-layer-close`，要么直接忽略（不影响后续导航）。改过密码的账号不会出现这个框，两种都要兼容：出现就关，不出现在继续。

## 3. 我的课程

- 入口 `/user/index?kind=run`（个人中心里的「我的课程」）
- 卡片结构（`.box`）：

```html
<div class="box">
  <div class="img"><a href="/user/course?courseId=1011344"><img ...></a></div>
  <div class="con">
    <div class="name"><a href="/user/course?courseId=1011344">课程名</a></div>
    <div class="progress"><div class="tit">学习进度：</div><div class="line"><span style="width: 100%;"></span></div><div class="txt">100%</div></div>
    <div class="time">开课时间：...</div>
    <div class="note">
      <div class="number">课程学分：<span class="red">0.50</span></div>
      <div class="kind">课程类型：<span>必修课</span></div>
      <div class="status"><a href="/user/study_record?courseId=1011344">学习记录</a></div>
    </div>
  </div>
</div>
```

- 解析要点：`a[href*="/user/course?courseId="]` → courseId；进度取卡片内 `.progress .txt` 的数字；`100%` 视为完成
- 分页：底部「一页展示 5 条、共 N 条」+「上一页/下一页」（`javascript:;`，AJAX 翻页）

## 4. 课程详情页

- `/user/course?courseId=<id>`
- 「继续学习」按钮：`a.btn1[href="/user/node?nodeId=<nodeId>"]` —— 平台直接给出续播节点，跨课程调度不用自己算
- 「学习成绩」：`a.btn2[href="/user/study_record?courseId=<id>"]`
- 页签：课程介绍 / 课程目录 / 教师团队 / 课程公告 / 课程资料 / 讨论板块（目录页签是 AJAX）

## 5. 节点（播放）页

- `/user/node?nodeId=<nodeId>`
- 左侧目录：`.detmain-navlist a[href*="/user/node"]`，当前节 `a.on`；分组标题是 `javascript:void(0)`
- 关键 hidden input：

| id | 示例 | 说明 |
|---|---|---|
| `#video-file` | `https://s3.tuozhikj.com/upfiles/...` | 视频地址（实际 `<video>.src` 是完整 mp4） |
| `#video-nodeId` | `1421064` | 当前节点 |
| `#video-duration` | `628` | 秒 |
| `#study-state` | `2` | 学习状态 |
| `#video-mode` | `1` | 模式 |
| `#user-id` / `#school-id` | — | 账号信息 |
| `#appId` / `#nonce` / `#timestamp` / `#sign` | — | **签名参数，进度上报用** |

- 播放器：ckplayer + 原生 `<video>`，mp4 直链在 `s3.tuozhikj.com`
- 相关脚本：`static/user/js/video.js`（播放与上报逻辑）、`static/user/js/online.js`（在线心跳）、`static/captcha/captcha.min.js`（验证码）

## 6. 进度上报（核心）

实测抓到的请求（首次进入约 7 秒后报一次，之后每 ~30 秒一次，`studyTime` 为累计秒数）：

```
POST /user/node/study
Content-Type: application/x-www-form-urlencoded

nodeId=1421064&studyId=0&studyTime=1
→ {"state":0,"studyId":67065354,"status":true,"msg":"提交学时成功!"}

nodeId=1421064&studyId=67065354&studyTime=38
→ {"state":0,"studyId":67065354,"status":true,"msg":"提交学时成功!"}
```

时间点实测：t+7s 报 `studyTime=1`（创建会话，`studyId=0`），t+14s 报 `8`，t+37s 报 `38`，之后约每 30 秒一次。

另有在线心跳：

```
POST /user/online → {"status":true,"msg":"ok"}     （约 30 秒一次）
```

- `studyTime` 是平台自己的计数器（页面每秒 +1），与 `playbackRate` 无关
- 请求带 `#sign` 相关签名（`appId/nonce/timestamp/sign`），**桌面端不要自己重放接口**，让页面的 `video.js` 跑就行
- 多窗口检测：localStorage `node_play_<uid>` 存当前 nodeId，`node_<uid>_<nodeId>` 存播放位置（如 `19.328647`）

## 7. 学习记录（课程进度以它为准）

「学习记录」按钮（`/user/study_record?courseId=<id>`）里的「视频记录」是平台对每节课的学时台账。
表格由 yee-datatable AJAX 渲染，但数据接口更直接：

```
GET /user/study_record.json?courseId=1011342&page=1
GET /user/study_record.json?courseId=1011342&page=2
GET /user/study_record.json?courseId=1011342&state=0|1|2      # 0 未学 / 1 未学完 / 2 已学
GET /user/study_record.json?courseId=1011342&name=<章节名子串>  # 服务端按名称筛选，通常 1–2 条
```

返回（实测）：

```json
{"list":[{"id":"1421064","name":"2.1总体国家安全观的形成背景","chapterId":"1091970",
  "courseId":"1011342","videoDuration":"00:10:28","duration":"824","progress":"1.00",
  "state":"<span style=\"color:#2bbc66\">已学</span>","viewCount":"6",
  "viewedDuration":"00:13:44","beginTime":"11-27 20:24:46","finalTime":"11-27 22:36:24",
  "url":"/user/node?courseId=1011342&chapterId=1091970&nodeId=1421064","lock":"0"}],
 "pageInfo":{"page":1,"pageCount":4,"recordsCount":61,"pageSize":20},"status":true,"msg":"获取数据成功"}
```

字段口径：

| 字段 | 含义 |
|---|---|
| `videoDuration` | 视频真实时长（mm:ss） |
| `duration` | **已计学时**（秒）：平台按播放器每秒 +1 的 `studyTime` 累计，可超过视频时长 |
| `progress` | `duration / videoDuration`，封顶 1.00；`未学完` 就是 0 < progress < 1 |
| `state` | 已学 / 未学完 / 未学（带 HTML 颜色 span，取文本即可） |
| `viewedDuration` | 墙钟观看时长（含重复观看），**不等于**已计学时，不要拿它算剩余 |

- 分页固定 20 条/页，`pageSize` 参数无效；必须跟 `pageInfo.pageCount` 翻页
- 课程卡片上的「学习进度 16%」和记录不是同一口径（还有作业/考试/讨论），**判断是否学完只看视频记录是否全部 `已学`**

## 8. 补学算法（engine/lib/study.mjs + engine/run-course.mjs）

1. 进课程前先拉全量学习记录；全部 `progress >= 1` → 这门课视为 100%，直接下一门
2. 待补列表按节点页左侧目录（`.detmain-navlist` 的 nodeId 顺序）排序，而不是接口返回顺序
3. 未学（`duration=0`）→ 直接 `goto` 该节点，从头播
   未学完 → 剩余 = `videoDuration - duration`，从 `duration` 处（往前留 2 秒）续播
4. 页面内脚本 `autoNext=false`：播完不自动跳，避免在结尾 1.5 秒切走丢掉最后一段学时
5. 播到 `ended` 后随机等 1–3 秒（给 `ended` 时的上报和 `sendBeacon` 留时间），再用
   `name=` 精确查这个节点：`已学` → 下一个；否则按新的剩余量再补，最多 3 次
6. 每次播放前再查一次记录，已达标就跳过，避免重复整段观看
7. 课程结束再拉一次全量，`已学数/总数` 才算最终结果，写进状态文件给界面展示

## 9. 桌面端对应策略

1. 登录：cookie `token` 持久化（storage-state 快照 + Chrome profile）；有快照就直接进连播引擎，
   引擎里校验登录态，失效才走完整登录（不再每次启动都先开一个 Chrome 预检）
2. 选课：`/user/index?kind=run` 解析卡片拿 courseId / 标题；是否完成看学习记录
3. 进课：`/user/course?courseId=` → `a.btn1` 的 nodeId（只用于建立目录顺序）
4. 播放：注入页面播放脚本负责播放/续播/保活/验证码定位，Node 侧按学习记录逐个节点驱动
5. 全部节点 `已学` → 该课程 100% → 下一门
