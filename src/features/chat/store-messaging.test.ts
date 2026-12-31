import { WS, resetStore, engineDeps } from "./chat-store-test-fixture";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type SessionMeta } from "@/lib/ipc";
import i18n from "@/lib/i18n";
import { useChatStore } from "./store";
import { EMPTY_SESSION, routeRun, runRouting } from "./store/stream";
import { sessionKey } from "./store/persistence";
import { listenEngineEvents } from "@/lib/events";
import { handleEngineEvents, optimisticMeta } from "./store/engine-events";
import { piRuntime } from "./store/pi-runtime";
import { registerRuntimeSwitchHooks, registerSessionHooks, registerTurnHooks } from "@/features/plugins/runtime/hooks";

describe("stop during an in-flight send", () => {
  beforeEach(resetStore);

  it("kills the run when Stop is pressed before sendMessage resolves", async () => {
    // Existing resumed session: the tab already carries a native id, so the
    // send takes the run-routing branch (no id adoption).
    const tab = { engine: "omp", sessionId: "sess-42", workspacePath: WS };
    useChatStore.setState({ activeEngine: "omp", openTabs: [tab], active: tab });

    // Hold the actual launch open so Stop precedes its acknowledgement.
    const { promise, resolve: resolveSend } = Promise.withResolvers<{
      runId: string;
      sessionId: string | null;
    }>();
    vi.mocked(ipc.sendMessage).mockReturnValueOnce(promise);

    const sending = useChatStore.getState().send("hello", []);
    await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(1));
    // User presses Stop mid-flight.
    await useChatStore.getState().interrupt();
    expect(useChatStore.getState().bySession["omp/sess-42"]?.interrupted).toBe(
      true,
    );
    // The stop could not have killed anything yet: no run id existed.
    expect(vi.mocked(ipc.interruptSession)).not.toHaveBeenCalledWith("run-9");

    resolveSend({ runId: "run-9", sessionId: null });
    expect(await sending).toBe(false);

    // sendPrompt saw the interrupted flag once the ids materialized and
    // killed the run that Stop could not reach.
    expect(vi.mocked(ipc.interruptSession)).toHaveBeenCalledWith("run-9");
  });

  it("does not launch a stopped before-turn generation after a replacement starts", async () => {
    const tab = { engine: "omp", sessionId: "preparing-42", workspacePath: WS };
    useChatStore.setState({ activeEngine: "omp", openTabs: [tab], active: tab });
    const preparation = Promise.withResolvers<void>();
    const beforeTurns: string[] = [];
    const started: string[] = [];
    const finished: string[] = [];
    const dispose = registerTurnHooks("test.stop-preparation", {
      beforeTurn: (event) => {
        beforeTurns.push(event.turnId);
        if (beforeTurns.length === 1) return preparation.promise;
      },
      onTurnStarted: (event) => { started.push(event.turnId); },
      afterTurn: (event) => { finished.push(event.turnId); },
    });
    const first = useChatStore.getState().send("stopped", []);
    try {
      await vi.waitFor(() => expect(beforeTurns).toHaveLength(1));
      await useChatStore.getState().interrupt();
      expect(ipc.sendMessage).not.toHaveBeenCalled();
      expect(started).toEqual([]);
      vi.mocked(ipc.sendMessage).mockResolvedValueOnce({ runId: "run-replacement", sessionId: "preparing-42" });
      await useChatStore.getState().send("replacement", []);
      preparation.resolve();
      await first;
      expect(ipc.sendMessage).toHaveBeenCalledTimes(1);
      expect(started).toEqual([beforeTurns[1]]);
      handleEngineEvents([
        { runId: "run-replacement", sessionId: "preparing-42", engine: "omp", seq: 1, kind: "done", data: { usage: null } },
      ], engineDeps());
      await Promise.resolve();
      expect(finished).toEqual(started);
    } finally {
      preparation.resolve();
      await first;
      dispose();
    }
  });

  it("cancels only the old run when its acknowledgement follows a replacement launch", async () => {
    const tab = { engine: "omp", sessionId: "overlap-session", workspacePath: WS };
    const key = "omp/overlap-session";
    useChatStore.setState({ activeEngine: "omp", openTabs: [tab], active: tab });
    const oldLaunch = Promise.withResolvers<{ runId: string; sessionId: string | null }>();
    vi.mocked(ipc.sendMessage).mockReturnValueOnce(oldLaunch.promise);
    const started: string[] = [];
    const finished: Array<{ turnId: string; status: string }> = [];
    const dispose = registerTurnHooks("test.overlapping-launches", {
      onTurnStarted: (event) => { started.push(event.turnId); },
      afterTurn: (event) => { finished.push({ turnId: event.turnId, status: event.status }); },
    });
    const oldSending = useChatStore.getState().send("first", []);
    try {
      await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(1));
      await useChatStore.getState().interrupt();
      vi.mocked(ipc.sendMessage).mockResolvedValueOnce({ runId: "run-overlap-b", sessionId: tab.sessionId });
      await useChatStore.getState().send("replacement", []);
      const replacementTurnId = started[1];
      vi.mocked(ipc.interruptSession).mockClear();
      oldLaunch.resolve({ runId: "run-overlap-a", sessionId: tab.sessionId });
      await oldSending;
      expect(ipc.interruptSession).toHaveBeenCalledWith("run-overlap-a");
      expect(ipc.interruptSession).not.toHaveBeenCalledWith(tab.sessionId);
      expect(ipc.interruptSession).not.toHaveBeenCalledWith("run-overlap-b");
      expect(useChatStore.getState().streamingByKey[key]).toBe(true);
      expect(finished).toEqual([{ turnId: started[0], status: "cancelled" }]);
      handleEngineEvents([
        { runId: "run-overlap-b", sessionId: tab.sessionId, engine: "omp", seq: 1, kind: "done", data: { usage: null } },
      ], engineDeps());
      await Promise.resolve();
      expect(finished).toEqual([
        { turnId: started[0], status: "cancelled" },
        { turnId: replacementTurnId, status: "completed" },
      ]);
    } finally {
      oldLaunch.resolve({ runId: "run-overlap-a", sessionId: tab.sessionId });
      await oldSending;
      dispose();
    }
  });
});

