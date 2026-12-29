import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectWebFrame, type WebSnapshot } from "./web-bridge";

const nonce = "4e699692-84a3-42d5-aa39-6b133cefa9c2";
const initial: WebSnapshot = { stateRev: 3, values: { a: "😀" }, revisions: { a: 2, removed: 3 } };
const next = { stateRev: 4, values: { a: "中文" }, revisions: { a: 4, removed: 3 } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  cleanups.splice(0).forEach(clean => clean());
  vi.useRealTimers();
});

function host() {
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const request = vi.fn(async (action: string, _args: Record<string, unknown>): Promise<unknown> =>
    action === "snapshot" ? { ...initial, path: "private" } : action === "patch" ? next : null);
  const stop = vi.fn();
  const bridge = connectWebFrame(frame, nonce, request, stop);
  cleanups.push(bridge.close, () => frame.remove());
  function hello(fields = {}) {
    const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort;
    window.dispatchEvent(Object.assign(new Event("message"), {
      data: "ccgui-web:" + nonce, origin: "null", source: frame.contentWindow, ports: [port], ...fields,
    }));
    return port;
  }
  return { frame, hello, request, stop, ...bridge };
}

function send(port: MessagePort, data: unknown) {
  return port.onmessage!.call(port, { data, ports: [] } as unknown as MessageEvent);
}

const raw = (id: number, action = "snapshot", args = {}) => JSON.stringify({ id, action, args });

