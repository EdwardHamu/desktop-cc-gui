import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import Bot from "lucide-react/dist/esm/icons/bot";
import CircleStop from "lucide-react/dist/esm/icons/circle-stop";
import ListChecks from "lucide-react/dist/esm/icons/list-checks";
import Target from "lucide-react/dist/esm/icons/target";
import Terminal from "lucide-react/dist/esm/icons/terminal";
import { Button } from "@/components/base/buttons/button";
import { ConfirmDialog } from "@/components/dialogs";
import { ipc } from "@/lib/ipc";
import { cx } from "@/utils/cx";
import type { PiJob, PiRuntime, PiTodo } from "../store/pi-runtime";
import { formatDuration } from "./format-duration";
import { useTimelineVisible } from "./timeline-visibility";

export interface PiSection {
  id: "piGoal" | "piTodos" | "piSubagents" | "piBackground";
  label: string;
  icon: ReactNode;
  count?: string;
  title?: string;
  stats?: ReactNode;
  panel: ReactNode;
}

type Progress = PiJob["state"] | PiTodo["status"];

const stateKeys = {
  pending: "chat.todoStatusPending",
  in_progress: "chat.agentStatusRunning",
  blocked: "chat.todoStatusBlocked",
  queued: "chat.piRuntime.queued",
  running: "chat.agentStatusRunning",
  waiting: "chat.piRuntime.waiting",
  completed: "chat.agentStatusDone",
  failed: "chat.piRuntime.failed",
  timed_out: "chat.piRuntime.timedOut",
  partial: "chat.piRuntime.partial",
  cancelled: "chat.piRuntime.cancelled",
  unknown: "chat.piRuntime.unknown",
} satisfies Record<Progress, string>;

const reasonKeys = {
  "Missing tool": "chat.piRuntime.missingTool",
  "Unknown model": "chat.piRuntime.unknownModel",
  "Model unavailable": "chat.piRuntime.modelUnavailable",
  "Output limit": "chat.piRuntime.outputLimit",
  "Timed out": "chat.piRuntime.executionTimedOut",
} satisfies Record<NonNullable<PiJob["reason"]>, string>;

function StateBadge({ state }: { state: Progress }) {
  const { t } = useTranslation();
  const active = state === "running" || state === "in_progress";
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center gap-1 text-caption-2-medium",
        active && "text-[var(--color-status-streaming)]",
        state === "completed" && "text-[var(--color-status-unseen)]",
        (state === "failed" || state === "timed_out" || state === "blocked") && "text-text-error-primary",
        (state === "waiting" || state === "partial" || state === "unknown") && "text-text-warning-primary",
      )}
    >
      <span aria-hidden className={cx("size-1.5 rounded-full bg-current", active && "motion-safe:animate-pulse")} />
      {t(stateKeys[state])}
    </span>
  );
}

