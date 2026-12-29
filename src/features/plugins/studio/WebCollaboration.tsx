import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { studioWebUrl } from "@/lib/preview-url";
import { listen } from "@/lib/transport";
import { studioRequest } from "./api";
import { connectWebFrame, type WebSnapshot } from "./web-bridge";

interface Props {
  workspacePath: string;
  workspaceId: string;
  id: string;
  revision: string;
  name: string;
  sessionId: string;
  sessionTitle: string;
  onStop: () => void;
  onDraft: (text: string) => boolean;
}

const initial = { read: false, write: false, source: false, suggest: false, diagnostics: false, selectedOnly: false };
const allRights: typeof initial = { read: true, write: true, source: true, suggest: true, diagnostics: true, selectedOnly: true };
const options = Object.keys(initial) as (keyof typeof initial)[];
type Lease = { grantId: string; token: string; nonce: string };
type Change = { actor: string; operationId: string; stateRev: number; keys: string[] };
type Proposal = { proposalId: string; operationId: string } & (
  | { kind: "patch"; request: { ops: unknown[] } }
  | { kind: "create" | "edit" | "rollback"; name: string;
      diff: { before: string; after: string; truncated: boolean; offset: number } }
);
type View = { proposal: Proposal | null; log: Change[]; snapshot?: WebSnapshot; errors: string[] };
type Applied = { sourceChanged?: boolean; revision?: string; pageName?: string; pageId?: string };
type Fields = Record<string, unknown>;
const excerpt = "max-h-48 overflow-auto rounded-lg bg-text-primary/5 p-2 whitespace-pre-wrap wrap-anywhere select-text";

export function WebCollaboration(props: Props) {
  return <Panel key={JSON.stringify([props.workspaceId, props.workspacePath, props.id, props.revision, props.sessionId])} {...props} />;
}

function Panel({ workspaceId, workspacePath, sessionId, sessionTitle, id, name, revision, onStop, onDraft }: Props) {
  const { t } = useTranslation(undefined, { keyPrefix: "studioWeb" });
  const [page, setPage] = useState({ id, name, revision });
  const [rights, setRights] = useState(initial);
  const allSelected = options.every(key => rights[key]);
  const [lease, setLease] = useState<Lease>();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = useRef<Lease>();
  const alive = useRef(false);
  const send = useCallback(<T,>(op: string, grantId?: string, args: Fields = {}) =>
    studioRequest<T>(workspacePath, { action: "webCollab", workspaceId, sessionId, op, grantId, args }),
  [workspacePath, workspaceId, sessionId]);

  const revoke = useCallback((target: Lease | undefined) => {
    if (!target) return;
    if (target === current.current) current.current = undefined;
    void send("stop", target.grantId).catch(() => {
      // The server lease also expires if the renderer or transport disappears.
      console.warn("[studio] failed to revoke web collaboration");
    });
  }, [send]);

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      revoke(current.current);
    };
  }, [revoke]);

  async function start() {
    if (busy || current.current) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const next = await studioRequest<Lease>(workspacePath, {
        action: "webCollab", op: "start", workspaceId, sessionId, id, revision: page.revision, rights,
      });
      if (!alive.current) return revoke(next);
      current.current = next;
      setLease(next);
    } catch {
      if (alive.current) setError(t("collabFailed"));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <section data-web-grant={lease?.grantId} className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-auto p-3 text-body-2-regular text-text-primary">
      <header className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-body-2-medium" title={page.name}>{page.name}</h2>
          <p className="truncate text-caption-1-regular text-text-secondary" title={sessionId}>Pi · {sessionTitle || sessionId} · {page.revision.slice(0, 8)}</p>
        </div>
        <Button variant="secondary" size="xs" onClick={() => { revoke(current.current); onStop(); }}>{t("stopCollab")}</Button>
      </header>
      {error && <p role="alert" className="text-text-error-primary">{error}</p>}
      {saved && <p role="status">{t("published")}</p>}
      {!lease ? (
        <fieldset disabled={busy} className="flex flex-col gap-3 rounded-xl border border-separator-border p-3">
          <legend className="px-1 text-body-2-medium">
            <span className="flex flex-wrap items-center gap-2">
              {t("permissions")}
              <Button size="xs" variant="secondary" disabled={busy}
                onClick={() => setRights(allSelected ? initial : allRights)}>
                {t(allSelected ? "deselectAll" : "selectAll")}
              </Button>
            </span>
          </legend>
          <p className="text-text-secondary">{t("permissionHint")}</p>
          {options.map(key => (
            <label key={key} className="flex items-center gap-2">
              <input type="checkbox" checked={rights[key]} onChange={() => setRights(prev => ({ ...prev, [key]: !prev[key] }))} />
              {t(key === "source" ? "readSource" : key)}
            </label>
          ))}
          <p className="text-caption-1-regular text-text-secondary">{t("writeHint")}</p>
          <Button size="small" disabled={busy} onClick={() => void start()}>{t(busy ? "starting" : "startCollab")}</Button>
        </fieldset>
      ) : (
        <Live key={lease.grantId} lease={lease} rights={rights} send={send} onDraft={onDraft}
          finish={next => {
            if (current.current !== lease) return;
            revoke(lease);
            setLease(undefined);
            setRights(initial);
            if (next?.sourceChanged && next.revision && next.pageName) {
              setPage({ id, name: next.pageName, revision: next.revision });
              setSaved(true);
            } else setError(t("connectionLost"));
          }} />
      )}
    </section>
  );
}

