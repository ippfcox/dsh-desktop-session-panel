# dsh-desktop-session-panel

DeepSeek Harness 桌面会话面板插件：在桌面角落挂一个**置顶小窗**，实时显示所有会话的状态——DSH 主窗口最小化也能看到；同时在应用内会话面板注册一个"桌面面板"分区。

## 功能

- **桌面置顶小窗**：无边框、透明背景、固定屏幕角、不占任务栏；崩溃自动退避重启，配置变更自动热重载。
- **整体状态灯**（窗口标题左侧的圆形按钮）：按紧迫程度汇总所有会话——有会话**等待回答**亮琥珀色、有会话**运行中**亮蓝色、全部空闲亮绿色、宿主失联亮红色；悬停显示摘要。
- **点击状态灯收起/展开**：收起时窗口向左上角收缩（位置不变），变成带圆角的小窗口、只装一颗状态灯，再点恢复；位置和收起状态会记忆（`ui-state.json`），下次启动保持原样。
- **拖拽自动吸附**：拖动窗口靠近屏幕边缘（36px 内）自动贴边/贴角，松手即吸附并记住位置。
- **会话信息**（每会话一行）：
  - 标题、完整工作目录
  - 状态：等待回答（琥珀色，附问题内容）> 运行中（蓝色脉冲）> 空闲（相对时间）
  - 信息行：模型 · 上下文占用百分比（≥80% 警示）· 回合数 · 待办进度
- **悬停提示**：权限模式、Token 用量（入/出/缓存读）、上次提问时间、目标、计划状态等。
- **右键菜单**：取消/恢复置顶、退出面板。
- **应用内分区**：会话面板（会话标题栏图标）Environment 下方同步显示同一份数据。

## 数据通道

宿主插件监听会话事件，定期把快照原子写入 `~/.dsh/dsh-desktop-session-panel/snapshot.json`；桌面 helper（独立 Electron 进程）直接读取该文件渲染，不经过网络端口。

## 安装（DeepSeek Harness Desktop）

1. 前置：本机存在 Electron 运行时。默认按顺序解析：`config.json` 的 `electronPath` → 环境变量 `DSH_DESKTOP_PANEL_ELECTRON_PATH` → `~/.dsh/electron/`（Windows 下为 `electron.exe`）。
2. 在 Desktop 的插件管理中选择"本地目录安装"，指向本目录。
3. 启用插件 `desktop-session-panel`。

## 配置

配置文件 `~/.dsh/dsh-desktop-session-panel/config.json`（不存在时使用默认值）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否拉起桌面窗口 |
| `corner` | `top-right` | 屏幕角：`top-right` / `top-left` / `bottom-right` / `bottom-left` |
| `margin` | `24` | 距屏幕边缘像素 |
| `width` / `height` | `320` / `340` | 窗口尺寸 |
| `refreshMs` | `2000` | 快照刷新周期 |
| `maxSessions` | `12` | 最多显示的会话数 |
| `electronPath` | — | Electron 可执行文件路径 |

## 已知限制

- "运行中 / 等待回答"状态以插件激活后观察到的事件为准；激活前已挂起的状态要等下一个事件才准确。
- 置顶、无边框行为在 Linux Wayland 下可能不可用。
- Desktop 版本升级后若行为异常，可能需要跟随调整。

## 开发文档

架构与实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可证

[MIT](LICENSE)