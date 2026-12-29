import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { useChatStore } from "@/features/chat/store";
import { studioWebUrl } from "@/lib/preview-url";
import { sessionTitle } from "@/lib/session-title";
import { listen } from "@/lib/transport";
import { usePluginHubStore, type WebChatBinding } from "../hub/store";
import { studioRequest } from "./api";
import { MAX_WEB_BYTES } from "./delivery";
import { currentWebChat, localPi } from "./web-chat";

interface Props {
  binding: WebChatBinding;
  onStop: () => void;
  onDraft: (text: string) => boolean;
}

type Page = Pick<WebChatBinding, "id" | "revision" | "name">;
type Proposal = {
  draftId: string;
  kind: "create" | "edit";
  name: string;
  status: "draft" | "pending";
  proposalId?: string;
  diff: { offset: number; before: string; after: string; truncated: boolean };
};
type View = { grantId: string; sessionId: string | null; proposal: Proposal | null; saved?: Page | null };
type Decision = { status: "applied" | "rejected"; pageId?: string; pageName?: string; revision?: string };
type Request = <T>(op: string, args?: Record<string, unknown>) => Promise<T>;

export function WebAuthorPanel({ binding, onStop }: Props) {
  const { author, workspaceId, workspacePath } = binding;
  if (!author) return null;
  // Adopting the native session ID must not restart the panel or its preview.
  return <Panel key={JSON.stringify([workspaceId, workspacePath, author.panelId, author.runId])}
    binding={binding} author={author} onStop={onStop} />;
}

function Panel({ binding, author, onStop }: Omit<Props, "onDraft"> & { author: NonNullable<WebChatBinding["author"]> }) {
  const { workspaceId, workspacePath } = binding;
  const { panelId, runId } = author;
  const { t } = useTranslation(undefined, { keyPrefix: "webAuthor" });
  const { t: chat } = useTranslation(undefined, { keyPrefix: "webChat" });
  const [view, setView] = useState<View>();
  const [syncError, setSyncError] = useState<"expired" | "syncing">();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"saved" | "rejected">();
  const [error, setError] = useState<"notReady" | "decideFailed">();
  const deciding = useRef(false);
  const sync = useRef<() => void>();
  const panel = useRef<HTMLElement>(null);
  const send = useCallback(<T,>(op: string, args?: Record<string, unknown>) =>
    studioRequest<T>(workspacePath, { action: "webCollab", workspaceId, panelId, op, ...args }),
  [workspaceId, workspacePath, panelId]);

  useLayoutEffect(() => {
    if (!runId) return;
    let closed = false;
    let reading = false;
    let queued = false;
    // Events invalidate snapshots; never apply a snapshot overtaken by a
    // decision or another invalidation. Only one sync can be in flight.
    async function update() {
      if (closed || deciding.current) return;
      if (reading) { queued = true; return; }
      reading = true;
      try {
        const next = await send<View>("authorSync");
        if (closed || queued || deciding.current) return;
        setView(next);
        setSyncError(undefined);
        if (next.proposal) {
          setNotice(undefined);
          setError(previous => previous === "notReady" ? undefined : previous);
        }
      } catch (reason) {
        if (closed || queued || deciding.current) return;
        setView(undefined);
        if (/studio_(forbidden|conflict)/.test(String(reason))) {
          setSyncError("expired");
          close();
        } else setSyncError("syncing");
      } finally {
        reading = false;
        if (queued) { queued = false; void update(); }
      }
    }
    sync.current = update;
    const off = listen("ccgui-studio-changed", update).catch(() => {
      console.warn("[studio] web authoring notifications unavailable; using periodic sync");
    });
    void off.then(() => update());
    const timer = window.setInterval(update, 25_000);
    function close() {
      if (closed) return;
      closed = true;
      sync.current = undefined;
      window.clearInterval(timer);
      void off.then(dispose => dispose?.());
    }
    return close;
  }, [runId, send]);

  const grantId = view?.grantId;
  useEffect(() => {
    if (!grantId) return;
    function show(event: Event) {
      if ((event as CustomEvent).detail?.grantId !== grantId) return;
      panel.current?.scrollIntoView?.({ block: "nearest" });
      panel.current?.scrollTo?.(0, 0);
      sync.current?.();
    }
    window.addEventListener("ccgui-web-review", show);
    return () => window.removeEventListener("ccgui-web-review", show);
  }, [grantId]);

  const { proposal, sessionId } = view ?? {};
  const page = view?.saved ?? (author.mode === "edit" && author.html === undefined && binding.id ? binding : undefined);

  async function decide(accept: boolean) {
    if (!proposal || deciding.current) return;
    deciding.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await send<Decision>("authorDecide", { draftId: proposal.draftId, accept });
      if (!sync.current) return;
      const saved = result.status === "applied" && result.pageId && result.pageName && result.revision
        ? { id: result.pageId, name: result.pageName, revision: result.revision } : view?.saved;
      setView(previous => previous && { ...previous, proposal: null, saved });
      setNotice(result.status === "applied" ? "saved" : "rejected");
    } catch {
      if (sync.current) setError("decideFailed");
    } finally {
      deciding.current = false;
      if (sync.current) {
        setBusy(false);
        sync.current();
      }
    }
  }

  function collaborate() {
    if (!sessionId || !page || proposal || deciding.current || usePluginHubStore.getState().webChat !== binding) return;
    const chat = useChatStore.getState();
    const meta = chat.sessions.find(s => s.sessionId === sessionId && localPi(s, workspacePath));
    const target: WebChatBinding = {
      workspacePath, workspaceId, sessionId, sessionTitle: meta ? sessionTitle(meta, sessionId) : sessionId,
      id: page.id, revision: page.revision, name: page.name,
    };
    if (!meta || !currentWebChat(target, chat)) {
      setError("notReady");
      return;
    }
    // Hub replacement revokes authoring. Ordinary collaboration starts on
    // the permission screen, never with a running frame or inherited rights.
    usePluginHubStore.setState({ webChat: target });
  }

  return (
    <section ref={panel} data-web-grant={grantId} className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-3 text-body-2-regular text-text-primary">
      <header className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-body-2-medium">{proposal?.name || page?.name || t("title")}</h2>
        <Button size="xs" variant="secondary" onClick={onStop}>{t("close")}</Button>
      </header>
      {syncError && <p role="alert" className="text-text-error-primary">{t(syncError)}</p>}
      {error && !syncError && <p role="alert" className="text-text-error-primary">{t(error)}</p>}
      {!syncError && !proposal && (
        <p role="status" className="text-text-secondary">
          {t(!runId ? "compose" : !sessionId ? "waiting" : notice ?? "empty")}
        </p>
      )}
      {proposal ? (
        <Review key={JSON.stringify([grantId, proposal.draftId])} proposal={proposal}
          target={proposal.kind === "edit" ? page : undefined} workspaceId={workspaceId}
          workspacePath={workspacePath} busy={busy} decide={decide} send={send} />
      ) : page && sessionId ? (
        <Button size="small" className="self-start" onClick={collaborate}>{chat("start")}</Button>
      ) : null}
    </section>
  );
}

