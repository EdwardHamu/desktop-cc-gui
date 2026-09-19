# Pi SSE 兼容扩展

## 结果与适用范围

为 Pi CLI 的 `openai-responses` 流增加缺失 SSE 空行的兼容处理。默认仅作用于 Provider ID **`jizhi-gpt`**，不修改 Pi 本体、全局 fetch、GUI、模型地址或凭据。

已核对用户机器安装的 `@earendil-works/pi-coding-agent 0.85.1`：
- 扩展 API 支持 `pi.registerProvider(provider)`。
- Pi-AI 请求选项支持 `fetch`，Responses 适配器确实将其传给 OpenAI SDK。
- `after_provider_response` 仅提供状态码与响应头，不是修改响应体的接口。

使用 Provider 包装器保留原 Provider 的目录、认证与方法接收者，委托原有 `stream` / `streamSimple`，只为目标 API 的请求传入兼容 fetch。其他 API 不改动。开启兼容时目标请求指定 SSE，不适用于 WebSocket。

## 文件与临时加载

仓库目录：`tools/pi-sse-compat/`。运行文件需要一起保留：

```text
index.ts        Pi 扩展入口与命令
provider.mjs    Provider 包装器
sse.mjs         原始响应流修复
sse.test.mjs    离线测试；运行插件不需要此文件
```

从仓库根目录运行，继续使用你原来的模型选择方式：

```powershell
pi -e ./tools/pi-sse-compat/index.ts
```

或使用绝对路径：

```powershell
pi -e "E:/Code/pj/desktop-cc-gui/tools/pi-sse-compat/index.ts"
```

在 Pi 中输入：

```text
/sse-compat status
/sse-compat off
/sse-compat on
```

状态显示注册的 Provider、处理过的 SSE 响应数、补入的空行数以及未找到的 Provider ID。`off` / `on` 从下一次请求生效，不改写进行中的流。无 UI 的 JSON/RPC 模式不向 stdout 打印状态。

**注意 ID 必须与配置中的 Provider ID 一致，不一定等于界面显示名。** 找不到 `jizhi-gpt` 时扩展不会改动其他 Provider。可在启动前设置其他 ID，逗号分隔：

```powershell
$env:PI_SSE_COMPAT_PROVIDERS = "jizhi-gpt,another-provider-id"
pi -e ./tools/pi-sse-compat/index.ts
```

Bash：

```bash
PI_SSE_COMPAT_PROVIDERS='jizhi-gpt' pi -e ./tools/pi-sse-compat/index.ts
```

未设置变量时默认 `jizhi-gpt`；设为空字符串时不注册任何 Provider。

### 如需长期安装（本次未执行）

将 `index.ts`、`provider.mjs`、`sse.mjs` 放入同一个目录：

```text
~/.pi/agent/extensions/pi-sse-compat/
```

然后重启 Pi。不要只复制 `index.ts`，也不要同时全局安装和使用 `-e` 加载同一扩展。不要覆盖已有同名目录。

### 回退

- 临时禁用：`/sse-compat off`。
- 完全回退：退出 Pi；下次启动省略 `-e`。如手动全局安装过，则移走该扩展目录并重启。
- 本次没有自动全局安装、修改现有扩展、提交或推送。

## 修复规则

只对成功且 Content-Type 为 `text/event-stream` 的响应处理。在 OpenAI SDK 消费响应体之前，流式补入缺失的空行，例如：

```text
event: response.created
data: {"type":"response.created","response":{"id":"r1"}}
event: response.in_progress
data: {"type":"response.in_progress","response":{"id":"r1"}}
```

变成：

```text
event: response.created
data: {"type":"response.created","response":{"id":"r1"}}

event: response.in_progress
data: {"type":"response.in_progress","response":{"id":"r1"}}
```

判定限定为：
1. 前一段 data 能完整解析为对象，且 `type` 以 `response.` 开头。
2. 遇到下一条 `event: response.*` 时，前一事件已有与 JSON type 匹配的 event 头；或遇到下一条独立完整的 Responses JSON data / `[DONE]`。

不会对每条 data 直接加空行，不会根据字符串中的 `event:`、`data:` 或大括号切割。不改动 JSON 文本、工具调用参数或文本 delta。支持合法多行 JSON、心跳、LF/CRLF/CR、跨字节 UTF-8、流式输出和消费者取消。移除 BOM 与标准 SSE 解码一致。

