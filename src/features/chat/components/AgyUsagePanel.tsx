import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import RefreshCw from "lucide-react/dist/esm/icons/refresh-cw";
import { ActionFeedbackIcon, useRunningFeedback } from "@/components/base/action-feedback";
import { ipc, type AgyQuotaBucket, type AgySnapshot } from "@/lib/ipc";
import { formatDuration } from "./format-duration";

interface AgyUsagePanelProps {
  workspacePath: string;
  sessionId: string | null;
  running: boolean;
  compacting?: boolean;
  reading?: Partial<AgySnapshot>;
  estimate?: { used: number; size: number };
  onSnapshotPercent?: (value: number | null) => void;
}

export function agyContextPercent(reading?: Partial<AgySnapshot> | null): number | null {
  const { used, size } = reading ?? {};
  return used != null && size != null && used >= 0 && size > 0
    ? Number(Math.min(100, (used / size) * 100).toFixed(2))
    : null;
}

type Quota = { buckets: AgyQuotaBucket[]; expiresAt: number };

const TTL_MS = 5 * 60_000;
const CACHE_LIMIT = 16;
const cache = new Map<string, Quota>();
const pending = new Map<string, Promise<Quota>>();

// Share the CLI invocation across StrictMode, split panes and popover reopens.
// Only successful results survive settlement. Never persist account data.
function fetchQuota(path: string): Promise<Quota> {
  const existing = pending.get(path);
  if (existing) return existing;

  const request = ipc.agyQuota(path).then((buckets) => {
    let expiresAt = Date.now() + TTL_MS;
    for (const bucket of buckets) {
      const reset = Date.parse(bucket.resetTime);
      if (Number.isFinite(reset)) expiresAt = Math.min(expiresAt, reset);
    }
    const quota = { buckets, expiresAt };
    cache.delete(path);
    cache.set(path, quota);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return quota;
  }).finally(() => pending.delete(path));
  pending.set(path, request);
  return request;
}

function UsageBar({ label, percent }: { label: string; percent: number }) {
  const value = Math.min(100, Math.max(0, percent));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={value}
      className="h-1.5 overflow-hidden rounded-full bg-chart-track"
    >
      <div className="h-full rounded-full bg-chart-6" style={{ width: `${value}%` }} />
    </div>
  );
}

function QuotaRows({ quota }: { quota: Quota }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    // Local display clock only. Reaching reset time says nothing about the new balance.
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <>
      {now >= quota.expiresAt && (
        <span className="text-caption-1-regular text-text-tertiary">{t("chat.agyUsage.stale")}</span>
      )}
      {quota.buckets.length === 0 && <span>{t("chat.agyUsage.empty")}</span>}
      {quota.buckets.map((bucket) => {
        const windowLabel = bucket.window === "5h" ? t("chat.agyUsage.fiveHours") : t("chat.agyUsage.weekly");
        const label = `${bucket.group || bucket.id} · ${windowLabel}`;
        const percent = Math.round(bucket.remainingFraction * 1000) / 10;
        const left = Date.parse(bucket.resetTime) - now;
        const hours = Math.floor(left / 3_600_000);
        const time = hours >= 24
          ? t("chat.agyUsage.daysHours", { days: Math.floor(hours / 24), hours: hours % 24 })
          : formatDuration(Math.ceil(left / 1000) * 1000);
        return (
          <div key={bucket.id} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 truncate text-body-2-medium" title={label}>{label}</span>
              <span className="shrink-0 text-body-2-medium text-text-primary tabular-nums">{percent}%</span>
            </div>
            <UsageBar label={label} percent={percent} />
            {Number.isFinite(left) && (
              <span className="text-caption-1-regular text-text-tertiary tabular-nums">
                {left > 0 ? t("chat.agyUsage.resetIn", { time }) : t("chat.agyUsage.resetDue")}
              </span>
            )}
          </div>
        );
      })}
    </>
  );
}

