# sync2 同步上游 v1.1.1

## PLAN

- 基线：sync2 `069a382ce`；上游 `c098aa162`（v1.1.1）。
- 工作区原本干净，已完成 merge-tree 预演；备份分支 `backup/sync2-before-v1.1.1-20260930`。
- 对 6 个冲突文件逐块语义合并；保留自动合并的上下游功能。
- 安装锁定依赖，验证构建、测试和 Cargo 依赖一致性，再提交。

## 能力保留矩阵

| 位置 | 上游能力 | Fork 能力 | 合并策略 |
| --- | --- | --- | --- |
| App.tsx | 宠物浮窗及运行时 | 内部标题栏、壁纸宿主 | 双方入口保留，浮窗与主界面隔离 |
| agent-thinking | 重试时静态可见状态 | 200ms/5fps 动画采样 | 静态变体使用上游逻辑，动态采样和星星延迟保留 fork |
| ConversationFooter | 队列移动 onMove | 底栏统一文字色 | 同时保留回调与样式 |
| GeneralSection | 外观卡片拆分、字体上传、缩放和设置锚点 | 壁纸、三种标题栏、完成通知 | 定制移入新的卡片结构，保留启动标题栏模式判断和设置保存入口 |
| globals.css | Windows 搜索框去焦点框 | 缓存壁纸和毛玻璃样式 | 双方规则完整保留，补齐独立规则闭合 |
| Cargo.lock | 新版依赖和主包版本 | notify-rust/rodio 依赖闭包 | 保留冲突中的 fork 依赖版本，Cargo 最小解析确认，不全量升级 |
| capabilities | 宠物浮窗事件、几何信息、拖拽和缩放 | 主窗口操作权限边界 | default 仅绑定 main，新增 pet-overlay 最小权限组，去除自动合并重复权限 |
| creator skill | 可被 CLI 发现的 frontmatter、生成 SDK 文档 | Windows 开发环境 | .gitattributes 固定该 skill 资源为 LF，不放宽 frontmatter 测试 |

## 验证

- `pnpm install --frozen-lockfile`：通过。
- `pnpm build`：类型检查和 Vite 构建通过；存在 CSS `::highlight` 优化器警告和大 chunk 警告。
- 新增 `GeneralSection.fork-merge.test.tsx`：3 项通过，覆盖壁纸保存保留并发字段、完成通知保存入口、三种标题栏及重启判断。
- `node --experimental-strip-types --test tests/*.test.ts`：40 项通过。
- `node --test tools/pi-sse-compat/sse.test.mjs`：31 项通过、3 项可选集成测试跳过。
- `pnpm plugin-skill:docs`：重新生成成功，生成物与源码一致的测试通过。
- `cargo metadata --offline --locked --format-version 1`：依赖补齐并最小解析后通过；未全量升级上游锁定依赖，清理不再使用的 windows 0.52.0 条目。
- `rustfmt --edition 2021 --check --config skip_children=true`：lib.rs、settings.rs、history/scanner.rs 通过，未重排无关模块。
- 全量 Vitest 首轮：210 个文件、1485 项；1475 通过、10 失败。失败原因：两个会话测试 mock 缺少上游新增 listPlanReviews（6 项）、宠物权限范围（1 项）、CRLF frontmatter（1 项）、CSS 规则段落顺序（1 项）、Skills 懒加载超时（1 项）。
- 逐项修复后定向复测：7 个不同文件、82 项全部通过（包含新增 3 项 GeneralSection 回归；native-window 在两个批次重复验证，不重复计数）。为两个旧 mock 补齐新 IPC；将搜索框规则放在 fork 时间线样式段之前；未放宽断言。SettingsPage 未修改，独立复测 14 项通过，保留 act 警告。未再执行整套 Vitest。
- 最终 `pnpm exec tsc --noEmit`：通过；工作区无未合并文件，冲突标记检查仅匹配资源文档原有分隔线。

## 限制

- `cargo check --locked` 被本机 Git Bash Perl 缺少 `Locale::Maketext::Simple` 阻断，失败于 openssl-sys 构建脚本；不能声称 Rust 编译或测试通过。未安装/更改本机 Perl。
- 未进行原生 UI、宠物浮窗拖拽、通知声音与壁纸的人工验收，未打包、部署或重启运行中的应用。
- `git diff --cached --check` 指出的 `src/features/chat/use-chat-sidebar.test.tsx:22` 尾随空格来自上游，未混入全仓格式清理。
