import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { PluginStudio } from "./PluginStudio";
import type { DevState, StudioApp, StudioSpec } from "./api";

const request = vi.hoisted(() => vi.fn());
const development = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({
  studioRequest: (path: string, data: { action: string }) =>
    data.action === "development" ? development(path, data) : request(path, data),
}));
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
  development.mockReset().mockResolvedValue({ enabled: false, mode: "manual", drafts: [], pending: [] } satisfies DevState);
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
    request.mockResolvedValueOnce({ ...app, verified: true });
    await click("Apply and enable");
    expect(host.textContent).toContain("Automatic verification passed");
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
    expect(host.textContent).not.toContain("Automatic verification passed");
  });

  it("does not claim host verification for an explicitly unchecked local release", async () => {
    await render("/a", JSON.stringify(spec));
    request.mockResolvedValueOnce(spec);
    await click("Check and preview");
    await click("Review changes");
    request.mockResolvedValueOnce({ ...app, verified: false });
    await click("Apply and enable");
    expect(host.textContent).toContain("Original");
    expect(host.textContent).not.toContain("Automatic verification passed");
    expect(host.textContent).not.toContain("Ask Pi to check this version");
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
    request.mockResolvedValueOnce({ ...rolledBack, verified: true });
    await click("Roll back", dialog());
    expect(host.textContent).toContain("Automatic verification passed");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "rollback", id: spec.id, revision: "first" });
    expect(host.textContent).toContain("Original");
    request.mockResolvedValueOnce({ ...rolledBack, enabled: false, revision: "off" });
    await click("Disable");
    expect(host.textContent).not.toContain("Automatic verification passed");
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

  it("changes Pi access only on explicit confirmation and scopes both enable and disable to this workspace", async () => {
    await render();
    await click("Manage access");
    expect(dialog().textContent).toContain("local Pi automatically receives");
    expect(dialog().textContent).toContain("ID, name, view and enabled status");
    expect(dialog().textContent).toContain("every turn, without any rows");
    expect(dialog().textContent).toContain("does not grant row access");
    expect(dialog().textContent).toContain("clears all pending requests");
    const toggle = () => dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(toggle().checked).toBe(false);
    expect(dialog().querySelectorAll<HTMLInputElement>('input[type="radio"]')[0].checked).toBe(true);
    await act(async () => toggle().click());
    await act(async () => dialog().querySelectorAll<HTMLInputElement>('input[type="radio"]')[2].click());
    expect(request).toHaveBeenCalledTimes(1);
    const state = { enabled: true, mode: "auto", drafts: [], pending: [] };
    request.mockResolvedValueOnce(state);
    await click("Confirm access");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "policy", enabled: true, mode: "auto", forceVerification: false });
    await click("Manage access");
    await act(async () => toggle().click());
    request.mockResolvedValueOnce({ ...state, enabled: false });
    await click("Turn off development");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "policy", enabled: false, mode: "auto", forceVerification: false });
  });

  it("saves host verification independently while Pi development is off, treating legacy policies as off", async () => {
    await render();
    await click("Manage access");
    const [access, verification] = dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(verification.checked).toBe(false);
    expect(verification.closest("label")?.textContent).toContain("Require host verification");
    expect(dialog().textContent).toContain("no automatic rollback");
    expect(button("Save settings").disabled).toBe(true);
    await act(async () => verification.click());
    expect(access.checked).toBe(false);
    expect(button("Save settings").disabled).toBe(false);
    await act(async () => verification.click());
    expect(button("Save settings").disabled).toBe(true);
    await act(async () => verification.click());
    expect(request).toHaveBeenCalledTimes(1);
    const policy = { enabled: false, mode: "manual", forceVerification: true };
    request.mockResolvedValueOnce({ ...policy, drafts: [], pending: [] });
    await click("Save settings");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "policy", ...policy });
    await click("Manage access");
    expect(dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].checked).toBe(true);
    expect(dialog().textContent).toContain("rolls back the change");
    expect(button("Save settings").disabled).toBe(true);
    await click("Cancel");
    await render("/b");
    await click("Manage access");
    expect(dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].checked).toBe(false);
  });

  it("blocks a stale access edit when only host verification changes externally", async () => {
    await render();
    await click("Manage access");
    await act(async () => dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    const off = { enabled: false, mode: "manual", drafts: [], pending: [], forceVerification: false };
    development.mockResolvedValueOnce(off);
    await changed();
    expect(button("Confirm access").disabled).toBe(false);
    development.mockResolvedValueOnce({ ...off, forceVerification: true });
    await changed();
    expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
    expect(button("Confirm access").disabled).toBe(true);
    await click("Confirm access");
    expect(request.mock.calls.every(([, data]) => data.action === "list")).toBe(true);
  });

  const candidate = {
    id: spec.id, spec: { ...spec, name: "Revised", tools: ["add"] }, revision: app.revision,
    summary: "Change tools", preview: [{ id: "example", values: { title: "Fake example" } }],
  };
  const proposal = { ...candidate, action: "publish", proposalId: "p1" };
  const queue = { enabled: true, mode: "manual", drafts: [], pending: [proposal] };

  it("can turn off verification alone and reflects the returned queue without losing drafts", async () => {
    const state = { ...queue, mode: "smart", forceVerification: true, drafts: [{ ...candidate, draftId: "d1" }] };
    development.mockResolvedValue(state);
    await render();
    expect(host.textContent).toContain("Pending approval");
    await click("Manage access");
    await act(async () => dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1].click());
    expect(dialog().textContent).toContain("clears all pending requests");
    request.mockResolvedValueOnce({ ...state, forceVerification: false, pending: [] });
    await click("Save settings");
    expect(request).toHaveBeenLastCalledWith("/a", {
      action: "policy", enabled: true, mode: "smart", forceVerification: false,
    });
    expect(host.textContent).not.toContain("Pending approval");
    expect(host.textContent).toContain("View draft");
  });

  it("rechecks an approval, shows only backend samples, blocks a superseded proposal and allows rejection", async () => {
    request.mockResolvedValue([app]);
    development.mockResolvedValue(queue);
    await render();
    await click("Review changes");
    expect(development).toHaveBeenCalledTimes(2);
    expect(dialog().textContent).toContain("Fake example");
    expect(dialog().textContent).not.toContain("Original");
    expect(dialog().textContent).toContain("Add rows");
    expect(dialog().textContent).toContain("Current configuration");
    const approve = "Approve · Publish and enable";
    expect(button(approve).disabled).toBe(false);
    development.mockResolvedValue({ ...queue, pending: [{ ...proposal, proposalId: "p2" }] });
    await changed();
    expect(button(approve).disabled).toBe(true);
    expect(button("Reject").disabled).toBe(true);
    await click("Cancel");
    await click("Review changes");
    request.mockResolvedValueOnce({ status: "rejected" });
    development.mockResolvedValue({ ...queue, pending: [] });
    await click("Reject");
    expect(request).toHaveBeenCalledWith("/a", { action: "reject", proposalId: "p2" });
    expect(host.textContent).not.toContain("Pending approval");
  });

  it("never falls back to the old queue on a failed development read and sends only the reviewed proposal ID", async () => {
    request.mockResolvedValue([app]);
    development.mockResolvedValue(queue);
    await render();
    development.mockRejectedValueOnce("studio_storage");
    await click("Review changes");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain("Could not access workspace data");
    await changed();
    request.mockResolvedValueOnce({ status: "applied" });
    development.mockResolvedValue({ ...queue, pending: [] });
    await click("Approve · Publish and enable");
    expect(request).toHaveBeenCalledWith("/a", { action: "approve", proposalId: "p1" });
    expect(request).toHaveBeenLastCalledWith("/a", { action: "list" });
  });

  it("points to a Pi recheck after manual approval without implying the app was verified", async () => {
    request.mockResolvedValue([app]);
    development.mockResolvedValue(queue);
    await render();
    await click("Review changes");
    request.mockResolvedValueOnce({
      action: "publish", status: "applied", verified: false, id: spec.id, revision: "next",
    }).mockResolvedValueOnce([{ ...app, revision: "next" }]);
    development.mockResolvedValue({ ...queue, pending: [] });
    await click("Approve · Publish and enable");
    expect(host.textContent).toContain("Ask Pi to check this version");
    expect(host.textContent).not.toContain("Automatic verification passed");
    await changed();
    expect(host.textContent).not.toContain("Ask Pi to check this version");
  });

  it("shows verification only for the approved app and revision after the list refresh", async () => {
    request.mockResolvedValue([app]);
    development.mockResolvedValue(queue);
    await render();
    await click("Review changes");
    const latest = deferred<StudioApp[]>();
    const published = { ...app, revision: "next" };
    const other = { ...published, spec: { ...spec, id: "other" } };
    request.mockResolvedValueOnce({
      action: "publish", status: "applied", verified: true, id: spec.id, revision: "next", enabled: true,
    }).mockReturnValueOnce(latest.promise);
    development.mockResolvedValue({ ...queue, pending: [] });
    await click("Approve · Publish and enable");
    expect(host.textContent).not.toContain("Automatic verification passed");
    await act(async () => latest.resolve([other, published]));
    expect(host.textContent).toContain("Automatic verification passed");
    const select = host.querySelector("select")!;
    await act(async () => {
      select.value = "other";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).not.toContain("Automatic verification passed");
    await act(async () => {
      select.value = spec.id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    request.mockResolvedValueOnce([{ ...published, revision: "external" }]);
    await changed();
    expect(host.textContent).not.toContain("Automatic verification passed");
  });

  it("reports failed automatic verification without claiming a successful publish", async () => {
    request.mockResolvedValue([app]);
    development.mockResolvedValue(queue);
    await render();
    await click("Review changes");
    request.mockRejectedValueOnce("studio_verification_failed");
    await click("Approve · Publish and enable");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Automatic verification failed");
    expect(host.textContent).not.toContain("Automatic verification passed");
    expect(host.textContent).toContain("Original");
  });

  it("protects local edits, opens a specific Pi draft and confirms discard by draft ID", async () => {
    const first = { ...candidate, draftId: "d1" };
    const other = { ...candidate, id: "other", spec: { ...spec, id: "other" }, draftId: "d2", revision: null };
    const state = { ...queue, drafts: [first, other], pending: [] };
    development.mockResolvedValue(state);
    await render();
    await type("keep local");
    await act(async () => [...host.querySelectorAll("button")].filter(b => b.textContent === "View draft")[1].click());
    await click("Edit local copy");
    expect(dialog().textContent).toContain('"id": "other"');
    await click("Keep draft");
    expect(host.querySelector("textarea")?.value).toBe("keep local");
    await click("View draft");
    await click("Discard draft");
    expect(request.mock.calls.every(([, data]) => data.action === "list")).toBe(true);
    request.mockResolvedValueOnce({ ...state, drafts: [other] });
    await click("Confirm discard");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "discard", draftId: "d1" });
    expect(host.querySelector("textarea")?.value).toBe("keep local");
  });

  it("previews a specific archived version without exposing rows, then restores with a pinned revision", async () => {
    const old = { ...spec, name: "Legacy", tools: [] };
    const versions = [
      { versionId: "v2", createdAt: 1700000000123, spec, summary: "Latest" },
      { versionId: "v1", createdAt: 0, spec: old, summary: "" },
    ];
    request.mockResolvedValue([app]);
    await render();
    request.mockResolvedValueOnce(versions);
    await click("Version history");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "history", id: spec.id });
    expect(dialog().textContent).toContain("date unknown");
    const select = dialog().querySelector("select")!;
    await act(async () => {
      select.value = "v1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog().textContent).toContain("Sample 1");
    expect(dialog().textContent).toContain("Current configuration");
    expect(dialog().textContent).not.toContain("Original");
    request.mockResolvedValueOnce({ ...app, spec: old, revision: "next", verified: true });
    await click("Restore this version");
    expect(host.textContent).toContain("Automatic verification passed");
    expect(request).toHaveBeenLastCalledWith("/a", { action: "restore", id: spec.id, revision: "first", versionId: "v1" });
    expect(host.textContent).toContain("Original");
    request.mockResolvedValueOnce(versions);
    await click("Version history");
    await changed();
    expect(button("Restore this version").disabled).toBe(true);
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
    expect(development).toHaveBeenLastCalledWith("/b", { action: "development" });
  });
});
