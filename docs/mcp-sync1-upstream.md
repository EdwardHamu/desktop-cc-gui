# sync1 上游同步记录

## 目标与计划

- 从本地 `main`（`627f88b98`）创建 `sync1`；保留原 `main` 和已有 `sync1.1`。
- 合入本次 fetch 获取的 `upstream/main`（`66a48fc4c`，v1.0.6）。
- 先执行 `git merge-tree --write-tree --name-only`，再逐处语义合并，禁止整文件 ours/theirs。
- 验证构建、相关前端/流式回归、Rust 历史扫描及发送链路，记录实际覆盖与限制。
- 完成后仅提交和推送 `sync1`，不修改远端 `main`，不部署。

## 能力保留矩阵

| 位置 | 上游能力 | Fork 能力 | 合并方式 |
| --- | --- | --- | --- |
| `src-tauri/Cargo.toml` | v1.0.6、浏览器所需 unstable feature | devtools feature | 同时保留 protocol-asset、devtools、unstable |
| `src-tauri/src/history/scanner.rs` | discovery 模块拆分及既有发现测试 | 停用引擎过滤、OpenCode/Codex 回归 | 保留 discovery 结构；过滤及两个 gather_candidates 测试仍归扫描管线；补回 SessionFile 导入 |
| `src/features/chat/ChatPage.tsx` | 浏览器页签入口 | 原生标题栏和侧栏收起布局 | 加入 onNewBrowser；保留本地 trafficLightInset 单一属性，避免重复 prop |
| `src/features/chat/components/ConversationFooter.tsx` | 文件拖入覆盖提示 | footer 字体/前景色 | 同时保留提示与 conversation-footer-text 样式 |
| `src/features/chat/components/MessageTimeline.tsx` | 图片预览及长消息宽度限制 | 居中玻璃面板、对称留白和 scrollbar gutter | 外层使用 w-full/min-w-0，不恢复负右边距；保留上游内部气泡宽度约束 |

历史发现函数的测试已由上游迁入 `history/discovery.rs`，不在 scanner 中重复复制。
本次未回迁 v0.x 已删除模块；其他上游改动按 Git 三方合并接入。

## 验证

- `pnpm build`：通过；包含 TypeScript 检查与 Vite 构建，仍有大 chunk 警告。
- `pnpm exec vitest run src/features/chat src/features/browser src/components/base/image-lightbox`：43 个文件、319 项通过。
- `node --experimental-strip-types --test tests/*.test.ts`：25 项通过，无失败、跳过。
- 补充断言保护消息对称边距，以及拖入提示与 footer 字体的同时保留；两个相关文件定向复测 13 项通过。
- `git diff --cached --check`：通过；5 个冲突文件已全部解除未合并状态。
- `cargo metadata --offline --locked --no-deps --format-version 1`：通过，确认合并后的包配置可解析；不等价于 Rust 编译通过。
- 编辑器错误/警告诊断：0；不能替代 Rust 编译验证。
- 首次 Cargo `--locked` 发现主包版本尚为 1.0.5；离线解析仅将锁文件主包版本同步为 1.0.6，没有升级依赖。
- `cargo test history:: --lib --offline`：OpenSSL 依赖构建被当前 PortableGit Perl 缺失 `Locale::Maketext::Simple` 阻塞。测试未执行，随后中断剩余编译；未安装或修改系统工具链。`send_path` 同样依赖完整原生构建，本次未执行。

## 独立格式提交约定

对照 `66a48fc4c` 的 scanner 原文确认其自身已有 12 组 rustfmt 差异。
用户明确选择：允许先完成合并提交，再仅对 `scanner.rs` 追加独立纯格式提交，检查通过后一起推送。
因此合并提交不混入格式重排；后续格式提交必须通过 `rustfmt --edition 2021 --check src-tauri/src/history/scanner.rs`，不开展全仓格式化。

## 平台覆盖限制

未执行 Windows/macOS/Linux 原生浏览器窗口、图片灯箱或 DPI 矩阵手工验收。
自动测试和静态构建不代表跨平台原生 UI 已实测通过。
