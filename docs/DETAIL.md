# 桌面会话面板 / Desktop session panel

把当前会话的实时信息镜像到两个地方：

1. **桌面置顶小窗**（社区模式）：DSH 主窗口最小化或切走时仍然可见。窗口无边框、置顶、不占任务栏，固定在屏幕一角，可拖动、贴边吸附、一键收起为圆形状态灯，标题栏可一键最小化/恢复 DSH 主窗口，右键"取消置顶/退出"。
2. **应用内会话面板分区**（官方 slot 模式）：在会话面板（Session header 图标按钮打开的面板）里注册一个"桌面面板"分区，展示同一份数据。

## 显示的内容

每个会话一行，信息层次：

- **标题行**：会话标题（子代理带"子"标记）；右侧状态：**等待回答/待审批**（琥珀）> **运行中**（蓝脉冲）> **失败**（红）> **后台任务**（紫）> 空闲（相对时间）。
- **第二行**：等待回答/审批时显示详情（问题内容或审批工具名），失败时显示错误信息，否则显示完整工作目录。
- **目录行**：完整工作目录路径。
- **信息行**：模型 · 上下文占用圆环+百分比（≥80% 琥珀色警示）· 回合数 · 任务耗时 ⏱️ · 待办进度（有待办时）。
- **进展预览**：运行中/等待中的会话显示最新思考/回答/工具活动的尾部窗口（最多 3 行，运行中蓝色）；后台任务显示作业标签。
- **悬停提示**：目录全路径、权限模式、模型、上下文、回合、Token 用量（入/出/缓存读）、上次提问时间、任务耗时、目标、计划状态、待办进度、进展全文。

列表排序：运行中/等待中的会话置顶，并行任务按开始时间稳定排序，其余按最后活动时间；默认最多 12 个会话。有任务活跃时快照刷新自动加快到 1s。

## 状态与预览机制

状态优先级：**blocked > running > failed > working > idle**，宿主失联（stale）单独用红色快闪提示。

- **blocked（等待回答/审批）**：对 cordis 瀑布流 `approval/request` 与 `user-questions/request` 挂"只观察不拦截"的包装器——`next()` 在途期间该会话计为 blocked，计数在 `finally` 里回落。这是官方服务入口信号，提问/审批无论新旧 schema 都能捕获。`ask_user_question` 的 `tool/call`/`tool/result` 事件追踪作为补充保留（提供问题全文）。
- **running**：agent 注册表的实时状态（`ctx.agents.list()` 的 `status === 'running'`）为主，`turn/start`/`turn/end` 持久事件为辅——前者解决插件激活前已在运行的会话的引导问题，后者覆盖事件窗口。
- **failed**：`agent/error` 与 `api-session/error` 事件；会话恢复运行/等待后自动清除。
- **working**：回合已结束但 jobs 服务里该会话名下仍有 running/stopping 作业。
- **实时预览**：`agent/assistant-stream`（进程内流式帧，非持久事件）按 attemptId 累积思考（`reasoning-delta`）与回答（`text-delta`）文本；持久事件（assistant/user 消息、工具调用/结果）提供活动尾部。最新流优先，工具/用户活动仅在比流更新时显示。插件激活前已在运行的会话用 `sessionQuery` 从日志尾部补种一次预览。
- **任务计时**：人类输入（排除 `runtime-context` 注入）重置计时；回合间暂停不停表；任务落定后定格。
- **子代理区分**：会话 header 的 `delegationDepth`（0=主会话，>0=子代理会话）。

