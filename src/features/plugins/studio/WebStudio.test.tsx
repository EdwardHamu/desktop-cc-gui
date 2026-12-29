import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { studioWebUrl } from "@/lib/preview-url";
import { useChatStore } from "@/features/chat/store";
import { usePluginHubStore } from "../hub/store";
import { WebStudio } from "./WebStudio";

const mainDesktop = vi.hoisted(() => vi.fn(() => true));
vi.mock("./web-chat", async importOriginal => ({
  ...await importOriginal<typeof import("./web-chat")>(), isMainDesktop: mainDesktop,
}));

const request = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ studioRequest: request }));
vi.mock("@/components/dialogs", () => ({
  ConfirmDialog: ({ message, confirmLabel, onConfirm, onCancel }: {
    message: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void;
  }) => (
    <div role="dialog">
      {message}
      <button onClick={onConfirm}>{confirmLabel}</button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

const a = { id: "a", revision: "one", name: "First", html: "<p>A</p>" };
const b = { id: "b", revision: "two", name: "Second", html: "<p>B</p>" };
const token = "b".repeat(32);
const code = "<script>window.alert(1)</script><img src=x>";
const onCreate = vi.fn();
let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  onCreate.mockReset();
  request.mockReset().mockImplementation(async (_, { action, id }) => {
    if (action === "webList") return [a, b];
    if (action === "webCollab") return null;
    if (action === "webRead") return id === a.id ? a : b;
    if (action === "webRun") return { token };
    throw new Error("Unexpected action");
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  sessionStorage.clear();
});

async function render(props: Partial<ComponentProps<typeof WebStudio>> = {}) {
  await act(async () => root.render(
    <WebStudio workspacePath="/project" workspaceId="w" active onCreate={onCreate} {...props} />,
  ));
}

const source = () => host.querySelector("textarea")!.value;
const frame = () => host.querySelector("iframe");

async function click(label: string, scope: Element = host) {
  const button = [...scope.querySelectorAll("button")].find(node =>
    node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(async () => button.click());
}

async function change(value: string, selector = "textarea") {
  const field = host.querySelector(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(selector === "select" ? "change" : "input", { bubbles: true }));
  });
}

describe("WebStudio", () => {
  it("keeps imports inert, hands AI only the requested source and runs only the isolated URL", async () => {
    await render({ incoming: code });
    await render();
    expect(source()).toBe(code);
    expect(host.querySelector("script, img, iframe")).toBeNull();
    expect(host.textContent).toContain("executes its scripts");
    await click("Create with AI");
    await click("Edit with AI");
    expect(onCreate.mock.calls).toEqual([[], [code]]);
    expect(request.mock.calls).toEqual([["/project", { action: "webList", workspaceId: "w" }]]);
    await click("Run");
    expect(request).toHaveBeenLastCalledWith("/project", { action: "webRun", workspaceId: "w", html: code });
    expect(frame()?.getAttribute("src")).toBe(studioWebUrl(token));
    expect(frame()?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame()?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame()?.hasAttribute("srcdoc")).toBe(false);
    const running = frame();
    expect(host.querySelector("textarea")?.closest(".hidden")).not.toBeNull();
    await click("Show source");
    expect(host.querySelector("textarea")?.closest(".hidden")).toBeNull();
    await click("Hide source");
    expect(frame()).toBe(running);
    expect(request.mock.calls.filter(([, r]) => r.action === "webRun")).toHaveLength(1);
    await click("Show source");
    await change("updated");
    expect(frame()).toBeNull();
    await click("Run");
    await render({ active: false });
    expect(frame()).toBeNull();
    await render();
    expect(frame()).toBeNull();
    await click("Run");
    await render({ workspaceId: "other" });
    expect(frame()).toBeNull();
    expect(source()).toBe("");
    await render();
    expect(source()).toBe("updated");
    expect(frame()).toBeNull();
  });

  describe("Pi authoring", () => {
    const pi = { id: "pi", enabled: true, available: true, supportsImages: false, permissions: [] };
    const workspace = { id: "w", path: "/project", name: "w", lastOpenedAt: null, sortOrder: null, groupId: null };
    const initial = useChatStore.getState();
    beforeEach(() => {
      mainDesktop.mockReturnValue(true);
      useChatStore.setState({ activeEngine: "pi", engines: [pi], workspaces: [workspace] });
    });
    afterEach(async () => {
      await act(async () => {
        useChatStore.setState(initial);
        usePluginHubStore.setState({ webChat: null });
      });
    });

    it("creates from scratch even with the editor populated", async () => {
      await render({ incoming: code });
      await click("Create with AI");
      expect(onCreate).not.toHaveBeenCalled();
      const binding = usePluginHubStore.getState().webChat;
      expect(binding).toMatchObject({ id: "", revision: "", name: "", author: { mode: "create" } });
      expect(binding?.author).not.toHaveProperty("html");
      expect(source()).toBe(code);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it.each(["saved", "dirty", "unsaved"])("authorizes only the %s edit target, without running it", async kind => {
      await render();
      if (kind !== "unsaved") await change("a", "select");
      if (kind !== "saved") await change(code);
      expect(host.textContent).toContain("read the current source");
      if (kind !== "saved") expect(host.textContent).toContain("new page");
      await click("Edit with AI");
      expect(onCreate).not.toHaveBeenCalled();
      const binding = usePluginHubStore.getState().webChat;
      expect(binding?.author?.mode).toBe("edit");
      if (kind === "saved") {
        expect(binding).toMatchObject({ id: "a", revision: "one", name: "First" });
        expect(binding?.author).not.toHaveProperty("html");
      } else {
        expect(binding).toMatchObject({ id: "", revision: "" });
        expect(binding?.author?.html).toBe(code);
        expect(source()).toBe(code);
      }
      expect(request.mock.calls.map(([, r]) => r.action)).toEqual(
        kind === "unsaved" ? ["webList"] : ["webList", "webRead"],
      );
      expect(frame()).toBeNull();
    });

    it("does not bind source outside the main desktop window", async () => {
      mainDesktop.mockReturnValue(false);
      await render({ incoming: code });
      await click("Edit with AI");
      expect(onCreate).toHaveBeenCalledWith(code);
      expect(usePluginHubStore.getState().webChat).toBeNull();
    });

    it("keeps the manual path for another selected engine or an unavailable Pi", async () => {
      useChatStore.setState({ activeEngine: "claude" });
      await render({ incoming: code });
      await click("Edit with AI");
      await act(async () => { useChatStore.setState({ activeEngine: "pi", engines: [{ ...pi, available: false }] }); });
      await click("Create with AI");
      await act(async () => { useChatStore.setState({ engines: [{ ...pi, enabled: false }] }); });
      await click("Edit with AI");
      expect(onCreate.mock.calls).toEqual([[code], [], [code]]);
      expect(usePluginHubStore.getState().webChat).toBeNull();
    });
  });

  it.each(["stop", "edit", "hide", "switch", "unmount"])("ignores a late run after %s", async reason => {
    await render({ incoming: code });
    const pending = Promise.withResolvers<{ token: string }>();
    request.mockReturnValueOnce(pending.promise);
    await click("Run");
    if (reason === "stop") await click("Stop");
    if (reason === "edit") await change("changed");
    if (reason === "hide") await render({ active: false });
    if (reason === "switch") await render({ workspacePath: "/elsewhere" });
    if (reason === "unmount") await act(async () => root.render(null));
    await render();
    await act(async () => pending.resolve({ token }));
    expect(frame()).toBeNull();
  });

  it("protects unsaved edits from navigation and one-shot deliveries, even on read failure", async () => {
    await render();
    await change("mine");
    await click("New");
    await click("Cancel");
    await render({ incoming: code });
    await render();
    expect(source()).toBe("mine");
    await click("Cancel");
    await change("a", "select");
    expect(request).toHaveBeenCalledTimes(1);
    request.mockRejectedValueOnce(new Error("read"));
    await click("Discard changes");
    expect(source()).toBe("mine");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not open");
    await render({ incoming: code });
    await render();
    await click("Replace source");
    expect(source()).toBe(code);
    expect(frame()).toBeNull();
  });

  it("does not let an older read or a pending read overwrite a newer selection or edits", async () => {
    await render();
    const first = Promise.withResolvers<typeof a>();
    request.mockReturnValueOnce(first.promise);
    await change("a", "select");
    await change("b", "select");
    await act(async () => first.resolve(a));
    expect(source()).toBe(b.html);
    await click("Run");
    const next = Promise.withResolvers<typeof a>();
    request.mockReturnValueOnce(next.promise);
    await change("a", "select");
    expect(frame()).toBeNull();
    await change("mine");
    await act(async () => next.resolve(a));
    expect(source()).toBe("mine");
  });

  it("saves and deletes against the actual read/write revision, not the list revision", async () => {
    await render();
    await change("a", "select");
    expect(request).toHaveBeenLastCalledWith("/project", { action: "webRead", id: "a", workspaceId: "w" });
    await change("draft");
    request.mockResolvedValueOnce({ ...a, html: "draft", revision: "latest" });
    await click("Save");
    expect(request).toHaveBeenCalledWith("/project", {
      action: "webSave", workspaceId: "w", id: "a", revision: "one", name: "First", html: "draft",
    });
    await click("Delete page");
    expect(request.mock.calls.some(([, data]) => data.action === "webDelete")).toBe(false);
    request.mockResolvedValueOnce(null);
    await click("Delete page", host.querySelector('[role="dialog"]')!);
    expect(request).toHaveBeenCalledWith("/project", {
      action: "webDelete", workspaceId: "w", id: "a", revision: "latest",
    });
    expect(source()).toBe("");
  });

  it("does not bind an editor snapshot after a newer source was published in collaboration", async () => {
    await render();
    await change("a", "select");
    await render({ active: false });
    const newer = { ...a, revision: "approved", html: "new" };
    request.mockResolvedValueOnce([newer]);
    await render();
    expect(source()).toBe(a.html);
    expect(host.textContent).toContain("review the source");
    expect(host.querySelector("select")!.value).toBe("");
    expect(frame()).toBeNull();
    request.mockResolvedValueOnce(newer);
    await change("a", "select");
    expect(source()).toBe(newer.html);
    expect(host.textContent).not.toContain("review the source");
    expect(frame()).toBeNull();
  });

  it("retains a conflicted draft and can save a copy with a null identity", async () => {
    await render();
    await change("a", "select");
    await change("mine");
    request.mockRejectedValueOnce("studio_conflict");
    await click("Save");
    expect(source()).toBe("mine");
    request.mockResolvedValueOnce({ ...a, id: "copy", html: "mine" });
    await click("Save a copy");
    expect(request).toHaveBeenCalledWith("/project", {
      action: "webSave", workspaceId: "w", id: null, revision: null, name: "First", html: "mine",
    });
  });

  it("limits UTF-8 bytes, validates names, and keeps imports received during a save", async () => {
    await render();
    const exact = "😀".repeat(10 * 1024 * 1024 / 4);
    await change(exact + "!");
    await change("Page", "input");
    await click("Run");
    await click("Save");
    expect(host.textContent).toContain("exceeds 10 MiB");
    await change(exact);
    expect(host.textContent).toContain("10.00 MiB / 10 MiB");
    expect(sessionStorage.length).toBe(0);
    await render({ workspaceId: "another" });
    expect(source()).toBe("");
    await render();
    expect(source()).toBe(exact);
    await click("Run");
    expect(frame()?.getAttribute("src")).toBe(studioWebUrl(token));
    await click("Stop");
    await change("x".repeat(61), "input");
    await click("Save");
    expect(request.mock.calls.map(([, r]) => r.action)).toEqual(["webList", "webList", "webList", "webRun"]);
    await change(" Page ", "input");
    const saving = Promise.withResolvers<typeof a>();
    request.mockReturnValueOnce(saving.promise);
    await click("Save");
    expect(request).toHaveBeenLastCalledWith("/project", {
      action: "webSave", workspaceId: "w", id: null, revision: null, name: "Page", html: exact,
    });
    await render({ incoming: code });
    await render();
    await act(async () => saving.resolve({ ...a, name: "Page", html: exact }));
    expect(source()).toBe(exact);
    await click("Replace source");
    expect(source()).toBe(code);
    expect(frame()).toBeNull();
  });
});
