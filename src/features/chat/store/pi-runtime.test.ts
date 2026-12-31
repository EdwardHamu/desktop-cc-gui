import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import type { EngineEventPayload } from "@/lib/events";
import { useChatStore } from "../store";
import { handleEngineEvents, optimisticMeta, settledRuns, type EngineEventDeps } from "./engine-events";
import { piHistoryAgents, PiRuntimeStore, piRuntime } from "./pi-runtime";
import { EMPTY_SESSION, runRouting, untrackRun } from "./stream";

vi.mock("@/lib/ipc", () => ({
  ipc: {
    piParkedRuns: vi.fn(async () => ({})),
    liveRuns: vi.fn(async () => []),
    rescanSessions: vi.fn(async () => {}),
    sendMessage: vi.fn(),
    loadSessionPage: vi.fn(async () => ({ messages: [], nextBefore: null })),
  },
}));

const sessionId = "native-id";
const runId = "pi-rpc";
const key = "pi/" + sessionId;
const tab = { sessionId, engine: "pi", workspacePath: "/ws" };
const job = { kind: "background", id: "42", state: "running", label: "build", startedAt: 1700000000000 };
const park = { awaitingFollowup: true };

function ev(seq: number, kind: EngineEventPayload["kind"], data: unknown, run = runId): EngineEventPayload {
  return { sessionId, runId: run, engine: "pi", seq, kind, data };
}

function deps(): EngineEventDeps {
  return {
    set: useChatStore.setState,
    get: useChatStore.getState,
    drainQueue: vi.fn(),
    markUnseenIfBackground: vi.fn(),
    upsertSessionMeta: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  settledRuns.clear();
  useChatStore.setState({
    active: tab, openTabs: [tab], sessions: [], streamingByKey: {}, archivedSessionKeys: {},
    bySession: { [key]: { ...EMPTY_SESSION } }, drafts: {}, composerAttachments: {},
  });
});

afterEach(() => {
  for (const id of runRouting.keys()) untrackRun(id);
  runRouting.clear();
  piRuntime.forget(sessionId);
});