function Review({ proposal, target, workspaceId, workspacePath, busy, decide, send }: {
  proposal: Proposal;
  target?: Page;
  workspaceId: string;
  workspacePath: string;
  busy: boolean;
  decide: (accept: boolean) => void;
  send: Request;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "webAuthor" });
  const { t: web } = useTranslation(undefined, { keyPrefix: "studioWeb" });
  const { diff } = proposal;
  const [source, setSource] = useState<{ html: string; invalid: "empty" | "tooLarge" | null }>();
  const { html, invalid } = source ?? {};
  const [readFailed, setReadFailed] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [runFailed, setRunFailed] = useState(false);
  const ticket = useRef(0);

  // draftId identifies immutable text. A new draft unmounts this entire review,
  // even while the previous source read or one-shot preview token is pending.
  useEffect(() => {
    if (html !== undefined) return;
    let closed = false;
    void send<{ html: string }>("authorRead", { draftId: proposal.draftId }).then(result => {
      if (closed) return;
      const text = result.html;
      const invalid = !text.trim() ? "empty" : text.length > MAX_WEB_BYTES ||
        new TextEncoder().encode(text).length > MAX_WEB_BYTES ? "tooLarge" : null;
      setSource({ html: text, invalid });
      setReadFailed(false);
    }, () => { if (!closed) setReadFailed(true); });
    return () => { closed = true; };
  }, [proposal, html, send]);
  useLayoutEffect(() => () => { ticket.current++; }, []);

  function stop() {
    ticket.current++;
    setPreview(null);
  }

  async function run() {
    if (busy || preview !== null || !html || invalid) return;
    const current = ++ticket.current;
    setRunFailed(false);
    setPreview("");
    try {
      const { token } = await studioRequest<{ token: string }>(workspacePath, { action: "webRun", workspaceId, html });
      if (ticket.current === current) setPreview(studioWebUrl(token));
    } catch {
      if (ticket.current !== current) return;
      setPreview(null);
      setRunFailed(true);
    }
  }

  return (
    <>
      <div className="flex flex-col gap-1 rounded-xl border border-separator-border p-2">
        <strong className="wrap-anywhere">{target ? t("replace", { name: target.name }) : t("newPage")}</strong>
        <p className="text-caption-1-regular text-text-secondary">
          {web("before")} → {web("after")} · +{diff.offset} B {diff.truncated && web("excerpt")}
        </p>
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere select-text">− {diff.before}{"\n"}+ {diff.after}</pre>
      </div>
      {readFailed || invalid ? (
        <p role="alert" className="text-text-error-primary">{invalid ? web(invalid) : t("readFailed")}</p>
      ) : html === undefined ? (
        <p role="status">{web("loading")}</p>
      ) : preview === null ? (
        <pre aria-label={web("source")} className="min-h-32 flex-1 overflow-auto rounded-xl bg-text-primary/5 p-3 select-text">{html}</pre>
      ) : preview ? (
        <iframe title={web("preview")} src={preview} sandbox="allow-scripts" referrerPolicy="no-referrer"
          className="min-h-48 w-full flex-1 rounded-xl border border-separator-border bg-background-primary-default" />
      ) : <p role="status">{web("starting")}</p>}
      {runFailed && <p role="alert" className="text-text-error-primary">{web("runFailed")}</p>}
      <p className="text-caption-1-regular text-text-secondary">{web("risk")}</p>
      <div className="flex flex-wrap items-center gap-2">
        {preview !== null ? (
          <Button size="xs" variant="secondary" onClick={stop}>{web("stop")}</Button>
        ) : (
          <Button size="xs" variant="secondary" disabled={busy || !html || !!invalid} title={web("risk")} onClick={run}>{web("run")}</Button>
        )}
        <Button size="xs" disabled={busy || !html || !!invalid} onClick={() => { stop(); decide(true); }}>
          {t(target ? "overwrite" : "save")}
        </Button>
        <Button size="xs" variant="secondary" disabled={busy} onClick={() => { stop(); decide(false); }}>{web("rejectChange")}</Button>
      </div>
    </>
  );
}
