import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { PluginStudio } from "./PluginStudio";
import type { StudioApp, StudioSpec } from "./api";

const request = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ studioRequest: request }));
vi.mock("@/components/dialogs", () => ({
  ModalShell: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
}));

const spec: StudioSpec = {
  id: "issues",
  name: "Issues",
  description: "<img src=x onerror=alert(1)>",
  view: "table",
  fields: [{ key: "title", label: "Title" }],
  tools: ["list"],
};
const app: StudioApp = {
  spec,
  enabled: true,
  revision: "first",
  previous: null,
  rows: [{ id: "row-1", values: { title: "Original" } }],
  logs: ["agent:add"],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

let root: Root;
let host: HTMLDivElement;
const onCreate = vi.fn();

beforeEach(async () => {
  request.mockReset().mockResolvedValue([]);
  onCreate.mockReset();
  localStorage.clear();
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
});

async function render(workspacePath = "/a", initialDraft?: string) {
  await act(async () => {
    root.render(<PluginStudio workspacePath={workspacePath} initialDraft={initialDraft} onCreate={onCreate} />);
  });
}

function button(label: string, container: Element = host) {
  const match = Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

function dialog() {
  const node = host.querySelector('[role="dialog"]');
  if (!node) throw new Error("Missing dialog");
  return node;
}

async function click(label: string, container?: Element) {
  await act(async () => button(label, container).click());
}

async function type(value: string, selector = "textarea") {
  const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function changed() {
  await act(async () => { window.dispatchEvent(new Event("ccgui-studio-changed")); });
}

describe("PluginStudio", () => {
  it("keeps drafts scoped, protects unsaved edits from chat imports, and never parses code as JSON", async () => {
    await render();
    await click("Task board");
    expect(JSON.parse(host.querySelector("textarea")!.value).view).toBe("board");
    await type("alert(1)");
    await click("Check and preview");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Invalid JSON");
    expect(request).toHaveBeenCalledTimes(1);
    await render("/b", "other");
    expect(host.querySelector("textarea")!.value).toBe("other");
    await render("/a", "incoming");
    await render("/a");
    expect(dialog().textContent).toContain("incoming");
    await click("Keep draft");
    expect(host.querySelector("textarea")!.value).toBe("alert(1)");
    await render("/a", "incoming");
    await click("Replace draft");
    expect(host.querySelector("textarea")!.value).toBe("incoming");
    await render("/b");
    expect(host.querySelector("textarea")!.value).toBe("other");
  });

  it("checks without writing, previews inert sample rows and applies only the reviewed normalized spec", async () => {
    const raw = { ...spec, name: "  Issues  " };
    await render("/a", JSON.stringify(raw));
    request.mockResolvedValueOnce(spec);
    await click("Check and preview");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "check", spec: raw });
    expect(host.querySelector("tbody")?.textContent).toContain("Sample 1");
    expect(host.textContent).toContain(spec.description);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("form")).toBeNull();
    await click("Review changes");
    expect(dialog().textContent).toContain("Read all rows");
    expect(dialog().textContent).toContain("/a");
    await click("Cancel");
    expect(request).toHaveBeenCalledTimes(2);
    await click("Review changes");
    request.mockResolvedValueOnce(app);
    await click("Apply and enable");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "apply", spec, revision: null });
    expect(host.textContent).toContain("Original");
    await click("Edit with AI");
    expect(onCreate).toHaveBeenCalledWith(spec);
    await click("Activity log");
    expect(dialog().textContent).toContain("Pi added a row");
  });

  it("rejects field changes, shows a diff and invalidates approval after an external revision change", async () => {
    request.mockResolvedValueOnce([app]);
    await render("/a", JSON.stringify(spec));
    const bad = { ...spec, fields: [{ key: "other", label: "Other" }] };
    request.mockResolvedValueOnce(bad);
    await type(JSON.stringify(bad));
    await click("Check and preview");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("field keys");
    const update: StudioSpec = { ...spec, view: "cards", tools: ["add"] };
    request.mockResolvedValueOnce(update);
    await type(JSON.stringify(update));
    await click("Check and preview");
    expect(host.querySelectorAll("article")).toHaveLength(3);
    await click("Review changes");
    expect(dialog().textContent).toContain("table");
    expect(dialog().textContent).toContain("cards");
    expect(dialog().textContent).toContain("Add rows");
    request.mockResolvedValueOnce([{ ...app, revision: "changed" }]);
    await changed();
    expect(button("Apply and enable").disabled).toBe(true);
    await click("Cancel");
    await click("Review changes");
    request.mockResolvedValueOnce({ ...app, spec: update, revision: "next" });
    await click("Apply and enable");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "apply", spec: update, revision: "changed" });
  });

  it("requires review for rollback and enable, but not disable, and preserves rows", async () => {
    const previous: StudioSpec = { ...spec, name: "Older", tools: [] };
    request.mockResolvedValueOnce([{ ...app, previous }]);
    await render();
    await click("Roll back");
    expect(dialog().textContent).toContain("Older");
    expect(dialog().textContent).toContain("Pi cannot read or add rows");
    expect(request).toHaveBeenCalledTimes(1);
    const rolledBack = { ...app, spec: previous, previous: spec, revision: "back" };
    request.mockResolvedValueOnce(rolledBack);
    await click("Roll back", dialog());
    expect(request).toHaveBeenLastCalledWith("/a", { action: "rollback", id: spec.id, revision: "first" });
    expect(host.textContent).toContain("Original");
    request.mockResolvedValueOnce({ ...rolledBack, enabled: false, revision: "off" });
    await click("Disable");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "disable", id: spec.id, revision: "back" });
    expect(host.querySelector("form")).toBeNull();
    await click("Enable");
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce({ ...rolledBack, revision: "on" });
    await click("Enable", dialog());
    expect(request).toHaveBeenLastCalledWith("/a", { action: "enable", id: spec.id, revision: "off" });
  });

  it("trims required row values, keeps them on error and refetches events arriving mid-write", async () => {
    request.mockResolvedValue([app]);
    await render();
    await type("  ", "input");
    await click("Add row");
    expect(request).toHaveBeenCalledTimes(1);
    await type("  New  ", "input");
    request.mockRejectedValueOnce("studio_limit");
    await click("Add row");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("limit");
    expect(host.querySelector("input")!.value).toBe("  New  ");
    const pending = deferred<StudioApp>();
    request.mockReturnValueOnce(pending.promise);
    await click("Add row");
    expect(request).toHaveBeenLastCalledWith("/a", {
      action: "add", id: spec.id, revision: "first", values: { title: "New" },
    });
    await changed();
    const row = { id: "row-2", values: { title: "New" } };
    const external = { id: "row-3", values: { title: "External" } };
    request.mockResolvedValueOnce([{ ...app, rows: [row, external] }]);
    await act(async () => pending.resolve({ ...app, rows: [row] }));
    expect(host.textContent).toContain("External");
    expect(host.querySelector("input")!.value).toBe("");
    request.mockResolvedValueOnce({ ...app, rows: [external] });
    await click("Remove row");
    expect(request).toHaveBeenLastCalledWith("/a", {
      action: "remove", id: spec.id, revision: "first", rowId: "row-2",
    });
    expect(host.querySelector("tbody")?.textContent).toBe("External");
  });

  it("does not remove app data until the current revision is confirmed", async () => {
    request.mockResolvedValueOnce([app]);
    await render();
    await click("Uninstall app");
    expect(dialog().textContent).toContain("permanently");
    await click("Cancel");
    expect(request).toHaveBeenCalledTimes(1);
    await click("Uninstall app");
    request.mockResolvedValueOnce(null);
    await click("Uninstall app", dialog());
    expect(request).toHaveBeenLastCalledWith("/a", { action: "uninstall", id: spec.id, revision: "first" });
    expect(host.querySelector("textarea")).not.toBeNull();
  });

  it("groups by the first select only, including empty board columns", async () => {
    const board: StudioSpec = {
      ...spec, view: "board",
      fields: [
        ...spec.fields,
        { key: "status", label: "Status", options: ["Open", "Closed"] },
        { key: "priority", label: "Priority", options: ["Low", "High"] },
      ],
    };
    const row = { id: "one", values: { title: "Task", status: "Closed", priority: "High" } };
    request.mockResolvedValueOnce([{ ...app, spec: board, rows: [row] }]);
    await render();
    const columns = host.querySelectorAll("section");
    expect(columns).toHaveLength(2);
    expect(columns[0].querySelector("article")).toBeNull();
    expect(columns[1].querySelector("article")?.textContent).toContain("Task");
  });

  it("ignores out-of-order lists and checks, and unregisters listeners on workspace change", async () => {
    const first = deferred<StudioApp[]>();
    const check = deferred<StudioSpec>();
    request.mockReturnValueOnce(first.promise);
    await render("/a", JSON.stringify(spec));
    await changed();
    request.mockReturnValueOnce(check.promise);
    await click("Check and preview");
    await type("{}");
    await act(async () => {
      first.resolve([app]);
      check.resolve(spec);
    });
    expect(host.querySelector("textarea")!.value).toBe("{}");
    expect(host.querySelector("table")).toBeNull();
    await render("/b");
    request.mockClear();
    await changed();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/b", { action: "list" });
  });
});