describe("Pi send routing", () => {
  beforeEach(resetStore);

  it("reports the native Pi session and acknowledged run to the plugin, not the history file", async () => {
    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const tab = { engine: "pi", sessionId, workspacePath: WS };
    const filePath = "E:\\会话 目录\\🚀\\2026-12-30_resume.jsonl";
    const meta = { ...optimisticMeta("pi", sessionId, WS, "resume"), filePath };
    useChatStore.setState({ activeEngine: "pi", sessions: [meta], openTabs: [tab], active: tab });
    const onStarted = vi.fn();
    const ack = { runId: "pi-acknowledged", sessionId };
    vi.mocked(ipc.sendMessage).mockResolvedValueOnce(ack);

    expect(await useChatStore.getState().send("resume", [], { onStarted })).toBe(true);
    expect(ipc.sendMessage).toHaveBeenCalledWith(expect.objectContaining(tab));
    expect(useChatStore.getState().bySession[sessionKey("pi", sessionId, WS)].historySource?.filePath).toBe(filePath);
    handleEngineEvents([{ ...ack, engine: "pi", seq: 1, kind: "done", data: {} }], engineDeps());
    expect(onStarted).toHaveBeenCalledExactlyOnceWith({ runId: "pi-acknowledged", sessionId });
  });

  it("keeps one Pi session when adoption and a parked follow-up both outrun their ACKs", async () => {
    const sessionId = "7284b13b-d29a-4ec4-b802-6dfade720f12";
    const tab = { engine: "pi", sessionId, workspacePath: WS };
    const pending = { ...tab, sessionId: null };
    const key = sessionKey("pi", sessionId, WS);
    const get = useChatStore.getState;
    useChatStore.setState({ activeEngine: "pi", sessions: [], openTabs: [pending], active: pending });
    const onCreated = vi.fn();
    const onStarted = vi.fn();
    const afterTurn = vi.fn();
    const offSession = registerSessionHooks("test.pi-early", { onCreated });
    const offTurn = registerTurnHooks("test.pi-early", { afterTurn });
    try {
      vi.mocked(ipc.sendMessage).mockImplementationOnce(async ({ runId }) => {
        assert(runId);
        handleEngineEvents([
          { ...pending, runId, seq: 1, kind: "session", data: sessionId },
        ], engineDeps());
        expect(runRouting.get(runId)).toBe(key);
        return { runId, sessionId };
      });
      expect(await get().send("first", [])).toBe(true);
      const first = vi.mocked(ipc.sendMessage).mock.calls[0][0].runId!;
      expect(runRouting.get(first)).toBe(key);
      expect(onCreated).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: "pi", sessionId }));
      handleEngineEvents([
        { ...tab, runId: first, seq: 2, kind: "done", data: { awaitingFollowup: true } },
      ], engineDeps());
      expect(piRuntime.get(sessionId)?.parkedRunId).toBe(first);

      vi.mocked(ipc.sendMessage).mockImplementationOnce(async ({ runId }) => {
        assert(runId);
        const event = { ...tab, runId };
        handleEngineEvents([
          { ...event, seq: 1, kind: "session", data: sessionId },
          { ...event, seq: 2, kind: "pi_runtime", data: { continuedFrom: first } },
          { ...event, seq: 3, kind: "delta", data: "answer" },
          { ...event, seq: 4, kind: "done", data: { awaitingFollowup: true } },
        ], engineDeps());
        // A terminal event can settle the transcript, but afterTurn must wait for the ACK.
        await Promise.resolve();
        expect(get().bySession[key].streaming).toBe(false);
        expect(afterTurn).toHaveBeenCalledTimes(1);
        expect(onStarted).not.toHaveBeenCalled();
        return { runId: event.runId, sessionId };
      });
      expect(await get().send("follow-up", [], { onStarted })).toBe(true);
      const second = vi.mocked(ipc.sendMessage).mock.calls[1][0].runId!;
      expect(second).not.toBe(first);
      expect(ipc.sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining(tab));
      expect(onStarted).toHaveBeenCalledExactlyOnceWith({ runId: second, sessionId });
      expect(afterTurn.mock.calls.map(([event]) => event)).toEqual(
        [first, second].map(runId => expect.objectContaining({ runId, turnId: runId, sessionId, status: "completed" })),
      );
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(get().active).toEqual(tab);
      expect(get().openTabs).toEqual([tab]);
      expect(Object.keys(get().bySession)).toEqual([key]);
      expect(get().bySession[key].messages.map(m => m.text)).toEqual(["first", "follow-up", "answer"]);
      expect(runRouting.has(second)).toBe(false);
      expect(piRuntime.get(sessionId)?.parkedRunId).toBe(second);
    } finally {
      offTurn();
      offSession();
      piRuntime.forget(sessionId);
    }
  });

  it.each([true, false])("restricts Studio to interactive Pi messages (host=%s)", async (host) => {
    const tab = { engine: "pi", sessionId: "studio-42", workspacePath: WS };
    useChatStore.setState({ activeEngine: "pi", openTabs: [tab], active: tab });
    const runId = "studio-run";
    vi.mocked(ipc.sendMessage).mockResolvedValueOnce({ runId, sessionId: tab.sessionId });
    await useChatStore.getState().send("hello", [], host ? { onStarted: vi.fn() } : undefined);
    expect(vi.mocked(ipc.sendMessage).mock.calls.at(-1)![0].studioInteractive).toBe(host ? undefined : true);
    handleEngineEvents([
      { runId, sessionId: tab.sessionId, engine: "pi", seq: 1, kind: "done", data: { usage: null } },
    ], engineDeps());
  });

  it("sends Pi goal commands verbatim and defers restored-session notices to the next real prompt", async () => {
    const tab = { engine: "pi", sessionId: "goal-42", workspacePath: WS };
    useChatStore.setState({ activeEngine: "pi", openTabs: [tab], active: tab });
    for (const [runId, prompt] of [["control", "/goal pause"], ["chat", "hello"]]) {
      vi.mocked(ipc.sendMessage).mockResolvedValueOnce({ runId, sessionId: tab.sessionId });
      await useChatStore.getState().send(prompt, []);
      expect(ipc.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        prompt,
        promptContributions: runId === "control" ? [] : [expect.objectContaining({ placement: "system-tail" })],
      }));
      handleEngineEvents([
        { runId, sessionId: tab.sessionId, engine: "pi", seq: 1, kind: "done", data: { usage: null } },
      ], engineDeps());
    }
  });
});

