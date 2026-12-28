import { useRef, useState } from "react";
import { Button as AriaButton, Dialog, DialogTrigger, Popover } from "react-aria-components";
import { useTranslation } from "react-i18next";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import Target from "lucide-react/dist/esm/icons/target";
import X from "lucide-react/dist/esm/icons/x";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import { Button } from "@/components/base/buttons/button";
import { MENU_POPOVER_SURFACE } from "@/components/base/dropdown/menu-styles";
import { Input } from "@/components/base/input/input";
import { TextArea } from "@/components/base/input/textarea";
import { ConfirmDialog } from "@/components/dialogs";
import type { PiGoalAction, PiGoalLimits, PiGoalSnapshot, PiGoalState } from "@/lib/ipc";
import { cx } from "@/utils/cx";
import { useDismissOnOutsidePress, useTriggerToggle } from "@/utils/use-dismiss-on-outside-press";

interface PiGoalPanelProps {
  snapshot: PiGoalSnapshot | null;
  liveStatus?: string | null;
  runId?: string;
  loading: boolean;
  busy: boolean;
  streaming: boolean;
  parked: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => Promise<boolean>;
  onAction: (action: PiGoalAction) => Promise<boolean>;
  onSaveLimits: (automaticTurns: number | null, noProgressTurns: number | null, revision: string) => Promise<boolean>;
}

const statusKeys: Record<string, string> = {
  active: "chat.piRuntime.goalActive",
  paused: "chat.piRuntime.goalPaused",
  blocked: "chat.todoStatusBlocked",
  usage_limited: "chat.piRuntime.goalUsageLimited",
  budget_limited: "chat.piRuntime.goalBudgetLimited",
  complete: "chat.agentStatusDone",
};

