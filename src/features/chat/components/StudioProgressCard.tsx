import { memo } from "react";
import { useTranslation } from "react-i18next";
import { isWeb } from "@/lib/platform";
import { usePluginHubStore, type StudioTarget } from "@/features/plugins/hub/store";
import type { DevReceipt } from "@/features/plugins/studio/api";
import { dismissCenterSurfaces } from "../center-surfaces";
import { useScopedSession } from "../split/session-scope";
import { useChatStore } from "../store";
import { studioCardTranslations } from "./studio-card-i18n";
import type { ProcessItem } from "./timeline-rows";
import { webCardLabels } from "./web-card-i18n";
import { hasWebPanel, useWebPanel } from "./web-review-panel";

type Action = keyof typeof studioCardTranslations.en.actions;
type Progress = {
  action?: Action;
  status: keyof typeof studioCardTranslations.en.states;
  id?: string;
  draftId?: string;
  proposalId?: string;
  summary?: string;
  checks?: string[];
  autoVerified?: boolean;
};

function isWebTool(item: ProcessItem) {
  return item.text === "ccgui_web" || item.text.startsWith("ccgui_web · ");
}

export function isStudioTool(item: ProcessItem): boolean {
  return item.type === "tool" && (item.text === "ccgui_studio" || item.text.startsWith("ccgui_studio · ") || isWebTool(item));
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function actionOf(value: unknown): Action | undefined {
  if (typeof value === "string" && Object.hasOwn(studioCardTranslations.en.actions, value)) return value as Action;
}

function appId(value: unknown): string | undefined {
  if (typeof value === "string" && /^[a-z][a-z0-9-]{1,39}$/.test(value)) return value;
}

function token(value: unknown): string | undefined {
  if (typeof value === "string" && value.length <= 256 && value.trim()) return value;
}

// Pi live results use content blocks. History stores the text alone or with details/isError.
// Never search nested data, tool arguments or a fragment of a message for a receipt.
function resultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  const wrapper = record(result);
  if (typeof wrapper?.text === "string") return wrapper.text;
  const parts = wrapper?.content;
  if (Array.isArray(parts) && parts.length === 1) {
    const part = record(parts[0]);
    if (part?.type === "text" && typeof part.text === "string") return part.text;
  }
}

function receiptStatus(action: Action, value: unknown): value is DevReceipt["status"] {
  switch (action) {
    case "create": case "update": return value === "draft";
    case "preview": case "test": case "validate": case "diff": return value === "preview";
    case "verify": return value === "verified";
    case "open": return value === "open";
    case "publish": case "rollback": case "enable": case "disable": case "uninstall":
      return value === "pending" || value === "applied" || value === "rejected";
    default: return false;
  }
}

function progressOf({ args, result }: ProcessItem, running: boolean): Progress {
  const input = record(args);
  const requested = actionOf(input?.action);
  const inputId = appId(input?.id) ?? appId(record(input?.spec)?.id);
  const unknown: Progress = { action: requested, id: inputId, status: "unknown" };
  if (result == null) return running ? { ...unknown, status: "running" } : unknown;
  const text = resultText(result);
  if (record(result)?.isError === true) return { ...unknown, status: "failed", summary: text?.slice(0, 300) };
  if (!text) return unknown;
  let body;
  try {
    body = record(JSON.parse(text));
  } catch {
    return unknown;
  }
  if (body?.studio !== 1) return unknown;
  const action = actionOf(body.action);
  if (!action || (requested && requested !== action)) return unknown;

  if (action === "catalog" || action === "inspect" || action === "logs" || action === "history") {
    const data = record(body.data);
    if (action === "catalog") {
      return Array.isArray(data?.apps) && Array.isArray(data?.drafts) ? { action, status: "done" } : unknown;
    }
    const id = action === "inspect" ? appId(record(data?.spec)?.id) : inputId;
    if (!id || (inputId && id !== inputId) || (action !== "inspect" && !Array.isArray(body.data))) return unknown;
    return { action, status: "done", id };
  }

  const id = appId(body.id);
  const status = body.status;
  if (!id || (inputId && id !== inputId) || !receiptStatus(action, status)) return unknown;
  if (action === "verify" && input?.revision !== undefined && input.revision !== body.revision) return unknown;
  const proposalId = token(body.proposalId);
  if (status === "pending" && !proposalId) return unknown;
  const draftId = status === "draft" || status === "preview" ? token(body.draftId) : undefined;
  if (status === "preview" && input?.draftId && input.draftId !== draftId) return unknown;
  const checks = Array.isArray(body.checks)
    ? body.checks.filter((value): value is string => typeof value === "string" && !!value.trim())
    : undefined;
  return {
    action, status, id, proposalId, draftId, checks,
    autoVerified: body.verified === true && status === "applied" && (action === "publish" || action === "rollback"),
    summary: typeof body.summary === "string" ? body.summary : undefined,
  };
}

