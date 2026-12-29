import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { Message, SessionMeta } from "@/lib/ipc";
import { usePluginHubStore } from "@/features/plugins/hub/store";
import { SessionScope } from "../split/session-scope";
import { useChatStore } from "../store";
import { EMPTY_SESSION } from "../store/stream";
import { MessageTimeline } from "./MessageTimeline";

const host = vi.hoisted(() => ({ web: false, dismiss: vi.fn(), open: vi.fn() }));
vi.mock("../center-surfaces", () => ({ dismissCenterSurfaces: host.dismiss }));
vi.mock("@/lib/platform", async original => ({
  ...await original<typeof import("@/lib/platform")>(),
  get isWeb() { return host.web; },
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 72 })),
    getTotalSize: () => count * 72,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  }),
}));

const tab = { engine: "pi", sessionId: "studio", workspacePath: "/original" };
const workspace = { path: tab.workspacePath, id: "ws", name: "Local", sortOrder: null, lastOpenedAt: null, groupId: null };
const app = { workspacePath: workspace.path, id: "notes" };
const receipt = (action: string, status: string, extra = {}) =>
  JSON.stringify({ studio: 1, action, status, id: app.id, revision: "v1", ...extra });
const pending = receipt("publish", "pending", { proposalId: "p1", workspacePath: "/forged", spec: { tools: ["list"] } });
const tool = (action: string, result?: unknown): Message => ({
  seq: 1, role: "tool", ts: null, text: "ccgui_studio", args: { action }, result,
});

let container: HTMLDivElement;
let root: Root;
const chat = useChatStore.getState();
const hub = usePluginHubStore.getState();

