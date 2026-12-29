# CCGUI 对照 Pi Roam：中断恢复与对话式插件开发

调研基线：CCGUI `c80105087`；[Pi 上游 d5c6ac060](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/README.md)，该快照的 pi-coding-agent 为 1.12.0。以下是源码对照与设计建议，不是已发布能力或运行实验。

**建议：先让 Pi 在对话里生成一个可以预览、确认、更新和回退的看板，再让这个看板读到可靠的任务恢复记录。** 继续用 Pi CLI 做执行者、Tauri 做本机权限与持久化、React 做展示。暂不引入第二套会话运行时，不要求用户安装 Roam。

## 上游的能力与边界

- [Roam 进程模型](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/README.md#session-workers)：服务端有 supervisor，每个会话有独立 worker。worker 崩溃或失联后，相关会话会失败并等待 retry 或 apply；不等于所有任务无感继续。
- [Chord](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/chord/README.md) 提供跨进程对象、事务化文档、订阅、插件构建和分批加载。[Roam 插件](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/plugins.md)按需要提供 server（受信服务端）、worker（会话工具）、web（页面），不是每个插件都必须写三份代码。
- [开发教程](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/writing-plugins.md)区分生成、只读检查与应用。目录变化先进入待应用状态；Apply 后组件局部状态可能丢失，宿主核心变化需要重启。可参考 [rc-tally、rc-runs、rc-approvals](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/recipes.md)。
- [Roam 的 harness](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/harness/runtime.ts)直接打开并调度会话的 Durable 存储。[Durable 规范](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/durable/docs/spec.md)的恢复依赖执行前后的持久化提交，不是只保存聊天记录。[模型恢复测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/durable/test/harness-generation-recovery.test.ts)覆盖已保存的部分输出被标记中止、请求重发；这不是从某个 token 继续，也不保证没有额外费用。
- [工具恢复测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/durable/test/harness-tools-recovery.test.ts)要求记录时和恢复时都允许安全重放；[写操作默认不安全](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/harness.md)，可能已产生副作用但缺少回执时不能假设没执行。即使工具本身不重放，模型在下一轮也可能再次提出同一操作。

## CCGUI 已有的起点

| 领域 | 已有代码与行为 | 仍缺什么 |
|---|---|---|
| Pi 运行 | `src-tauri/src/engine/{pi_family,reader/pi,registry}.rs`：RPC、原生会话续接、工具事件、跨回合驻留与接管 | CLI 退出后，内存里的回调通道不复存在。观察到工具事件不代表宿主拥有执行事务 |
| 任务状态 | `src/features/chat/store/pi-runtime.ts` 启动后用 liveRuns / piParkedRuns 重验；`src-tauri/src/engine/pi_goal.rs` 校验原生会话、读取当前分支 Goal | 展示缓存和目标记录不能证明后台工作仍在跑；缺少统一的未结事项核对与用户决策 |
| 创建插件 | `src/features/plugins/hub/creator-chat.ts`、`src-tauri/src/{creator_skill,skills_hub/core}.rs`：用户点击创建后同步内置 skill、开会话并预填命令。Pi 已有技能目录适配 | 当前预填通用命令且安装异步；应确认当前 Pi 真正加载了正确来源的技能 |
| 开发与更新 | `src-tauri/resources/skills/ccgui-plugin-creator/SKILL.md`、`packages/plugin-sdk/src/context.ts`：声明式或单文件 ESM、中心标签、页面、存储、Agent 轮次、MCP 工具；`src/features/plugins/manager/usePlugins.ts` 同 ID 本地重装可热更新 | `src/features/plugins/runtime/loader.ts` 先卸载再加载，不等于失败自动还原。MCP 工具服务也不等于当前 Pi RPC 已发现该工具 |

## 第一条线：对话式插件工作台

用户说「做一个按工作区分组的 Pi 任务看板」→ Pi 产出草稿 → 聊天里出现检查结果与隔离预览 → 用户确认后打开中心标签 → 用户说「加一列最近活动」→ 对比新版、应用或退回。无需每次自己选安装目录。

1. **可靠调用。** 复用「创建插件」。等待本次安装结果，核对当前环境、同一 RPC 的 `get_commands` 和技能来源；[Pi 技能文档](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/skills.md)及 [RPC 实现](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/src/modes/rpc/rpc-mode.ts)使用 `/skill:ccgui-plugin-creator`，当前预填是 `/ccgui-plugin-creator`。这是需要做版本和端到端验证的差异，不能仅凭文本断定现有入口必然失败。来源冲突、禁用或旧进程尚未发现时明确提示，不静默把控制指令发给模型。
2. **草稿与检查。** Agent 只提交工作区内的候选产物，不写正式插件目录。宿主复制到独立暂存区，校验链接、路径、体积、manifest、权限、SDK 兼容性和静态引用。检查阶段不执行草稿、安装脚本或仓库构建配置。第一版沿用现有产物格式；若希望直接写 TSX，加受控编译至 SDK 支持的自包含产物，不直接装 Roam 的 plugin.json。
3. **安全预览。** 首版优先用宿主渲染的受限视图描述（表格、筛选、卡片、操作），配样例数据。现有声明式插件不等于已有看板描述器。任意 JS 预览须另建无 Tauri IPC、不同源、默认断网的隔离环境；不能把当前主 WebView 动态 import 或 SDK 权限清单当成沙箱。无法隔离时只提供静态检查，不自动执行生成代码。
4. **确认与回退。** 展示代码差异、数据范围、权限增量、版本；桌面用户确认绑定已检查快照的摘要和目标 ID，换包需重审。保留上一可用版本，激活失败撤销新注册并重载旧版；数据迁移独立备份与兼容检查。回退代码不会撤销已经发送的请求或修改的外部资源。
5. **接入真实 Pi 数据和工具。** 新增按工作区授权、只读、脱敏的任务快照与增量订阅，区分原生 Goal、子代理、后台任务、宿主观测值和未知状态。不要暴露原始对话、令牌或整个 store。先由宿主处理跳转和控制；需要 Pi 调用插件时再通过受控 Pi 扩展桥注册工具，按会话、插件版本和授权逐次校验。已在执行的调用绑定旧版本；不支持动态注册时标明下一次启动生效。禁止插件或 Agent 自批权限、启用自己或绕过只读模式。

这里对应 Roam 的 web 是现有 UI 扩展，server 首先是宿主受控存储和服务，worker 是受控工具桥。三者是职责映射，不是 API 或二进制兼容。修改 SDK 时同步权限、生成内置 skill 文档，检查生产、消费、卸载和 Web 拒绝路径。

## 第二条线：Pi 中断恢复中心

**第一版承诺找回现场、避免误重发，而不是替 Pi 恢复进程内存。**

- 在 Rust 发送前写入本地尝试 ID，随后绑定引擎、工作区、原生会话、分支、run 代次。记录关键状态转换、最后确认的条目、工具调用 ID、回执状态和时间。不复制完整对话、工具参数、凭据或每个 token。没有拿到会话 ID 的请求保留未确认状态，不猜最近会话。
- 仅在实际拥有运行权的后端记录；启动先查现有运行与驻留，再核对获授权的原生历史、当前分支及 Goal。前端重载、Pi 退出、整个桌面崩溃、主动停止分别处理。对账失败是未知，不是已完成。不要为查询而在不可信目录自动启动扩展。
- 对支持的活跃 RPC，可用 [get_entries(since) + leafId](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/coding-agent/docs/rpc-commands.md#get_entries)；游标是追加顺序，不是分支顺序。沿 parentId 核对当前分支，处理 compact、分叉、游标失效。旧版或离线使用已有受校验的原生历史路径；不支持时清楚降级。
- 宿主只观测 Pi 工具事件，可能在外部动作之后、收到首个事件之前崩溃。因此没有记录也不能推定可重试。对写入、提交、部署、付费调用展示「结果待核对」，提供查看证据与明确放弃；结果未知时不自动续发、不自动恢复 Goal、不自动清空排队消息。旧审批作废。
- 用户确认续接时重新校验原生 ID、分支、当前 run、权限和会话锁；确认后只消费一次。普通续聊是新一轮，可能收费；Goal 使用现有原生命令并验证状态。确认前不向模型发送任何内容。多窗口、迟到回包、重复点击不得产生第二次提交。

| 现场 | 建议界面 |
|---|---|
| 后端确认同一运行仍存活 | 返回运行现场，不生成新请求 |
| 历史已完成，仅 GUI 错过终态 | 补齐记录，不再发送 |
| 中断且能确认原生会话 | 查看最后一步、核对未结操作、由用户选择续聊 |
| 工具已执行但回执缺失，或状态无法核实 | 标注未知；先核对，禁止一键重放 |
| 用户主动停止或明确取消 | 保持停止，不列为待自动恢复 |

只有确实要求无人值守、跨进程自动推进时，才单独试验 Durable 执行器：独立会话类型、独立存储、独占执行权，先以离线模拟模型和可幂等工具验证，再评估原有 Pi 扩展、Goal、认证、计量与历史兼容。不要让两个运行时同时写同一份 Pi JSONL。仅想关闭窗口后继续跑，首先评估独立进程托管，它与断电后的恢复是不同需求。

## 推荐验收顺序

1. 创建入口和只读看板：检查 Pi 1.10 / 1.12 两种环境中的技能可见性；同名恶意技能、禁用扩展、未获授权工作区均不得越权。看板先用明确标注的样例，再验证实时与历史数据不串会话。
2. 插件更新：改一列无需重启；检查失败、确认后换包、权限扩大、激活异常均不破坏旧版；重复更新无重复订阅。预览拿不到 IPC、用户凭据和其他工作区数据。
3. 恢复中心：在发送前后、工具写入后回执前、主回合完成但后台未结束、分支切换和双窗口同时恢复时注入故障。用可计数的模拟副作用验证不重复发送；真实付费服务不参与。
4. 最终用同一份只读任务数据同时驱动宿主恢复卡和插件看板。控制入口由宿主提供，插件不决定任务是否已完成或可重试。