const buttonClass = "cursor-pointer rounded-lg border border-separator-border px-2 py-1 text-caption-1-medium text-text-secondary hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring";

function StudioLinks({ progress, workspacePath }: { progress: Progress; workspacePath: string }) {
  const { t } = useTranslation();
  const { id, status, action, draftId, proposalId } = progress;
  if (!id || status === "failed" || status === "running" || status === "unknown" || status === "rejected") return null;
  // Route only an identifier. The workbench must resolve it against current backend state.
  function link(label: string, target: StudioTarget) {
    return (
      <button
        type="button"
        className={buttonClass}
        onClick={() => {
          dismissCenterSurfaces();
          usePluginHubStore.getState().openStudioTarget(target);
        }}
      >
        {label}
      </button>
    );
  }
  const app = { workspacePath, id };
  if (status === "pending") {
    return proposalId ? link(t("studioCard.review"), { ...app, proposalId }) : null;
  }
  if (action === "uninstall") return null;
  const draft = draftId ? { ...app, draftId } : null;
  if (!draft && (status === "draft" || status === "preview")) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {draft ? link(t("studioCard.preview"), draft) : link(t("studioCard.open"), app)}
      {!draft && link(t("studioCard.history"), { ...app, history: true })}
      {link(t("studioCard.edit"), { ...(draft ?? app), edit: true })}
    </div>
  );
}

const cardClass = "chat-glass-surface relative my-1.5 flex min-w-0 flex-col items-start gap-2 rounded-xl border border-separator-border p-3 text-body-2-regular text-text-secondary";

type Review = { grantId: string; operationId: string };
const webChanges = ["patch", "receipt", "create", "edit", "rollback", "publish"] as const;
type WebProgress = {
  action?: typeof webChanges[number];
  error?: "studio_conflict" | "studio_forbidden" | "studio_limit" | "studio_invalid_request";
  status: "pending" | "applied" | "rejected" | "unknown" | "draft" | "failed";
  id?: string;
  name?: string;
  revision?: string;
  stateRev?: number;
  keys?: string[];
  review?: Review;
};

function webLabel(value: unknown) {
  const label = token(value);
  return label && !/[<>\r\n]/.test(label) ? label : undefined;
}

function webProgress({ result, args }: ProcessItem): WebProgress | undefined {
  // Error messages can include the source being edited. Never copy them into the card.
  const text = resultText(result);
  if (record(result)?.isError === true) {
    const error = text === "studio_conflict" || text === "studio_forbidden" || text === "studio_limit"
      || text === "studio_invalid_request" ? text : undefined;
    return { status: "failed", error };
  }
  // Avoid parsing large source and state reads. Input can veto a receipt, never supply its fields.
  const input = record(args);
  if (!text || (input?.action !== undefined && !webChanges.some(action => action === input.action))) return;
  let body;
  try {
    body = record(JSON.parse(text));
  } catch {
    return;
  }
  if (body?.web !== 1) return;
  const { action, status, stateRev, keys } = body;
  const id = webLabel(body.id);
  const grantId = token(body.grantId);
  if (!id || !grantId) return;
  if (input?.action !== undefined && input.action !== action) return;
  if (input?.grantId !== undefined && input.grantId !== grantId) return;
  const page = { id, name: webLabel(body.name), revision: webLabel(body.revision) ?? webLabel(body.baseRevision) };
  switch (action) {
    case "patch": case "receipt": {
      const operationId = token(body.operationId);
      if (!operationId || (input?.operationId !== undefined && input.operationId !== operationId)) return;
      if (status !== "pending" && status !== "applied" && status !== "rejected" && status !== "unknown") return;
      if (stateRev !== undefined && (typeof stateRev !== "number" || !Number.isSafeInteger(stateRev) || stateRev < 0)) return;
      if (keys !== undefined && (!Array.isArray(keys) || !keys.every(key => typeof key === "string"))) return;
      return {
        ...page, action, status, stateRev, keys,
        review: status === "pending" || status === "applied" ? { grantId, operationId } : undefined,
      };
    }
    case "create": case "edit": case "rollback":
      if (status === "draft" && token(body.draftId)) return { ...page, action, status };
      return;
    case "publish": {
      const proposalId = token(body.proposalId);
      if (status === "pending" && proposalId) {
        return { ...page, action, status, review: { grantId, operationId: proposalId } };
      }
    }
  }
}