describe("Pi runtime event routing", () => {
  it("does not project unowned runtime or resumes across colliding workspace ids", () => {
    const d = deps();
    useChatStore.setState({ sessions: [
      optimisticMeta("pi", sessionId, tab.workspacePath, "local"),
      optimisticMeta("pi", sessionId, "/other", "other"),
    ] });
    handleEngineEvents([
      ev(1, "pi_runtime", { jobs: [job] }),
      ev(2, "turn_resumed", null),
    ], d);
    expect(piRuntime.get(sessionId)).toBeUndefined();
    expect(runRouting.has(runId)).toBe(false);
    expect(d.get().bySession[key].streaming).toBe(false);
  });

  it("does not use an evicted key alone to resume an ambiguous session", () => {
    const d = deps();
    d.set(() => ({ sessions: [
      optimisticMeta("pi", sessionId, tab.workspacePath, "first"),
      optimisticMeta("pi", sessionId, "/other", "second"),
    ] }));
    settledRuns.set(runId, { kind: "done", evictedKey: key });
    handleEngineEvents([ev(2, "turn_resumed", null)], d);
    expect(runRouting.has(runId)).toBe(false);
    expect(d.get().bySession[key].streaming).toBe(false);
    expect(settledRuns.has(runId)).toBe(true);
  });

  it("keeps manual progress until the response; a failed compact can still resume a parked job", () => {
    const d = deps();
    const compaction = { automatic: false, startedAt: 123, trigger: "manual" as const };
    useChatStore.setState({ bySession: { [key]: { ...EMPTY_SESSION, compaction, streaming: true } } });
    const context = { model: "p/a", window: 128000, autoCompactionEnabled: true };
    handleEngineEvents([
      ev(1, "pi_runtime", { jobs: [job], context }),
      ev(2, "compaction", { active: true, reason: "manual" }),
      ev(3, "compaction", { active: false }),
    ], d);
    expect(d.get().bySession[key].compaction).toEqual(compaction);
    handleEngineEvents([{ ...ev(4, "error", "too short"), awaitingFollowup: true }], d);
    expect(d.get().bySession[key]).toMatchObject({ streaming: false, compaction: null, error: "too short" });
    expect(piRuntime.get(sessionId)).toMatchObject({ parkedRunId: runId, jobs: [job], context });
    handleEngineEvents([ev(5, "turn_resumed", null), ev(6, "compaction", { active: true, reason: "overflow" })], d);
    expect(d.get().bySession[key].compaction?.automatic).toBe(true);
    handleEngineEvents([ev(7, "compaction", { active: false })], d);
    expect(d.get().bySession[key]).toMatchObject({ streaming: true, compaction: null });
    handleEngineEvents([ev(8, "done", park)], d);
    expect(d.get().bySession[key].streaming).toBe(false);
  });

  it("retires the live goal on close without erasing the Harness objective", () => {
    const store = new PiRuntimeStore();
    store.accept(sessionId, ev(1, "pi_runtime", { goal: { objective: "saved" }, status: "85 tok left" }));
    store.accept(sessionId, ev(2, "pi_runtime", { closed: true }));
    store.accept(sessionId, ev(3, "pi_runtime", { status: "active" }));
    expect(store.get(sessionId)).toMatchObject({ status: null, goal: { objective: "saved" } });
  });

  it("localizes a refused extension preflight on the owning session", () => {
    handleEngineEvents([ev(1, "error", "CCGUI_PI_GOAL_UNAVAILABLE")], deps());
    expect(useChatStore.getState().bySession[key]?.error).toBe(i18n.t("chat.piRuntime.goalUnavailable"));
    expect(ipc.sendMessage).not.toHaveBeenCalled();
  });

  it("ignores client threshold requests even when called outside the footer", async () => {
    await useChatStore.getState().compactContext(key, { trigger: "threshold" });
    expect(ipc.sendMessage).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySession[key].compaction).toBeFalsy();
  });

  it("merges only supplied job fields, isolates job kinds, and distinguishes omission from clear", () => {
    const d = deps();
    handleEngineEvents([
      ev(1, "pi_runtime", {
        jobs: [job, { ...job, kind: "subagent", model: "reviewer" }],
        goal: { objective: "release", status: "active", doneWhen: ["tests"] },
        todos: [{ id: "t2", step: "test", status: "blocked", dependsOn: ["t1"] }],
        status: "goal 1/2",
      }),
      ev(2, "pi_runtime", { jobs: [{ ...job, state: "completed", label: null, exitCode: 0 }] }),
      ev(2, "pi_runtime", { jobs: [job] }),
      { ...ev(3, "pi_runtime", { status: "wrong engine" }), engine: "omp" },
    ], d);
    expect(piRuntime.get(sessionId)).toEqual({
      jobs: [{ ...job, state: "completed", exitCode: 0 }, { ...job, kind: "subagent", model: "reviewer" }],
      goal: { objective: "release", status: "active", doneWhen: ["tests"] },
      todos: [{ id: "t2", step: "test", status: "blocked", dependsOn: ["t1"] }],
      status: "goal 1/2",
    });
    expect(piRuntime.get(null)).toBeUndefined();
    expect(piRuntime.get("elsewhere")).toBeUndefined();
    expect(piRuntime.get(key)).toBeUndefined();
    handleEngineEvents([ev(3, "pi_runtime", { goal: null, todos: null, status: null, jobs: [] })], d);
    expect(piRuntime.get(sessionId)).toMatchObject({ goal: null, todos: null, status: null });
    expect(piRuntime.get(sessionId)?.jobs).toHaveLength(2);
    expect(d.get().bySession[key].streaming).toBe(false);
    expect(runRouting.has(runId)).toBe(false);
  });

  it("accepts progress after done without adopting, draining or notifying twice; resumes only on the marker", () => {
    const d = deps();
    handleEngineEvents([
      ev(1, "pi_runtime", { jobs: [job] }),
      ev(2, "done", park),
      ev(3, "pi_runtime", { jobs: [{ kind: job.kind, id: job.id, state: "waiting" }] }),
    ], d);
    expect(piRuntime.get(sessionId)).toMatchObject({ parkedRunId: runId, jobs: [{ ...job, state: "waiting" }] });
    expect(d.get().streamingByKey[key]).toBeFalsy();
    expect(d.drainQueue).toHaveBeenCalledTimes(1);
    expect(d.markUnseenIfBackground).toHaveBeenCalledTimes(1);
    handleEngineEvents([ev(4, "turn_resumed", null)], d);
    expect(d.get().streamingByKey[key]).toBe(true);
    expect(piRuntime.get(sessionId)?.parkedRunId).toBeUndefined();
    handleEngineEvents([
      ev(5, "done", park),
      ev(6, "pi_runtime", { jobs: [{ kind: "subagent", id: "1", state: "failed" }], closed: true }),
      ev(7, "pi_runtime", { jobs: [job] }),
      ev(8, "turn_resumed", null),
    ], d);
    expect(piRuntime.get(sessionId)?.jobs.map(j => j.state)).toEqual(["unknown", "failed"]);
    expect(piRuntime.get(sessionId)?.parkedRunId).toBeUndefined();
    expect(d.get().streamingByKey[key]).toBeFalsy();
    expect(d.drainQueue).toHaveBeenCalledTimes(2);
  });

  it("carries active jobs to a replacement run even if launch precedes continuedFrom", () => {
    const d = deps();
    handleEngineEvents([
      ev(1, "pi_runtime", { jobs: [job], status: "original" }),
      ev(2, "done", park),
      ev(1, "launch", {}, "new"),
      ev(2, "pi_runtime", { continuedFrom: runId }, "new"),
      ev(3, "done", park, "new"),
      ev(3, "pi_runtime", { closed: true, status: "late" }),
      ev(4, "turn_resumed", null),
      ev(5, "delta", "stale text"),
    ], d);
    expect(piRuntime.get(sessionId)).toMatchObject({ jobs: [job], parkedRunId: "new", status: "original" });
    expect(d.get().streamingByKey[key]).toBeFalsy();
    expect(runRouting.size).toBe(0);
  });

  it.each(["completed", "failed", "cancelled"])("does not revive a %s job from a later list or inspect", state => {
    const store = new PiRuntimeStore();
    store.accept(sessionId, ev(1, "pi_runtime", { jobs: [{ ...job, state, endedAt: 1700000000100 }] }));
    store.accept(sessionId, ev(2, "pi_runtime", { closed: true }));
    store.accept(sessionId, ev(1, "pi_runtime", { jobs: [{ ...job, label: "stale" }] }, "later"));
    store.accept(sessionId, ev(2, "pi_runtime", { jobs: [{ ...job, state: "unknown" }] }, "later"));
    expect(store.get(sessionId)?.jobs).toEqual([{ ...job, state, endedAt: 1700000000100 }]);
  });

  it("keeps a new chat prefix private to its run until the internal session id arrives", () => {
    const store = new PiRuntimeStore();
    store.accept(null, ev(1, "pi_runtime", { status: "first" }));
    store.accept(null, ev(1, "pi_runtime", { status: "second" }, "other"));
    expect(store.get(sessionId)).toBeUndefined();
    store.bind("other", "second-id");
    store.accept(sessionId, ev(2, "session", sessionId));
    expect(store.get(sessionId)?.status).toBe("first");
    expect(store.get("second-id")?.status).toBe("second");
  });

  it("preserves a parked owner and restores the draft if a settings conflict rejects the optimistic send", async () => {
    handleEngineEvents([ev(1, "done", park)], deps());
    vi.mocked(ipc.sendMessage).mockRejectedValueOnce(new Error("CCGUI_PI_FOLLOWUP_SETTINGS"));
    await useChatStore.getState().send("unsent", []);
    const s = useChatStore.getState();
    expect(s.bySession[key].error).toBe(i18n.t("chat.piFollowupSettings"));
    expect(s.bySession[key].messages).toHaveLength(0);
    expect(s.drafts[key]).toBe("unsent");
    expect(piRuntime.get(sessionId)?.parkedRunId).toBe(runId);
  });
});

