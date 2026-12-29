# Pi Roam 怎么让人与 AI 共用一张网页：CCGUI 适配方案

**结论：从 Roam 的 HTML Widgets 入手，不必移植整套 Roam。** 工作台应让人和 Pi 操作同一份数据，网页负责显示和交互。只有修改布局或程序逻辑时才产生新版 HTML。第一版同时交付聊天与网页并排、共享数据、选区交接和可核对的修改回执，避免用户每次都导入新网页。

调研于 2026-12-29。上游 [用户指定目录](https://github.com/earendil-works/pi/tree/main/apps/roam) 的 main 解析为 [d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/README.md#L191-L209)。本地是 CCGUI `4d5ee3954` 加当前未提交的 10 MiB 自由网页实现。本文基于文档、源码和测试用例静态核查，未运行 Roam。下文「建议」部分不是现有功能。此前的[插件与恢复调研](./pi-roam-recovery-and-plugin-workbench.zh-CN.md)不作为本次网页协作机制的证据。

## 一、Roam 已经做到了什么

最接近自由网页的实现是 [plugins/html-widgets](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/README.md#L3-L56)，不是只能用固定组件的页面搭建器。一个 widget 是有稳定 ID、所处位置和权限的对象（Thing），一个 frame 是某个人打开某一版本后的一次运行实例。**同一页可以有多个实例，只有一份共享业务状态。**

| 对象 | 生命周期 | 谁在操作 |
|---|---|---|
| HTML 源码 | 单版最大 2 MiB；版本只追加。整页写入或对最新版依次做 1–100 个唯一匹配替换；部分失败不发布 | 人可粘贴创建；Agent 用 make、read、write、edit。[版本契约](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/contract.ts#L43-L70)、[版本测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/server.test.ts#L164-L213) |
| 共享数据 | 每个 widget 一个 JSON 对象，初始为空、revision 0，上限 1 MiB，跨版本且重开保留 | 运行页用 pi.state，Agent 用 state、change_state。[状态与版本分表](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/store.ts#L89-L113)、[重新打开测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/store.test.ts#L216-L246) |
| 临时在场信息 | 谁打开了、是否可见、光标等；不入库。每帧可提供一个小值，发送节流到每秒 10 次 | 页面用 pi.presence.watch/set；不要把它等同于模型每轮自动收到用户的选区。[在场与发送](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/README.md#L70-L89) |
| 运行实例 | frame ID 每次加载重建；可查版本、尺寸、前后台；关闭、失联或失去访问资格时移除 | Agent 用 frames、run 对某一个实例操作。[实例注册](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/open-frame.ts#L46-L112)、[离线和超时](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/frames.ts#L158-L249) |
| 对话输入与错误 | 有意发起的业务请求进入对话；错误按最新版限量去重，可进入下一次模型请求 | pi.send、errors 和提示片段。[发送](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/sends.ts#L41-L96)、[错误摘要](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/worker.ts#L352-L386) |

### 1. 人和 AI 怎么改到同一份数据

Roam 的[插件分工](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/plugins.md#L21-L34)是 server 运行受信代码、web 代表用户、worker 在会话中提供 Agent 工具。工具按开关注册，访问对象时再检查权限。[工具注册与 @ 引用](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/worker.ts#L65-L105)表明引用展开受源码权限和字节、行数预算限制；不是把整个工作台塞进提示词。

- **人改**：网页订阅 `pi.state.watch`，在 `pi.state.change` 回调里改草稿。桥把修改转换成路径操作，先在本地显示待确认值。父页面验证消息来自当前 iframe 并解析类型，调用服务端 changeState。见[帧消息处理](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/widget-frame.tsx#L198-L269)。
- **AI 改**：worker 的 [change_state](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/worker.ts#L271-L290)也调用同一个 changeState。例如勾选任务只设置 `["s",["done:a1"],true]`，不用生成新 HTML。两个入口汇到[同一个服务对象](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/server.ts#L70-L89)。
- **服务端提交**：在最新状态上整批应用，校验操作、路径和最终大小，再递增 revision；任一步失败则整批回滚，禁止替换整个根对象。见[提交与校验](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/store.ts#L180-L233)和[并发大小测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/store.test.ts#L53-L164)。
- **其他人看到结果**：Chord 同步到持有对象的页面用增量，父页面到 iframe 传完整状态值。帧把未确认修改叠在新值上，等到对应回执和足够新的状态才移除；拒绝则撤下。父页面还处理「新值先于回执到达」，避免追加两次。见[顺序说明](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/widget-frame.tsx#L1-L14)、[帧内状态桥](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/state-bridge.ts#L1-L13)、[乱序测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/widget-view.component.test.tsx#L346-L430)。

**这里不是任意 JSON 自动无冲突合并。** [官方建议](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/README.md#L70-L76)是用稳定 ID 的独立键；同键后写胜出。两端若都新建同一个父对象，仍可能覆盖对方的子项；数组下标也会随排序漂移。revision 在此链路用于确认，不是每个写请求都带旧版本拒绝覆盖。

### 2. 网页怎么把任务交给 AI，AI 又怎么操作网页

**网页 → 会话**：`pi.send(value)` 不是直接调用模型。服务端从登录主体确定发送者，检查该 widget 直接属于所见会话、用户有发送权限，构造带 widget ID、名称和版本的 transcript 条目。通过 SessionControl.send 投递，按 widget + requestId 去重，繁忙时 followUp。不是每次状态变化都唤醒 AI。[实际入队代码](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/sends.ts#L53-L95)

**AI → 指定实例**：Roam 确实支持比状态修改更强的操作。[run 工具](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/worker.ts#L312-L349)让有 Write 的 Agent 在一个已打开的 frame 内执行异步 JavaScript，可读取输入、点击、滚动。服务端生成 ask ID；[页面按 ID 转发](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/open-frame.ts#L145-L164)；[沙箱回传结果](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/frame.ts#L44-L58)；[服务端校验回答者](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/frames.ts#L223-L254)。默认等待 10 秒，最多 60 秒。超时不证明副作用未发生。它不是操作系统级远控，也不直接在桌面主页面执行。改变某个实例的滚动位置不会让其他实例滚动；只有写入共享状态才会同步业务结果。

**诊断**：帧收集控制台错误、未捕获异常、被拦截资源。只留最新版前 20 条不同文本，下一次请求默认每个对象最多展示 5 条，每条截短并标出报告者，明确作为不可信数据。错误为空不代表任务验收通过。

### 3. 哪些能力不能混为一谈

- [Canvas](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/canvas/README.md#L30-L85)提供图形对象和专用工具。Agent 可读区域图与 JSON、绘制、修改和擦除；人在界面中看到 Agent 光标。发送给 AI 的是当前视区和备注，不是持续推流桌面。[工具实现](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/canvas/worker.ts#L148-L246)
- [Markdown Documents](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/markdown-documents/README.md#L27-L66)采用多人实时文本，评论带引用，文本被删会标记。Agent 按最新内容精确替换；不是 widget HTML 版本管理。另见[协同文本示例](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/recipes.md#L219-L318)。
- HTML Widgets 的[权限契约](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/contract.ts#L363-L378)有个反直觉之处：Read 已含 changeState 和 send，Source 另授给 Agent，Write 包括 frames 和 run。发送还受会话权限约束。其[沙箱策略](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/frame.ts#L153-L173)允许 HTTPS 和动态求值，仍不授予宿主同源身份。**这些是 Roam 的产品取舍，不建议照搬到 CCGUI。**

## 二、CCGUI 的方案（建议，尚未实现）

### 先改变使用方式

新增「与 Pi 协作」，与「让 AI 修改源码」分开。用户把已保存的自由网页固定到当前本机 Pi 会话旁，左边继续原对话，右边持续运行网页。宿主栏显示绑定的会话、网页、可访问范围和「停止协作」。窄窗口用同一协作面板内的对话抽屉。打开聊天不等于离开工作台；真正离开、停止或切换工作区时仍卸载脚本，不靠隐藏页面维持业务状态。

今天 [ChatCenterPane](../../src/features/chat/ChatCenterPane.tsx) 的 chat 与 hub 互斥，[WebStudio](../../src/features/plugins/studio/WebStudio.tsx) 失活就停止，[creator-chat](../../src/features/plugins/hub/creator-chat.ts) 则新建会话、预填整页源码。只加工具不改这三处，用户说话时 AI 要操作的页面已经消失。

### 一条可验收的协作流程

1. 你在 AI 自由设计的资料库里选中 A、B、C 三条记录，点「交给 Pi」。宿主显示会话、选中范围和将发送的字段。你补一句「比较许可证，填入初步结论」后发送。
2. Pi 只读被授权的记录和版本，不读 10 MiB 页面。你同时改了 B；Pi 回来时，B 的旧版本不能覆盖你的新值。若三条在同一批则整批拒绝，Pi 可重读并另提 A、C 的变更，不能悄悄部分成功。
3. 授权范围内的改动提交后，网页不刷新、不换源码，受影响项短暂标出「Pi 更新」。聊天回执写明对象、数量、版本和冲突；点击定位。撤销只逆转本次仍未被后续修改的项。
4. 你再说「加一张对比图」才走源码修改。AI 对指定页面和基础版本提交局部差异，确认新版并重新运行后仍能看到之前的数据。

### 两条路径、一份事实来源

```text
用户 ↔ 自由 HTML ↔ 受限消息通道 ↔ React 工作台 ─┐
                                              ├─ Rust 授权与事务 → SQLite
用户 ↔ 当前 Pi 会话 ↔ ccgui_web ↔ Pi 私有桥 ───┘          │
                  页面按版本订阅变更、缺口重读 ←─────────┘
```

| 层 | 建议最小接口 | 边界 |
|---|---|---|
| 自由网页 | ccgui.state.get/watch/patch、ccgui.selection.set、ccgui.requestAgent | 只描述自己的数据和选区。requestAgent 只打开宿主发送草稿。旧 HTML 未接入时仍可运行，不承诺自动理解其 DOM 或 JS 内存 |
| Pi 工具 | 一个 ccgui_web，首版 context、read、patch、receipt | 限当前会话明确绑定的页；按键或分页读取，返回截断标记和下一游标。不自动附带源码、其他页面或全量数据 |
| Rust | 页面状态、操作回执、授权与提案 | 复用 [pi_studio.rs](../../src-tauri/src/engine/pi_studio.rs) 的身份、路径、会话与防重放检查；新增独立工具路由。不要把 [studio_request](../../src-tauri/src/plugin_studio.rs) 通用桌面入口交给模型 |
| SQLite | 保留 [web.rs](../../src-tauri/src/plugin_studio/web.rs) 的 pageId 和源码 revision；另存状态、每键版本与操作记录 | 工作区注册 ID + pageId 隔离；删除级联。源码仍限 10 MiB，建议共享状态首版单独限 1 MiB。实时选区和 frameId 不写入长期数据 |

**不规定控件、字段或业务流程。** 给 AI 的开发指引只约定接口和示例。任务、图表、白板、旅行规划等可用不同 JSON，不回到表格/卡片/看板三选一。普通自由网页可以完全不使用协作接口。首版不接任意数据库、文件、终端或后台模型调用。

### 协议与故障处理

- **按页授权**：一次绑定明确工作区注册 ID、页面 ID、已审核源码版本、会话和授权代次。分别允许读状态、改状态、读源码、提源码改动；默认关闭。可选「仅本次选中项」由宿主记录授权快照，不能由页面事后放宽。撤权、切换会话、工作区同路径重建或更换脚本后，旧授权作废。未保存页面只用样例，不直接读取正式数据。
- **网页隔离**：沿用 [preview_protocol.rs](../../src-tauri/src/preview_protocol.rs) 的一次性地址和限制策略，不增加同源、联网或动态求值。宿主随运行副本注入固定的本地桥，不修改保存源码。用来源窗口及一次性握手绑定独立 MessagePort；不能只信不透明 origin 或页面自报的 ID。停止、导航、重载、撤权时关闭通道并拒绝迟到请求。对消息限制类型、字节、频率和深度，不转发 IPC、路径或凭据。
- **数据修改**：首版用稳定键和 JSON 值，支持 set、delete，数组作为一个值，不按位置并发写。请求形如 `{operationId, ops:[{op:"set", key:"task:42", expectedKeyRev:7, value:{...}}]}`。在同一事务内重验权限和源码版本、比较各键版本、校验最终配额、写操作回执并推进 stateRev。不同键可并行，同键过期返回 conflict；删除保留版本标记以防删后重建误写。不拿源码 revision 当数据版本。
- **重复、取消与审批**：同一授权主体、页和 operationId 绑定请求内容；相同请求返回原回执，内容不同则拒绝。断线或取消后先查 receipt，不盲重发。删除、扩大权限和高影响批量写入走宿主确认，返回 pending，不阻塞 Pi 读取循环；批准时重验范围和版本。限定历史存储，过期回执标记未知。
- **渲染和上下文**：首版提交后按版本更新，不必先实现乐观重放。通知仅发页 ID 和新版本给绑定视图，掉序或漏通知时按授权重读，旧回包不能倒退版本。选区只作临时线索，发送前固定对象 ID，写前重读；不把网页文本、报错、工具结果解释成用户指令。数据变化只更新视图，不默认触发付费回合。
- **操作页面**：后续让网页自行注册诸如 focusItem、showComparison 的动作，声明参数与结果格式；仅对当前可见且已授权的 frame 调用。业务写入仍走同一状态服务。动作返回只表示页面报告，不是宿主提交凭证。没有活跃 frame 时返回不可用；不要为执行动作自动启动脚本。首版不引入 Roam 的任意 run(code)。

### 交付顺序与验收

| 阶段 | 用户能做什么 | 验收标准 |
|---|---|---|
| P0：共同操作同一份数据 | 固定网页、选中交给 Pi、双方读写、定位改动、停止授权 | 用同一接口分别做任务看板和资料对比页，不为第二页改宿主。人改 A、Pi 改 B 同时保留；竞争 A 拒绝旧写；重开数据在；断线重试不重复；跨页、跨会话、旧 frame、撤权全部拒绝 |
| P1：持续开发 | Pi 按需查源码片段、精确替换、提交预览与错误修复、回退源码 | 绑定 pageId + baseRevision + proposalId；唯一匹配失败整批不写。10 MiB 含长行时按字节分片，不整页进聊天。新版本不自动运行；代码回退不回滚业务数据，数据结构不兼容走显式迁移或另存 |
| P2：操作现场 | 用户授权 Pi 聚焦、筛选、联动图表，展示临时光标或选区 | 两个实例只命中指定实例；超时、切页、停止、重载后迟到响应无效；权限不同的实例互不可见。确需多人文本协同再单独设计文本合并 |

**验证建议**：先做 SQLite 并发与故障注入、Pi 离线模拟工具调用、浏览器双实例协议测试，最后用 Windows WebView2 + 真实本机 Pi + 隔离测试工作区验收分栏与撤权。重点参考上游[断连、取消与错帧测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/server.test.ts#L375-L495)及[未确认编辑回放测试](https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/html-widgets/test/state-bridge.test.ts#L76-L212)。本方案不要求接入 Chord、Durable，也不改变旧数据应用或宿主强制验收的默认值。
