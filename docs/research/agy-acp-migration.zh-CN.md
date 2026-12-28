# agy 双向 ACP 对话：迁移协议实测（2026-12-28）

Windows，Antigravity ACP Server 1.6.4，ACP v1。结论仅覆盖这次独立 CLI 实验，不表示桌面端已接好。表单、权限和取消另见[此前的 ACP 交互实验](./agy-headless-hud-2026-12-28.zh-CN.md#ACP-交互专项实测2026-12-28)。

**同一条会话连接即可拿到上下文和回合用量。** 本次每个有模型用量的回合都先发 `usage_update`，再在 `session/prompt` 结果中重复同一份用量。不能相加。缓存命中那一轮显示：**输入不含缓存读取，输出已含思考**。独立的 `/usage` 会话汇总逐项验证了这一点。

## 边界和复现条件

- 在当前用户私有临时目录创建空工作区和独立数据目录；`--gemini-dir` 指向相对用户目录的临时路径，`--app-data-dir isolated`，仅对子进程将 `ANTIGRAVITY_HOME` 指向对应的独立数据目录。启动 `agy acp --stdio --include-default-customizations=false --disable-telemetry` 并附上述目录参数。不读、复制或展示凭据，不改全局设置，不枚举旧会话。
- 仅临时 settings 指定 `toolPermission: "request-review"`，`permissions.ask` 包含 `command(*)`、`write_file(*)`。所有会话请求均传绝对空工作区路径 `cwd` 和 `mcpServers: []`。临时客户端对权限请求只会回 cancelled、对表单只会回 cancel、对其他反向调用回不支持；本次没收到工具请求。
- `initialize` 使用 `protocolVersion: 1`、`clientCapabilities: {elicitation:{form:{}}}`。先新建空会话观察能力，再在独立新会话完成三次简短问答和一次裸 `/compact`，其余步骤仅恢复此测试会话、设置选项及一次 CLI 文档注明不调用模型的 `/usage`。以下仅保留脱敏字段和数据。
- `initialize.result.agentCapabilities._meta.antigravity.turnUsage` 和 `systemPrompt.append` 是能力布尔值，本次均为 true。初始化不提供用量数值。会话结果的 `_meta.antigravity.tier` 才是套餐数据；用量另走下述路径。

## 用量：按会话更新窗口，按回合去重

第二次问答的 `session/update` 通知，摘取 `params.update`：

```json
{
  "sessionUpdate": "usage_update",
  "used": 13849,
  "size": 1048576,
  "_meta": {
    "antigravity": {
      "turnUsage": {
        "inputTokens": 2200,
        "outputTokens": 35,
        "cachedReadTokens": 11614,
        "cachedWriteTokens": 0,
        "thoughtTokens": 29,
        "totalTokens": 13849
      }
    }
  }
}
```

随后同一 prompt 的 `result.stopReason` 为 `end_turn`，`result.usage` 与上面 `turnUsage` 字段、数值相同。其余三轮也是如此。本次观察两帧间隔约 3–11 ms，三个问答回合的更新均在末个回答文本块之后，非逐字实时报数。这不是协议时序保证。

| 阶段 | used | inputTokens | cachedReadTokens | cachedWriteTokens | outputTokens | thoughtTokens | totalTokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 新会话初始 | 0 | — | — | — | — | — | — |
| 识图 | 13730 | 13671 | 0 | 0 | 59 | 53 | 13730 |
| 同进程追问 | 13849 | 2200 | 11614 | 0 | 35 | 29 | 13849 |
| 重启 load | 13849 | — | — | — | — | — | — |
| 裸 /compact | 16303 | 14964 | 0 | 0 | 1339 | 576 | 16303 |
| 重启 load | 16303 | — | — | — | — | — | — |
| 压缩后续问 | 15036 | 14950 | 0 | 0 | 86 | 80 | 15036 |
| 四轮逐字段合计 | — | 45785 | 11614 | 0 | 1519 | 738 | 58918 |

- 所有窗口 `size` 均为 1048576。表中「—」表示没有该项，并非 0。初始和 load 的窗口通知没有 `turnUsage`。窗口是快照，可增可减；本次单次调用样本中的 `used == totalTokens` 不能推广为换算公式，尤其不能把它当成会话累计。
- 再开进程 `session/resume` 后单独发送 `/usage`。返回 `agent_message_chunk` 文本中的 Context 为 **15036 / 1048576**，Total 为 **58918**，input 45785、cache read 11614、output 1519（其中 thinking 738），与上表合计一致。结果仅 `{"stopReason":"end_turn"}`，没有 `usage`。这只是独立对账，不建议解析本地化文本或把账户信息当作遥测转发。
- 缓存命中回合：`2200 + 11614 + 35 = 13849`，不是 `2200 + 35`，也不另加 29。若目标字段定义为「包含缓存的总输入」，本例应填 13814；若字段分列未缓存输入和缓存读，则填 2200 和 11614。**本次所有缓存写均为 0**，不能证明非零时如何计入总数；应保留原字段，优先使用上游总量。
- 建议同会话、同待决 prompt 以更新帧展示回合快照，以结果帧核对或补缺，只结算一次。缺少回合明细不能清空已有计数；恢复时不要把历史窗口当成新回合。多次工具调用中的增量或累计语义、取消时是否保留部分用量尚未实测。未见 `cost`，不据此推算费用或账户限额。

## 模型与思考：ID、别名与恢复

- 新建结果同时有 `models.currentModelId = "gemini-helium-high"` 与 `configOptions` 中的 `model = "gemini-helium"`、`thought_level = "high"`、`mode = "default"`。本次可选模型为 Helium、Hydrogen，两者均有 low、medium、high、xhigh；实际按当前 CLI 返回值，不应硬编码。
- 依次调用 `session/set_config_option`，参数为 `{sessionId, configId:"model", value:"gemini-4-hydrogen"}`，再以 `configId:"thought_level", value:"low"` 调用。两次都返回 `result.configOptions`，并异步发 `config_option_update`。第一次模型切换仍为 high，第二次才变 low。应先等模型设置成功，再依据新选项设思考等级。
- 兼容路径 `session/set_model` 传 `{sessionId, modelId:"gemini-4-hydrogen-medium"}` 返回空对象，随后通知明确拆为 Hydrogen + medium；再设 low 成功。另一次无模型对照中，`set_config_option` 的 model 也接受该完整 ID，结果同样拆为两项。通知可能在下一个请求发出后才到，勿把上一条通知当下一请求的成功回执。
- 失败对照：显示名 Extra 对应值是 **xhigh**。传 `thought_level = "extra"` 返回 JSON-RPC **-32602**，改传 `"xhigh"` 成功。使用选项原值，不按本地化显示名猜测。
- 独立空会话追加核对：不发送 prompt，依次用 `session/set_config_option` 设置 `mode` 为 `accept-edits`、`plan`、`default`，三次均返回相符的 `configOptions`。`default` 仍受本机权限策略影响，不保证每次都询问。
- 重启后的 `session/load` 和 `session/resume` 在本实验均重新给出默认 Helium high，即使上一轮配置为 Hydrogen low。需要保持界面选择时，在恢复成功后核对配置、必要时重设，再发 prompt。这里验证的是 CLI 配置回执，不是底层模型路由追踪。

## 提示、图片、恢复和压缩

1. `session/new` 的 **params** 传 `_meta.antigravity.systemPrompt.append` **字符串**，要求回复前加测试标记 A，不使用工具。首轮 `session/prompt.params.prompt` 是文本块后接 `{"type":"image","mimeType":"image/png","data":"<裸 base64>"}`，图片为内存生成 64×64 纯绿 PNG。用户文本仅问颜色，没有提供答案或标记。返回标记 A 和 green。第二轮不带图，回答仍一致。
2. 重启后 `session/load` 传原测试 ID、原 cwd、空 MCP 列表和改为标记 B 的同路径追加提示。**load 响应之前**即收到前两轮的 `user_message_chunk` 和 `agent_message_chunk`，本次未见图片块；不能靠回放还原原附件。响应后约 71 ms 收到窗口快照。应在发出 load 前就隔离回放，保留配置、套餐、窗口等状态，不把旧正文追加到新回答。
3. `available_commands_update` 含 compact。按原生入口发送唯一文本块 `/compact`，不加前置说明。约 6.9 s 后先收到用量，再收到 `end_turn` 和 `usage`；**没有回答正文**，也没有工具请求。窗口当时从 13849 升到 16303。不能以正文非空、窗口下降或归零作为命令成功条件。官方说明只有开头的命令才触发压缩，追加用户文本会变为压缩后继续执行。
4. 再重启 load，回放多一个用户文本块，仍没有单独的压缩回答。设置 Hydrogen low，询问第一轮图片颜色，不再附图；得到标记 B 和 green，窗口降到 15036。这证明恢复、追加提示、压缩后续问在该样本有效，并不证明图片二进制被完整回放或所有历史无损。后续 `session/resume` 无正文回放，本次观察期内也没收到窗口更新；再次 `session/load` 则有回放和 15036 的窗口快照。

## 协议资料与验证边界

- [Antigravity CLI ACP](https://antigravity.google/docs/ide/extensions/acp/)：选项、命令和会话恢复；[原生 /compact](https://antigravity.google/docs/commands/compact/)：触发位置和继续执行语义。
- [ACP v1 schema](https://agentclientprotocol.com/protocol/v1/schema) 和 [Session Context Size and Cost](https://agentclientprotocol.com/rfds/session-usage)：窗口和可选累计成本。另见 [Token Usage 草案](https://agentclientprotocol.com/rfds/token-usage)：其提出的 `token_usage`、`cumulativeUsage` 不是这次 agy 的实测帧，不能照搬新草案的缓存口径解释旧字段。
- 本次只核对协议，不覆盖应用 IPC、UI、其他 CLI 版本、非零缓存写、多模型混合工具回合、长会话、网络故障、取消重试或实际账单。文中的数值和帧可作脱敏适配器回归样本，无需在自动化测试中连接真实账户。