describe("isolated Studio frame", () => {
  it("accepts only the original frame's opaque-origin nonce once and delivers no stale pushes", () => {
    const { hello, update, close, stop } = host();
    update(next);
    for (const wrong of [{ source: window }, { source: null }, { origin: "https://example.org" },
      { data: "ccgui-web:other" }, { ports: [] }]) {
      expect(hello(wrong).onmessage).toBeNull();
    }
    const port = hello();
    expect(hello().onmessage).toBeNull();
    update(initial);
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ update: next });
    close();
    update({ ...next, stateRev: 5 });
    expect(port.postMessage).toHaveBeenLastCalledWith(null);
    expect(port.close).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });

  it("drops unauthorized actions, excessive depth and extra fields before invoking any handler", async () => {
    const { hello, request } = host();
    const port = hello();
    const op = { op: "set", key: "a", expectedKeyRev: 1, value: 2 };
    const patch = (edit: object) => ({ operationId: nonce, ops: [edit] });
    const deep = Array.from({ length: 40 }).reduce<unknown>(v => [v], null);
    const invalid: [string, object][] = [
      ["invoke", {}], ["scope", { keys: ["a"] }], ["snapshot", { workspaceId: "x" }],
      ["patch", patch({ ...op, expectedKeyRev: -1 })],
      ["patch", patch({ ...op, value: deep })], ["patch", patch({ ...op, op: "delete" })],
      ["patch", patch({ ...op, action: "review" })], ["patch", patch({ ...op, key: "😀".repeat(33) })],
      ["selection", { keys: Array(101).fill("x") }], ["selection", { keys: [1] }],
      ["requestAgent", { text: "ok", send: true }], ["errors", { message: {} }],
    ];
    for (const [i, [action, args]] of invalid.entries()) {
      await send(port, raw(i + 1, action, args));
      expect(port.postMessage).toHaveBeenLastCalledWith({ id: i + 1, error: "studio_invalid_request" });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["😀".repeat(300_000), "{", null, {}])("stops on malformed/oversized transport %#", data => {
    const { hello, request, stop } = host();
    send(hello(), data);
    expect(request).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("bounds request rate and rejects replayed IDs", async () => {
    const first = host();
    const port = first.hello();
    for (let i = 1; i <= 61; ++i) await send(port, raw(i));
    expect(first.stop).toHaveBeenCalledOnce();
    expect(first.request).toHaveBeenCalledTimes(60);
    const second = host();
    const replay = second.hello();
    await send(replay, raw(1));
    await send(replay, raw(1));
    expect(second.stop).toHaveBeenCalledOnce();
    expect(second.request).toHaveBeenCalledOnce();
  });

  it("stops on a missed handshake or a stalled request", () => {
    vi.useFakeTimers();
    const missing = host();
    const stalled = host();
    stalled.request.mockReturnValueOnce(new Promise(() => {}));
    send(stalled.hello(), raw(1));
    vi.advanceTimersByTime(15_000);
    expect(missing.stop).toHaveBeenCalledOnce();
    expect(stalled.stop).toHaveBeenCalledOnce();
    expect(missing.hello().onmessage).toBeNull();
  });

  it("revokes on reload and does not answer a late request", async () => {
    const { hello, frame, stop } = host();
    frame.dispatchEvent(new Event("load"));
    const port = hello();
    const pending = send(port, raw(1));
    frame.dispatchEvent(new Event("load"));
    await pending;
    expect(stop).toHaveBeenCalledOnce();
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith(null);
    expect(port.onmessage).toBeNull();
  });
});

interface SDK {
  state: {
    get(): Promise<WebSnapshot>;
    watch(cb: (s: WebSnapshot) => void): () => void;
    patch(ops: object[]): Promise<WebSnapshot>;
  };
  selection: { set(keys: string[]): Promise<null> };
  requestAgent(text: string): Promise<null>;
}

// Run the exact local include_str! payload with a real MessageChannel, not
// page-provided code. Only replace the two window endpoints in jsdom.
function page() {
  const bridge = host();
  const events = new EventTarget();
  const console = { error: vi.fn() };
  const remove = vi.fn();
  const child = {} as { ccgui: SDK };
  runInNewContext(readFileSync("src-tauri/src/studio_web_sdk.js", "utf8"), {
    window: child, document: { currentScript: { dataset: { run: nonce }, remove } },
    parent: { postMessage: (data: string, _: string, ports: MessagePort[]) => bridge.hello({ data, ports }) },
    addEventListener: events.addEventListener.bind(events), console, performance,
    crypto, MessageChannel, structuredClone, TextEncoder, setTimeout, clearTimeout,
  });
  const hide = () => events.dispatchEvent(new Event("pagehide"));
  cleanups.unshift(hide);
  expect(remove).toHaveBeenCalledOnce();
  return { ...bridge, sdk: child.ccgui, events, error: console.error, hide };
}

describe("local Studio SDK", () => {
  it("watches snapshots, preserves explicit/tombstone revisions and isolates mutable page copies", async () => {
    const { sdk, request, update } = page();
    expect(Object.keys(sdk)).toEqual(["state", "selection", "requestAgent"]);
    const result = await sdk.state.get();
    expect(result).toEqual(initial);
    result.revisions.a = 90;
    const watcher = vi.fn();
    const cancel = sdk.state.watch(watcher);
    expect(watcher).toHaveBeenCalledWith(initial);
    const ops = [
      { op: "delete", key: "a" }, { op: "set", key: "removed", value: null },
      { op: "set", key: "explicit", value: 2, expectedKeyRev: 1 },
      { op: "set", key: "constructor", value: true },
    ];
    expect(await sdk.state.patch(ops)).toEqual(next);
    expect(request).toHaveBeenLastCalledWith("patch", {
      operationId: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
      ops: ops.map((op, i) => ({ ...op, expectedKeyRev: [2, 3, 1, 0][i] })),
    });
    expect(watcher).toHaveBeenLastCalledWith(next);
    // A stale read after a patch cannot roll back the displayed snapshot.
    expect(await sdk.state.get()).toEqual(next);
    update({ ...next, stateRev: 5 });
    await sdk.selection.set(["a"]);
    expect(watcher).toHaveBeenCalledTimes(3);
    cancel();
    update({ ...next, stateRev: 6 });
    expect(await sdk.requestAgent("比较")).toBeNull();
    expect(watcher).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledWith("selection", { keys: ["a"] });
    expect(request).toHaveBeenCalledWith("requestAgent", { text: "比较" });
  });

  it("does not count a cancelled watch's initial reply as a read by the page", async () => {
    const { sdk, request } = page();
    const watcher = vi.fn();
    const cancel = sdk.state.watch(watcher);
    cancel();
    // The port preserves order; this response follows the cancelled snapshot.
    await sdk.selection.set([]);
    expect(watcher).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(next);
    await sdk.state.patch([{ op: "delete", key: "a" }]);
    expect(request.mock.calls.map(([action]) => action)).toEqual(["snapshot", "selection", "snapshot", "patch"]);
    expect(request.mock.calls.at(-1)?.[1].ops).toEqual([{ op: "delete", key: "a", expectedKeyRev: 4 }]);
  });

  it("does not rebase an edit on unseen pushes; never leaks error details or retries a conflict", async () => {
    const { sdk, request, update } = page();
    await sdk.state.get();
    update(next);
    await sdk.selection.set([]);
    request.mockRejectedValueOnce(new Error("studio_conflict"));
    await expect(sdk.state.patch([{ op: "delete", key: "a" }])).rejects.toThrow("studio_conflict");
    expect(request.mock.calls.at(-1)?.[1].ops).toEqual([{ op: "delete", key: "a", expectedKeyRev: 2 }]);
    request.mockRejectedValueOnce(new Error("private backend details"));
    await expect(sdk.state.get()).rejects.toThrow("studio_request_failed");
    expect(request.mock.calls.filter(([action]) => action === "patch")).toHaveLength(1);
  });

  it("deduplicates bounded runtime/CSP/console diagnostics and stops on navigation", async () => {
    const { sdk, request, events, error, stop, hide } = page();
    const emit = (name: string, data: object) => events.dispatchEvent(Object.assign(new Event(name), data));
    emit("error", { message: "oops" });
    emit("unhandledrejection", { reason: "oops" });
    emit("securitypolicyviolation", { effectiveDirective: "script-src", blockedURI: "private" });
    for (let i = 0; i < 10; ++i) error("console " + i, "private extra");
    await sdk.selection.set([]);
    expect(request.mock.calls.filter(([action]) => action === "errors").map(([, args]) => args.message))
      .toEqual(["oops", "CSP: script-src", "console 0", "console 1", "console 2"]);
    hide();
    await expect(sdk.state.get()).rejects.toThrow("studio_disconnected");
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });
});
