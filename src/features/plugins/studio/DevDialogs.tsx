import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { ModalShell } from "@/components/dialogs";
import { studioRequest, type DevDraft, type DevProposal, type DevState, type DevVersion, type StudioApp, type StudioSpec } from "./api";
import { SampleRows } from "./StudioDraft";
import { Permissions, SpecDiff } from "./StudioReview";
import { errorKey, type DevWrite } from "./use-studio-apps";

export type DevPanel =
  | { kind: "policy"; enabled: boolean; mode: DevState["mode"]; forceVerification: boolean }
  | { kind: "history"; app: StudioApp }
  | { kind: "item"; item: DevDraft | DevProposal };

interface DialogProps {
  workspacePath: string;
  busy: boolean;
  close: () => void;
}

function Frame({ workspacePath, close, title, children, actions }: Pick<DialogProps, "workspacePath" | "close"> & {
  title: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ModalShell
      label={title}
      onClose={close}
      className="flex max-h-[calc(100dvh-48px)] w-[680px] max-w-[calc(100vw-32px)] flex-col"
      dialogClassName="flex min-h-0 flex-col gap-3 text-body-2-regular text-text-primary"
    >
      <div className="wrap-anywhere">
        <h2 className="text-body-medium">{title}</h2>
        <bdi className="text-text-secondary">{workspacePath}</bdi>
      </div>
      <div className="min-h-0 space-y-3 overflow-auto wrap-anywhere">{children}</div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button size="small" variant="secondary" onClick={close}>{t("common.cancel")}</Button>
        {actions}
      </div>
    </ModalShell>
  );
}