type LiveProps = {
  lease: Lease;
  rights: typeof initial;
  send: <T>(op: string, grantId?: string, args?: Fields) => Promise<T>;
  finish: (next?: Applied) => void;
  onDraft: Props["onDraft"];
};

function Live({ lease, rights, send, finish, onDraft }: LiveProps) {
  const { t } = useTranslation(undefined, { keyPrefix: "studioWeb" });
  const [view, setView] = useState<View>({ proposal: null, log: [], errors: [] });
  const [selection, setSelection] = useState<string[]>([]);
  const [scope, setScope] = useState<string[]>();
  const [draft, setDraft] = useState<{ text: string; keys: string[] }>();
  const [review, setReview] = useState<{ proposalId: string; html: string }>();
  const [activity, setActivity] = useState(false);
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState("");
  const [busy, setBusy] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const done = useRef(finish);
  const sync = useRef<() => void>();
  const selected = useRef<string[]>([]);
  const publishing = useRef(false);
  const { grantId } = lease;
  const { proposal, log } = view;
  useLayoutEffect(() => { done.current = finish; }, [finish]);
  const call = useCallback(<T,>(op: string, args?: Fields) => send<T>(op, grantId, args), [send, grantId]);

  useLayoutEffect(() => {
    let closed = false;
    let reading = false;
    let queued = false;
    let rev = -1;
    let selectionTicket = 0;
    const stop = () => { if (!closed) done.current(); };
    const bridge = connectWebFrame(frame.current!, lease.nonce, async (op, args) => {
      if (closed) throw new Error("studio_forbidden");
      if (op === "requestAgent") {
        const text = args.text as string;
        // Capture now: a React updater may run after another selection message.
        const keys = [...selected.current];
        setDraft(previous => previous ?? { text, keys });
        return null;
      }
      const ticket = op === "selection" ? ++selectionTicket : 0;
      const result = await call(op, args);
      if (closed) throw new Error("studio_forbidden");
      if (ticket && selectionTicket === ticket) {
        selected.current = args.keys as string[];
        setSelection(selected.current);
      }
      if (op === "patch" || op === "errors") sync.current?.();
      return result;
    }, stop);

    // Treat notifications as invalidations, never as data. Coalesce bursts;
    // a periodic lease renewal also closes any gaps after lost events.
    const update = async () => {
      if (closed || publishing.current) return;
      if (reading) { queued = true; return; }
      reading = true;
      try {
        const next = await call<View>("sync", { stateRev: rev });
        if (closed || publishing.current) return;
        if (next.snapshot && next.snapshot.stateRev > rev) {
          rev = next.snapshot.stateRev;
          bridge.update(next.snapshot);
        }
        setView(next);
      } catch {
        if (!publishing.current) stop();
      } finally {
        reading = false;
        if (queued) { queued = false; void update(); }
      }
    };
    sync.current = update;
    const off = listen("ccgui-studio-changed", update).then(dispose => {
      if (closed) dispose();
      else { void update(); return dispose; }
    }, stop);
    const interval = window.setInterval(update, 25_000);
    const leave = () => stop();
    window.addEventListener("pagehide", leave);
    return () => {
      closed = true;
      bridge.close();
      sync.current = undefined;
      window.clearInterval(interval);
      window.removeEventListener("pagehide", leave);
      void off.then(dispose => dispose?.());
    };
  }, [call, lease]);

  useEffect(() => {
    function show(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.grantId !== grantId) return;
      setTarget(detail.operationId);
      setActivity(true);
      sync.current?.();
    }
    window.addEventListener("ccgui-web-review", show);
    return () => window.removeEventListener("ccgui-web-review", show);
  }, [grantId]);
  useEffect(() => {
    if (target && activity) {
      const match = Array.from(panel.current?.querySelectorAll<HTMLElement>("[data-operation]") ?? [])
        .find(el => el.dataset.operation === target);
      match?.scrollIntoView?.({ block: "nearest" });
    }
  }, [target, activity, view]);

  async function perform(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(t(String(reason).includes("studio_conflict") ? "stale" : "collabFailed"));
    } finally {
      publishing.current = false;
      setBusy(false);
      sync.current?.();
    }
  }

  function decide(accept: boolean) {
    if (!proposal) return;
    void perform(async () => {
      publishing.current = true;
      const result = await call<Applied>("decide", { proposalId: proposal.proposalId, accept });
      if (!sync.current) return;
      setReview(undefined);
      if (result.sourceChanged) done.current(result);
      else if (result.pageName) setCreated(result.pageName);
    });
  }

  const allowed = options.filter(k => rights[k]).map(k => t(k === "source" ? "readSource" : k));
  const visible = proposal && review?.proposalId === proposal.proposalId ? review : null;
  return (
    <>
      <p className="text-caption-1-regular text-text-secondary">{allowed.join(" · ") || t("noAccess")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="secondary" onClick={() => setActivity(!activity)} aria-pressed={activity}>
          {t("changes")} · {log[0]?.stateRev ?? 0}
        </Button>
        <span className="text-caption-1-regular text-text-secondary">{t("selection")} · {selection.length}</span>
        <Button size="xs" variant="secondary" disabled={!selection.length || !!draft}
          onClick={() => setDraft({ keys: selection, text: "" })}>{t("handoff")}</Button>
        {rights.selectedOnly && !scope && <Button size="xs" disabled={!selection.length || busy}
          onClick={() => void perform(async () => { await call("scope", { keys: selection }); setScope(selection); })}>
          {t("lock")}
        </Button>}
      </div>
      {rights.selectedOnly && <p className="max-h-16 overflow-auto text-caption-1-regular wrap-anywhere">
        {t(scope ? "locked" : "selection")}: {JSON.stringify(scope ?? selection)}
      </p>}
      {draft && (
        <div className="flex flex-col gap-2 rounded-xl border border-separator-border p-2">
          <p>{t("reviewDraft")}</p>
          <pre className={excerpt}>{JSON.stringify(draft)}</pre>
          <div className="flex flex-wrap gap-2">
            <Button size="xs" onClick={() => {
              if (onDraft(t("reviewDraft") + "\n" + JSON.stringify(draft))) setDraft(undefined);
            }}>{t("compose")}</Button>
            <Button size="xs" variant="secondary" onClick={() => setDraft(undefined)}>{t("cancelDraft")}</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-text-error-primary">{error}</p>}
      {created && <p role="status">{t("createdPage")} · {created}</p>}
      <div ref={panel} className="max-h-[45%] shrink-0 overflow-auto">
        {proposal && (
          <section data-operation={proposal.operationId} className="flex flex-col gap-2 rounded-xl border border-separator-border p-2">
            <strong>{t("approvalWait")}</strong>
            {proposal.kind === "patch" ? <>
              <p>{t("reviewPatch")}</p>
              <pre className={excerpt}>{JSON.stringify(proposal.request.ops, null, 2)}</pre>
            </> : <>
              <p>{t(proposal.kind === "create" ? "reviewCreate" : "reviewSource")} · {proposal.name}</p>
              <p>{t("before")} → {t("after")} · +{proposal.diff.offset} B {proposal.diff.truncated && t("excerpt")}</p>
              <pre className={excerpt}>− {proposal.diff.before}{"\n"}+ {proposal.diff.after}</pre>
              {visible ? <pre className={excerpt}>{visible.html}</pre> :
                <Button size="xs" variant="secondary" disabled={busy} onClick={() => void perform(async () => {
                  const { proposalId } = proposal;
                  const { html } = await call<{ html: string }>("review", { proposalId });
                  setReview({ proposalId, html });
                })}>{t("reviewAll")}</Button>}
            </>}
            <div className="flex flex-wrap gap-2">
              <Button size="xs" disabled={busy || (proposal.kind !== "patch" && proposal.diff.truncated && !visible)} onClick={() => decide(true)}>{t("allowChange")}</Button>
              <Button size="xs" variant="secondary" disabled={busy} onClick={() => decide(false)}>{t("rejectChange")}</Button>
            </div>
          </section>
        )}
        {activity && (
          <section className="flex flex-col gap-1">
            {!log.length && <p>{t("noChanges")}</p>}
            {log.map(change => (
              <div key={change.operationId} data-operation={change.operationId}
                className={`flex items-center gap-2 rounded-lg p-2 ${target === change.operationId ? "bg-text-primary/10" : ""}`}>
                <span className="min-w-0 flex-1 select-text wrap-anywhere">
                  #{change.stateRev} · {change.actor.startsWith("pi:") ? "Pi" : t(change.actor === "page" ? "pageActor" : "desktopActor")} · {change.keys.join(", ")}
                </span>
                <Button size="xs" variant="secondary" disabled={busy} onClick={() => void perform(async () => {
                  await call("undo", { targetId: change.operationId, operationId: crypto.randomUUID() });
                })}>{t("undo")}</Button>
              </div>
            ))}
            {!!view.errors.length && <details><summary>{t("runtimeErrors")} · {view.errors.length}</summary>
              <pre className={excerpt}>{view.errors.join("\n")}</pre>
            </details>}
          </section>
        )}
      </div>
      <iframe ref={frame} sandbox="allow-scripts" referrerPolicy="no-referrer" title={t("preview")}
        src={studioWebUrl(lease.token)} className="min-h-48 w-full flex-1 rounded-xl border border-separator-border bg-background-primary-default" />
    </>
  );
}
