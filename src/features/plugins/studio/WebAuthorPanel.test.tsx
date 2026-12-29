import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useChatStore } from "@/features/chat/store";
import i18n from "@/lib/i18n";
import type { SessionMeta } from "@/lib/ipc";
import { usePluginHubStore, type WebChatBinding } from "../hub/store";
import { WebAuthorPanel } from "./WebAuthorPanel";

const { request, events } = vi.hoisted(() => ({ request: vi.fn(), events: vi.fn() }));
vi.mock("./api", () => ({ studioRequest: request }));
vi.mock("@/lib/transport", async original => ({
  ...await original<typeof import("@/lib/transport")>(), listen: events,
}));

const workspace = { path: "/project", id: "w", name: "Project", groupId: null, sortOrder: null, lastOpenedAt: null };
const session: SessionMeta = {
  engine: "pi", sessionId: "pi-1", workspacePath: workspace.path, title: "Chat", customTitle: null, remote: false,
  filePath: "file", fileSize: 1, fileMtimeMs: 1, createdAt: 1, updatedAt: 1, messageCount: 2, pinned: false, preview: "",
};
const page = { id: "page", name: "Board", revision: "version" };
const binding: WebChatBinding = {
  workspacePath: workspace.path, workspaceId: workspace.id, id: "", revision: "", name: "",
  sessionId: "", sessionTitle: "", author: { panelId: "panel", mode: "create", runId: "run" },
};
const draft = {
  draftId: "d1", status: "draft", name: page.name, kind: "create",
  diff: { offset: 2, before: "<img>", after: "<script>", truncated: true },
};
const code = "<script>never()</script>汉字🚀";
const token = "a".repeat(32);
const stop = vi.fn();
const compose = vi.fn();
const dispose = vi.fn();
let root: Root;
let host: HTMLDivElement;
let sync: () => Promise<void>;
let snapshot: Record<string, unknown>;

async function render(value = binding) {
  usePluginHubStore.setState({ webChat: value });
  await act(async () => root.render(<WebAuthorPanel binding={value} onStop={stop} onDraft={compose} />));
}

function button(label: string) {
  return Array.from(host.querySelectorAll("button")).find(b => b.textContent === label);
}

async function click(label: string) {
  const node = button(label);
  expect(node, label).toBeDefined();
  await act(async () => node!.click());
}