function GoalSummary({ goal }: { goal: PiGoalState }) {
  const { t, i18n } = useTranslation();
  const status = goal.waiting && goal.status === "active" ? "chat.piRuntime.waiting"
    : Object.hasOwn(statusKeys, goal.status) ? statusKeys[goal.status] : "chat.piRuntime.unknown";
  const { tokenBudget, tokensUsed } = goal;
  const format = (value: number | null) =>
    value === null ? t("chat.piRuntime.goalUnlimited") : value.toLocaleString(i18n.language);
  const metrics = [
    [t("chat.piRuntime.goalUsage"), format(tokensUsed)],
    [t("chat.piRuntime.goalRemaining"), format(tokenBudget === null ? null : Math.max(0, tokenBudget - tokensUsed))],
    [t("chat.piRuntime.goalIteration"), format(goal.iteration)],
    [t("chat.piRuntime.goalAutomatic"), format(goal.automaticModelTurns)],
  ];
  return (
    <section className="space-y-2 rounded-xl bg-background-secondary-default p-3 select-text">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span>{t("chat.piRuntime.goalSnapshot")}</span>
        <span className="text-caption-1-semibold text-text-primary">{t(status)}</span>
      </div>
      <p className="max-h-28 overflow-y-auto text-body-medium whitespace-pre-wrap text-text-primary">{goal.text}</p>
      {goal.status === "paused" && goal.safetyPauseCause && (
        <p className="text-text-warning-primary">
          {goal.safetyPauseCause === "continuation_limit" ? t("chat.piRuntime.goalAutoPause")
            : goal.safetyPauseCause === "no_progress" ? t("chat.piRuntime.goalStalled") : goal.safetyPauseCause}
        </p>
      )}
      <div className="flex justify-between gap-2 border-t border-border-secondary pt-2 tabular-nums">
        <span>{t("chat.piRuntime.goalBudget")}</span>
        <span className="text-text-primary">{format(tokenBudget)}</span>
      </div>
      {tokenBudget !== null && tokenBudget > 0 && (
        <div aria-hidden className="h-1 overflow-hidden rounded-full bg-background-quaternary-default">
          <div
            className={cx("h-full rounded-full", tokensUsed >= tokenBudget ? "bg-text-warning-primary" : "bg-button-primary")}
            style={{ width: Math.min(100, tokensUsed * 100 / tokenBudget) + "%" }}
          />
        </div>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 tabular-nums">
        {metrics.map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-x-1">
            <dt>{label}</dt>
            <dd className="text-caption-1-semibold text-text-primary">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function parseLimit(input: string) {
  const value = input.trim();
  if (!value) return null;
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n > 0 ? n : NaN;
}

interface GoalDraft {
  base: PiGoalState | null;
  action: "start" | "edit";
  objective: string;
  budget: string;
}

function GoalEditor({ draft, current, disabled, onChange, onSave }: {
  draft: GoalDraft;
  current: PiGoalState | null;
  disabled: boolean;
  onChange: (draft: GoalDraft | null) => void;
  onSave: (action: PiGoalAction) => void;
}) {
  const { t } = useTranslation();
  const { base, action } = draft;
  const editing = action === "edit";
  const objective = draft.objective.trim();
  const budget = parseLimit(draft.budget);
  // Match pi-goal's splitHead. In edit mode only --tokens is still syntax.
  const head = objective.split(/\s/, 1)[0];
  const reserved = budget === null && (head === "--tokens" ||
    (!editing && ["pause", "resume", "edit", "status", "stop", "clear"].includes(head)));
  const conflict = base?.id !== current?.id || base?.text !== current?.text ||
    base?.tokenBudget !== current?.tokenBudget || base?.status !== current?.status;
  const exhausted = editing && current?.status === "budget_limited";
  const invalid = conflict ? "chat.piRuntime.goalConflict"
    : !objective || objective.length > 4000 ? "chat.piRuntime.goalLength"
    : Number.isNaN(budget) ? "chat.piRuntime.goalPositive"
    : reserved ? "chat.piRuntime.goalReserved"
    : exhausted && (budget ?? current.tokenBudget ?? 0) <= current.tokensUsed ? "chat.piRuntime.goalIncrease"
    : null;

  return (
    <div className="space-y-2">
      <TextArea
        label={t("chat.piRuntime.goalObjective")}
        rows={3}
        value={draft.objective}
        isDisabled={disabled}
        inputClassName="max-h-40"
        onChange={(value) => onChange({ ...draft, objective: value })}
      />
      <Input
        size="small"
        label={t("chat.piRuntime.goalBudget")}
        inputMode="numeric"
        placeholder={t(editing ? "chat.piRuntime.goalKeepBudget" : "chat.piRuntime.goalUnlimited")}
        value={draft.budget}
        isDisabled={disabled}
        isInvalid={Number.isNaN(budget)}
        onChange={(value) => onChange({ ...draft, budget: value })}
      />
      <p className="text-text-tertiary">{t("chat.piRuntime.goalBudgetHint")}</p>
      {invalid && (draft.objective || draft.budget || conflict) ? (
        <p role="alert" className="text-text-error-primary">{t(invalid)}</p>
      ) : exhausted ? (
        <p className="text-text-warning-primary">{t("chat.piRuntime.goalIncrease")}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-text-tertiary tabular-nums">{objective.length}/4000</span>
        {(editing || conflict) && (
          <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(null)}>
            {t("common.cancel")}
          </Button>
        )}
        <Button
          size="small"
          disabled={disabled || !!invalid}
          onClick={() => onSave({ action, objective, ...(budget === null ? {} : { tokenBudget: budget }) })}
        >
          {t(editing ? "chat.piRuntime.goalSave" : "chat.piRuntime.goalStart")}
        </Button>
      </div>
    </div>
  );
}

interface LimitsDraft {
  automatic: string;
  noProgress: string;
  revision: string;
}

function LimitsEditor({ limits, draft, disabled, saved, onChange, onSave }: {
  limits: PiGoalLimits;
  draft: LimitsDraft | null;
  disabled: boolean;
  saved: boolean;
  onChange: (draft: LimitsDraft | null) => void;
  onSave: (automatic: number | null, noProgress: number | null, revision: string) => void;
}) {
  const { t } = useTranslation();
  const values = draft ?? {
    automatic: String(limits.automaticTurns ?? ""),
    noProgress: String(limits.noProgressTurns ?? ""),
    revision: limits.revision,
  };
  const automatic = parseLimit(values.automatic);
  const noProgress = parseLimit(values.noProgress);
  const invalid = Number.isNaN(automatic) || Number.isNaN(noProgress);
  // Never silently rebase an in-progress edit onto a newer settings file.
  const stale = values.revision !== limits.revision;
  const changed = automatic !== limits.automaticTurns || noProgress !== limits.noProgressTurns;
  return (
    <section className="space-y-2 border-t border-border-secondary pt-3">
      <h3 className="text-caption-1-semibold text-text-primary">{t("chat.piRuntime.goalLimits")}</h3>
      <div className="grid grid-cols-2 items-end gap-2">
        {(["automatic", "noProgress"] as const).map((key) => (
          <Input
            key={key}
            size="small"
            label={t(key === "automatic" ? "chat.piRuntime.goalAutomaticLimit" : "chat.piRuntime.goalNoProgressLimit")}
            inputMode="numeric"
            placeholder={t("chat.piRuntime.goalUnlimited")}
            value={values[key]}
            isDisabled={disabled}
            isInvalid={Number.isNaN(parseLimit(values[key]))}
            onChange={(value) => onChange({ ...values, [key]: value })}
          />
        ))}
      </div>
      <p>{t("chat.piRuntime.goalLimitsHint")}</p>
      {(stale || invalid) && (
        <p role="alert" className="text-text-error-primary">
          {t(stale ? "chat.piRuntime.goalLimitsChanged" : "chat.piRuntime.goalPositive")}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {saved && <span role="status" className="mr-auto text-notification-success-foreground">{t("chat.piRuntime.goalLimitsSaved")}</span>}
        {draft && (
          <Button size="xs" variant="ghost" disabled={disabled} onClick={() => onChange(null)}>{t("chat.piRuntime.goalReset")}</Button>
        )}
        <Button
          size="xs"
          variant="secondary"
          disabled={disabled || stale || invalid || !changed}
          onClick={() => onSave(automatic, noProgress, values.revision)}
        >
          {t("chat.piRuntime.goalLimitsSave")}
        </Button>
      </div>
    </section>
  );
}

type Confirmation = { action: "clear" | "terminate"; goal: PiGoalState | null; runId?: string };

// The first RPC status may precede the first goal-state session entry.
// Never infer an active goal from streaming alone, or from a Harness goal.
function availableActions(goal: PiGoalState | null, streaming: boolean, parked: boolean, live: string) {
  const attached = streaming || parked;
  const hasLive = attached && !!live;
  const waiting = hasLive ? live === "waiting" : goal?.waiting;
  const active = hasLive
    ? waiting || live === "active" || live.startsWith("active ") || live.endsWith(" tok left")
    : goal?.status === "active";
  const paused = hasLive ? live === "paused" || live.startsWith("paused ") : goal?.status === "paused";
  const exhausted = goal?.tokenBudget != null && goal.tokensUsed >= goal.tokenBudget;
  const stopped = goal?.status === "blocked" || goal?.status === "usage_limited" || goal?.status === "budget_limited";
  const resume = !streaming && ((active && waiting) || (!exhausted && (paused || (!parked && stopped))));
  const start = !attached && (!goal || goal.status === "complete");
  return { active, resume, start, edit: !attached && !start, terminate: streaming && active };
}

export function PiGoalPanel({
  snapshot, liveStatus, runId, loading, busy, streaming, parked, error,
  onOpenChange, onRefresh, onAction, onSaveLimits,
}: PiGoalPanelProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLElement>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [draft, setDraft] = useState<GoalDraft | null>(null);
  const [limitsDraft, setLimitsDraft] = useState<LimitsDraft | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const refresh = useActionFeedback({ spin: true });
  const allowToggle = useTriggerToggle(open, trigger);
  const changeOpen = (next: boolean) => {
    if (next === open || !allowToggle(next) || confirm) return;
    setOpen(next);
    setFailed(null);
    setSaved(false);
    onOpenChange(next);
  };
  useDismissOnOutsidePress(open && !confirm, () => changeOpen(false), [trigger, popover]);

  const goal = snapshot?.goal ?? null;
  const live = liveStatus?.trim() ?? "";
  const actions = availableActions(goal, streaming, parked, live);
  const disabled = busy || pending || loading;
  const showActions = !draft || streaming || parked;
  const canClear = !streaming && !parked && !!goal && goal.status !== "complete";
  const canConfirm = confirm && !disabled && confirm.runId === runId && confirm.goal?.id === goal?.id &&
    confirm.goal?.text === goal?.text && confirm.goal?.status === goal?.status &&
    (confirm.action === "terminate" ? actions.terminate : canClear);
  // A pending destructive confirmation cannot follow a replaced goal or run.
  if (confirm && !canConfirm) setConfirm(null);

  async function run(operation: () => Promise<boolean>, failure = "chat.piRuntime.goalFailed") {
    if (disabled) return false;
    setPending(true);
    setFailed(null);
    setSaved(false);
    let ok = false;
    try {
      ok = await operation();
    } catch {
      // The container provides contextual errors; never expose raw IPC messages.
      ok = false;
    } finally {
      if (!ok) setFailed(failure);
      setPending(false);
    }
    return ok;
  }

  async function act(action: PiGoalAction) {
    const ok = await run(() => onAction(action));
    if (ok && (action.action === "start" || action.action === "edit")) setDraft(null);
  }

  const doRefresh = () => {
    let ok = false;
    void refresh.start(async () => {
      ok = await run(onRefresh, "chat.piRuntime.goalRefreshFailed");
    }, () => !ok);
  };
  const message = error || (failed && t(failed));
  return (
    <>
      <DialogTrigger isOpen={open} onOpenChange={changeOpen}>
        <AriaButton
          ref={trigger}
          className={cx(
            "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-caption-1-medium text-text-secondary outline-none transition-colors",
            "hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring",
            open && "bg-background-secondary-hover text-text-primary",
          )}
        >
          <Target aria-hidden className="size-3.5" />
          {t("chat.piRuntime.goalMode")}
        </AriaButton>
        <Popover
          ref={popover}
          isNonModal
          placement="top start"
          offset={8}
          containerPadding={16}
          // Override React Aria's z-index (100000) to sit below the shared confirmation overlay (110).
          style={{ zIndex: 100 }}
          className={cx(MENU_POPOVER_SURFACE, "w-[396px] overscroll-contain p-3")}
        >
          <Dialog
            aria-label={t("chat.piRuntime.nativeGoal")}
            className="space-y-3 text-caption-1-medium text-text-secondary outline-none [overflow-wrap:anywhere]"
          >
            <div className="flex items-center gap-1">
              <h2 className="mr-auto text-body-medium text-text-primary">{t("chat.piRuntime.nativeGoal")}</h2>
              {(loading || pending || busy) && (
                <span role="status">{t(loading ? "common.loading" : "chat.piRuntime.goalBusy")}</span>
              )}
              <Button
                size="xs" variant="ghost" iconOnly
                title={t("common.refresh")} aria-label={t("common.refresh")}
                disabled={disabled || refresh.feedback === "running"}
                onClick={doRefresh}
              >
                <ActionFeedbackIcon icon={RefreshCw} feedback={refresh.feedback} spin iconClassName="size-3.5" />
              </Button>
              <Button
                size="xs" variant="ghost" iconOnly leadingIcon={X}
                title={t("common.close")} aria-label={t("common.close")}
                onClick={() => changeOpen(false)}
              />
            </div>
            {message && <p role="alert" className="text-text-error-primary select-text">{message}</p>}
            {live && (
              <div className="flex flex-wrap justify-between gap-x-2">
                <span>{t("chat.piRuntime.goalLive")}</span>
                <span className="text-text-primary select-text">{live}</span>
              </div>
            )}
            {goal ? <GoalSummary goal={goal} /> : !snapshot ? (
              !loading && !message && <p>{t("chat.piRuntime.goalNoSnapshot")}</p>
            ) : !live && <p>{t("chat.piRuntime.goalEmpty")}</p>}
            {streaming && actions.active && <p>{t("chat.piRuntime.goalStreaming")}</p>}
            {parked && !streaming && <p>{t(actions.active ? "chat.piRuntime.goalPauseFirst" : "chat.piRuntime.goalParked")}</p>}
            {showActions && (actions.active || actions.resume || canClear) && (
              <div className="flex flex-wrap gap-2">
                {actions.active && (
                  <Button size="xs" variant="secondary" disabled={disabled} onClick={() => void act({ action: "pause" })}>
                    {t("chat.piRuntime.goalPause")}
                  </Button>
                )}
                {actions.resume && (
                  <Button size="xs" disabled={disabled} onClick={() => void act({ action: "resume" })}>
                    {t("chat.piRuntime.goalResume")}
                  </Button>
                )}
                {actions.edit && goal && (
                  <Button
                    size="xs" variant="secondary" disabled={disabled}
                    onClick={() => setDraft({ action: "edit", base: goal, objective: goal.text, budget: "" })}
                  >
                    {t("chat.piRuntime.goalEdit")}
                  </Button>
                )}
                {(canClear || actions.terminate) && (
                  <Button
                    size="xs" variant="ghost" disabled={disabled}
                    className="ml-auto text-text-error-primary"
                    onClick={() => setConfirm({ action: actions.terminate ? "terminate" : "clear", goal, runId })}
                  >
                    {t(actions.terminate ? "chat.piRuntime.goalTerminate" : "chat.piRuntime.goalClear")}
                  </Button>
                )}
              </div>
            )}
            {snapshot && !streaming && !parked && (actions.start || draft) && (
              <GoalEditor
                current={goal}
                draft={draft ?? { action: "start", base: goal, objective: "", budget: "" }}
                disabled={disabled}
                onChange={setDraft}
                onSave={(action) => void act(action)}
              />
            )}
            {snapshot && (
              <LimitsEditor
                limits={snapshot.limits}
                draft={limitsDraft}
                disabled={disabled || streaming}
                saved={saved}
                onChange={(value) => { setLimitsDraft(value); setSaved(false); }}
                onSave={async (...args) => {
                  const ok = await run(() => onSaveLimits(...args));
                  if (ok) {
                    setLimitsDraft(null);
                    setSaved(true);
                  }
                }}
              />
            )}
          </Dialog>
        </Popover>
      </DialogTrigger>
      {confirm && canConfirm && (
        <ConfirmDialog
          danger
          initialFocus="none"
          message={t(confirm.action === "terminate" ? "chat.piRuntime.goalTerminateConfirm" : "chat.piRuntime.goalClearConfirm")}
          confirmLabel={t(confirm.action === "terminate" ? "chat.piRuntime.goalTerminate" : "chat.piRuntime.goalClear")}
          onConfirm={() => { setConfirm(null); void act({ action: confirm.action }); }}
          onCancel={() => setConfirm(null)}
        >
          {goal && <p className="mt-2 max-h-24 overflow-y-auto text-caption-1-medium text-text-secondary [overflow-wrap:anywhere]">{goal.text}</p>}
        </ConfirmDialog>
      )}
    </>
  );
}