describe("Pi subagent snapshots", () => {
  function tool(name: string, details: unknown, args?: unknown) {
    return { seq: 1, ts: null, role: "tool", text: `subagent_${name} · private-task`, args, result: { details } };
  }

  it.each([
    ["partial", "Output limit"], ["timed_out", "Timed out"], ["failed", "Missing tool"],
    ["failed", "Unknown model"], ["failed", "Model unavailable"],
  ])("retains %s (%s) across late events and cache recovery", async (state, reason) => {
    const store = new PiRuntimeStore();
    const agent = { kind: "subagent", id: "a" };
    const expected = { ...agent, label: "Audit (2)", state, reason, elapsedMs: 90, waitedMs: 0 };
    store.accept(sessionId, ev(1, "pi_runtime", { jobs: [
      { ...agent, label: expected.label, state: "running", elapsedMs: 30, waitedMs: 25 },
      { ...agent, state, reason, elapsedMs: 90, waitedMs: 0, label: "replacement", summary: "private-summary",
        error: "private-error", task: "private-task", message: "private-message", display: { label: "private-task" } },
    ] }));
    store.accept(sessionId, ev(2, "pi_runtime", { jobs: [
      { ...agent, state, elapsedMs: -1, waitedMs: null, reason: "private-error" },
      { ...agent, state: "running", elapsedMs: 500, waitedMs: 40 },
      { ...agent, state: "completed", elapsedMs: 800 },
    ], closed: true }));
    expect(store.get(sessionId)?.jobs).toEqual([expected]);
    await Promise.resolve();
    const raw = sessionStorage.getItem("ccgui-next.piRuntime:v1") ?? localStorage.getItem("ccgui-next.piRuntime:v1");
    expect(raw).toContain(expected.label);
    expect(raw).not.toContain("private-");
    const restored = new PiRuntimeStore();
    await restored.restore();
    expect(restored.get(sessionId)?.jobs).toEqual([expected]);
  });

  it("rejects invalid metrics, arbitrary reasons and subagent-only fields on background jobs", () => {
    const store = new PiRuntimeStore();
    const agent = { kind: "subagent", id: "a", state: "failed" };
    const invalid = [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "12", {}, null];
    store.accept(sessionId, ev(1, "pi_runtime", { jobs: [
      ...invalid.map(n => ({ ...agent, elapsedMs: n, waitedMs: n, label: "Job #1", reason: "Timed out: private" })),
      job, ...["timed_out", "partial"].map(state => ({ kind: job.kind, id: job.id, state,
        reason: "Timed out", elapsedMs: 13, waitedMs: 9 })),
    ] }));
    expect(store.get(sessionId)?.jobs).toEqual([agent, job]);
  });

  it("revalidates cached fields and only backfills the name from a late spawn", async () => {
    const agent = { kind: "subagent", id: "a", state: "partial", elapsedMs: 900 };
    const stale = { ...agent, state: "queued", elapsedMs: 1, label: "Review" };
    const raw = JSON.stringify([{ sessionId, runId, seq: 1, updated: Date.now(), value: { jobs: [
      { ...agent, reason: "private-error", waitedMs: -4, summary: "private-output", display: { label: "private-task" } },
    ] } }]);
    for (const storage of [localStorage, sessionStorage]) storage.setItem("ccgui-next.piRuntime:v1", raw);
    const restored = new PiRuntimeStore();
    await restored.restore();
    expect(restored.get(sessionId)?.jobs).toEqual([agent]);
    restored.accept(sessionId, ev(2, "pi_runtime", { jobs: [stale] }));
    const expected = [{ ...agent, label: stale.label }];
    expect(restored.get(sessionId)?.jobs).toEqual(expected);
    expect(piHistoryAgents([
      tool("wait", { jobId: agent.id, state: agent.state, display: { elapsedMs: agent.elapsedMs } }),
      tool("spawn", { jobId: agent.id, state: stale.state, display: { elapsedMs: 1 } }, { label: stale.label }),
    ])).toEqual(expected);
  });

  it("matches inspect metadata by unique jobId and preserves terminal snapshots and explicit names", () => {
    const first = { jobId: "first", state: "partial", resultSummary: "private-result" };
    const second = { jobId: "second", state: "timed_out", error: "private-error" };
    expect(piHistoryAgents([
      tool("spawn", { jobId: "first", state: "queued", display: { label: "Audit (2)", labelIndex: 2 } }, { label: "Audit" }),
      tool("wait", { ...first, display: { label: "private-task", elapsedMs: 60, waitedMs: 45 } }),
      tool("inspect", { jobs: [first, second], display: { jobs: [
        { jobId: "second", label: "Check", elapsedMs: 83, reason: "Timed out" },
        { jobId: "first", label: "Other", elapsedMs: 60, reason: "Output limit" },
        { jobId: "extra", label: "private-extra", elapsedMs: 5 },
      ] } }),
      tool("wait", { ...first, display: { waitedMs: 0 } }),
      tool("wait", { ...first, state: "running", display: { elapsedMs: 200, waitedMs: 20 } }),
      tool("cancel", { ...second, state: "cancelled", display: { elapsedMs: 1 } }),
    ])).toEqual([
      { kind: "subagent", id: "first", state: "partial", label: "Audit (2)", elapsedMs: 60, waitedMs: 0, reason: "Output limit" },
      { kind: "subagent", id: "second", state: "timed_out", label: "Check", elapsedMs: 83, reason: "Timed out" },
    ]);
  });

  it("does not promote a wait timeout, task preview or broker traffic to job metadata", () => {
    const active = { jobId: "a", state: "running" };
    const display = { label: "private-task", elapsedMs: 0, reason: "Timed out", question: "private-question" };
    expect(piHistoryAgents([
      tool("spawn", { ...active, display }, { task: "private-task" }),
      tool("wait", { ...active, timedOut: true, interrupted: true, display: { ...display, waitedMs: 0 } }),
      tool("send", { jobId: "broker", state: "completed", display }),
      tool("inspect", { jobs: [active], display: { jobs: [{ ...display, jobId: "a", label: "Job #12" }] } }),
      tool("cancel", { jobId: "old", state: "cancelled" }),
      tool("wait", { jobId: "failed", state: "failed", error: "private-error" }),
    ])).toEqual([
      { kind: "subagent", id: "a", state: "unknown", elapsedMs: 0, waitedMs: 0 },
      { kind: "subagent", id: "old", state: "cancelled" },
      { kind: "subagent", id: "failed", state: "failed" },
    ]);
  });

  it("only takes a matching numbered suffix from a spawn display", () => {
    const displays = [undefined, { label: "private-task" }, { label: "Audit (2)", labelIndex: 3 },
      { label: "Audit (2)" }, { label: "Audit (1)", labelIndex: 1 }, { label: "Audit (2)", labelIndex: "2" }];
    for (const display of displays) {
      expect(piHistoryAgents([tool("spawn", { jobId: "a", state: "queued", display }, { label: "Audit" })]))
        .toEqual([{ kind: "subagent", id: "a", state: "unknown", label: "Audit" }]);
    }
  });

  it("ignores ambiguous, malformed and private inspect fields", () => {
    const labels = ["Job #1 (2)", "private-task", "prefix private-error", "private-summary", "private-output",
      "bad\nname", "x".repeat(81), "  ", null];
    const jobs = labels.map((_, i) => ({ jobId: `job-${i}`, state: "failed", task: "private-task",
      error: "private-error", errorSummary: "private-summary", resultSummary: "private-output" }));
    const items = jobs.map(({ jobId }, i) => ({ jobId, label: labels[i], elapsedMs: 0, reason: "private-error" }));
    expect(piHistoryAgents([
      tool("inspect", { jobs: [null, {}, ...jobs], display: { jobs: [null, ...items,
        { jobId: "job-0", label: "ambiguous", reason: "Unknown model", elapsedMs: 9 }] } }),
      tool("inspect", { jobs, display: { jobs: [{ jobId: "job-0", label: "unsafe", elapsedMs: -1 }] } }),
    ])).toEqual(jobs.map(({ jobId }, i) => ({
      kind: "subagent", id: jobId, state: "failed", ...(i !== 0 && { elapsedMs: 0 }),
    })));
  });
});

