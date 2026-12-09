# 学习通播放助手 (cx-playback-assistant)

一个跑在**学习通网页版**上的播放辅助脚本：跳过「是否还在观看」打断、播完自动下一节、换节后自动开播、无视频章节自动跳过、断点续播、静音、切后台不暂停。

它**按正常倍速播放**，不注入进度、不改上报数据、不绕过倍速限制、不自动答题。视频必须真实播完，进度才是真的。

> 仅用于减少重复点击。使用前请确认符合你所在学校和学习通平台的使用条款；因使用本脚本产生的后果由使用者自行承担。

当前版本 **1.4.1**。面板状态栏和页面里的 `window.__cxpaLoaded` 都能看到版本号；升级后新版本会自动拆掉旧实例再注入。

## 基于什么 / 实现了什么

**基于**：学习通网页版的 DOM / 播放器结构、Chrome DevTools Protocol（CDP）和 Tampermonkey 用户脚本机制；没有使用第三方 JavaScript 库。

**实现**：

- 油猴脚本：面板、配置、弹窗识别、自动下一节、断点续播、后台保活；
- `launcher/injector.mjs`：启动独立 Edge profile，通过 CDP 注入所有 frame；
- 跨 iframe 心跳与“子树全部播完才进下一节”；
- 本地模拟页 + CDP 自动化测试（`_test/`）。

---

## 功能

| 开关 | 默认 | 作用 |
|---|---|---|
| 启用助手 | 开 | 总开关 |
| 自动跳过打断提示 | 开 | 点掉「您已离开，是否继续学习」这类浮层 |
| 结束自动下一节 | 开 | 视频播完自动点「下一节」/ 目录下一项 |
| 换节后自动播放 | 开 | 新章节视频默认暂停，自动 `play()` |
| 无视频章节自动跳过 | 开 | 测验 / 作业 / 纯文档页等 8 秒后自动下一节 |
| 断点续播 | 开 | 记住播放位置 |
| 静音 | 开 | 视频静音 |
| 切到后台不暂停 | 开 | 窗口被遮住、最小化、切标签页时继续播 |
| 播放时不让屏幕休眠 | 开 | Wake Lock |
| 播完提醒 | 开 | 声音 + 通知 + 标题闪烁 |
| 被暂停时强行续播 | 关 | 平台主动暂停时自动 `play()`，可能被浏览器自动播放策略拒绝 |
| 倍速 | 1.0 | 可调 1.25 / 1.5 / 2.0，倍速过高可能不计进度 |

面板底部有实时日志；出问题时先看最后几行。

---

## 安装

### 方式 A：油猴脚本（最简单）

1. 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 新建脚本，把 `cx-playback-assistant.user.js` 的内容粘贴进去，保存。
3. 打开学习通课程页，右下角出现 ▶ 按钮即生效。

> Edge 156 / Chrome 138 之后，MV3 版 Tampermonkey 需要在 `edge://extensions` → Tampermonkey → 详细信息里打开「允许用户脚本」，否则会静默不注入。

### 方式 B：命令行启动器（不依赖扩展）

需要 Node.js **22+** 和 Microsoft Edge。

```powershell
node launcher/injector.mjs --launch
```

它会：

1. 用独立的 `launcher/edge-profile` 配置目录启动一个 Edge 窗口（不影响你日常的 Edge）；
2. 打开调试端口；
3. 通过 CDP 把脚本注入所有学习通页面，包括跨域 iframe 里的播放器。

第一次需要在这个窗口里登录一次学习通，之后登录态会保存在该 profile 里。**命令行窗口不能关**，关了注入就停止。

可选环境变量：

| 变量 | 作用 |
|---|---|
| `CXPA_PORT` | CDP 端口，默认 `9223` |
| `CXPA_URL` | 启动时打开的地址，默认 `https://i.chaoxing.com` |
| `CXPA_PROFILE` | 独立浏览器配置目录 |
| `CXPA_MATCH_ALL=1` | 注入所有页面（调试用） |
| `CXPA_HEADLESS=1` | 无头模式 |

---

## 工作原理

### 注入

`launcher/injector.mjs` 同时用两套机制，缺一套会在换章节后失效：

1. `Page.addScriptToEvaluateOnNewDocument`：让脚本在 `document-start` 执行，后台保活补丁才能抢到事件顺序；
2. 监听 `Runtime.executionContextCreated`：每个新文档、每个新 iframe 的执行上下文一出现就立即 `Runtime.evaluate` 注入。

用 `window.__cxpaLoaded` 版本号防重复执行，升级时先调 `__cxpaTeardown()` 清理旧实例。

### 后台不暂停

三层一起处理：

- **页面层**：固定 `document.hidden = false`、`visibilityState = 'visible'`、`hasFocus()` 返回 `true`；在捕获阶段拦截 `visibilitychange`、`blur`、`focusout`。
- **浏览器层**：启动器加 `--disable-backgrounding-occluded-windows`、`--disable-renderer-backgrounding`、`--disable-background-timer-throttling` 等参数，避免窗口被遮住后渲染器被节流。
- **系统层**：`navigator.wakeLock` 防息屏，被系统释放后自动续上。

另有兜底：如果不是你主动暂停，视频被平台暂停后约 0.9 秒会自动拉回播放。

### 安全设计

弹窗只点白名单文案，并且要求位于浮层容器内；「确定 / 好的」还要匹配「离开页面 / 是否还在 / 超时 / 挂机」等语境。「提交 / 交卷 / 开始考试 / 删除 / 退课 / 购买 / 支付 / 签到」永不点击，每轮最多点一个按钮。

---

## 测试

测试用 CDP 驱动本机 Edge，在模拟课程页上验证真实行为：

```powershell
npm test                 # 直接注入，9 项断言
npm run test:injector    # 走启动器注入链路
npm run test:chain       # 跨 iframe 联播
```

找不到 Edge 时设置 `EDGE_PATH`：

```powershell
$env:EDGE_PATH = "D:\Apps\Edge\Application\msedge.exe"
npm test
```

测试脚本会在 `_test/` 下临时创建 `.edge-profile*` 目录，结束后删除。

---

## 目录结构

```
cx-playback-assistant.user.js   主脚本（油猴 / 注入器共用）
launcher/injector.mjs           CDP 注入启动器
_test/                          本地模拟页 + 自动化测试
```

---

## 已知限制

- **`Win + L` 锁屏**：系统会挂起会话，浏览器手段拦不住。
- **合盖 / 睡眠**：需要在 Windows 电源设置里关掉睡眠。
- **断网**：视频流断了就是断了，脚本不缓存视频。
- **服务端判定**：如果平台用服务端心跳、答题节奏、鼠标轨迹判挂机，前端脚本无法绕过。
- **多视频章节**：跨 iframe 时按子树心跳聚合，只有整棵子树的视频都播完才进下一节；极慢加载的播放器可能需要调大 `noVideoWaitMs`。

---

## 引用与声明

- Chrome DevTools Protocol：<https://chromedevtools.github.io/devtools-protocol/>。
- Tampermonkey：<https://www.tampermonkey.net/>。
- 本项目与学习通 / 超星无关联，未获得其授权或认可；脚本不修改平台上报数据，不提供代答题、代签到、伪造进度等功能。
- 仓库不包含学习通官方图标、logo 或其他官方素材；如需图标请自行准备。

## License

MIT