function calls(op: string) {
  return request.mock.calls.map(([, req]) => req).filter(req => (req.op ?? req.action) === op);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  snapshot = { grantId: "grant", sessionId: "pi-1", proposal: draft, saved: null };
  events.mockImplementation(async (_, cb) => { sync = cb; return dispose; });
  request.mockImplementation(async (_, req) => {
    if (req.op === "authorSync") return snapshot;
    if (req.op === "authorRead") return { html: req.draftId === "d1" ? code : "<p>Updated</p>" };
    if (req.op === "authorDecide") {
      snapshot = { ...snapshot, proposal: null, saved: req.accept ? page : snapshot.saved };
      return req.accept
        ? { status: "applied", pageId: page.id, pageName: page.name, revision: page.revision }
        : { status: "rejected" };
    }
    if (req.op === "authorStop") return null;
    if (req.action === "webRun") return { token };
    throw new Error("Unexpected request");
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  usePluginHubStore.setState({ webChat: null });
  vi.useRealTimers();
});

it("waits for the first send and Pi, renews every 25 s, and disposes the listener on exit", async () => {
  vi.useFakeTimers();
  snapshot = { ...snapshot, sessionId: null, proposal: null };
  await render({ ...binding, author: { mode: "create", panelId: "panel" } });
  expect(host.textContent).toContain("Review and send");
  expect(request).not.toHaveBeenCalled();
  expect(events).not.toHaveBeenCalled();
  await render();
  expect(events).toHaveBeenCalledWith("ccgui-studio-changed", expect.any(Function));
  expect(request).toHaveBeenCalledWith("/project", { action: "webCollab", workspaceId: "w", op: "authorSync", panelId: "panel" });
  expect(host.textContent).toContain("Waiting for Pi");
  snapshot = { ...snapshot, sessionId: "pi-1" };
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
  expect(calls("authorSync")).toHaveLength(2);
  expect(host.textContent).toContain("Waiting for a page draft");
  await click("Close");
  expect(stop).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  expect(dispose).toHaveBeenCalledOnce();
  await act(async () => { await sync(); await vi.advanceTimersByTimeAsync(25_000); });
  expect(calls("authorSync")).toHaveLength(2);
  expect(calls("authorStop")).toHaveLength(0);
  expect(compose).not.toHaveBeenCalled();
});

it("reads inert source once per draft, runs only by click and removes the frame on replacement", async () => {
  await render();
  expect(host.querySelector("[data-web-grant]")?.getAttribute("data-web-grant")).toBe("grant");
  expect(host.textContent).toContain(code);
  expect(host.querySelector("script,img,iframe")).toBeNull();
  expect(calls("authorRead")).toEqual([{ action: "webCollab", workspaceId: "w", panelId: "panel", op: "authorRead", draftId: "d1" }]);
  expect(calls("webRun")).toHaveLength(0);
  expect(calls("authorDecide")).toHaveLength(0);
  await click("Run");
  expect(calls("webRun")).toEqual([{ action: "webRun", workspaceId: "w", html: code }]);
  const frame = host.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.src).toContain("/studio/" + token + "/index.html");
  snapshot = { ...snapshot, proposal: { ...draft, status: "pending" } };
  await act(async () => { window.dispatchEvent(new CustomEvent("ccgui-web-review", { detail: { grantId: "grant" } })); });
  expect(calls("authorSync")).toHaveLength(2);
  expect(host.querySelector("iframe")).toBe(frame);
  expect(calls("authorRead")).toHaveLength(1);
  snapshot = { ...snapshot, proposal: { ...draft, draftId: "d2" } };
  await act(sync);
  expect(host.querySelector("iframe")).toBeNull();
  expect(host.textContent).toContain("<p>Updated</p>");
  expect(calls("webRun")).toHaveLength(1);
  expect(calls("authorDecide")).toHaveLength(0);
  expect(compose).not.toHaveBeenCalled();
});

it("blocks an old source and a late preview token after new delivery or stop", async () => {
  const read = Promise.withResolvers<{ html: string }>();
  request.mockResolvedValueOnce(snapshot).mockReturnValueOnce(read.promise);
  await render();
  await click("Confirm save");
  expect(calls("authorDecide")).toHaveLength(0);
  snapshot = { ...snapshot, proposal: { ...draft, draftId: "d2" } };
  await act(sync);
  await act(async () => read.resolve({ html: code }));
  expect(host.textContent).not.toContain(code);
  const run = Promise.withResolvers<{ token: string }>();
  request.mockReturnValueOnce(run.promise);
  await click("Run");
  await click("Stop");
  await act(async () => run.resolve({ token }));
  expect(host.querySelector("iframe")).toBeNull();
});

it("only overwrites a clean saved edit, never an editor buffer; later edits target the confirmed copy", async () => {
  snapshot = { ...snapshot, proposal: { ...draft, kind: "edit" } };
  await render({ ...binding, id: "original", name: "Original", revision: "r",
    author: { panelId: "panel", mode: "edit", html: "PRIVATE BUFFER", runId: "run" } });
  expect(JSON.stringify(request.mock.calls)).not.toContain("PRIVATE BUFFER");
  expect(button("Confirm overwrite")).toBeUndefined();
  await click("Confirm save");
  expect(calls("authorDecide")).toEqual([{ action: "webCollab", workspaceId: "w", panelId: "panel",
    op: "authorDecide", draftId: "d1", accept: true }]);
  expect(host.textContent).toContain("Page saved");
  expect(stop).not.toHaveBeenCalled();
  snapshot = { ...snapshot, proposal: { ...draft, draftId: "d2", kind: "edit", status: "pending" } };
  await act(sync);
  expect(host.textContent).toContain("Replace “Board”");
  expect(button("Collaborate with Pi")).toBeUndefined();
  await click("Confirm overwrite");
  expect(calls("authorDecide")[1]).toMatchObject({ draftId: "d2", accept: true });
  expect(calls("webRun")).toHaveLength(0);
  expect(compose).not.toHaveBeenCalled();
});