describe("Pi runtime recovery", () => {
  async function cache() {
    const store = new PiRuntimeStore();
    store.accept(sessionId, ev(1, "pi_runtime", {
      jobs: [{ ...job, summary: "private-output", args: "private-args" }],
      goal: { objective: "release", raw: "private-context" },
      todos: [{ step: "test", status: "pending" }],
    }));
    store.accept(sessionId, ev(2, "done", park));
    await Promise.resolve();
  }

  it.each(["gone", "parked", "active"])("uses host evidence, never cached liveness: %s", async mode => {
    await cache();
    const raw = sessionStorage.getItem("ccgui-next.piRuntime:v1") ?? localStorage.getItem("ccgui-next.piRuntime:v1");
    expect(raw).toContain("release");
    expect(raw).not.toMatch(/private-|parkedRunId/);
    vi.mocked(ipc.piParkedRuns).mockResolvedValueOnce(mode === "parked" ? { [sessionId]: runId } : {});
    vi.mocked(ipc.liveRuns).mockResolvedValueOnce(mode === "active" ? [runId] : []);
    const restored = new PiRuntimeStore();
    const pending = restored.restore();
    expect(restored.get(sessionId)?.parkedRunId).toBeUndefined();
    await pending;
    expect(restored.get(sessionId)?.parkedRunId).toBe(mode === "parked" ? runId : undefined);
    expect(restored.get(sessionId)).toMatchObject({
      jobs: [{ ...job, state: mode === "gone" ? "unknown" : "running" }],
      goal: { objective: "release" }, todos: [{ step: "test", status: "pending" }],
    });
    expect(restored.get(sessionId)?.jobs[0].summary).toBeUndefined();
  });

  it("restores unmodified live jobs when a fresh event outruns a stale host lookup", async () => {
    await cache();
    const wait = Promise.withResolvers<string[]>();
    vi.mocked(ipc.liveRuns).mockReturnValueOnce(wait.promise);
    const restored = new PiRuntimeStore();
    const pending = restored.restore();
    expect(restored.get(sessionId)?.jobs[0].state).toBe("unknown");
    restored.accept(sessionId, ev(3, "turn_resumed", null));
    restored.accept(sessionId, ev(4, "pi_runtime", { status: "fresh" }));
    wait.resolve([]);
    await pending;
    expect(restored.get(sessionId)).toMatchObject({ jobs: [job], status: "fresh" });
    expect(restored.get(sessionId)?.parkedRunId).toBeUndefined();
  });

  it("does not install a late parked snapshot over a close or a new run", async () => {
    await cache();
    const wait = Promise.withResolvers<Record<string, string>>();
    vi.mocked(ipc.piParkedRuns).mockReturnValueOnce(wait.promise);
    const restored = new PiRuntimeStore();
    const pending = restored.restore();
    restored.accept(sessionId, ev(3, "pi_runtime", { closed: true }));
    restored.accept(sessionId, ev(1, "pi_runtime", { status: "new status" }, "next"));
    wait.resolve({ [sessionId]: runId });
    await pending;
    expect(restored.get(sessionId)?.parkedRunId).toBeUndefined();
    expect(restored.get(sessionId)?.status).toBe("new status");
    expect(restored.get(sessionId)?.jobs[0].state).toBe("unknown");
  });

  it("recovers an uncached parked run after refresh and handles a subsequent follow-up", async () => {
    vi.mocked(ipc.piParkedRuns).mockResolvedValueOnce({ [sessionId]: runId });
    await piRuntime.restore();
    expect(piRuntime.get(sessionId)?.parkedRunId).toBe(runId);
    handleEngineEvents([ev(9, "turn_resumed", null)], deps());
    expect(piRuntime.get(sessionId)?.parkedRunId).toBeUndefined();
    expect(useChatStore.getState().streamingByKey[key]).toBe(true);
  });

  it("bounds the job list and label length, preserving live work and complete surrogate pairs", () => {
    const store = new PiRuntimeStore();
    const jobs = Array.from({ length: 128 }, (_, n) => ({ ...job, id: "old-" + n, state: "completed" }));
    store.accept(sessionId, ev(1, "pi_runtime", { jobs: [{ ...job, label: "a".repeat(255) + "🙂" }, ...jobs] }));
    expect(store.get(sessionId)?.jobs).toHaveLength(64);
    expect(store.get(sessionId)?.jobs[0]).toEqual({ ...job, label: "a".repeat(255) });
  });
});