beforeEach(async () => {
  await i18n.changeLanguage("zh");
  class Observer { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.web = false;
  host.dismiss.mockClear();
  host.open.mockClear();
  usePluginHubStore.setState({ openStudioTarget: host.open });
  useChatStore.setState({
    active: { ...tab, workspacePath: "/focused", sessionId: "other" },
    workspaces: [workspace],
    sessions: [{ ...tab, remote: false } as SessionMeta],
    thinkingAutoCollapse: true,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useChatStore.setState(chat);
  usePluginHubStore.setState(hub);
  vi.unstubAllGlobals();
});

async function render(messages: Message[], streaming = false, engine = "pi") {
  await act(async () => root.render(
    <SessionScope session={{ ...tab, engine }}>
      <MessageTimeline
        workspacePath={workspace.path}
        session={{ ...EMPTY_SESSION, messages }}
        streaming={streaming}
        onLoadEarlier={vi.fn()}
      />
    </SessionScope>,
  ));
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
}

it("keeps the approval link outside the collapsed process and routes only the proposal identity on click", async () => {
  await render([tool("publish", { content: [{ type: "text", text: pending }] })]);
  expect(container.querySelector("[data-process-row] button")?.getAttribute("aria-expanded")).toBe("false");
  expect(container.textContent).toContain("待审批");
  expect(button("前往审批")?.closest("[data-process-row]")).toBeNull();
  expect(host.dismiss).not.toHaveBeenCalled();
  expect(host.open).not.toHaveBeenCalled();
  act(() => button("前往审批")!.click());
  expect(host.open).toHaveBeenCalledExactlyOnceWith({ ...app, proposalId: "p1" });
  expect(host.dismiss).toHaveBeenCalledBefore(host.open);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-process-row] button")!.click());
  await act(async () => button(i18n.t("chat.toolCallExpand"))!.click());
  expect(container.querySelector("[data-process-row]")?.textContent).toContain("/forged");
});

it("settles incomplete calls without claiming success, then shows only the reported checks and draft", async () => {
  const call = { ...tool("create"), text: "ccgui_studio · notes" };
  await render([call], true);
  expect(container.textContent).toContain("进行中");
  await render([call]);
  expect(container.textContent).toContain("未取得有效结果");
  await render([{ ...call, result: { text: receipt("create", "draft", {
    draftId: "d1", checks: ["sample_add", "custom check"], summary: "新建笔记",
  }), details: { proposalId: "not-a-proposal" } } }]);
  expect(container.textContent).toContain("草稿已保存");
  expect(container.textContent).toContain("新建笔记");
  expect(container.textContent).toContain("添加样例 · custom check");
  expect(container.textContent).not.toContain("读取样例");
  expect(button("前往审批")).toBeUndefined();
  act(() => button("查看预览")!.click());
  expect(host.open).toHaveBeenCalledExactlyOnceWith({ ...app, draftId: "d1" });
});

it("supports history and app navigation from stored results without auto-opening", async () => {
  await render([tool("open", receipt("open", "open"))]);
  expect(host.open).not.toHaveBeenCalled();
  act(() => button("打开应用")!.click());
  expect(host.open).toHaveBeenLastCalledWith(app);
  await render([{ ...tool("history", JSON.stringify({ studio: 1, action: "history", data: [] })),
    args: { action: "history", id: app.id } }]);
  act(() => button("版本历史")!.click());
  expect(host.open).toHaveBeenLastCalledWith({ ...app, history: true });
  await render([tool("publish", receipt("publish", "applied", { proposalId: "old" }))]);
  expect(container.textContent).toContain("已应用");
  expect(button("前往审批")).toBeUndefined();
  act(() => button("继续修改")!.click());
  expect(host.open).toHaveBeenLastCalledWith({ ...app, edit: true });
});

it("separates an applied release from Pi's subsequent revision-specific check", async () => {
  const args = { action: "verify", id: app.id, revision: "v1" };
  await render([tool("publish", receipt("publish", "applied", { verified: false, next: args }))]);
  expect(container.textContent).toContain("已应用");
  expect(container.textContent).not.toMatch(/验证通过|自动验收通过/);
  await render([{ ...tool("verify", receipt("verify", "verified", { revision: "v2" })), args }]);
  expect(container.textContent).toContain("未取得有效结果");
  await render([{ ...tool("verify", receipt("verify", "verified", { checks: ["installed_revision"] })), args }]);
  expect(container.textContent).toContain("验证通过");
  expect(container.textContent).toContain("已安装版本");
  expect(container.textContent).not.toContain("自动验收通过");
});

it.each(["publish", "rollback"])("shows automatic checks for verified %s receipts", async action => {
  const checks = ["schema", "installed_spec", "installed_revision", "enabled_state", "version_history", "sample_add", "sample_list"];
  const text = receipt(action, "applied", { verified: true, enabled: true, checks });
  await render([tool(action, { content: [{ type: "text", text }] })]);
  expect(container.textContent).toContain("已应用 · 自动验收通过");
  expect(container.textContent).toContain("格式 · 已安装配置 · 已安装版本 · 启用状态 · 版本历史 · 添加样例 · 读取样例");
});

it("does not infer automatic verification from checks, pending requests, other actions or errors", async () => {
  const extra = { verified: true, checks: ["installed_spec", "version_history"] };
  for (const message of [
    tool("publish", receipt("publish", "applied", { checks: extra.checks })),
    tool("rollback", receipt("rollback", "applied", { ...extra, verified: "true" })),
    tool("publish", receipt("publish", "pending", { ...extra, proposalId: "p1" })),
    tool("disable", receipt("disable", "applied", extra)),
    tool("verify", receipt("verify", "verified", extra)),
    tool("publish", { isError: true, text: receipt("publish", "applied", extra) }),
  ]) {
    await render([message]);
    expect(container.textContent).not.toContain("自动验收通过");
  }
});

it("does not turn errors, embedded JSON, arguments or unrelated tool names into approval links", async () => {
  await render([tool("publish", { text: pending, isError: true })]);
  expect(container.querySelector("section")?.textContent).toContain("失败");
  expect(button("前往审批")).toBeUndefined();
  for (const message of [
    tool("publish", "quoted " + pending), tool("publish", { details: pending }),
    tool("publish", receipt("publish", "pending")), tool("open", pending),
    { ...tool("publish"), args: JSON.parse(pending) },
    { ...tool("publish", pending), text: "other_ccgui_studio" },
    { ...tool("publish", pending), role: "thinking" },
  ]) {
    await render([message]);
    expect(button("前往审批")).toBeUndefined();
  }
  await render([tool("publish", pending)], false, "claude");
  expect(button("前往审批")).toBeUndefined();
  expect(host.open).not.toHaveBeenCalled();
});

it("keeps Web, remote, WSL and unregistered workspaces read-only", async () => {
  host.web = true;
  await render([tool("publish", pending)]);
  expect(container.textContent).toContain("待审批");
  expect(button("前往审批")).toBeUndefined();
  host.web = false;
  act(() => useChatStore.setState({ sessions: [{ ...tab, remote: true } as SessionMeta] }));
  await render([tool("publish", pending)]);
  expect(button("前往审批")).toBeUndefined();
  act(() => useChatStore.setState({ sessions: [], workspaces: [{ ...workspace, meta: { wsl: {} } }] }));
  expect(button("前往审批")).toBeUndefined();
  act(() => useChatStore.setState({ workspaces: [] }));
  expect(button("前往审批")).toBeUndefined();
  expect(host.open).not.toHaveBeenCalled();
});

const webCall = (action: string, result?: unknown): Message => ({
  ...tool(action, result), text: "ccgui_web",
});
const page = { web: 1, id: "page-1", name: "项目看板", grantId: "grant-1", revision: "source-v3" };
const patch = { ...page, action: "patch", status: "applied", operationId: "op-1", stateRev: 7, keys: ["task:a", "task:b"] };

it("shows a real web patch outside the collapsed process and only routes its identity to a matching panel", async () => {
  const review = vi.fn();
  window.addEventListener("ccgui-web-review", review);
  const panel = document.createElement("aside");
  panel.dataset.webGrant = "other";
  document.body.appendChild(panel);
  try {
    const text = JSON.stringify({ ...patch, html: "<script>secret()</script>", data: "private value" });
    await render([{ ...webCall("patch", { content: [{ type: "text", text }] }), text: "ccgui_web · patch" }]);
    const card = container.querySelector("section")!;
    expect(card.closest("[data-process-row]")).toBeNull();
    expect(card.textContent).toContain("已应用");
    expect(card.textContent).toContain(page.name);
    expect(card.textContent).toContain("数据版本 7");
    expect(card.textContent).toContain("源码版本 source-v3");
    expect(card.textContent).toContain("2 项");
    expect(card.textContent).toContain("task:b");
    expect(card.textContent).not.toMatch(/secret|private value/);
    expect(button("查看变更")).toBeUndefined();
    await act(async () => { panel.dataset.webGrant = page.grantId; });
    expect(review).not.toHaveBeenCalled();
    act(() => button("查看变更")!.click());
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].detail).toEqual({ grantId: page.grantId, operationId: patch.operationId });
    expect(host.open).not.toHaveBeenCalled();
    expect(host.dismiss).not.toHaveBeenCalled();
    await act(async () => {
      panel.remove();
      button("查看变更")!.click();
    });
    expect(review).toHaveBeenCalledTimes(1);
    expect(button("查看变更")).toBeUndefined();
  } finally {
    window.removeEventListener("ccgui-web-review", review);
    panel.remove();
  }
});