function WorkspaceQuota({ path }: { path: string }) {
  const { t } = useTranslation();
  const [quota, setQuota] = useState(() => cache.get(path));
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const feedback = useRunningFeedback(busy);

  const refresh = useCallback(async () => {
    setBusy(true);
    setFailed(false);
    try {
      setQuota(await fetchQuota(path));
    } catch {
      // A failed manual refresh invalidates even a recent result. Keep it
      // visibly stale, and retry on reopen instead of serving it as fresh.
      const previous = cache.get(path);
      if (previous) {
        const stale = { ...previous, expiresAt: 0 };
        cache.set(path, stale);
        setQuota(stale);
      }
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [path]);

  useEffect(() => {
    const cached = cache.get(path);
    if (!cached || cached.expiresAt <= Date.now() || pending.has(path)) void refresh();
  }, [path, refresh]);

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-body-medium text-text-primary">{t("chat.agyUsage.quota")}</span>
        <button
          type="button"
          aria-label={t("chat.agyUsage.refresh")}
          title={t("chat.agyUsage.refresh")}
          disabled={busy}
          aria-busy={busy}
          onClick={refresh}
          className="flex size-6 cursor-pointer items-center justify-center rounded-md hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring disabled:cursor-wait"
        >
          <ActionFeedbackIcon
            icon={RefreshCw}
            feedback={failed && feedback === "success" ? "idle" : feedback}
            iconClassName="size-3.5"
            spin
          />
        </button>
      </div>
      {busy && !quota && <span role="status">{t("common.loading")}</span>}
      {failed && <span role="alert" className="text-text-error-primary">{t("chat.agyUsage.failed")}</span>}
      {quota && <QuotaRows quota={quota} />}
    </>
  );
}

function SessionReading({
  workspacePath, sessionId, running, compacting, reading, estimate, onSnapshotPercent,
}: AgyUsagePanelProps) {
  const { t, i18n } = useTranslation();
  const [snapshot, setSnapshot] = useState<AgySnapshot | null>(null);
  const [status, setStatus] = useState<"idle" | "busy" | "failed">("idle");

  async function load() {
    if (!sessionId || running || compacting) return;
    setStatus("busy");
    setSnapshot(null);
    try {
      setSnapshot(await ipc.agySnapshot(workspacePath, sessionId));
      setStatus("idle");
    } catch {
      setStatus("failed");
    }
  }

  // Never join a partial snapshot's numerator to a different source's
  // denominator. A missing field can still show the previous, labelled read.
  const snapshotPct = agyContextPercent(snapshot);
  const reportedPct = agyContextPercent(reading);
  const contextPercent = snapshotPct ?? reportedPct ?? agyContextPercent(estimate);
  const { used, size } = (snapshotPct != null ? snapshot : reportedPct != null ? reading : estimate) ?? {};
  const contextLabel = snapshotPct != null ? t("chat.agyUsage.context")
    : reportedPct == null ? t("chat.agyUsage.estimatedContext")
    : running ? t("chat.agyUsage.liveContext") : t("chat.agyUsage.lastContext");
  const tier = snapshot?.tier || reading?.tier;
  const planLabel = snapshot?.tier ? t("chat.agyUsage.snapshotPlan")
    : running ? t("chat.agyUsage.livePlan") : t("chat.agyUsage.lastPlan");

  // Publish only a mounted reader's result, never a promise continuation.
  // The transient ring override is display-only; it cannot trigger compaction.
  useLayoutEffect(() => {
    if (snapshotPct == null || !onSnapshotPercent) return;
    onSnapshotPercent(snapshotPct);
    return () => onSnapshotPercent(null);
  }, [snapshotPct, onSnapshotPercent]);

  return (
    <>
      {tier && (
        <div className="flex justify-between gap-2">
          <span>{planLabel}</span>
          <span className="truncate text-text-primary" title={tier}>{tier}</span>
        </div>
      )}
      {contextPercent != null && (
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap justify-between gap-x-2 tabular-nums">
            <span>{contextLabel}</span>
            <span className="text-text-primary">
              {used?.toLocaleString(i18n.language)} / {size?.toLocaleString(i18n.language)} ({contextPercent}%)
            </span>
          </div>
          <UsageBar label={contextLabel} percent={contextPercent} />
        </div>
      )}
      {running && reportedPct == null && (
        <span className="text-text-tertiary">{t("chat.agyUsage.running")}</span>
      )}
      {sessionId && !running && !compacting && (
        <button
          type="button"
          disabled={status === "busy"}
          aria-busy={status === "busy"}
          onClick={load}
          className="min-h-6 cursor-pointer rounded-md border border-border-button-default bg-background-primary-default px-2 text-caption-1-medium transition-colors duration-150 hover:bg-background-secondary-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring disabled:cursor-wait"
        >
          {status === "busy" ? t("common.loading") : t("chat.agyUsage.snapshot")}
        </button>
      )}
      {status === "failed" && (
        <span role="alert" className="text-text-error-primary">{t("chat.agyUsage.snapshotFailed")}</span>
      )}
      {snapshot && !snapshot.tier && snapshotPct == null && <span>{t("chat.agyUsage.noSnapshot")}</span>}
    </>
  );
}

export function AgyUsagePanel(props: AgyUsagePanelProps) {
  const { workspacePath, sessionId, running } = props;
  // A session change or a new turn unmounts the ACP reader, so even A → B → A
  // cannot publish a late response into the next idle session.
  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-2xl bg-background-secondary-default px-4 py-3 text-caption-1-regular text-text-secondary">
      <WorkspaceQuota key={workspacePath} path={workspacePath} />
      <SessionReading key={JSON.stringify([workspacePath, sessionId, running, props.compacting])} {...props} />
    </section>
  );
}