> 状态模型、瀑布流 blocked 追踪、assistant-stream 预览折叠、任务计时与稳定排序等机制借鉴了社区插件 [dsh-session-board](https://github.com/Curiouslv/dsh-session-board)（MIT）的实现思路，并适配到本插件的快照文件架构。

## 窗口交互

- **整体状态灯**：窗口标题左侧的圆形按钮，按紧迫程度汇总所有会话的状态——宿主失联（红色脉冲）> 有会话等待回答（琥珀色脉冲）> 有会话运行中（蓝色脉冲）> 全部空闲（绿色常亮）。悬停显示摘要（如"2 个会话等待回答"）。
- **收起/展开**：点击状态灯，窗口**向左上角方向收缩**（顶角固定，灯的位置不变），收成一个带圆角的小窗口、里面只装一颗状态灯；再点恢复展开。收起方块的边长**按窗口所在屏幕的缩放比计算**：`max(40, ceil(56 / scaleFactor))`——Chromium/Windows 对顶层窗口有约 48×56 物理像素的最小尺寸限制，在 100% 缩放屏上固定 40 DIP 会被夹成 48×56 的矩形（圆角但非正方形），按屏幕取尺寸后任何缩放比下都是正方形。收起状态和窗口位置持久化在快照同目录的 `ui-state.json`（`{ collapsed, x, y }`），helper 重启/DSH 重启后保持原样。
- **拖拽吸附**：标题栏可拖动窗口；拖动结束（静置 250ms）后，若窗口距工作区任一边缘 ≤36px，自动贴到该边缘（两个方向都近则贴角），并把最终位置写入 `ui-state.json`。吸附/夹取以 `screen.getDisplayMatching(窗口bounds)` 找到的**窗口所在显示器**的工作区为准——早期版本恒用主屏工作区，窗口在副屏时到主屏边缘的距离为负值、恒小于吸附阈值，会被错误地拉回主屏边缘；启动时的位置还原与收起/展开的夹取同样按所在屏幕计算。**收起态拖跨屏**：settle 时按窗口最终落点屏幕的缩放比重算收起边长再吸附——否则在高缩放屏收起（40 DIP）拖到 100% 屏会被 Chromium 最小窗口尺寸夹成矩形，在 100% 屏收起（56 DIP）拖到高缩放屏则尺寸偏大、与直接收起不一致。
- **位置记忆与 corner 配置的优先级**：helper 启动时优先使用 `ui-state.json` 里记住的位置（须仍完整位于屏幕内），否则回落到 `corner`/`margin` 配置的屏幕角。想强制回到配置角，删除 `ui-state.json` 即可。
- **主窗口一键管理（三态）**：展开状态时标题栏右侧有一个主窗口按钮。DSH 主窗口属于另一个进程（`DeepSeek Harness.exe`），helper 无法直接调它的 API，因此走 Win32：PowerShell 里 P/Invoke `EnumWindows` 按进程名 + 标题（含 `DeepSeek Harness`，主窗口标题带 `— DeepSeek Harness` 破折号后缀，优先级高于同应用对话框）定位 HWND。按钮是**三态切换**：`IsIconic` 为真（最小化）→ `ShowWindow(SW_RESTORE)` 恢复；可见但**不是前台窗口**（`GetForegroundWindow() != hwnd`，即被其他窗口覆盖）→ 拉到最前面；在前台 → `ShowWindow(SW_MINIMIZE)` 最小化。置前/恢复的激活用 `AttachThreadInput` 技巧（把 worker 线程的输入队列挂到当前前台线程上再 `SetForegroundWindow`）——裸调 `SetForegroundWindow` 跨进程常被 Windows 前台锁定拒绝；若激活仍被拒（如安全桌面），兜底用 `SetWindowPos` 把窗口在 TOPMOST/NOTOPMOST 带回弹一次，至少保证它回到普通窗口的最上层。执行载体是**常驻 PowerShell worker**：启动时编译一次 P/Invoke（约 1.6s），之后经 stdin/stdout 行协议（`state`/`toggle` → JSON）每次调用约 100ms；请求经 Promise 链串行化，空闲 10 分钟自动退出、下次调用自动重启，worker 的 stdin 随 helper 进程关闭而 EOF 自退出。渲染进程**展开期间每 2 秒轮询一次窗口状态**（`state` 返回 `{found, iconic, foreground}`），任务栏/Alt+Tab 等外部切换也会让图标同步；收起时停止轮询；点击后按返回的 action 立即更新图标。**点击命令不靠点击瞬间的实时前台判定**——点击本身可能抢激活（面板窗口若可聚焦，一点就成前台）、输入法候选窗等瞬时窗口也会短暂持有前台，实时判定会失真（曾在"用户正在主窗口打字时点最小化"场景下误走置前分支：窗口没最小化、图标却变了）。因此渲染进程缓存上一次轮询的 `{iconic, foreground}`，点击时据此下发显式命令 `restore`/`minimize`/`activate`（无缓存时回落 `toggle` 实时推断）；worker 对显式命令直接执行对应 ShowWindow/ForceForeground。面板窗口本身设为 `focusable: false`——置顶小部件不应抢焦点，鼠标点击在非聚焦窗口上照常工作，轮询也因此永远反映用户真实的工作窗口。找不到主窗口时按钮隐藏（如 DSH 正在重启），轮询会在窗口重新出现时自动恢复显示。注意：锁屏（LockApp 占据前台）时一切窗口激活都会被系统拒绝，属 Windows 安全边界，解锁后轮询会自动纠正图标。

## 配置

配置文件：`~/.dsh/dsh-desktop-session-panel/config.json`（不存在时用默认值）：

```jsonc
{
  "enabled": true,          // false 关闭桌面窗口（应用内分区不受影响）
  "corner": "top-right",    // top-right | top-left | bottom-right | bottom-left
  "margin": 24,             // 距屏幕边缘像素
  "width": 320,             // 窗口宽（220–800）
  "height": 340,            // 窗口高（140–900）
  "refreshMs": 2000,        // 数据刷新间隔（1000–60000）
  "maxSessions": 12,        // 最多显示的会话数（1–50）
  "electronPath": ""        // 可选：指定 Electron 可执行文件
}
```

位置/尺寸等几何配置修改后，下一个刷新周期会自动重启桌面窗口生效；数据更新无需重启。

## Electron 运行时

桌面窗口需要一个 Electron 可执行文件。解析顺序：`config.json` 的 `electronPath` → 环境变量 `DSH_DESKTOP_PANEL_ELECTRON_PATH` → `~/.dsh/electron/`（dsh-pet 插件下载 Electron 时就落在这里，已存在则直接复用）。都找不到时桌面窗口保持关闭，只打一条警告，应用内分区不受影响。

## 跳转与高亮桥接（v0.3.0）

桌面窗口是独立 Electron 进程，DSH 主窗口导航是应用内 `uiWorkspace` 服务的能力，两者之间用文件桥 + 应用内桥接组件打通：

**桌面 → 应用（点击跳转）**：
1. 面板行点击 → `ipcRenderer.send('panel:jump', sessionId)`；
2. helper 主进程原子写 `~/.dsh/dsh-desktop-session-panel/jump-request.json`（含唯一 id）；
3. 宿主 `GET /api/desktop-session-panel/bridge` 路由把它喂给应用内桥接组件；
4. 桥接组件（注册在 `shell.overlay` 的隐形常驻组件，1.5s 轮询）调 `uiWorkspace.openSession(sessionId)` 导航主视图，然后 `POST /jump-consume` 凭 id 消费掉请求。

**应用 → 桌面（当前会话高亮）**：
- 桥接组件从 sessions 服务的 `list.getSnapshot().byId` 里找 `retainedBy.mainView > 0` 的会话（与 dsh-session-board 同款探测），变化时 `POST /current` 回传宿主；
- 宿主把 `currentSessionId` 写进快照（仅当该会话仍被跟踪）；
- 桌面面板给对应行加蓝色左边条高亮——点击跳转后约 1-3 秒内该行会亮起来，形成闭环反馈。

桥接组件渲染为空（`return null`），不占任何界面；轮询失败静默重试。

HTTP 路由经 `connection.fetch.register` 注册（与 dsh-session-board 同款机制）。注意：connection 服务校验路由**必须以 `/api/` 开头**，且各路径段只允许 `[A-Za-z0-9_$.-]`，否则报 `invalid exact Fetch route` 并使插件激活失败。

## 已知限制

- 桌面窗口是插件自拉的独立 Electron 进程（社区变通方案，非 DSH 官方扩展点），内存占用约 100–200MB；DSH Desktop 升级后若行为变化需要跟随调整。
- 只在 DSH Desktop 应用内启动桌面窗口；`dsh web` 等纯 Node 宿主下只有应用内分区。
- 置顶/拖拽等窗口行为依赖 Electron 平台实现，Linux Wayland 下可能不可用。
- 跳转依赖应用内 `uiWorkspace.openSession`（dsh-session-board 同款 API）；若未来 DSH 改名该服务，跳转会静默失效（高亮不受影响）。
- 桥接轮询 1.5s，跳转/高亮有 1-3 秒延迟；宿主重启后高亮要等桥接组件下次上报才恢复。
- 预览刷新节奏受快照 tick 限制（活跃时 1s），无法做到主界面逐帧同步。
- 火山方舟/DeepSeek 余额等厂商特定统计未移植（本环境 provider 不适用）。
- 主窗口最小化/恢复依赖 Windows Win32 与进程名/标题匹配：仅在 Windows + DSH Desktop 下可用；若 DSH 改名可执行文件或主窗口标题格式变化（不再有 `— DeepSeek Harness` 后缀），定位可能失效（按钮会隐藏或误判），需要跟随调整匹配规则。

## v0.4.9：跟随 DSH 主题、重叠强调、死因记录仪

- **跟随 DSH 主题**：桥接组件探针解析当前 DSH 深浅色（先查 data-theme 属性/类名标记，找不到就读根元素计算背景亮度），变化时经 /current 上报；宿主把 theme 写进快照（5 分钟新鲜度窗口，过期回落系统主题）。面板把原先 5 处 @media (prefers-color-scheme: light) 块改为 html.light 作用域，由 JS 统一解析。
- **重叠自动强调**：worker 的 state 输出新增 DSH 主窗口矩形（GetWindowRect，物理像素）；helper 每 2 秒按落点屏缩放系数换算后与面板矩形比对，相交时 IPC 推 panel:overlap，面板加内嵌描边光环 + 更密背景（窗口透明，外阴影会被窗口边界裁掉，只用 inset）。
- **死因记录仪**：宿主侧新增 panel-lifecycle.jsonl（快照目录旁，256KB 自动截断）：apply / spawn / spawn-error / exit（含退出码与 stderr 尾部——此前 stderr 管道无人消费，死因全丢）/ kill-helper（含原因）/ restart-scheduled / breaker-tripped / route-error。路由注册包 try/catch，热重载重复注册时记日志降级，不再连累整个插件。
- **快照经 worker 传输**：宿主进程属于 DLP 白名单，写的 snapshot.json 对非白名单的 Electron 是密文，渲染层直接读会 JSON.parse 失败。worker 新增 snapshot 模式，由白名单 PowerShell 读解密后回传明文 JSON 行，渲染层改走 snapshot:read IPC（fs 读仅作回退）。
- **面板拆分**：runtime/panel.html 拆为 panel-view.html（仅标记 + CSS）+ panel-view.js，因为 DLP 会加密含内联 script 的 .html 文件，Electron 会渲染密文；.js 文件不受影响。engines.dsh 放宽为 >=0.3.0-rc.1 <0.5.0-0（DSH 0.4.0-rc.1 起旧声明被判不兼容、拒绝加载）。

## v0.4.12：余额独立区域（New API，先做一种、预留扩展）

- 配置全部手写在 `~/.dsh/dsh-desktop-session-panel/config.json` 的 `balances` 数组：每项 `{ id, label, type, baseURL, accessToken, userId, quotaPerUnit }`。`type` 目前只有 `newapi`（`GET {baseURL}/api/user/self`，`quota / quotaPerUnit` 换算美元，默认 500000=$1）；未知 type 保留配置但轮询时跳过，方便后续加 openai-billing 等适配器。本地模型不写配置即天然无余额。
- 宿主每 `balanceRefreshMs`（默认 60s）轮询一次，结果进快照 `balances`；面板在头部与列表之间渲染独立余额区（每平台一行：名称、剩余 $、已用 $；< $5 变黄、< $1 变红、失败显示错误）。凭证只存 config.json，不进日志。