describe("Antigravity ACP events", () => {
  const tab = { engine: "agy", sessionId: "acp", workspacePath: WS };
  const key = "agy/acp";
  const e = { engine: "agy", sessionId: "acp", runId: "acp-run" };
  const report = (seq: number, data: unknown) => ({ ...e, kind: "agy_usage" as const, seq, data });
  const session = () => useChatStore.getState().bySession[key];

  beforeEach(() => {
    resetStore();
    useChatStore.setState({ active: tab, openTabs: [tab], bySession: { [key]: { ...EMPTY_SESSION } } });
  });

  it("keeps incremental occupancy apart from billing across pending → native adoption and done", () => {
    const pending = { ...tab, sessionId: null };
    const pendingKey = sessionKey("agy", null, WS);
    useChatStore.setState({
      active: { ...tab, workspacePath: "/unrelated", sessionId: "other" },
      openTabs: [pending], bySession: { [pendingKey]: { ...EMPTY_SESSION, streaming: true } },
    });
    routeRun(e.runId, pendingKey);
    handleEngineEvents([
      { ...report(1, { tier: " Pro " }), sessionId: null },
      { ...e, seq: 2, kind: "session", data: "acp" },
      report(5, { used: 0 }),
      report(4, { used: 123, size: 4096 }),
      report(6, { used: -1, size: 0, tier: " " }),
    ], engineDeps());
    expect(session().agyUsage).toMatchObject({ workspacePath: WS, runId: e.runId, used: 0, size: 4096, tier: "Pro" });
    expect(session().usage).toBeNull();
    expect(session().turnUsage).toBeNull();
    const usage = { input_tokens: 25, output_tokens: 3, context_usage: { input_tokens: 10, model_context_window: 4096 } };
    handleEngineEvents([
      report(7, { used: 10 }),
      { ...e, seq: 8, kind: "usage", data: usage },
    ], engineDeps());
    expect(session().turnUsage).toMatchObject({ input_tokens: 25, output_tokens: 3 });
    expect(session().usage).toEqual(usage.context_usage);
    handleEngineEvents([
      { ...e, seq: 9, kind: "done", data: { usage } },
      report(10, { tier: "Late", used: 999 }),
    ], engineDeps());
    expect(session().streaming).toBe(false);
    expect(session().agyUsage).toMatchObject({ tier: "Pro", used: 10, size: 4096 });
    expect(session().turnUsage).toBeNull();
  });

  it("does not adopt stray reports or merge a new connection with the last read", () => {
    handleEngineEvents([report(1, { tier: "Stray" })], engineDeps());
    expect(session().streaming).toBe(false);
    expect(session().agyUsage).toBeUndefined();
    handleEngineEvents([
      { ...e, seq: 1, kind: "launch", data: {} },
      report(2, { used: 100, size: 500 }),
      { ...report(3, { used: 1 }), sessionId: "other" },
      { ...report(4, { used: 2 }), runId: "other" },
      { ...report(5, { used: 3 }), engine: "claude" },
      { ...e, seq: 6, kind: "error", data: "disconnected" },
    ], engineDeps());
    expect(session().agyUsage).toMatchObject({ used: 100, size: 500 });
    handleEngineEvents([
      { ...e, runId: "new", seq: 1, kind: "launch", data: {} },
      { ...report(2, { tier: "New" }), runId: "new" },
      report(7, { used: 999 }),
    ], engineDeps());
    expect(session().agyUsage?.tier).toBe("New");
    expect(session().agyUsage?.used).toBeUndefined();
    expect(session().agyUsage?.size).toBeUndefined();
  });

  it("does not re-arm a higher post-compact value on remount; a settled lower reading re-arms", () => {
    handleEngineEvents([
      { ...e, seq: 1, kind: "compaction", data: { active: true } },
      report(2, { used: 99, size: 100 }),
      { ...e, seq: 3, kind: "compaction", data: { active: false } },
      { ...e, seq: 4, kind: "done", data: { usage: null } },
    ], engineDeps());
    expect(session().agyCompactBlocked).toBe(true);
    const runId = "after-compact";
    handleEngineEvents([
      { ...e, runId, seq: 1, kind: "launch", data: {} },
      { ...report(2, { used: 0, size: 100 }), runId },
    ], engineDeps());
    expect(session().agyCompactBlocked).toBe(true);
    handleEngineEvents([{ ...e, runId, seq: 3, kind: "done", data: { usage: null } }], engineDeps());
    expect(session().agyCompactBlocked).toBe(false);
  });

  it("classifies only agy permission ids and keeps native options and settlements", () => {
    const questions = [{ question: "Approve?", header: "", agyOperation: "private", answerKey: "decision", options: [{ label: "reject_once" }] }];
    const requestId = "agy-acp-perm-8";
    const prompt = { ...e, seq: 1, kind: "question" as const, data: { requestId, input: { questions } } };
    handleEngineEvents([
      prompt, prompt,
      { ...prompt, seq: 2, data: { requestId: "agy-acp-form-8", input: { questions } } },
    ], engineDeps());
    const rows = session().messages.map((m) => m.question);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: "permission", status: "pending", requestId, questions });
    expect(rows[0]?.permission).toBeUndefined();
    expect(rows[1]?.kind).toBeUndefined();
    expect(rows[1]?.status).toBe("pending");
    handleEngineEvents([
      { ...e, seq: 3, kind: "question_settled", data: { requestId } },
      { ...e, seq: 4, kind: "question_settled", data: { requestId: "agy-acp-form-8" } },
    ], engineDeps());
    expect(session().messages[0]?.question?.status).toBe("cancelled");
    expect(session().messages[0]?.question?.questions[0]).not.toHaveProperty("agyOperation");
    expect(session().messages[1]?.question?.status).toBe("cancelled");
  });
});

