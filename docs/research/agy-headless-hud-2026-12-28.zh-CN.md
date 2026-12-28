# agy 非交互模式 HUD 数据实测（2026-12-28）

Windows，agy 1.6.4，已配置 agy-hud 0.1.10，仓库 main @ d1997c6e6。以下是本机当前登录环境的短会话观察，不代表所有模型、订阅或 CLI 版本。

## 结论

保留现有对话协议。账户配额可以独立查询；会话上下文和套餐有 ACP 快照，但不是 print 运行中的持续推送。未获得费用数据。无需读凭证、扫描进程、请求私有服务、改写全局配置或解析插件渲染文本。

| 目标 | 实测路径 | 边界 |
| --- | --- | --- |
| 5 小时和每周剩余配额 | `agy usage --json` → `command.data.groups[].buckets[]` 的 `id`、`window` 和 `remaining_fraction` | 本次只有 gemini-5h 与 gemini-weekly；按 ID 而非数组顺序，0 是有效值，不补造其他配额池 |
| 重置倒计时 | 两项 `reset_time` 均含时区，可解析且在未来 | 本地计算剩余时间，到期等待刷新，不能自动当成 100% |
| 订阅套餐 | `agy acp --stdio` → `session/load` 返回的 `result._meta.antigravity.tier.name` 和 `id` 均非空 | 厂商扩展，不是标准必填字段；初始化的同名布尔值只是能力声明 |
| 上下文 | ACP 加载后 `session/update` 中的 `usage_update` 给出 `used`、`size` | 只验证了已结束的本次测试会话，不能等同于 agy-hud 的输入侧占用 |
| 费用 | print、usage、恢复会话的 ACP 与 TUI 均未见可用费用 | 文档的 `cost.total_usd` 是可选标价估算，不等于账单；缺失不显示，不写成零 |

## 实验与反例

1. 在用户私有临时空目录复用 `src-tauri/src/engine/agy.rs` 参数：`agy --output-format stream-json --print-timeout 60m --disable-slash-commands --mode accept-edits --add-dir <空目录> --print <仅回复 OK 的短提示>`。使用默认模型，不传项目内容。第二个真实回合在独立新会话加 `--settings` 内联 JSON，仅将 statusLine.command 指向临时字段探针。两个回合均 SUCCESS，均为 1 个 init、3 个 step_update、1 个 result，stderr 为空。两处 usage 有 input_tokens、output_tokens、thinking_tokens、cache_read_tokens、total_tokens。未观察到 context_window、quota、plan_tier 或 cost。第二次未触发探针。两个 result 分别报 17,614 和 17,616 总 Token，不等于收费金额。
2. 不传禁用斜杠命令参数，对首个测试会话单独执行 `--conversation <测试 ID> --output-format json --print /context`（plan 模式）。两次 CLI 均退出 2，明确报错 “/context is not available in print mode”，Token 为零。加回禁用参数只会把字面量交给模型。
3. 三次独立 `agy usage --json` 均 SUCCESS，模型 Token 计数为零。进程调用耗时约 5.38、5.72、5.29 秒（前两次与其他探测并行，非基准）。用量看 command.data，不看外层全零的 usage。不要阻塞发送、逐 Token 调用或按秒轮询。官方注明 API key 登录不可用。
4. 正对照：使用同一 --settings 探针，以交互 TUI 恢复首个已完成测试会话，不再发模型消息。探针收到 5 个回调，其中 4 个匹配会话。首帧未绑定；随后输入 24,185，窗口先为 512,000，后为 1,048,576，used_percentage 仍是 4.7236%，最后有 Gemini 双配额，未见套餐或费用。后期输入除以窗口约 2.31%，与百分数字段不同。回调可能含账户及路径信息，不能保存或转发原始载荷。
5. ACP 在同一个已结束的测试会话上执行 initialize → session/load（原 cwd，空 mcpServers）→ /usage，返回上下文和配额文字。再做两次仅加载对照，不发 prompt，也能收到结构化套餐和 usage_update。启动至加载约 2.96、2.50 秒，更新分别晚约 216、124 ms，均为 17,614 / 1,048,576（约 1.68%）。该值与此次 print 总量相同，但与 TUI 不同，不能据此推导长对话或压缩后的公式。加载会回放历史消息，不是轻量查询；仅允许用户选定的会话，不能把回放重新插入聊天，也不建议与活跃 print 并发接管。

仅记录字段、数值校验与脱敏计数；未修改项目运行代码。测试前后 agy 全局设置、插件清单、脚本和 HUD 状态文件的大小和修改时间不变；未生成插件配额缓存。CLI 自身可能保留测试会话和正常运行日志。未覆盖 ACP 新模型回合、第三方模型、多账户、长期压力测试或实际账单。

## 交互选项的边界

本次未改变 `--print --output-format stream-json` 对话路径。按下列官方 Headless 文档的 Permissions in headless mode 章节，授权由策略决定；需要确认且无法取得批准的工具可能被拒绝，CLI 仍可能正常结束。项目中 `src-tauri/src/engine/agy.rs` 没有为当前回合保留可写 stdin，也没有把普通文本中的序号映射为请求 ID。模型给出的普通选项可在下一轮文字回复，不能把它当成授权回执。

`QuestionDock` / `QuestionCard` 可作为表单展示层。后续专项已确认需要让实际承载回合的 ACP 连接双向通信；`agy_snapshot.rs` 仍只负责只读投影，不能拿它回复另一个进程的提问或审批。

## ACP 交互专项实测（2026-12-28）

