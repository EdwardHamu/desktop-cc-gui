import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ipc, type PiGoalAction, type PiGoalSnapshot, type PiGoalState } from "@/lib/ipc";
import { hasPendingUserInput } from "../auto-compact-context";
import { sessionKey, useChatStore, type ActiveSession } from "../store";
import { piRuntime } from "../store/pi-runtime";
import { canShowPiRuntime, usePiRuntime } from "./use-pi-runtime";
import { routedRunsFor } from "../store/stream";
import { PiGoalPanel } from "./PiGoalPanel";

const limitsChanged = "ccgui:pi-goal-limits-changed";

// The extension treats the first word as a verb before parsing a new objective.
// Never let a pasted objective become e.g. /goal clear or override the budget.
export function goalCommand({ action, objective, tokenBudget }: PiGoalAction): string | null {
  if (action === "pause" || action === "resume" || action === "clear") return `/goal ${action}`;
  if (action !== "start" && action !== "edit") return null;
  const text = objective?.trim();
  if (!text || text.length > 4000) return null;
  if (tokenBudget != null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) return null;
  if (tokenBudget == null && (/^--tokens(?:\s|$)/.test(text) ||
    (action === "start" && /^(?:pause|resume|stop|clear|status|edit)(?:\s|$)/.test(text)))) return null;
  const prefix = action === "edit" ? "/goal edit" : "/goal";
  return `${prefix}${tokenBudget == null ? "" : " --tokens " + tokenBudget} ${text}`;
}

function confirmed(request: PiGoalAction, before: PiGoalState | null, goal: PiGoalState | null) {
  switch (request.action) {
    case "clear": return !goal;
    case "terminate":
    case "pause": return goal?.status === "paused";
    case "resume": return !!goal && (goal.id !== before?.id || (goal.status === "active" && !goal.waiting));
    default: return !!goal && goal.id !== before?.id && goal.text === request.objective?.trim() &&
      (request.tokenBudget == null || goal.tokenBudget === request.tokenBudget);
  }
}

function failureKey(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  if (code.includes("settings changed")) return "chat.piRuntime.goalLimitsChanged";
  if (code.includes("UNAVAILABLE")) return "chat.piRuntime.goalUnavailable";
  if (code.includes("PARKED")) return "chat.piRuntime.goalParked";
  if (code.includes("BUSY") || code.includes("session_busy")) return "chat.piRuntime.goalSessionBusy";
  if (code.includes("STALE") || code.includes("CONFLICT")) return "chat.piRuntime.goalConflict";
  if (code.includes("TIMEOUT") || code.includes("ABORT_FAILED") || code.includes("UNKNOWN")) {
    return "chat.piRuntime.goalUnconfirmed";
  }
  return "chat.piRuntime.goalFailed";
}

/** Keyed by workspace AND native session. A new session adopts its real id
 * through the usual send lifecycle, never through the currently focused tab. */
