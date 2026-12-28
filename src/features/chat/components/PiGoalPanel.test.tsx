import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import type { PiGoalSnapshot, PiGoalState } from "@/lib/ipc";
import { PiGoalPanel } from "./PiGoalPanel";

type Props = ComponentProps<typeof PiGoalPanel>;
const limits = { automaticTurns: 25, noProgressTurns: 3, revision: "rev-1" };
const empty = { goal: null, limits };

function snapshot(overrides: Partial<PiGoalState> = {}): PiGoalSnapshot {
  return {
    goal: {
      id: "a", text: "Write tests", status: "active", tokenBudget: 500, tokensUsed: 123,
      iteration: 13, automaticModelTurns: 8, waiting: false, updatedAt: 123, safetyPauseCause: null,
      ...overrides,
    },
    limits,
  };
}

function find(label: string) {
  return Array.from(document.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  );
}

function button(label: string) {
  const el = find(label);
  if (!el) throw new Error("Missing button: " + label);
  return el;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

function field(label: string) {
  const el = Array.from(document.querySelectorAll("label")).find((l) => l.textContent === label)?.control;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) throw new Error("Missing field: " + label);
  return el;
}

function type(label: string, value: string) {
  const el = field(label);
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("PiGoalPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: Props;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    props = {
      snapshot: empty,
      busy: false, loading: false, streaming: false, parked: false, error: null,
      onOpenChange: vi.fn(), onAction: vi.fn(async () => true),
      onSaveLimits: vi.fn(async () => true), onRefresh: vi.fn(async () => true),
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  async function update(next: Partial<Props>) {
    props = { ...props, ...next };
    await act(async () => root.render(<PiGoalPanel {...props} />));
  }

  async function open(next: Partial<Props> = {}) {
    await update(next);
    await click("Goal mode");
    expect(props.onOpenChange).toHaveBeenCalledWith(true);
  }

  it("opens a bounded glass dialog and reports Escape and outside dismissal", async () => {
    await open();
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const surface = dialog.closest(".chat-glass-surface")!;
    expect(surface.className).toContain("max-w-[calc(100vw-32px)]");
    expect(surface.className).toContain("overflow-y-auto");
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(props.onOpenChange).toHaveBeenLastCalledWith(false);
    await click("Goal mode");
    act(() => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(vi.mocked(props.onOpenChange).mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("distinguishes no snapshot, an empty session and a recorded completion", async () => {
    await open({ snapshot: null });
    expect(document.body.textContent).toContain("No snapshot");
    expect(document.body.textContent).not.toContain("Done");
    expect(find("Start goal")).toBeUndefined();
    await update({ snapshot: empty });
    expect(document.body.textContent).toContain("No goal set");
    await update({ snapshot: snapshot({ status: "complete" }) });
    expect(document.body.textContent).toContain("Done");
    expect(find("Edit goal")).toBeUndefined();
    expect(find("Clear goal")).toBeUndefined();
    expect(find("Resume")).toBeUndefined();
    expect(field("Objective").value).toBe("");
    type("Objective", "Next");
    await click("Start goal");
    expect(props.onAction).toHaveBeenCalledWith({ action: "start", objective: "Next" });
  });

  it("guards command words, length and safe integer budgets without truncating or rewriting input", async () => {
    await open();
    for (const value of ["   ", "a".repeat(4001), "pause", "resume x", "edit\nx", "stop", "clear", "status", "--tokens 6 x"]) {
      type("Objective", value);
      expect(button("Start goal").disabled).toBe(true);
    }
    type("Objective", "x".repeat(4000));
    expect(button("Start goal").disabled).toBe(false);
    type("Objective", "  pause\n整理 🧪  ");
    for (const value of ["0", "-5", "1.5", "1e3", "9007199254740992"]) {
      type("Token budget", value);
      expect(button("Start goal").disabled).toBe(true);
    }
    type("Token budget", "20");
    await click("Start goal");
    expect(props.onAction).toHaveBeenCalledExactlyOnceWith({ action: "start", objective: "pause\n整理 🧪", tokenBudget: 20 });
  });

  it("shows live status separately and preserves a failed edit through usage refreshes without clearing the budget", async () => {
    await open({ snapshot: snapshot(), liveStatus: "active 1m", onAction: vi.fn(async () => false) });
    const body = document.body.textContent!;
    for (const value of ["Goal snapshot", "Write tests", "Active", "Live status", "active 1m", "123", "377", "500", "13", "8"]) {
      expect(body).toContain(value);
    }
    await click("Edit goal");
    expect(field("Objective").value).toBe("Write tests");
    type("Objective", "pause now");
    await update({ snapshot: snapshot({ tokensUsed: 300, updatedAt: 456 }) });
    expect(field("Objective").value).toBe("pause now");
    expect(field("Token budget").placeholder).toContain("keep");
    await click("Save goal");
    expect(vi.mocked(props.onAction).mock.calls[0][0]).toStrictEqual({ action: "edit", objective: "pause now" });
    expect(document.body.textContent).toContain("operation failed");
    await update({ snapshot: snapshot({ id: "b" }) });
    expect(button("Save goal").disabled).toBe(true);
    expect(field("Objective").value).toBe("pause now");
    await click("Cancel");
    await click("Edit goal");
    type("Objective", "--tokens 2");
    expect(button("Save goal").disabled).toBe(true);
  });

  it("requires an increased budget for exhausted goals and never shows negative tokens left", async () => {
    await open({ snapshot: snapshot({ status: "budget_limited", tokensUsed: 600 }) });
    expect(document.body.textContent).toContain("Tokens left0");
    expect(find("Resume")).toBeUndefined();
    await click("Edit goal");
    type("Token budget", "600");
    expect(button("Save goal").disabled).toBe(true);
    type("Token budget", "601");
    await click("Save goal");
    expect(props.onAction).toHaveBeenCalledWith({ action: "edit", objective: "Write tests", tokenBudget: 601 });
  });

  it("saves global limits independently and keeps the draft bound to its original revision", async () => {
    await open();
    type("Objective", "My draft");
    type("Automatic turn limit", "");
    type("No-progress turn limit", "0");
    expect(button("Save limits").disabled).toBe(true);
    type("No-progress turn limit", "16");
    await update({ loading: true, snapshot: null });
    await update({ loading: false, snapshot: { ...empty, limits: { ...limits, revision: "rev-2" } } });
    expect(field("Objective").value).toBe("My draft");
    expect(field("No-progress turn limit").value).toBe("16");
    expect(button("Save limits").disabled).toBe(true);
    await click("Reset");
    expect(field("No-progress turn limit").value).toBe("3");
    type("Automatic turn limit", "");
    type("No-progress turn limit", "16");
    await click("Save limits");
    expect(props.onSaveLimits).toHaveBeenCalledWith(null, 16, "rev-2");
    expect(document.body.textContent).toContain("Limits saved");
    expect(field("Objective").value).toBe("My draft");
    expect(props.onAction).not.toHaveBeenCalled();
  });

  it("supports live-only pause and termination before the first checkpoint, but not on streaming alone", async () => {
    await open({ snapshot: null, streaming: true });
    expect(find("Pause")).toBeUndefined();
    expect(find("Terminate run")).toBeUndefined();
    for (const liveStatus of ["active", "active 1m", "85 tok left", "waiting"]) {
      await update({ liveStatus });
      expect(button("Pause").disabled).toBe(false);
      expect(button("Terminate run").disabled).toBe(false);
      expect(find("Resume")).toBeUndefined();
    }
    await click("Pause");
    expect(props.onAction).toHaveBeenCalledWith({ action: "pause" });
    await update({ liveStatus: "paused" });
    expect(find("Terminate run")).toBeUndefined();
  });

  it("allows only pause and confirmed termination while streaming and expires confirmation on run changes", async () => {
    await open({ snapshot: snapshot(), streaming: true });
    for (const action of ["Edit goal", "Clear goal", "Resume", "Start goal"]) expect(find(action)).toBeUndefined();
    expect(field("Automatic turn limit").disabled).toBe(true);
    await click("Terminate run");
    expect(props.onAction).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("interrupt the current run");
    await click("Cancel");
    expect(props.onAction).not.toHaveBeenCalled();
    await click("Terminate run");
    await update({ runId: "replacement" });
    expect(find("Cancel")).toBeUndefined();
    await click("Terminate run");
    await update({ streaming: false, parked: true });
    expect(find("Terminate run")).toBeUndefined();
    expect(find("Cancel")).toBeUndefined();
    await update({ streaming: true, parked: false });
    await click("Terminate run");
    const danger = Array.from(document.querySelectorAll("button")).find((el) => el.classList.contains("bg-button-danger"))!;
    await act(async () => danger.click());
    expect(props.onAction).toHaveBeenCalledExactlyOnceWith({ action: "terminate" });
  });

  it("permits parked waiting and paused resumes without edit, clear or termination", async () => {
    await open({ snapshot: snapshot({ waiting: true }), parked: true });
    expect(button("Pause").disabled).toBe(false);
    await click("Resume");
    expect(props.onAction).toHaveBeenCalledWith({ action: "resume" });
    await update({ snapshot: snapshot({ status: "paused", safetyPauseCause: "no_progress" }) });
    expect(button("Resume").disabled).toBe(false);
    expect(document.body.textContent).toContain("No-progress limit reached");
    for (const action of ["Pause", "Terminate run", "Clear goal", "Edit goal"]) expect(find(action)).toBeUndefined();
    await update({ busy: true });
    expect(button("Resume").disabled).toBe(true);
  });

  it("requires fresh confirmation to clear after the goal changes", async () => {
    await open({ snapshot: snapshot() });
    await click("Clear goal");
    await update({ snapshot: snapshot({ id: "b" }) });
    expect(find("Cancel")).toBeUndefined();
    expect(props.onAction).not.toHaveBeenCalled();
    await click("Clear goal");
    const danger = document.querySelector<HTMLButtonElement>("button.bg-button-danger")!;
    await act(async () => danger.click());
    expect(props.onAction).toHaveBeenCalledExactlyOnceWith({ action: "clear" });
  });

  it("keeps an edit across keyboard dismissal and a new streaming turn without hiding pause", async () => {
    await open({ snapshot: snapshot() });
    await click("Edit goal");
    type("Objective", "Draft");
    await act(async () => {
      field("Objective").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(props.onOpenChange).toHaveBeenLastCalledWith(false);
    await update({ streaming: true });
    await click("Goal mode");
    expect(button("Pause").disabled).toBe(false);
    expect(find("Save goal")).toBeUndefined();
    await update({ streaming: false });
    expect(field("Objective").value).toBe("Draft");
    expect(props.onAction).not.toHaveBeenCalled();
  });

  it("does not fabricate a successful save or leak IPC details on rejection", async () => {
    await open({ onSaveLimits: vi.fn().mockRejectedValue(new Error("private IPC details")) });
    type("No-progress turn limit", "");
    await click("Save limits");
    expect(props.onSaveLimits).toHaveBeenCalledExactlyOnceWith(25, null, "rev-1");
    expect(field("No-progress turn limit").value).toBe("");
    expect(document.body.textContent).not.toContain("Limits saved");
    expect(document.body.textContent).not.toContain("private IPC details");
    expect(document.body.textContent).toContain("operation failed");
    await update({ error: "Conflict: refresh first." });
    expect(document.body.textContent).toContain("Conflict: refresh first.");
  });

  it("switches labels in place across all three locales without resetting drafts", async () => {
    await open();
    type("Objective", "我的 목표");
    for (const [language, trigger, label, save] of [
      ["zh", "目标模式", "目标内容", "保存限制"],
      ["ko", "목표 모드", "목표 내용", "제한 저장"],
      ["en", "Goal mode", "Objective", "Save limits"],
    ]) {
      await act(async () => { await i18n.changeLanguage(language); });
      expect(button(trigger).getAttribute("aria-expanded")).toBe("true");
      expect(button(save).disabled).toBe(true);
      expect(field(label).value).toBe("我的 목표");
    }
  });

  it("reports failed refresh without a success check, and a confirmed refresh with one", async () => {
    vi.useFakeTimers();
    await open({ onRefresh: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true) });
    await click("Refresh");
    expect(button("Refresh").querySelector(".animate-refresh-spin")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(610); });
    expect(document.body.textContent).toContain("Could not refresh");
    expect(button("Refresh").querySelector(".text-notification-success-foreground")?.classList.contains("opacity-0")).toBe(true);
    await click("Refresh");
    await act(async () => { vi.advanceTimersByTime(610); });
    expect(button("Refresh").querySelector(".text-notification-success-foreground")?.classList.contains("opacity-100")).toBe(true);
  });
});
