import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { WebCollaboration } from "./WebCollaboration";

const { request, connect, events, close, update } = vi.hoisted(() => ({
  request: vi.fn(), connect: vi.fn(), events: vi.fn(), close: vi.fn(), update: vi.fn(),
}));
vi.mock("./api", () => ({ studioRequest: request }));
vi.mock("./web-bridge", () => ({ connectWebFrame: connect }));
vi.mock("@/lib/transport", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/transport")>(), listen: events,
}));

const props = {
  workspacePath: "/example", workspaceId: "w", sessionId: "pi-1", sessionTitle: "Test",
  id: "p", revision: "v1", name: "Board", onStop: vi.fn(), onDraft: vi.fn(),
};
const grant = { grantId: "unique", token: "a".repeat(32), nonce: "nonce" };
let host: HTMLDivElement;
let root: Root;
let sync: () => Promise<void>;
let state: Record<string, unknown>;

async function click(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes(label));
  expect(button, label).toBeDefined();
  await act(async () => button?.click());
}

beforeEach(async () => {
  vi.clearAllMocks();
  props.onDraft.mockReturnValue(true);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  state = { log: [], errors: [], snapshot: { stateRev: 1, values: {}, revisions: {} } };
  events.mockImplementation(async (_, cb) => { sync = cb; return vi.fn(); });
  connect.mockReturnValue({ update, close });
  request.mockImplementation(async (_, { op }) => {
    if (op === "start") return grant;
    if (op === "sync") return state;
    if (op === "review") return { html: "<script>never()</script>" };
    if (op === "decide") return { sourceChanged: true, revision: "v2", pageName: "Updated" };
    if (op === "stop" || op === "selection") return null;
    throw Error(op);
  });
  await act(async () => root.render(<WebCollaboration {...props} />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("does not start scripts or grant AI data access implicitly; only hands off a reviewed, frozen selection", async () => {
  expect(request).not.toHaveBeenCalled();
  expect(host.querySelector("iframe")).toBeNull();
  await click("Allow and run");
  const first = request.mock.calls[0][1];
  expect(first).toMatchObject({ op: "start", id: "p", revision: "v1", sessionId: "pi-1" });
  expect(Object.values(first.rights).every(v => v === false)).toBe(true);
  const frame = host.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const ask = connect.mock.calls[0][2];
  await act(async () => {
    await ask("selection", { keys: ["a"] });
    await ask("requestAgent", { text: "<img>Compare" });
    await ask("selection", { keys: ["b"] });
  });
  expect(props.onDraft).not.toHaveBeenCalled();
  expect(host.querySelector("img")).toBeNull();
  props.onDraft.mockReturnValueOnce(false);
  await click("Insert in chat draft");
  expect(props.onDraft).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("<img>Compare");
  await click("Insert in chat draft");
  expect(props.onDraft.mock.calls[1]).toEqual(props.onDraft.mock.calls[0]);
  expect(host.textContent).not.toContain("<img>Compare");
  expect(props.onDraft.mock.calls[0][0]).toContain('"keys":["a"]');
  expect(request.mock.calls.some(([, arg]) => arg.op === "requestAgent")).toBe(false);
  state.snapshot = { stateRev: 3, values: { a: 4 }, revisions: { a: 3 } };
  await act(sync);
  state.snapshot = { stateRev: 2, values: {}, revisions: {} };
  await act(sync);
  expect(update.mock.calls.map(([s]) => s.stateRev)).toEqual([1, 3]);
  expect(host.querySelector("iframe")).toBe(frame);
  await act(async () => root.render(<WebCollaboration {...props} sessionId="pi-2" />));
  expect(close).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith("/example", expect.objectContaining({ op: "stop", grantId: "unique", sessionId: "pi-1" }));
  expect(host.querySelector("iframe")).toBeNull();
});

it("selects or clears all options locally and submits only the final choices", async () => {
  const boxes = [...host.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')];
  expect(boxes).toHaveLength(6);
  expect(boxes.every(box => !box.checked)).toBe(true);
  await act(async () => boxes[0].click());
  await click("Select all");
  expect(boxes.every(box => box.checked)).toBe(true);
  await click("Deselect all");
  expect(boxes.every(box => !box.checked)).toBe(true);
  await click("Select all");
  await act(async () => boxes[1].click());
  expect(request).not.toHaveBeenCalled();
  expect(host.querySelector("iframe")).toBeNull();
  await click("Allow and run");
  expect(request.mock.calls[0][1]).toMatchObject({
    op: "start",
    rights: { read: true, write: false, source: true, suggest: true, diagnostics: true, selectedOnly: true },
  });
});

it("reviews inert source and ends the lease instead of automatically executing an approved update", async () => {
  state.proposal = { kind: "edit", name: "Updated", proposalId: "pr", operationId: "pr",
    diff: { offset: 0, before: "A", after: "B", truncated: true } };
  await act(async () => host.querySelectorAll("input")[0].click());
  await click("Allow and run");
  await click("Apply changes");
  expect(request.mock.calls.some(([, arg]) => arg.op === "decide")).toBe(false);
  await click("Review full proposed source");
  expect(host.textContent).toContain("<script>never()</script>");
  expect(host.querySelector("script")).toBeNull();
  await click("Apply changes");
  expect(host.querySelector("iframe")).toBeNull();
  expect(host.textContent).toContain("Updated");
  expect(host.querySelector("input")?.checked).toBe(false);
  await click("Allow and run");
  expect(request.mock.calls.filter(([, arg]) => arg.op === "start")[1][1].revision).toBe("v2");
});

it("revokes a start that returns after switching sessions without mounting a late iframe", async () => {
  let resolve!: (lease: typeof grant) => void;
  request.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await click("Allow and run");
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Select all")?.disabled).toBe(true);
  await act(async () => root.render(<WebCollaboration {...props} sessionId="pi-2" />));
  await act(async () => resolve(grant));
  expect(connect).not.toHaveBeenCalled();
  expect(request).toHaveBeenLastCalledWith("/example", expect.objectContaining({ op: "stop", sessionId: "pi-1" }));
});