请求 URL、请求体、headers、signal 与回调继续交给原适配器。HTTP 错误、非 SSE、无 body 的响应原样返回；读取失败和网络异常继续抛出。沿用 SDK 原有重试策略，不额外重试或自动重放请求，以免重复生成/工具调用。转换后的响应去掉失效的 content-length/content-encoding，保留其他响应头和状态。

## 边界与限制

- 这是 **Responses 协议专用启发式兼容层**，不是任意 SSE 协议的重写器。在通用 SSE 中，重复 event 字段也可能是合法的覆盖语义；本扩展只在选定 Provider 的 Responses 请求中按事件边界解释上述特征。
- 不修复单个 data 行内直接拼接的多个 JSON、JSON 内部损坏、被截断的数据、缺少最终终止空行、或不满足上述识别条件的其他格式。
- 无 event 头且下一段 JSON 自身又跨多行的合并情形不作猜测性拆分。
- 单行或一个待识别事件的 data 累积上限为 16 × 1024 × 1024 个 JS 字符单位；超过时明确报错，不无限积累、不丢数据后假装成功。
- 不接管 deferred 请求、WebSocket、其他 API 或独立进程。
- 注册发生在 session_start / model_select。若另一个扩展随后重新注册同一 Provider，可能覆盖本扩展；不要同时让多个扩展接管同一 Provider。重启加载后用状态计数确认请求确实经过兼容层。
- 最新公开文档可能变化；本次对照并测试的版本是 Pi **0.85.1**。旧版 `@mariozechner/*` 或不支持 fetch 注入的版本不在验证范围内。
- 正常 SSE 在同一个网络 chunk 包含多个事件完全合法，本身不是错误。若原始响应分隔正确而错误发生于其他环节，本扩展不保证能解决。

## 验证记录

用户机器 Windows / Node **v24.12.0** / Pi **0.85.1**：

**34 项测试全部通过，0 失败、0 跳过。**

覆盖：合并事件、每个双分块字节位置、逐字节 Unicode/CRLF/CR、正常多事件、多行 JSON、心跳、工具参数、data-only、DONE、非目标数据、截断保持、请求透传、HTTP 错误、取消、AbortError、并发隔离、增量输出、Provider 委托及扩展生命周期模拟。

另外使用机器上实际安装的组件做离线集成验证：
- **OpenAI SDK**：原始合并样本触发 JSON SyntaxError；修复后还原三个对象。测试日志中的一次解析错误是该基线断言的预期输出。
- **Pi Responses 适配器**：模拟 fetch 返回合并事件，最终正确输出 `你好🙂` 和工具参数 `{ "x": 1 }`；onPayload/onResponse 均正常触发。
- 扩展 TypeScript 入口对照已安装 Pi 类型，严格模式 `tsc --noEmit` 通过；辅助 MJS 由行为测试验证，未宣称对 JS 做严格类型检查。

普通离线测试：

```powershell
node --test tools/pi-sse-compat/sse.test.mjs
```

包含已安装 SDK、适配器与 TS 入口测试（Node 24）：

```powershell
$env:PI_SSE_TEST_PI_ROOT = "C:/Program Files/nodejs/node_modules/@earendil-works/pi-coding-agent"
node --test tools/pi-sse-compat/sse.test.mjs
```

不设置 PI_SSE_TEST_PI_ROOT 时，三个安装环境相关测试会明确跳过。

**未验证：真实 jizhi-gpt 服务请求、真实交互 Pi 会话端到端、其他扩展冲突及其他 Pi 版本。** 没有读取或使用真实 API 密钥，没有向模型服务发请求。尚未抓取用户故障的原始 HTTP 字节，因此不能据此判定问题一定来自网关而非其他传输环节。

建议先用 `-e` 临时加载，发送一次最小消息，再执行 `/sse-compat status`：如果请求成功且补入空行数增加，说明兼容路径在该请求中生效；若 streams 一直为 0，先核对 Provider ID、API 类型和扩展注册顺序。

## PLAN 与接口依据

计划：核实安装版本和原始流注入点 → 独立 Provider 包装与有界流修复 → 离线回归/SDK 回放 → 临时加载和回退说明。未修改桌面客户端业务代码。

参考：
- https://pi.dev/docs/latest/extensions
- 已安装 Pi 的 `dist/core/extensions/types.d.ts`、`dist/core/provider-composer.js`、`dist/core/model-runtime.js`。
- 已安装 Pi-AI 的 `dist/types.d.ts`、`dist/models.d.ts`、`dist/api/openai-responses.js`。
- 已安装 OpenAI SDK 的 `core/streaming.mjs`。