export function DevPolicy({ policy, state, submit, busy, ...props }: DialogProps & {
  policy: Extract<DevPanel, { kind: "policy" }>;
  state: DevState;
  submit: (write: DevWrite) => void;
}) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(policy.enabled);
  const [mode, setMode] = useState(policy.mode);
  const [forceVerification, setForceVerification] = useState(policy.forceVerification);
  const stale = policy.enabled !== state.enabled || policy.mode !== state.mode
    || policy.forceVerification !== (state.forceVerification ?? false);
  const accessChanged = enabled !== policy.enabled || mode !== policy.mode;
  const unchanged = !accessChanged && forceVerification === policy.forceVerification;
  const saveLabel = !accessChanged ? "pluginsStudio.saveSettings"
    : enabled ? "pluginsStudio.confirmPolicy" : "pluginsStudio.stopDev";
  return (
    <Frame {...props} title={t("pluginsStudio.development")} actions={
      <Button size="small" disabled={busy || stale || unchanged}
        onClick={() => submit({ action: "policy", mode, enabled, forceVerification })}>
        {t(saveLabel)}
      </Button>
    }>
      <p>{t("pluginsStudio.devScope")}</p>
      <label className="flex items-center gap-2 font-medium">
        <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
        {t("pluginsStudio.allowDev")}
      </label>
      <fieldset disabled={!enabled} className="space-y-2 disabled:opacity-60">
        <legend className="mb-2 font-medium">{t("pluginsStudio.mode")}</legend>
        {(["manual", "smart", "auto"] as const).map(value => (
          <label key={value} className="flex items-start gap-2 rounded-lg border border-text-primary/10 p-3">
            <input className="mt-1" type="radio" name="studio-policy" checked={mode === value} onChange={() => setMode(value)} />
            <span>
              <strong>{t(`pluginsStudio.${value}`)}</strong>
              <span className="block text-text-secondary">{t(`pluginsStudio.${value}Hint`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="space-y-1">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={forceVerification} onChange={e => setForceVerification(e.target.checked)} />
          {t("pluginsStudio.forceVerification")}
        </label>
        <p className="text-text-secondary">
          {t(forceVerification ? "pluginsStudio.hostVerificationHint" : "pluginsStudio.piVerificationHint")}
        </p>
      </div>
      <p>{t("pluginsStudio.alwaysConfirm")}</p>
      {stale && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.policyConflict")}</p>}
    </Frame>
  );
}

export function DevItem({ item, state, app, submit, edit, busy, ...props }: DialogProps & {
  item: DevDraft | DevProposal;
  state: DevState;
  app?: StudioApp;
  submit: (write: DevWrite) => void;
  edit: (spec: StudioSpec) => void;
}) {
  const { t } = useTranslation();
  const [discarding, setDiscarding] = useState(false);
  const proposal = "proposalId" in item;
  const latest = proposal
    ? state.pending.find(p => p.proposalId === item.proposalId)
    : state.drafts.find(d => d.draftId === item.draftId);
  // Never swap the contents of an open approval when an event updates the queue.
  const replaced = JSON.stringify(latest) !== JSON.stringify(item);
  const stale = replaced || (app?.revision ?? null) !== item.revision;
  const { spec } = item;
  const title = proposal ? t(`pluginsStudio.${item.action}`) : t("pluginsStudio.piDraft");
  return (
    <Frame {...props} title={title} actions={proposal ? (
      <>
        <Button size="small" variant="secondary" disabled={busy || replaced}
          onClick={() => submit({ action: "reject", proposalId: item.proposalId })}>
          {t("pluginsStudio.reject")}
        </Button>
        <Button size="small" variant={item.action === "uninstall" ? "danger" : "primary"} disabled={busy || stale || !state.enabled}
          onClick={() => submit({ action: "approve", proposalId: item.proposalId })}>
          {t("pluginsStudio.approve")} · {title}
        </Button>
      </>
    ) : discarding ? (
      <Button size="small" variant="danger" disabled={busy || replaced} onClick={() => submit({ action: "discard", draftId: item.draftId })}>
        {t("pluginsStudio.confirmDiscard")}
      </Button>
    ) : (
      <>
        <Button size="small" variant="secondary" disabled={busy || replaced} onClick={() => setDiscarding(true)}>
          {t("pluginsStudio.discard")}
        </Button>
        <Button size="small" disabled={busy || replaced} onClick={() => edit(spec)}>{t("pluginsStudio.editCopy")}</Button>
      </>
    )}>
      <h3 className="font-medium"><bdi>{spec.name}</bdi> · <code>{spec.id}</code></h3>
      {proposal && item.action === "uninstall" ? (
        <p className="text-text-error-primary">{t("pluginsStudio.uninstallWarning")}</p>
      ) : proposal && item.action === "disable" ? (
        <p>{t("pluginsStudio.disableHint")}</p>
      ) : <p>{t("pluginsStudio.scope")}</p>}
      <Permissions spec={spec} />
      {item.summary && <p className="text-text-secondary">{t("pluginsStudio.summary")} · <bdi>{item.summary}</bdi></p>}
      <SpecDiff spec={spec} previous={app?.spec} />
      <h3 className="font-medium">{t("pluginsStudio.preview")}</h3>
      <SampleRows spec={spec} preview={item.preview} />
      {stale && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.studio_conflict")}</p>}
      {discarding && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.discardHint")}</p>}
    </Frame>
  );
}

export function DevHistory({ app, stale, restore, busy, ...props }: DialogProps & {
  app: StudioApp;
  stale: boolean;
  restore: (versionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [versions, setVersions] = useState<DevVersion[]>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const { workspacePath } = props;
  const id = app.spec.id;
  useEffect(() => {
    let active = true;
    void studioRequest<DevVersion[]>(workspacePath, { action: "history", id }).then(list => {
      if (active) setVersions(list);
    }, reason => {
      if (active) setError(errorKey(reason));
    });
    return () => { active = false; };
  }, [workspacePath, id]);
  const version = versions?.find(v => v.versionId === selected) ?? versions?.[0];
  return (
    <Frame {...props} title={t("pluginsStudio.history")} actions={
      <Button size="small" disabled={busy || stale || !version || version.spec.id !== id || JSON.stringify(version.spec) === JSON.stringify(app.spec)}
        onClick={() => version && restore(version.versionId)}>
        {t("pluginsStudio.restore")}
      </Button>
    }>
      <h3 className="font-medium"><bdi>{app.spec.name}</bdi> · <code>{id}</code></h3>
      {error ? <p role="alert" className="text-text-error-primary">{t(error)}</p>
        : !versions ? <p role="status">{t("pluginsStudio.loading")}</p>
        : !version ? <p>{t("pluginsStudio.noHistory")}</p>
        : (
          <>
            <select aria-label={t("pluginsStudio.version")} value={version.versionId} onChange={e => setSelected(e.target.value)}
              className="w-full truncate rounded-lg border border-separator-border bg-background-primary-default px-2 py-1">
              {versions.map(v => (
                <option key={v.versionId} value={v.versionId}>
                  {v.createdAt ? new Date(v.createdAt).toLocaleString(i18n.language) : t("pluginsStudio.oldVersion")} · {v.summary || v.spec.name} · {v.versionId}
                </option>
              ))}
            </select>
            <p>{t("pluginsStudio.restoreHint")}</p>
            <Permissions spec={version.spec} />
            <SpecDiff previous={app.spec} spec={version.spec} />
            <h3 className="font-medium">{t("pluginsStudio.preview")}</h3>
            <SampleRows spec={version.spec} />
          </>
        )}
      {stale && <p role="alert" className="text-text-error-primary">{t("pluginsStudio.studio_conflict")}</p>}
    </Frame>
  );
}
