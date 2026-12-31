# v1.3.3 上游同步：Fork 能力迁移矩阵

对比基线为 v1.3.2（`80e05d5df`），Fork 为 `dda4a9d21`，上游为 v1.3.3（`a045990e8`）。保留上游模块拆分，不把已经拆出的实现搬回旧入口。下表记录迁移位置与验收条件，不代表已在真实 CLI 或桌面完成验收。

路径约定：Rust 相对 `src-tauri/src/`，前端功能相对 `src/features/`，其他路径从仓库根目录起。

| Fork 能力 | 上游结构与迁移落点 | 回归检查 |
| --- | --- | --- |
| Pi RPC、停驻、后台任务、自动压缩 | `engine/pi_family/{launch,stream}.rs`、`engine/reader/{process,pi,settle}.rs`、`engine/registry/parked.rs`；`chat/store/pi-runtime.ts`、`chat/components/RunStatusStrip.tsx` | 续跑不重复发送；仅当前轮可结算；重载后区分停驻与流式；不叠加前端压缩 |
| Pi Goal 与限制 | `engine/{launch,pi_goal,pi_goal_control}.rs`、`chat/components/PiGoalControl.tsx` 与 `PiGoalPanel.tsx` | 绑定原工作区和会话；过期写入、取消、Web 控制均有保护 |
| Pi SSE 与 Windows CLI 发现 | 独立扩展 `tools/pi-sse-compat/`；`engine/resolve.rs` 及其测试 | 兼容层不重复安装；保留 fnm 路径发现 |
| Antigravity 双向 ACP、审批、用量与快照 | `engine/agy*.rs`、`engine/send.rs`、`web/dispatch/engine.rs`；`chat/store/engine-terminal.ts`、`chat/components/AgyUsagePanel.tsx` | 快照与发送互斥，结束后释放预留；远端表单与桌面审批分离，晚到用量不串会话 |
| AI 工作台数据应用、开发与验收 | `plugin_studio.rs`、`plugin_studio/development.rs`、`engine/pi_studio.rs`、`desktop_commands.rs`；`plugins/hub/`、`plugins/studio/`、`packages/plugin-sdk/src/studio.ts` | 普通插件与工作台入口分流；授权、预览、待确认、撤销和验收遵守各自边界 |
| 自由网页、Pi 协作与直连创作 | `plugin_studio/web/`、`plugins/studio/web-chat.ts`、`chat/store/message-send.ts`、`chat/components/TimelineRowView.tsx` | 首轮授权与原页面绑定；会话切换、撤销及失败不误发；保留工作台进度卡 |
| 单条回复保存、目录选择与整会话导出 | `files.rs`、`settings/model.rs`、`settings.rs`、`web/dispatch/files.rs`；`settings/GeneralSection.tsx`、`chat/components/TimelineMessage.tsx` 与上游 `chat/export-markdown.ts` | 单条与整段入口并存；仅桌面选择目录，普通设置写入不能覆盖；Web 仅保存到工作区 |
| 历史投影、完成通知与提示音 | `history/scanner/{candidates,pruning}.rs`、`completion_notifications.rs`、`chat/store/engine-terminal.ts`、`settings/useGeneralSettings.ts` | 禁用引擎不误清历史；取消不通知；仅保存成功后转交原生通知 |
| 工作区壁纸、缓存玻璃、窗口及标题栏 | `wallpaper.rs`、`main_webview.rs`、`window_state.rs`、`theme/`、`window-chrome/`、`settings/GeneralAppearance.tsx`、`src/styles/` | 保留本地、网络及视频来源；最小化不重排；内部、系统与仿 macOS 标题栏可区分 |
| 侧栏、布局、弹层、终端和快捷键 | `src/components/application/ai-chat/`、`chat/ChatPage.tsx`、`terminal/{TerminalDock,TerminalView}.tsx`、`shortcuts/runtime.ts`、`src/utils/status-animation.ts` | 收起全部与上游 Worktree、导出并存；保留透明终端及上游键入、拖拽清理逻辑 |
| 国际化、IPC、发布和治理 | `src/i18n/{catalog,chat,settings,plugins,studio}.ts`、`src/lib/ipc/`、`.github/workflows/release-windows-exe.yml`、`scripts/release-windows-exe*.sh` | 三语词条和占位符一致；保留公开 IPC 导入路径；保留 Fork 发布脚本、开发规范和技能，不触发发布 |

## 重点复验

- Pi：在不同工作区放入相同原生会话 ID，检查停驻状态、停止确认和延迟恢复事件都不会转给另一工作区。回归用例在 `chat/store/pi-runtime.test.ts` 和 `chat/components/RunStatusStrip.test.tsx`。
- 工作台：在第一条消息发送前撤回授权，再测试切换会话及重新授权；确认旧请求不能写入新页面。对照 `chat/store/web-author.test.ts` 和 `plugin_studio/tests/`。
- Antigravity：对照 `engine/agy_acp.rs`、`web/dispatch/engine.rs` 与 `web/tests.rs`，检查本机审批、远端普通表单及敏感事件过滤。
- 外观与会话：检查最小化、还原、切换壁纸、关闭终端时的清理；对同一段含代码块的回复分别执行单条保存和整段导出，核对保存范围、路径、换行与权限。

## 尚需真实环境验证的边界

1. Pi 已停驻时，旧轮工作台 RPC 请求和新轮续聊同时争用 stdin，检查交接是否会等待至超时。涉及 `engine/send.rs` 的 `deliver_to_idle_followup` 和 `engine/reader/process.rs`。
2. 信任工作区的 Pi 续聊可能将启动用的会话文件路径带入发送回执，需确认回执与原生会话 ID 一致。涉及 `workspace_extensions.rs` 的 `approve_pi_launch` 和 `engine/send.rs` 的 `resume_or_dispatch`。
3. Windows 上两项 Web 文件路由回归需要创建目录符号链接的权限。应在具备权限的环境重跑 `cargo test --locked --lib web::tests::file_route_`；不能以跳过断言替代路径边界验证。