function ReviewButton({ review, label }: { review: Review; label: string }) {
  if (!useWebPanel(review.grantId)) return null;
  return (
    <button
      type="button"
      className={buttonClass}
      onClick={() => {
        if (hasWebPanel(review.grantId)) window.dispatchEvent(new CustomEvent("ccgui-web-review", { detail: review }));
      }}
    >
      {label}
    </button>
  );
}

const WebProgressCard = memo(function WebProgressCard({ item, local }: { item: ProcessItem; local: boolean }) {
  const { t, i18n } = useTranslation();
  const progress = webProgress(item);
  if (!progress) return null;
  const labels = webCardLabels(i18n.language);
  const { action, status, id, name, revision, stateRev, keys, review } = progress;
  const tone = status === "failed" || status === "rejected" ? "text-text-error-primary"
    : status === "pending" ? "text-text-warning-primary" : "text-text-secondary";
  const details = [
    revision && `${labels.source} ${revision}`,
    stateRev !== undefined && `${labels.data} ${stateRev}`,
    keys && labels.items(keys.length),
    ...(keys?.slice(0, 3).map(webLabel) ?? []),
    keys && keys.length > 3 && "…",
  ].filter(Boolean);
  return (
    <section className={cardClass}>
      <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-body-2-medium text-text-primary">
          {t("studioWeb.web")}{action && <> · {labels[action]}</>}
        </span>
        {id && <bdi className="break-all">{name ?? id}</bdi>}
        <span role="status" className={`ml-auto text-caption-1-medium ${tone}`}>{t(`studioCard.states.${status}`)}</span>
      </div>
      {progress.error && <p>{t(`pluginsStudio.${progress.error}`)}</p>}
      {!!details.length && <p className="max-w-full select-text [overflow-wrap:anywhere]">{details.join(" · ")}</p>}
      {status === "pending" && <p className="text-caption-1-regular text-text-tertiary">{t("studioCard.pendingHint")}</p>}
      {local && review && <ReviewButton review={review} label={labels.review} />}
    </section>
  );
});

const StudioProgressCard = memo(function StudioProgressCard({ item, workspacePath, running }: {
  item: ProcessItem;
  workspacePath: string | null;
  running: boolean;
}) {
  const { t } = useTranslation();
  const progress = progressOf(item, running);
  const { action, status, id, summary, checks } = progress;
  const tone = status === "failed" || status === "rejected" ? "text-text-error-primary"
    : status === "pending" ? "text-text-warning-primary" : "text-text-secondary";
  return (
    <section className={cardClass}>
      <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-body-2-medium text-text-primary">
          {t("studioEntry.tab")}{action && <> · {t(`studioCard.actions.${action}`)}</>}
        </span>
        {id && <bdi className="break-all">{id}</bdi>}
        <span role="status" className={`ml-auto text-caption-1-medium ${tone}`}>
          {t(`studioCard.states.${status}`)}
          {progress.autoVerified && <> · {t("pluginsStudio.autoVerified")}</>}
        </span>
      </div>
      {summary && (
        <p className="max-w-full select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
          {status === "failed" && summary === "studio_verification_failed" ? t("pluginsStudio.studio_verification_failed") : summary}
        </p>
      )}
      {!!checks?.length && (
        <p className="max-w-full select-text [overflow-wrap:anywhere]">
          {t("studioCard.checks")}: {checks.map(check => Object.hasOwn(studioCardTranslations.en.checkNames, check)
            ? t(`studioCard.checkNames.${check}`) : check).join(" · ")}
        </p>
      )}
      {status === "pending" && <p className="text-caption-1-regular text-text-tertiary">{t("studioCard.pendingHint")}</p>}
      {workspacePath && <StudioLinks progress={progress} workspacePath={workspacePath} />}
    </section>
  );
});

export function StudioProgressCards({ items, workspacePath, running }: {
  items: ProcessItem[];
  workspacePath: string | null;
  running: boolean;
}) {
  const session = useScopedSession();
  const local = useChatStore(s => !!workspacePath && !/^[\\/]{2}/.test(workspacePath)
    && s.workspaces.some(w => w.path === workspacePath && !(w.meta && "wsl" in w.meta)));
  if (session?.engine !== "pi") return null;
  const target = !isWeb && local && workspacePath === session.workspacePath ? workspacePath : null;
  return items.map((item, index) => {
    if (!isStudioTool(item)) return null;
    if (isWebTool(item)) return <WebProgressCard key={index} item={item} local={!!target} />;
    return <StudioProgressCard key={index} item={item} workspacePath={target} running={running && item.result == null} />;
  });
}