it("rejects a pending edit without running; only hands a saved page to an indexed local session", async () => {
  snapshot = { ...snapshot, proposal: { ...draft, kind: "edit", status: "pending" }, saved: page };
  const current: WebChatBinding = { ...binding, ...page, sessionId: session.sessionId,
    author: { panelId: "panel", mode: "edit", runId: "run" } };
  await render(current);
  expect(button("Confirm overwrite")).toBeDefined();
  await click("Reject");
  expect(calls("authorDecide")[0]).toMatchObject({ draftId: "d1", accept: false });
  expect(host.textContent).toContain("Draft rejected");
  useChatStore.setState({
    active: { engine: "pi", sessionId: session.sessionId, workspacePath: workspace.path },
    workspaces: [workspace], sessions: [{ ...session, remote: true }],
    engines: [{ id: "pi", enabled: true, available: true, supportsImages: true, permissions: [] }],
  });
  await click("Collaborate with Pi");
  expect(host.textContent).toContain("not ready");
  expect(usePluginHubStore.getState().webChat).toBe(current);
  useChatStore.setState({ sessions: [session] });
  await click("Collaborate with Pi");
  expect(usePluginHubStore.getState().webChat).toEqual({
    ...page, workspaceId: "w", workspacePath: workspace.path, sessionId: "pi-1", sessionTitle: "Chat",
  });
  expect(calls("authorStop")).toHaveLength(1);
  expect(calls("start")).toHaveLength(0);
  expect(calls("webRun")).toHaveLength(0);
});

it("ignores a stale sync crossing a decision and coalesces invalidations", async () => {
  await render();
  const old = snapshot;
  const delayed = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(delayed.promise);
  await act(async () => { void sync(); void sync(); void sync(); });
  expect(calls("authorSync")).toHaveLength(2);
  await click("Reject");
  await act(async () => delayed.resolve(old));
  expect(calls("authorSync")).toHaveLength(3);
  expect(calls("authorRead")).toHaveLength(1);
  expect(button("Reject")).toBeUndefined();
  expect(host.textContent).toContain("Draft rejected");
});

it("withdraws a running frame and stops renewing a revoked grant", async () => {
  vi.useFakeTimers();
  await render();
  await click("Run");
  request.mockRejectedValueOnce(Error("studio_forbidden"));
  await act(sync);
  expect(host.textContent).toContain("expired");
  expect(dispose).toHaveBeenCalledOnce();
  expect(host.querySelector("iframe,[data-web-grant]")).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000); await sync(); });
  expect(calls("authorSync")).toHaveLength(2);
});

it("keeps failed reads inert and failed decisions retryable without pretending to save", async () => {
  request.mockResolvedValueOnce(snapshot).mockRejectedValueOnce(Error("read"));
  await render();
  expect(host.textContent).toContain("Could not read");
  await click("Run");
  await click("Confirm save");
  expect(calls("webRun")).toHaveLength(0);
  expect(calls("authorDecide")).toHaveLength(0);
  snapshot = { ...snapshot, proposal: { ...draft } };
  await act(sync);
  request.mockRejectedValueOnce(Error("studio_conflict"));
  await click("Confirm save");
  expect(host.textContent).toContain("Could not confirm");
  expect(host.textContent).not.toContain("Page saved");
  await click("Confirm save");
  expect(host.textContent).toContain("Page saved");
});