describe("Claude parked send ownership", () => {
  const tab = { engine: "claude", sessionId: "ownership", workspacePath: WS };
  const key = "claude/ownership";
  const get = useChatStore.getState;
  beforeEach(() => {
    resetStore();
    useChatStore.setState({ active: tab, openTabs: [tab], composerAttachments: {},
      bySession: { [key]: { ...EMPTY_SESSION, settledRunIds: ["parked-owner"] } } });
  });

  it.each([true, false])("resends only the original computer-use grant (%s)", async original => {
    const guard = vi.spyOn(await import("./computer-use"), "computerUseRefusalKey").mockReturnValue(null);
    try {
      vi.mocked(ipc.sendMessage).mockImplementationOnce(async ({ runId }) => {
        handleEngineEvents([{ ...tab, runId: runId!, kind: "done", seq: 1, data: {} }], engineDeps());
        return { runId: runId!, sessionId: tab.sessionId };
      }).mockRejectedValueOnce(Error("CCGUI_FOLLOWUP_CHANGED"));
      await get().send("original", [], { computerUse: original });
      await get().send("withdrawn", [], { computerUse: !original });
      await get().resendLastUser(key);
      expect(ipc.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: "original", computerUse: original }));
    } finally {
      guard.mockRestore();
    }
  });

  it.each(["CCGUI_FOLLOWUP_CHANGED", "invalid image"])("restores the rejected send before releasing the queue (%s)", async failure => {
    await get().init();
    useChatStore.setState({ active: tab, openTabs: [tab],
      bySession: { [key]: { ...EMPTY_SESSION, settledRunIds: ["parked-owner"] } } });
    const emit = vi.mocked(listenEngineEvents).mock.calls.at(-1)![0];
    const e = { ...tab, runId: "parked-owner" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      get().setDraft(key, "new");
      get().queueMessage("queued", [], undefined, tab);
      emit([{ ...e, seq: 2, kind: "turn_resumed", data: null },
        { ...e, seq: 3, kind: "delta", data: "background" },
        { ...e, seq: 4, kind: "done", data: {} }]);
      throw Error(failure);
    }).mockImplementationOnce(async ({runId}) => ({runId: runId!, sessionId: tab.sessionId}));
    await get().send("unsent", ["old.png"]);
    await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(2));
    expect(get().bySession[key].messages.map(m => m.text)).toEqual(["background", "queued"]);
    expect(get().drafts[key]).toBe("unsent\nnew");
    expect(get().composerAttachments[key].images).toEqual(["old.png"]);
    expect(get().bySession[key].streaming).toBe(true);
  });

  it("restores a late rejection without disturbing a replacement send", async () => {
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      get().setDraft(key, "new");
      await get().send("replacement", []);
      throw Error("invalid image");
    }).mockImplementationOnce(async ({ runId }) => ({ runId: runId!, sessionId: tab.sessionId }));
    await get().send("unsent", ["old.png"]);
    expect(ipc.sendMessage).toHaveBeenCalledTimes(2);
    expect(get().bySession[key].messages.map(m => m.text)).toEqual(["replacement"]);
    expect(get().drafts[key]).toBe("unsent\nnew");
    expect(get().composerAttachments[key].images).toEqual(["old.png"]);
    expect(get().bySession[key].streaming).toBe(true);
  });

  it.each(["success", "stop"])("holds the queue across the old done and the new launch (%s)", async outcome => {
    await get().init();
    useChatStore.setState({ active: tab, openTabs: [tab],
      bySession: { [key]: { ...EMPTY_SESSION, settledRunIds: ["parked-owner"] } } });
    const emit = vi.mocked(listenEngineEvents).mock.calls.at(-1)![0];
    const old = { ...tab, runId: "parked-owner" };
    const ack = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async ({ runId }) => {
      get().queueMessage("queued", [], undefined, tab);
      emit([{ ...old, seq: 2, kind: "turn_resumed", data: null },
        { ...old, seq: 3, kind: "delta", data: "background" },
        { ...old, seq: 4, kind: "done", data: {} }]);
      ready.resolve();
      await ack.promise;
      return { runId: runId!, sessionId: tab.sessionId };
    });
    const send = get().send("interject", []);
    await ready.promise;
    const next = { ...tab, runId: vi.mocked(ipc.sendMessage).mock.calls[0][0].runId! };
    try {
      expect(get().bySession[key].streaming).toBe(true);
      expect(get().streamingByKey[key]).toBe(true);
      expect(get().bySession[key].queue.map(item => item.text)).toEqual(["queued"]);
      emit([{ ...next, seq: 1, kind: "launch", data: { model: "claude" } }]);
      if (outcome === "stop") await get().interrupt();
    } finally {
      ack.resolve();
      await send;
    }
    expect(ipc.sendMessage).toHaveBeenCalledTimes(1);
    emit([{ ...next, seq: 2, kind: "delta", data: "new answer" },
      { ...next, seq: 3, kind: "done", data: {} }]);
    if (outcome === "stop") {
      expect(ipc.sendMessage).toHaveBeenCalledTimes(1);
      expect(get().bySession[key].queue.map(item => item.text)).toEqual(["queued"]);
    } else {
      await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(2));
      expect(get().bySession[key].messages.slice(-2).map(m => m.text)).toEqual(["new answer", "queued"]);
    }
  });

  it("restores missing images even when the old reply has already finished", async () => {
    const e = { ...tab, runId: "parked-owner" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([{ ...e, seq: 2, kind: "turn_resumed", data: null },
        { ...e, seq: 3, kind: "delta", data: "background" },
        { ...e, seq: 4, kind: "done", data: {} }], engineDeps());
      throw Error("image not found");
    });
    await get().send("unsent", ["missing.png"]);
    expect(get().bySession[key].messages.map(m => m.text)).toEqual(["background"]);
    expect(get().drafts[key]).toBe("unsent");
    expect(get().composerAttachments[key].images).toEqual(["missing.png"]);
    expect(get().bySession[key].streaming).toBe(false);
  });

  it.each([true, false])("keeps uncertain delivery visible without retrying (old error first %s)", async early => {
    await get().init();
    useChatStore.setState({ active: tab, openTabs: [tab],
      bySession: { [key]: { ...EMPTY_SESSION, settledRunIds: ["parked-owner"] } } });
    const emit = vi.mocked(listenEngineEvents).mock.calls.at(-1)![0];
    const e = { ...tab, runId: "parked-owner" };
    const failOld = () => emit([{ ...e, seq: 4, kind: "error", data: "old failed" }]);
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      get().queueMessage("later", [], undefined, tab);
      emit([{ ...e, seq: 2, kind: "turn_resumed", data: null },
        { ...e, seq: 3, kind: "delta", data: "background" }]);
      if (early) failOld();
      throw Error("CCGUI_FOLLOWUP_DELIVERY_UNKNOWN");
    });
    await get().send("possibly sent", []);
    if (!early) failOld();
    emit([{ ...e, seq: 5, kind: "warn", data: "late stderr" }]);
    const session = get().bySession[key];
    expect(session.error).toBe(i18n.t("chat.followupDeliveryUnknown"));
    expect(session.messages.map(m => m.text)).toContain("possibly sent");
    expect(get().drafts[key]).toBeFalsy();
    expect(session.queue.map(item => item.text)).toEqual(["later"]);
    expect(session.streaming).toBe(false);
    expect(ipc.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("replays a foreign provisional done, resumption and answer in order", async () => {
    const e = { ...tab, runId: "other-auto" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([{ ...e, seq: 1, kind: "launch", data: {} },
        { ...e, seq: 2, kind: "delta", data: "first" },
        { ...e, seq: 3, kind: "done", data: { awaitingFollowup: true } }], engineDeps());
      handleEngineEvents([{ ...e, seq: 4, kind: "turn_resumed", data: null },
        { ...e, seq: 5, kind: "delta", data: "last" },
        { ...e, seq: 6, kind: "done", data: {} }], engineDeps());
      throw Error("CCGUI_FOLLOWUP_CHANGED");
    });
    await get().send("unsent", []);
    expect(get().bySession[key].messages.map(m => m.text)).toEqual(["first", "last"]);
    expect(get().bySession[key].streaming).toBe(false);
  });

  it("routes an unidentified prefix once a different session is known", async () => {
    const e = { ...tab, sessionId: "other-session", runId: "other-prefix" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([{ ...e, sessionId: null, seq: 1, kind: "delta", data: "prefix" },
        { ...e, seq: 2, kind: "done", data: {} }], engineDeps());
      throw Error("CCGUI_FOLLOWUP_CHANGED");
    });
    await get().send("unsent", []);
    expect(get().bySession["claude/other-session"].messages.map(m => m.text)).toEqual(["prefix"]);
  });

  it("does not drain between a buffered provisional done and its resumption", async () => {
    await get().init();
    useChatStore.setState({ active: tab, openTabs: [tab], bySession: { [key]: { ...EMPTY_SESSION } } });
    const e = { ...tab, runId: "remote-resuming" };
    const emit = vi.mocked(listenEngineEvents).mock.calls.at(-1)![0];
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      get().queueMessage("later", [], undefined, tab);
      emit([{ ...e, seq: 1, kind: "delta", data: "first" },
        { ...e, seq: 2, kind: "done", data: { awaitingFollowup: true } },
        { ...e, seq: 3, kind: "turn_resumed", data: null },
        { ...e, seq: 4, kind: "delta", data: "final" }]);
      throw Error("CCGUI_FOLLOWUP_CHANGED");
    });
    await get().send("unsent", []);
    expect(get().bySession[key].queue.map(item => item.text)).toEqual(["later"]);
    emit([{ ...e, seq: 5, kind: "done", data: {} }]);
    await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(2));
    expect(get().bySession[key].messages.map(m => m.text)).toEqual(["first", "final", "later"]);
  });

  it("replays foreign question and plan settlements after the cards", async () => {
    const e = { ...tab, runId: "other-approval" };
    const plan = { ...e, planId: "p", revision: 1, title: "Plan", content: "Steps", status: "awaiting_review" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([{ ...e, seq: 1, kind: "launch", data: {} },
        { ...e, seq: 2, kind: "question", data: { requestId: "r", permission: { toolName: "Read", input: {} } } },
        { ...e, seq: 3, kind: "question_settled", data: { requestId: "r", decision: "deny" } },
        { ...e, seq: 4, kind: "plan_review", data: plan },
        { ...e, seq: 5, kind: "done", data: {} },
        { ...e, seq: 6, kind: "plan_review_settled", data: { ...plan, status: "expired" } }], engineDeps());
      throw Error("CCGUI_FOLLOWUP_CHANGED");
    });
    await get().send("unsent", []);
    const rows = get().bySession[key].messages;
    expect(rows.find(m => m.question)?.question?.status).toBe("dismissed");
    expect(rows.find(m => m.planReview)?.planReview?.status).toBe("expired");
  });

  it("replays a legacy backend's early answer after its ACK confirms ownership", async () => {
    const finished = vi.fn();
    const dispose = registerTurnHooks("test.legacy-owner", { afterTurn: finished });
    const e = { ...tab, runId: "legacy-owner" };
    try {
      vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
        handleEngineEvents([
          ...Array.from({ length: 300 }, (_, seq) => ({ ...e, seq, kind: "delta" as const, data: "字" })),
          { ...e, seq: 300, kind: "done", data: {} },
        ], engineDeps());
        expect(finished).not.toHaveBeenCalled();
        return { runId: e.runId, sessionId: e.sessionId };
      });
      await get().send("local", []);
      await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
      expect(finished.mock.calls[0][0]).toMatchObject({ status: "completed", runId: e.runId });
      expect(get().bySession[key].messages.map(m => m.text)).toEqual(["local", "字".repeat(300)]);
    } finally {
      dispose();
    }
  });

  it.each(["beforeSwitch", "beforeTurn"])("withdraws a send replaced during %s without losing its draft", async hook => {
    await get().init();
    useChatStore.setState({ active: tab, openTabs: [tab],
      bySession: { [key]: { ...EMPTY_SESSION, settledRunIds: ["parked-owner"] } } });
    const emit = vi.mocked(listenEngineEvents).mock.calls.at(-1)![0];
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const pause = () => { entered.resolve(); return gate.promise; };
    if (hook === "beforeSwitch") {
      useChatStore.setState({ pendingRuntimeSwitch: {
        sourceEngine: "codex", sourceSessionId: "source", targetEngine: tab.engine,
        targetSessionId: tab.sessionId, workspacePath: tab.workspacePath,
      } });
    }
    const dispose = hook === "beforeSwitch"
      ? registerRuntimeSwitchHooks("test.prepare-queue", { beforeSwitch: pause })
      : registerTurnHooks("test.prepare-queue", { beforeTurn: pause });
    try {
      const first = get().send("unsent", ["lost.png"]);
      await entered.promise;
      get().queueMessage("queued", [], undefined, tab);
      const e = { ...tab, runId: "parked-owner" };
      emit([{ ...e, seq: 2, kind: "turn_resumed", data: null },
        { ...e, seq: 3, kind: "delta", data: "background" },
        { ...e, seq: 4, kind: "done", data: {} }]);
      gate.resolve();
      await first;
      await vi.waitFor(() => expect(ipc.sendMessage).toHaveBeenCalledTimes(1));
      expect(get().bySession[key].messages.map(m => m.text)).toEqual(["background", "queued"]);
      expect(get().drafts[key]).toBe("unsent");
      expect(get().composerAttachments[key].images).toEqual(["lost.png"]);
    } finally {
      gate.resolve();
      dispose();
    }
  });

  it("keeps an automatically resumed run alive after an image error", async () => {
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      const e = { ...tab, runId: "parked-owner" };
      handleEngineEvents([{ ...e, seq: 2, kind: "turn_resumed", data: null },
        { ...e, seq: 3, kind: "delta", data: "background" }], engineDeps());
      throw Error("image not found");
    });
    await get().send("rejected", ["missing.png"]);
    expect(get().bySession[key].streaming).toBe(true);
    expect(get().streamingByKey[key]).toBe(true);
    expect(get().drafts[key]).toBe("rejected");
    handleEngineEvents([{ ...tab, runId: "parked-owner", seq: 3, kind: "done", data: {} }], engineDeps());
  });

  it("settles an oversized early answer and marks the local history for recovery", async () => {
    const e = { ...tab, runId: "large-legacy" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([
        { ...e, seq: 0, kind: "delta", data: "大".repeat(1024 * 1024) },
        { ...e, seq: 1, kind: "done", data: {} },
      ], engineDeps());
      return { runId: e.runId, sessionId: e.sessionId };
    });
    await get().send("local", []);
    expect(get().bySession[key].streaming).toBe(false);
    expect(get().bySession[key].historyEvicted).toBe(true);
  });

  it.each(["before", "after", "queued"])("recovers oversized early replies on error (%s ACK / successor)", async timing => {
    const event = { ...tab, runId: "large-error-" + timing };
    const failure = { ...event, seq: 1, kind: "error" as const, data: "disconnected" };
    const meta = { ...tab, title: "existing", updatedAt: 1, messageCount: 1 };
    useChatStore.setState({ sessions: [meta] as SessionMeta[] });
    const page = vi.mocked(ipc.loadSessionPage);
    const reloads = () => page.mock.calls.filter(call => call[4] === true);
    page.mockClear().mockResolvedValue({
      messages: [{ seq: 1, role: "assistant", text: "补回的回答🙂", ts: null }],
      nextBefore: null, subagentHistory: [],
    });
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([
        { ...event, seq: 0, kind: "delta", data: "大".repeat(1024 * 1024) },
        ...(timing === "before" ? [failure] : []),
      ], engineDeps());
      return { runId: event.runId, sessionId: event.sessionId };
    });
    await get().send("local", []);
    if (timing !== "before") {
      expect(get().bySession[key].historyEvicted).toBe(true);
      expect(reloads()).toHaveLength(0);
      const deps = engineDeps();
      if (timing === "queued") {
        deps.drainQueue = () => {
          routeRun("queued-recovery", key);
          useChatStore.setState(s => ({
            streamingByKey: { [key]: true },
            bySession: { [key]: { ...s.bySession[key], streaming: true } },
          }));
        };
      }
      handleEngineEvents([failure, failure], deps);
      if (timing === "queued") {
        await Promise.resolve();
        expect(reloads()).toHaveLength(0);
        handleEngineEvents([{ ...event, runId: "queued-recovery", seq: 2, kind: "done", data: {} }], engineDeps());
      }
    }
    await vi.waitFor(() => expect(get().bySession[key].historyEvicted).toBe(false));
    expect(reloads()).toHaveLength(1);
    expect(get().bySession[key].messages.at(-1)?.text).toBe("补回的回答🙂");
    if (timing !== "queued") expect(get().bySession[key].error).toBe("disconnected");
  });

  it("reloads history after done when oversized early events arrived before ACK", async () => {
    const e = { ...tab, runId: "large-still-streaming" };
    const meta: SessionMeta = {
      ...tab, title: "t", filePath: "/ws/ownership", fileSize: 10, fileMtimeMs: 1,
      preview: "", createdAt: 1, updatedAt: 1, messageCount: 1, pinned: false, customTitle: null,
    };
    const originalReload = get().reloadSession;
    const reloadSession = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ sessions: [meta], reloadSession });
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([
        { ...e, seq: 0, kind: "delta", data: "大".repeat(1024 * 1024) },
      ], engineDeps());
      return { runId: e.runId, sessionId: e.sessionId };
    });
    await get().send("local", []);
    await Promise.resolve();
    expect(get().bySession[key].streaming).toBe(true);
    expect(get().bySession[key].historyEvicted).toBe(true);
    expect(reloadSession).not.toHaveBeenCalled();

    handleEngineEvents([{ ...e, seq: 1, kind: "done", data: {} }], engineDeps());
    await Promise.resolve();
    expect(get().bySession[key].streaming).toBe(false);
    expect(reloadSession).toHaveBeenCalledTimes(1);
    expect(reloadSession).toHaveBeenCalledWith(meta);
    useChatStore.setState({ reloadSession: originalReload });
  });

  it("preserves alternating early thinking and text beyond the old event cap", async () => {
    const e = { ...tab, runId: "mixed-legacy" };
    vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
      handleEngineEvents([
        ...Array.from({ length: 300 }, (_, seq) => ({ ...e, seq,
          kind: seq % 2 ? "thinking" as const : "delta" as const, data: String(seq) + "|" })),
        { ...e, seq: 300, kind: "done", data: {} },
      ], engineDeps());
      return { runId: e.runId, sessionId: e.sessionId };
    });
    await get().send("local", []);
    const rows = get().bySession[key].messages.slice(1);
    for (const [offset, role] of ["assistant", "thinking"].entries()) {
      expect(rows.filter(m => m.role === role).map(m => m.text).join("")).toBe(
        Array.from({ length: 150 }, (_, i) => (2 * i + offset) + "|").join(""),
      );
    }
    expect(get().bySession[key].streaming).toBe(false);
  });

  it("does not give a foreign turn the local afterTurn hook", async () => {
    const finished = vi.fn();
    const dispose = registerTurnHooks("test.foreign", { afterTurn: finished });
    const e = { ...tab, runId: "foreign-owner" };
    try {
      vi.mocked(ipc.sendMessage).mockImplementationOnce(async () => {
        handleEngineEvents([{ ...e, seq: 1, kind: "launch", data: {} },
          { ...e, seq: 2, kind: "delta", data: "remote" }], engineDeps());
        throw Error("CCGUI_FOLLOWUP_CHANGED");
      });
      await get().send("local", []);
      handleEngineEvents([{ ...e, seq: 3, kind: "done", data: {} }], engineDeps());
      await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
      expect(finished.mock.calls[0][0].status).toBe("failed");
      expect(get().bySession[key].messages.map(m => m.text)).toContain("remote");
    } finally {
      dispose();
    }
  });

  it("send inherits remote historySource from catalog when bySession has no prior source", async () => {
    const remoteMeta: SessionMeta = {
      engine: "codex",
      sessionId: "remote-send-1",
      workspacePath: WS,
      filePath: "",
      fileSize: 0,
      fileMtimeMs: 0,
      title: "remote",
      preview: "",
      createdAt: null,
      updatedAt: null,
      messageCount: 1,
      pinned: false,
      customTitle: null,
      remote: true,
      remotePath: "/home/u/.codex/sessions/remote-send-1.jsonl",
    };
    const remoteTab = { engine: "codex", sessionId: "remote-send-1", workspacePath: WS };
    useChatStore.setState({
      sessions: [remoteMeta],
      active: remoteTab,
      openTabs: [remoteTab],
      bySession: {},
    });
    await useChatStore.getState().send("hello remote", []);
    expect(useChatStore.getState().bySession["codex/remote-send-1"]?.historySource).toEqual({
      workspacePath: WS,
      remote: true,
      remotePath: remoteMeta.remotePath,
      filePath: "",
    });

    const oldPath = remoteMeta.remotePath;
    const updated = { ...remoteMeta, remotePath: "/home/u/.codex/sessions/new.jsonl" };
    useChatStore.setState({
      sessions: [updated], streamingByKey: {},
      bySession: { "codex/remote-send-1": {
        ...useChatStore.getState().bySession["codex/remote-send-1"], streaming: false,
      } },
    });
    await useChatStore.getState().send("new question", []);
    const changed = useChatStore.getState().bySession["codex/remote-send-1"];
    expect(changed.messages.map((m) => m.text)).toEqual(["new question"]);
    expect(changed.historySource?.remotePath).not.toBe(oldPath);
    expect(changed.historySource?.remotePath).toBe(updated.remotePath);

    // When a stale historySource from another workspace (or missing remote info)
    // is already cached under the shared sessionKey, send refreshes it from the
    // matching catalog entry rather than keeping the wrong workspace/source.
    useChatStore.setState({
      sessions: [remoteMeta],
      active: remoteTab,
      openTabs: [remoteTab],
      bySession: {
        "codex/remote-send-1": {
          ...useChatStore.getState().bySession["codex/remote-send-1"],
          streaming: false,
          historySource: { workspacePath: "/other/ws", remote: false, filePath: "/other/ws/stale.jsonl" },
        },
      },
      streamingByKey: {},
    });
    await useChatStore.getState().send("hello again", []);
    expect(useChatStore.getState().bySession["codex/remote-send-1"]?.historySource).toEqual({
      workspacePath: WS,
      remote: true,
      remotePath: remoteMeta.remotePath,
      filePath: "",
    });
  });
});
