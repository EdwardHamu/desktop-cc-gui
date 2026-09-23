# sync2 上游同步记录

## 目标与计划

- 从 `origin/sync1`（`2832ff57f`，已含上游 v1.0.6）创建 `sync2`；不改动 `main`、`sync1`、`sync1.1`。
- 合入 `upstream/main`（`3c840509b`，v1.0.9；merge-base `66a48fc4c` = v1.0.6），共 132 个上游提交。
- 先 `git merge-tree --write-tree --name-only` 预览，13 个冲突文件逐处语义合并，禁止整文件 ours/theirs。
- 规则：Fork 定制（毛玻璃、壁纸、内部标题栏、完成提醒、devtools、停用引擎过滤）与上游新功能同时保留；版本号与 `Cargo.lock` 跟随上游。
- 仅本地合并提交，不推送、不部署。

## 能力保留矩阵

| 位置 | 上游能力 | Fork 能力 | 合并方式 |
| --- | --- | --- | --- |
| `.gitattributes` | `agent-catalogs/**` 全部固定 LF（manifest 哈希） | `curated-skills/**/*.md`、`agent-catalogs/**/*.md` LF | 上游规则覆盖 fork 的 agent-catalogs 子集；保留 curated-skills 规则 |
| `src-tauri/Cargo.toml` | v1.0.9、`macos-private-api`（cu_overlay 透明窗口）、computer-use 依赖 | `devtools` feature、notify-rust/rodio | tauri features 取并集 `protocol-asset, devtools, unstable, macos-private-api` |
| `src-tauri/Cargo.lock` | 上游锁（v1.0.8 主包、rmcp/xcap/enigo 等） | notify-rust 4.12.0、rodio 0.21.1 及其传递依赖 | 以上游锁为底，cargo 最小解析补回 fork 依赖（+14 包：alsa、cpal、rodio、notify-rust、mac-notification-sys、tauri-winrt-notification 等），主包版本同步为 1.0.9；未升级任何上游已锁依赖 |
| `src-tauri/tauri.conf.json` | CSP `img-src` 放开 `https:`（会话全文搜索/远程图片） | CSP `media-src`（工作区壁纸视频） | `img-src` 取上游（`https:` 已涵盖 hm.baidu.com），追加 fork 的 `media-src` |
| `src-tauri/src/lib.rs` | `creator_skill`、`cu_overlay` 模块；窗口构建器 rustfmt 重排 | `completion_notifications` 模块；内部标题栏 `decorations(!internal_titlebar)` | 模块全部保留并按 rustfmt 字母序排列；窗口构建采用上游格式 + fork 的 internal_titlebar 逻辑 |
| `src-tauri/src/history/scanner.rs` | 仅 rustfmt 重排 discover 链；新增扫描后 `search::spawn_index` | 停用引擎过滤（按引擎 `enabled()` 分支收集） | 保留 fork 过滤分支；上游 FTS 索引调用经三方合并自动保留 |
| `ai-chat/engine-model-panel.test.tsx` | 渠道下拉/过滤/推理强度测试（add/add） | EngineFlyout 共享玻璃测试（add/add） | 同名文件双方新增：上游测试原样保留；fork 测试原样迁至 `engine-flyout-glass.test.tsx` |
| `ai-chat/sidebar-chrome.tsx` | `data-tauri-drag-region="deep"`（移除自绘拖拽） | `chat-glass-surface relative … bg-transparent` | 拖拽属性取上游，样式保留 fork 玻璃类 |
| `features/chat/ChatPage.tsx` | `CHAT_MIN_WIDTH` 移入 `panel-layout.ts`；新浏览器入口受 beta 开关控制 | 非 mac 标题栏分隔线；标题栏 `trafficLightInset={sidebarCollapsed}` | 删除本地 `CHAT_MIN_WIDTH`，保留 fork `NEEDS_TITLEBAR_HAIRLINE`；`onNewBrowser` 取上游 beta 条件；不重复 `trafficLightInset` prop（沿用 sync1 约定） |
| `features/chat/ChatSidePanel.tsx` | 远程窄屏浮层 `overlay`（absolute + shadow） | `chat-glass-surface … bg-transparent` | 定位类按 overlay 切换 absolute/relative，玻璃类常驻（伪元素只需定位容器） |
| `features/chat/components/MessageTimeline.tsx` | `ScrollControl` 替换 `ScrollToBottomButton`；时间线搜索栏 | 对称留白 + `scrollbar-gutter: stable both-edges` | 采用上游控件与搜索栏；滚动容器保留 fork 对称 gutter 布局 |
| `src/i18n/en.ts`、`zh.ts` | `diagnostics` 文案块 | `completionNotifications`、`windowTitleBar` 文案块 | 同一位置双方新增顶层键，三块全部保留 |

其余 517 个上游改动文件由 Git 三方合并自动接入（含 AGENTS.md、README、settings、capabilities 等）。

## 验证

环境：Linux x86_64，Node v22.23.2（Node 20 缺 `Promise.withResolvers` 会导致 17 项假失败），pnpm 10.29.3。

- `pnpm install --frozen-lockfile`：通过。
- `pnpm exec tsc --noEmit`：0 错误。
- `pnpm exec vite build`：通过，仍有大 chunk 警告（与 sync1 相同）。
- `vitest run src/features/chat src/components/application/ai-chat src/features/browser src/components/base/image-lightbox src/i18n`：73 个文件、514 项全部通过（含迁出的 `engine-flyout-glass.test.tsx`）。
- 全量 `vitest run`：183 个文件、1208 项，1207 通过、1 失败。
  失败项 `window-chrome/native-window.test.ts` 读取被 `.gitignore` 忽略的 `src-tauri/gen/schemas/desktop-schema.json`（仅 Tauri 构建生成）；在未合并的 `origin/sync1` 上同样失败，与本次合并无关。
- `node --experimental-strip-types --test tests/*.test.ts`：39 项通过，0 失败/跳过。
- `cargo metadata --offline --locked --format-version 1`：通过，锁文件与 Cargo.toml 一致。
- `rustfmt --edition 2021 --check`：`history/scanner.rs` 干净；`lib.rs` 自身干净（其子模块中存在上游原有格式差异，未处理）。
- `git diff --cached --check`：冲突解决文件无空白问题；报出的尾随空格/EOF 空行均来自上游原文件，未改动。
- 残留冲突标记检查：0。

## 未覆盖/限制

- Rust 未编译：沙箱缺 webkit2gtk-4.1 / gtk+-3.0 / libsoup-3.0 / alsa / dbus 开发包，内存仅 1 GB；`cargo check`/`cargo test` 需在本机执行（建议 `cargo test history:: --lib`）。
- 未做 Windows/macOS/Linux 原生窗口、毛玻璃、壁纸、完成提醒声音的手工验收。