export function PiGoalControl({ tab, streaming }: { tab: ActiveSession; streaming: boolean }) {
  const { t } = useTranslation();
  const { workspacePath, sessionId } = tab;
  const key = sessionKey("pi", sessionId, workspacePath);
  const runtime = usePiRuntime(sessionId, workspacePath);
  const parked = runtime?.parkedRunId;
  const routes = streaming ? routedRunsFor(key) : [];
  const runId = parked ?? (routes.length === 1 ? routes[0] : undefined);
  const liveStatus = runId ? runtime?.status : null;
  const sessionError = useChatStore((s) => s.bySession[key]?.error);
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<PiGoalSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const generation = useRef(0);
  const reading = useRef(false);
  const acting = useRef(false);
  const mounted = useRef(false);
  const waiting = useRef<{ request: PiGoalAction; before: PiGoalState | null; deadline: number } | null>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current++; };
  }, []);

  const read = useCallback(async (manual = false) => {
    if (!mounted.current || acting.current || (reading.current && !manual)) return false;
    const seq = ++generation.current;
    reading.current = true;
    if (manual) { setLoading(true); setError(null); }
    try {
      const next = await ipc.piGoalRead(workspacePath, sessionId);
      if (seq !== generation.current) return false;
      setSnapshot(next);
      setReadFailed(false);
      const pending = waiting.current;
      if (pending && confirmed(pending.request, pending.before, next.goal)) {
        waiting.current = null;
        setBusy(false);
      }
      return true;
    } catch {
      if (seq === generation.current) setReadFailed(true);
      return false;
    } finally {
      if (seq === generation.current) {
        reading.current = false;
        setLoading(false);
        if (waiting.current && Date.now() >= waiting.current.deadline) {
          waiting.current = null;
          setBusy(false);
          setError(t("chat.piRuntime.goalUnconfirmed"));
        }
      }
    }
  }, [workspacePath, sessionId, t]);

  // A launch can fail asynchronously, after send() returned a process id.
  // In particular, do not block a live pause just because the first goal
  // checkpoint has not been written yet.
  useEffect(() => {
    if (!waiting.current) return;
    if (sessionError || (liveStatus && streaming && waiting.current.request.action !== "clear" &&
        (liveStatus.startsWith("active") || liveStatus.endsWith(" tok left") || liveStatus === "waiting"))) {
      waiting.current = null;
      setBusy(false);
      if (sessionError) setError(sessionError === t("chat.piRuntime.goalUnavailable")
        ? t("chat.piRuntime.goalUnavailable") : t("chat.piRuntime.goalFailed"));
    }
  }, [sessionError, liveStatus, streaming, busy]);

  // No scanning of other tabs or background CLI launches. Refresh when
  // setStatus changes and sample persisted accounting while the panel is open.
  useEffect(() => {
    if (!open) return;
    const refresh = () => { if (!document.hidden) void read(); };
    refresh();
    const timer = sessionId && (streaming || parked || busy)
      ? window.setInterval(refresh, busy ? 500 : 2000) : undefined;
    window.addEventListener(limitsChanged, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(limitsChanged, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [open, read, liveStatus, sessionId, streaming, parked, busy]);

  async function perform(work: () => Promise<void>) {
    if (!mounted.current || acting.current || waiting.current) return false;
    acting.current = true;
    generation.current++;
    reading.current = false;
    setError(null);
    setLoading(false);
    setBusy(true);
    try {
      await work();
      return true;
    } catch (cause) {
      if (mounted.current) setError(t(failureKey(cause)));
      return false;
    } finally {
      acting.current = false;
      if (mounted.current) {
        if (!waiting.current) setBusy(false);
        void read();
      }
    }
  }

  const onAction = (request: PiGoalAction) => perform(async () => {
    const { action } = request;
    const state = useChatStore.getState();
    if (sessionId && !canShowPiRuntime(state, key, workspacePath)) throw new Error("STALE");
    const current = state.bySession[key];
    const running = !!(state.streamingByKey[key] || current?.streaming);
    const owner = piRuntime.get(sessionId)?.parkedRunId;
    if (owner !== parked || running !== streaming) throw new Error("STALE");
    if (running || owner) {
      if (!sessionId || (action !== "pause" && action !== "terminate" && !(owner && action === "resume"))) {
        throw new Error(owner ? "PARKED" : "BUSY");
      }
      const ids = owner ? [owner] : routedRunsFor(key);
      if (ids.length !== 1 || ids[0] !== runId) throw new Error("STALE");
      await ipc.piGoalControl(workspacePath, sessionId, ids[0], action);
      return;
    }

    const command = goalCommand(request);
    if (!snapshot || !command) throw new Error("STALE");
    // An idle transcript can also have been edited from a terminal. Recheck
    // identity before destructive operations; a fresh read is not a retry.
    const before = snapshot.goal;
    const fresh = await ipc.piGoalRead(workspacePath, sessionId);
    if (!mounted.current) throw new Error("STALE");
    if (before?.id !== fresh.goal?.id || before?.updatedAt !== fresh.goal?.updatedAt ||
        before?.status !== fresh.goal?.status || (action === "start" ? before && before.status !== "complete" : !before)) {
      throw new Error("STALE");
    }
    const latest = useChatStore.getState();
    if (sessionId && !canShowPiRuntime(latest, key, workspacePath)) throw new Error("STALE");
    const target = latest.bySession[key];
    if (latest.streamingByKey[key] || target?.streaming || target?.loading || target?.queue.length ||
        target?.deliveryUncertain || target?.compaction || hasPendingUserInput(target?.messages ?? []) ||
        piRuntime.get(sessionId)?.parkedRunId) throw new Error("BUSY");
    const sent = await latest.send(command, [], { onStarted: () => {} }, tab);
    if (!sent) throw new Error("FAILED");
    // Spawn != goal accepted. Do not synthesize usage or retry on timeout.
    if (sessionId && mounted.current) {
      waiting.current = { request, before, deadline: Date.now() + 15000 };
    }
  });

  return (
    <PiGoalPanel
      snapshot={snapshot}
      liveStatus={liveStatus}
      runId={runId}
      loading={loading}
      busy={busy}
      streaming={streaming}
      parked={!!parked}
      error={error ?? (readFailed ? t("chat.piRuntime.goalRefreshFailed") : null)}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          void read(true);
        } else {
          generation.current++;
          reading.current = false;
          setLoading(false);
        }
      }}
      onRefresh={() => read(true)}
      onAction={onAction}
      onSaveLimits={(automaticTurns, noProgressTurns, revision) => perform(async () => {
        const limits = await ipc.piGoalLimitsWrite(workspacePath, { automaticTurns, noProgressTurns, revision });
        if (mounted.current) setSnapshot(previous => previous && { ...previous, limits });
        window.dispatchEvent(new Event(limitsChanged));
      })}
    />
  );
}
