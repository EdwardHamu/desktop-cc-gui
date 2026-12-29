import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import FileJson from "lucide-react/dist/esm/icons/file-json";
import RotateCcw from "lucide-react/dist/esm/icons/rotate-ccw";
import { ActionFeedbackIcon, useActionFeedback } from "@/components/base/action-feedback";
import History from "lucide-react/dist/esm/icons/history";
import Sparkles from "lucide-react/dist/esm/icons/sparkles";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import type { StudioApp, StudioSpec } from "./api";
import { ReplaceDraft, StudioDraft, useWorkspaceDraft } from "./StudioDraft";
import { Permissions, StudioReview, type Review } from "./StudioReview";
import { AppRows } from "./StudioRows";
import { useStudioApps } from "./use-studio-apps";

interface PluginStudioProps {
  workspacePath: string;
  initialDraft?: string;
  onCreate: (spec?: StudioSpec) => void;
}

export function PluginStudio(props: PluginStudioProps) {
  return <WorkspaceStudio key={props.workspacePath} {...props} />;
}

function WorkspaceStudio({ workspacePath, initialDraft, onCreate }: PluginStudioProps) {
  const { t } = useTranslation();
  const { apps, readError, writeError, saving, refresh, save } = useStudioApps(workspacePath);
  const draft = useWorkspaceDraft(workspacePath);
  // undefined selects the first installed app; "" always selects the editor.
  const [selected, setSelected] = useState<string>();
  const [review, setReview] = useState<Review | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const received = useRef<string | undefined>(undefined);
  const retry = useActionFeedback({ spin: true });
  const app = selected === undefined ? apps?.[0] : apps?.find((item) => item.spec.id === selected);
  // Pin the initial choice, including an empty catalog. A later event must
  // not replace the open editor or switch to another app due to sorting.
  useEffect(() => {
    if (apps && selected === undefined) setSelected(apps[0]?.spec.id ?? "");
  }, [apps, selected]);
  const busy = saving || !!readError;
  const target = apps?.find((item) => item.spec.id === review?.spec.id);
  const stale = busy || target?.revision !== review?.current?.revision;

  // The host delivers drafts once, then clears the prop. Clearing it must
  // neither discard a pending import nor reset edits to the accepted text.
  useEffect(() => {
    if (initialDraft !== undefined && received.current !== initialDraft) {
      setReview(null);
      setLogsOpen(false);
      setSelected("");
      draft.offer(initialDraft);
    }
    received.current = initialDraft;
  }, [initialDraft, draft]);

  async function confirm() {
    if (!review || stale) return;
    const { action, spec, current } = review;
    setReview(null);
    if (action === "apply") {
      const updated = await save({ action, spec, revision: current?.revision ?? null });
      if (updated) setSelected(updated.spec.id);
    } else if (current) {
      await save({ action, id: current.spec.id, revision: current.revision });
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 text-body-2-regular text-text-primary">
      <div className="chat-glass-surface relative mx-auto max-w-[1160px] space-y-4 rounded-2xl border border-text-primary/10 p-4">
        <div className="flex flex-wrap items-center gap-2 border-b border-text-primary/10 pb-3">
          {!!apps?.length && (
            <select
              aria-label={t("pluginsStudio.apps")}
              value={app?.spec.id ?? ""}
              disabled={saving}
              className="h-8 min-w-0 max-w-full truncate rounded-lg border border-text-primary/10 bg-transparent px-2 outline-none focus-visible:ring-2 focus-visible:ring-border-focus-ring"
              onChange={(event) => setSelected(event.target.value)}
            >
              <option disabled value="">{t("pluginsStudio.apps")} · {apps.length}</option>
              {apps.map(({ spec }) => <option key={spec.id} value={spec.id}>{spec.name} · {spec.id}</option>)}
            </select>
          )}
          {app && (
            <Button variant="secondary" size="small" leadingIcon={FileJson} disabled={saving} onClick={() => setSelected("")}>
              {t("pluginsStudio.draft")}
            </Button>
          )}
          <Button className="ml-auto" size="small" variant="secondary" leadingIcon={Sparkles} onClick={() => onCreate()}>
            {t("pluginsStudio.create")}
          </Button>
        </div>

        {readError && (
          <div className="flex items-center gap-2">
            <span role="alert" className="text-text-error-primary">{t(readError)}</span>
            <Button
              size="xs"
              variant="secondary"
              disabled={retry.feedback === "running"}
              onClick={() => {
                let success = false;
                void retry.start(async () => { success = await refresh(); }, () => !success);
              }}
            >
              <ActionFeedbackIcon icon={RotateCcw} feedback={retry.feedback} spin />
              {t("pluginsStudio.retry")}
            </Button>
          </div>
        )}
        {writeError && <p role="alert" className="text-text-error-primary">{t(writeError)}</p>}
        {draft.unsaved && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.unsaved")}</p>}
        {!apps && !readError && <p role="status">{t("pluginsStudio.loading")}</p>}
        {app ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1 basis-48 wrap-anywhere">
                <h2 className="text-body-medium">{app.spec.name}</h2>
                <p className="text-text-secondary">
                  <code>{app.spec.id}</code> · {t(app.enabled ? "pluginsStudio.enabled" : "pluginsStudio.disabled")}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="small" variant="ghost" leadingIcon={History} onClick={() => setLogsOpen(true)}>
                  {t("pluginsStudio.logs")}
                </Button>
                <Button size="small" variant="ghost" disabled={saving} onClick={() => {
                  draft.offer(JSON.stringify(app.spec, null, 2));
                  setSelected("");
                }}>
                  {t("pluginsStudio.edit")}
                </Button>
                <Button size="small" variant="secondary" leadingIcon={Sparkles} onClick={() => onCreate(app.spec)}>
                  {t("pluginsStudio.refine")}
                </Button>
                <Button size="small" variant="ghost" disabled={busy} onClick={() => {
                  setReview({ action: "uninstall", current: app, spec: app.spec });
                }}>
                  {t("pluginsStudio.uninstall")}
                </Button>
                {app.previous && (
                  <Button size="small" variant="secondary" disabled={busy} onClick={() => {
                    if (app.previous) setReview({ action: "rollback", current: app, spec: app.previous });
                  }}>
                    {t("pluginsStudio.rollback")}
                  </Button>
                )}
                {app.enabled ? (
                  <Button size="small" variant="secondary" disabled={busy} onClick={() => {
                    void save({ action: "disable", id: app.spec.id, revision: app.revision });
                  }}>
                    {t("pluginsStudio.disable")}
                  </Button>
                ) : (
                  <Button size="small" disabled={busy} onClick={() => setReview({ action: "enable", current: app, spec: app.spec })}>
                    {t("pluginsStudio.enable")}
                  </Button>
                )}
              </div>
            </div>
            {app.spec.description && <p className="whitespace-pre-wrap text-text-secondary wrap-anywhere">{app.spec.description}</p>}
            <Permissions spec={app.spec} />
            <AppRows key={app.revision} app={app} busy={busy} save={save} />
            {logsOpen && <Activity app={app} onClose={() => setLogsOpen(false)} />}
          </>
        ) : apps && (
          <StudioDraft workspacePath={workspacePath} draft={draft} apps={apps} busy={busy} onReview={setReview} />
        )}
      </div>
      {review && (
        <StudioReview
          workspacePath={workspacePath}
          review={review}
          stale={stale}
          onCancel={() => setReview(null)}
          onConfirm={confirm}
        />
      )}
      <ReplaceDraft draft={draft} />
    </div>
  );
}

function Activity({ app, onClose }: { app: StudioApp; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <ModalShell label={t("pluginsStudio.logs")} onClose={onClose}>
      <h2 className="text-body-medium text-text-primary">{t("pluginsStudio.logs")}</h2>
      <ol className="my-3 max-h-[55vh] divide-y divide-text-primary/10 overflow-auto text-body-2-regular text-text-secondary">
        {app.logs.length === 0 && <li>{t("pluginsStudio.noLogs")}</li>}
        {app.logs.map((entry, index) => (
          <li key={index} className="py-2">
            {entry === "agent:add" ? t("pluginsStudio.agentAdd") : t(`pluginsStudio.${entry}`, { defaultValue: entry })}
          </li>
        ))}
      </ol>
      <div className="flex justify-end">
        <Button size="small" variant="secondary" onClick={onClose}>{t("common.close")}</Button>
      </div>
    </ModalShell>
  );
}