function GoalPanel({ runtime }: { runtime: PiRuntime }) {
  const { t } = useTranslation();
  const { goal, status } = runtime;
  return (
    <div className="space-y-1.5 p-3 text-caption-1-medium whitespace-pre-wrap text-text-secondary select-text [overflow-wrap:anywhere]">
      {status && <p><strong>{t("chat.piRuntime.nativeGoal")}</strong> · {status}</p>}
      {goal && (
        <>
          <p className="text-text-tertiary">{t("chat.piRuntime.harnessGoal")}</p>
          <p className="text-body-medium text-text-primary">{goal.objective}</p>
          {goal.status && <p>{goal.status}</p>}
        </>
      )}
      {!!goal?.doneWhen?.length && (
        <div className="rounded-md bg-background-secondary-default px-2.5 py-2">
          <p className="mb-1 text-text-primary">{t("chat.piRuntime.doneWhen")}</p>
          <ul className="list-disc space-y-1 pl-4">
            {goal.doneWhen.map((criterion, index) => <li key={index}>{criterion}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

const listClass = "divide-y divide-border-secondary px-3 text-caption-1-medium text-text-secondary select-text [overflow-wrap:anywhere]";

function TodoPanel({ todos, done }: { todos: PiTodo[]; done: number }) {
  const { t } = useTranslation();
  return (
    <>
      <div
        role="progressbar"
        aria-label={t("chat.todoPill")}
        aria-valuenow={done}
        aria-valuemin={0}
        aria-valuemax={todos.length}
        className="mx-3 mt-3 h-1 overflow-hidden rounded-full bg-background-quaternary-default"
      >
        <div className="h-full rounded-full bg-[var(--color-status-unseen)]" style={{ width: `${100 * done / todos.length}%` }} />
      </div>
      <ol className={listClass}>
        {todos.map((todo, index) => (
          <li key={index} className="flex items-start gap-2 py-2">
            <span className="max-w-[25%] font-mono text-text-tertiary">{todo.id ?? index + 1}</span>
            <div className="min-w-0 flex-1">
              <p className={cx("whitespace-pre-wrap", todo.status !== "completed" && "text-text-primary")}>{todo.step}</p>
              {!!todo.dependsOn?.length && (
                <p className="mt-0.5 text-caption-2-medium">{t("chat.piRuntime.dependsOn", { ids: todo.dependsOn.join(", ") })}</p>
              )}
            </div>
            <StateBadge state={todo.status} />
          </li>
        ))}
      </ol>
    </>
  );
}

// Safe integers from the RPC/cache can still exceed the Date range.
function validTime(ms: number | undefined): ms is number {
  return ms != null && Number.isFinite(new Date(ms).getTime());
}

function hasLiveClock(job: PiJob) {
  return (job.state === "running" || job.state === "waiting") && validTime(job.startedAt) && job.endedAt == null;
}

/** One clock per expanded panel, never per row, paused while hidden. */
function usePanelClock(live: boolean) {
  const visible = useTimelineVisible();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible || !live) return;
    let timer: number | undefined;
    const tick = () => setNow(Date.now());
    const sync = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      tick();
      timer = window.setInterval(tick, 1000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [live, visible]);
  return now;
}

function agentDuration(ms: number | undefined) {
  return ms === 0 ? "0.0s" : formatDuration(ms);
}

function JobPanel({ jobs }: { jobs: PiJob[] }) {
  const { t, i18n } = useTranslation();
  const now = usePanelClock(jobs.some(hasLiveClock));
  const date = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "medium" }),
    [i18n.language],
  );
  return (
    <ul className={listClass}>
      {jobs.map((job) => {
        const end = hasLiveClock(job) ? now : job.endedAt;
        const measured = validTime(job.startedAt) && validTime(end) && end >= job.startedAt
          ? end - job.startedAt : undefined;
        const agent = job.kind === "subagent";
        const elapsed = agent ? agentDuration(measured ?? job.elapsedMs) : formatDuration(measured);
        const waited = agent && agentDuration(job.waitedMs);
        const reason = agent && job.reason && Object.hasOwn(reasonKeys, job.reason) && t(reasonKeys[job.reason]);
        return (
          <li key={job.kind + ":" + job.id} className="space-y-1 py-2">
            <div className="flex items-start gap-2">
              <p className="min-w-0 flex-1 whitespace-pre-wrap text-text-primary">{job.label || job.id}</p>
              <StateBadge state={job.state} />
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-caption-2-medium tabular-nums">
              {job.label && job.label !== job.id && <span className="font-mono">{job.id}</span>}
              {job.model && <span>{job.model}</span>}
              {validTime(job.startedAt) && <span>{t("chat.piRuntime.started", { time: date.format(job.startedAt) })}</span>}
              {validTime(job.endedAt) && <span>{t("chat.piRuntime.ended", { time: date.format(job.endedAt) })}</span>}
              {elapsed && <span>{t("chat.piRuntime.elapsed", { duration: elapsed })}</span>}
              {waited && <span>{t("chat.piRuntime.waited", { duration: waited })}</span>}
              {reason && <span>{t("chat.piRuntime.reason", { reason })}</span>}
              {job.exitCode != null && <span>{t("chat.piRuntime.exitCode", { code: job.exitCode })}</span>}
            </div>
            {!agent && job.summary && <p className="rounded-md bg-background-secondary-default px-2 py-1.5 whitespace-pre-wrap">{job.summary}</p>}
          </li>
        );
      })}
    </ul>
  );
}

// A parked RPC keeps reporting state after the main turn stops streaming.
// Never derive completion from streaming, an exit code, or missing progress.
export function piRuntimeSections(runtime: PiRuntime | undefined, t: TFunction): PiSection[] {
  if (!runtime) return [];
  const sections: PiSection[] = [];
  const { goal, status, todos } = runtime;
  const preview = status || (goal?.objective && `${t("chat.piRuntime.harnessGoal")} · ${goal.objective}`);
  if (preview) {
    sections.push({
      id: "piGoal",
      label: t("chat.piRuntime.goal"),
      icon: <Target aria-hidden className="size-3.5 shrink-0" />,
      stats: <span className="max-w-36 truncate text-text-primary">{preview}</span>,
      title: preview,
      panel: <GoalPanel runtime={runtime} />,
    });
  }
  if (todos?.length) {
    const done = todos.filter((todo) => todo.status === "completed").length;
    const active = todos.some((todo) => todo.status === "in_progress");
    const blocked = todos.some((todo) => todo.status === "blocked");
    sections.push({
      id: "piTodos",
      label: t("chat.todoPill"),
      icon: <ListChecks aria-hidden className="size-3.5 shrink-0" />,
      count: `${done}/${todos.length}`,
      stats: blocked ? <StateBadge state="blocked" /> : active && <StateBadge state="in_progress" />,
      panel: <TodoPanel todos={todos} done={done} />,
    });
  }
  for (const kind of ["subagent", "background"] as const) {
    const jobs = runtime.jobs.filter((job) => job.kind === kind);
    if (!jobs.length) continue;
    const agent = kind === "subagent";
    const Icon = agent ? Bot : Terminal;
    const done = jobs.filter((job) => job.state === "completed").length;
    const states = new Set(jobs.map((job) => job.state));
    const attention = (["failed", "timed_out", "partial", "unknown", "waiting", "cancelled", "queued"] as const)
      .find((state) => states.has(state));
    sections.push({
      id: agent ? "piSubagents" : "piBackground",
      label: t(agent ? "chat.subagentPill" : "chat.runActivity.backgroundTasks"),
      icon: <Icon aria-hidden className="size-3.5 shrink-0" />,
      count: `${done}/${jobs.length}`,
      stats: (
        <>
          {states.has("running") && <StateBadge state="running" />}
          {attention && <StateBadge state={attention} />}
        </>
      ),
      panel: <JobPanel jobs={jobs} />,
    });
  }
  return sections;
}

// Key by parkedRunId: a confirmation or a late failure must not follow a
// session switch, or a replacement RPC in the same session.
export function PiParkedRun({ runId }: { runId: string }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<"idle" | "confirm" | "stopping" | "failed">("idle");
  const stop = async () => {
    setPhase("stopping");
    try {
      // The main turn has settled; only this run ID targets the parked RPC.
      // Leave job settlement and removal of this control to the closed event.
      if (!(await ipc.interruptSession(runId))) setPhase("failed");
    } catch {
      setPhase("failed");
    }
  };
  return (
    <>
      {phase === "failed" && <span role="alert" className="text-caption-1-medium text-text-error-primary">{t("chat.piRuntime.stopFailed")}</span>}
      <Button
        size="xs"
        variant="ghost"
        leadingIcon={CircleStop}
        title={t("chat.piRuntime.stopConfirm")}
        className="text-text-error-primary"
        disabled={phase === "stopping"}
        onClick={() => setPhase("confirm")}
      >
        {t(phase === "stopping" ? "chat.piRuntime.stopping" : "chat.piRuntime.stop")}
      </Button>
      {phase === "confirm" && (
        <ConfirmDialog
          danger
          initialFocus="none"
          message={t("chat.piRuntime.stopConfirm")}
          confirmLabel={t("chat.piRuntime.stop")}
          onConfirm={() => void stop()}
          onCancel={() => setPhase("idle")}
        />
      )}
    </>
  );
}