it("supports stored pending receipts without treating source approval as a data patch", async () => {
  const review = vi.fn();
  window.addEventListener("ccgui-web-review", review);
  container.dataset.webGrant = page.grantId;
  try {
    for (const [action, fields, operationId] of [
      ["receipt", { operationId: "op-2", stateRev: 0 }, "op-2"],
      ["publish", { proposalId: "proposal-1" }, "proposal-1"],
    ] as const) {
      const text = JSON.stringify({ ...page, action, status: "pending", ...fields });
      await render([webCall(action, { text, details: { operationId: "wrong" } })]);
      const card = container.querySelector("section")!;
      expect(card.textContent).toContain("待审批");
      expect(card.textContent).not.toContain("已应用");
      if (action === "receipt") expect(card.textContent).toContain("数据版本 0");
      act(() => button("查看变更")!.click());
      expect(review.mock.lastCall![0].detail).toEqual({ grantId: page.grantId, operationId });
    }
  } finally {
    window.removeEventListener("ccgui-web-review", review);
  }
});

it("separates draft, rejected and unknown snapshots from successful changes", async () => {
  container.dataset.webGrant = page.grantId;
  for (const [action, fields, label] of [
    ["create", { status: "draft", draftId: "d1" }, "草稿已保存"],
    ["edit", { status: "draft", draftId: "d2" }, "草稿已保存"],
    ["rollback", { status: "draft", draftId: "d3" }, "草稿已保存"],
    ["patch", { status: "rejected", operationId: "op" }, "已拒绝"],
    ["receipt", { status: "unknown", operationId: "op" }, "未取得有效结果"],
  ] as const) {
    await render([webCall(action, JSON.stringify({ ...page, action, ...fields }))]);
    expect(container.querySelector("section")?.textContent).toContain(label);
    expect(button("查看变更")).toBeUndefined();
  }
});

it("never turns input, reads, malformed results, other tools or errors into web changes", async () => {
  container.dataset.webGrant = page.grantId;
  const text = JSON.stringify(patch);
  for (const message of [
    { ...webCall("patch"), args: patch },
    webCall("read", JSON.stringify({ ...patch, action: "read", data: patch })),
    webCall("patch", { details: patch }),
    webCall("patch", { content: [{ type: "text", text }, { type: "text", text }] }),
    webCall("patch", "quoted " + text),
    webCall("patch", JSON.stringify({ ...patch, web: 2 })),
    webCall("patch", JSON.stringify({ ...patch, operationId: "" })),
    webCall("patch", JSON.stringify({ ...patch, grantId: null })),
    webCall("publish", JSON.stringify({ ...patch, action: "publish", status: "pending" })),
    webCall("edit", text),
    { ...webCall("patch", text), args: { action: "patch", operationId: "other" } },
    { ...webCall("patch", text), args: { action: "patch", grantId: "wrong" } },
    webCall("patch", JSON.stringify({ ...patch, stateRev: -1 })),
    webCall("patch", JSON.stringify({ ...patch, keys: [123] })),
    { ...webCall("patch", text), text: "ccgui_web_context" },
    { ...webCall("patch", text), role: "thinking" },
  ]) {
    await render([message]);
    expect(container.querySelector("section")).toBeNull();
  }
  await render([webCall("patch", { isError: true, content: [{ type: "text", text: "studio_conflict" }] })]);
  expect(container.querySelector("section")?.textContent).toContain(i18n.t("pluginsStudio.studio_conflict"));
  await render([webCall("patch", { isError: true, text: text + "<script>secret()</script>" })]);
  expect(container.querySelector("section")?.textContent).toContain("失败");
  expect(container.querySelector("section")?.textContent).not.toMatch(/secret|已应用|项目看板/);
  expect(button("查看变更")).toBeUndefined();
  await render([webCall("patch", text)], false, "claude");
  expect(container.querySelector("section")).toBeNull();
  host.web = true;
  await render([webCall("patch", text)]);
  expect(container.querySelector("section")?.textContent).toContain("已应用");
  expect(button("查看变更")).toBeUndefined();
});