Windows，agy 1.6.4，默认模型，ACP v1。独立临时目录下启动 `agy acp --stdio --include-default-customizations=false`，只用新建测试会话及其恢复，`mcpServers: []`。以下是实际模型回合，不是回放夹具；未修改应用对话协议或快照读取器。

### 提问与选择

| 对照 | 实际帧与结果 |
| --- | --- |
| 不声明表单 | 同一单选提示产生普通文字和工具状态（末次 pending），无服务端请求，prompt 已 end_turn。不能凭 pending 或文字造出可提交卡片。 |
| 初始化声明 `clientCapabilities: {elicitation:{form:{}}}` | 收到 `elicitation/create`，含 sessionId、toolCallId、mode、message、requestedSchema。单选 q1 为 string，oneOf 为 Amber/Indigo，const 分别是字符串 "1"/"2"。 |
| 单选 | 以原 JSON-RPC id 回复 `result: {"action":"accept","content":{"q1":"2"}}`，工具从 pending 回到 in_progress、completed，模型确认 CHOSEN Indigo，原 prompt 的 stopReason=end_turn。 |
| 多选 | q1 为 array，items.anyOf 含三个选项。回复 `{"action":"accept","content":{"q1":["2","3"]}}`，复测模型确认 Indigo 和 Blue，end_turn。 |
| 等待取消 | 表单到达后保持 1.3 秒，发送 session/cancel 通知并用表单原 id 回复 `{"action":"cancel"}`。约 16 ms 后原 prompt 返回 cancelled，无回答文字；工具仍曾报告 completed，不能用它判定用户已选。 |
| 恢复 | 同进程同会话下一轮正常返回测试标记并 end_turn。退出后另启进程 session/load，历史工具为 completed，没有重发旧表单，新一轮正常。这里验证的是主动取消后续聊，不是挂起时崩溃重启或恢复未提交选项。 |

选项显示 title，提交原始 const 和字段名，不能按显示顺序猜值。还观察到可补充文本的 `q1_other`，这与 OMP 的 `__other` 后缀不同，未实测自由输入。仅当前连接、会话、回合及未决 RPC id 同时匹配时才允许提交；取消或断开后应丢弃过期点击，不能把历史工具回放重新挂为请求。未测试重复或迟到响应注入、URL 表单、计划审批或其他账号。

### 工具权限不是提问

- 本机已有自动放行策略。默认 ACP 会话、显式 session/set_mode 为 default 或 plan、尝试会话级 --settings、仅设置 ANTIGRAVITY_HOME 时，固定 echo 或临时文本写入未产生审批帧，不能从 mode 或 end_turn 推断用户批准。另一次误用 `--settings` 的 agentMode=default 被 CLI 在启动时拒绝，不计作模型回合。
- 可复现的正对照：在用户目录下建临时目录，用 `--gemini-dir <临时目录名> --app-data-dir isolated` 指向独立数据目录，同时把 ANTIGRAVITY_HOME 指向该目录；仅临时 settings.json 指定 `{"toolPermission":"request-review","permissions":{"ask":["command(*)","write_file(*)"]}}`。不复制凭据。请求固定无副作用的 `echo ACP_NOOP_71`，收到 **session/request_permission**，带 sessionId、toolCall（含 toolCallId、kind、args、rawInput）、options[]（optionId、name、kind）。本例提供 allow_once、reject_once。不可假定 kind 就是 optionId。
- 拒绝：回复原请求 id，result 为 `{"outcome":{"outcome":"selected","optionId":"<本次 reject_once 对应的 ID>"}}`。工具 pending → in_progress → failed，原 prompt **end_turn**，无回复正文。可见 end_turn 不代表执行成功。
- 等待取消：挂起约 1.3 秒，发 session/cancel 和原请求的 `{"outcome":{"outcome":"cancelled"}}`。约 7 ms 后 prompt 返回 cancelled，工具 failed。同进程下一轮正常回复，未再次审批。重启后 session/load 回放 failed 工具，新一轮正常，未重发审批。
- 仅允许一次：确认会话匹配、首个请求、execute、args 和 rawInput 的 CommandLine 都精确等于固定 echo，且 allow_once 选项 ID 唯一，才回传该 ID。工具 pending → in_progress → completed，模型回复 EXECUTED，原 prompt end_turn。没有开启永久授权。

以上耗时均为单次观察。全局 settings.json 大小、修改时间未变；常规数据目录下的测试会话及运行日志可能由 CLI 保留。未访问既有用户会话。当前应用依然使用 stream-json，未接入新的选择控件或修改权限策略。

## 官方资料

- [Antigravity ACP：提问、权限与模式](https://antigravity.google/docs/ide/extensions/acp/)
- [ACP v1 表单能力与响应](https://agentclientprotocol.com/protocol/v1/elicitation)
- [ACP 工具权限](https://agentclientprotocol.com/protocol/v1/tool-calls) 和 [回合取消](https://agentclientprotocol.com/protocol/v1/prompt-turn)

- [Headless 输出与 usage](https://antigravity.google/docs/cli/headless/)
- [CLI 参考：会话级 --settings](https://antigravity.google/docs/cli/reference/)
- [账户配额与 ACP /usage](https://antigravity.google/docs/cli/commands/usage/)
- [交互式 /context](https://antigravity.google/docs/cli/commands/context/)
- [TUI 状态栏字段与成本口径](https://antigravity.google/docs/cli/statusline/)
- [AI credits 是账户积分，不是会话美元费用](https://antigravity.google/docs/cli/commands/credits/)
