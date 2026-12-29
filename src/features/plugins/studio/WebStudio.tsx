import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import CodeXml from "lucide-react/dist/esm/icons/code-xml";
import Play from "lucide-react/dist/esm/icons/play";
import Plus from "lucide-react/dist/esm/icons/plus";
import Save from "lucide-react/dist/esm/icons/save";
import ShieldAlert from "lucide-react/dist/esm/icons/shield-alert";
import Sparkles from "lucide-react/dist/esm/icons/sparkles";
import Square from "lucide-react/dist/esm/icons/square";
import Trash2 from "lucide-react/dist/esm/icons/trash-2";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { TextArea } from "@/components/base/input/textarea";
import { ConfirmDialog } from "@/components/dialogs";
import { studioWebUrl } from "@/lib/preview-url";
import { useChatStore } from "@/features/chat/store";
import { hasWebAuthorEngine, startWebAuthor } from "../hub/creator-chat";
import { isMainDesktop } from "./web-chat";
import { studioRequest } from "./api";
import { WebSessionPicker } from "./WebSessionPicker";
import { MAX_WEB_BYTES, MAX_WEB_MIB } from "./delivery";

interface WebStudioProps {
  workspacePath: string;
  workspaceId: string;
  active: boolean;
  incoming?: string;
  onCreate: (html?: string) => void;
}

type Entry = { id: string; name: string; revision: string };
type Page = Entry & { html: string };
type Draft = { saved: Page | null; name: string; html: string };
type Prompt = { kind: "open"; id: string } | { kind: "replace"; html: string } | { kind: "delete" };
const empty: Draft = { saved: null, name: "", html: "" };
// A 10 MiB document (plus its saved base) may exceed Web Storage. Keep
// large drafts in this renderer only; don't evict another workspace's edits.
const largeDrafts = new Map<string, Draft>();
const maxLargeDrafts = 2;

function restore(key: string): Draft {
  const inMemory = largeDrafts.get(key);
  if (inMemory) return inMemory;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof value?.html === "string" && typeof value.name === "string" &&
      (value.saved === null || ["id", "revision", "name", "html"].every(k => typeof value.saved?.[k] === "string"))) {
      return value;
    }
  } catch {
    // Storage can be disabled. The editor reports this when the user edits.
  }
  return empty;
}

export function WebStudio(props: WebStudioProps) {
  const scope = JSON.stringify([props.workspaceId, props.workspacePath]);
  return <WorkspaceWebStudio key={scope} draftKey={`ccgui.studio.web.v1:${scope}`} {...props} />;
}

function WorkspaceWebStudio({ workspacePath, workspaceId, active, incoming, onCreate, draftKey }: WebStudioProps & { draftKey: string }) {
  const { t } = useTranslation(undefined, { keyPrefix: "studioWeb" });
  const { t: chat } = useTranslation(undefined, { keyPrefix: "webChat" });
  const warning = useId();
  const authorHint = useId();
  const direct = useChatStore(hasWebAuthorEngine) && isMainDesktop();
  const [draft, setDraft] = useState(() => restore(draftKey));
  const { saved, name, html } = draft;
  const dirty = html !== (saved?.html ?? "") || name !== (saved?.name ?? "");
  const [storageFailed, setStorageFailed] = useState(false);
  const [pages, setPages] = useState<Entry[]>([]);
  const [listing, setListing] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [writing, setWriting] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [delivery, setDelivery] = useState<string>();
  const [preview, setPreview] = useState<string | null>(null); // "" = preparing, still cancellable
  const [showSource, setShowSource] = useState(false);
  const navigation = useRef(0);
  const runId = useRef(0);
  const writeLock = useRef(false);
  const bytes = useMemo(() => new TextEncoder().encode(html).byteLength, [html]);
  const invalidSource = bytes > MAX_WEB_BYTES ? "tooLarge" : !html.trim() ? "empty" : "";
  const invalidName = !name.trim() || Array.from(name.trim()).length > 60;
  const blocked = !!writing || reading || !active || !!prompt;
  const saveHint = invalidSource || (invalidName ? "invalidName" : "");
  const request = useCallback(<T,>(action: string, args: Record<string, unknown> = {}) =>
    studioRequest<T>(workspacePath, { action, workspaceId, ...args }), [workspacePath, workspaceId]);

  // Retain only unsaved work for the current window. Never cache a run URL.
  useLayoutEffect(() => {
    largeDrafts.delete(draftKey);
    try {
      // Don't stringify multi-megabyte documents on every keystroke.
      if (dirty && html.length + (saved?.html.length ?? 0) > 1024 * 1024) {
        sessionStorage.removeItem(draftKey);
        if (bytes <= MAX_WEB_BYTES && name.length <= 120 && largeDrafts.size < maxLargeDrafts) {
          largeDrafts.set(draftKey, draft);
        }
        setStorageFailed(!largeDrafts.has(draftKey));
      } else {
        if (dirty) sessionStorage.setItem(draftKey, JSON.stringify(draft));
        else sessionStorage.removeItem(draftKey);
        setStorageFailed(false);
      }
    } catch {
      setStorageFailed(dirty);
    }
  }, [draft, draftKey, dirty, bytes, html, saved, name]);

  const stop = useCallback(() => {
    runId.current++;
    setPreview(null);
  }, []);

  const cancelNavigation = useCallback(() => {
    navigation.current++;
    setReading(false);
    setError("");
    stop();
  }, [stop]);

  useLayoutEffect(() => {
    if (!active) {
      stop();
      setReading(false);
      setPrompt(current => current?.kind === "replace" ? current : null);
    }
    return () => {
      navigation.current++;
      runId.current++;
    };
  }, [active, stop]);

  // List results never select a page or supply a newer revision to existing edits.
  useEffect(() => {
    if (!active || writing) return;
    let valid = true;
    setListing(true);
    request<Entry[]>("webList").then(entries => {
      if (!valid) return;
      setPages(entries);
      setListFailed(false);
    }, () => {
      if (valid) setListFailed(true);
    }).finally(() => {
      if (valid) setListing(false);
    });
    return () => { valid = false; };
  }, [active, request, writing]);

  // The host clears incoming after one render. Hold the delivery through a
  // pending write and never let it silently overwrite an open document.
  useLayoutEffect(() => {
    if (incoming === undefined) return;
    cancelNavigation();
    setPrompt(null);
    setDelivery(incoming);
  }, [incoming, cancelNavigation]);

  useLayoutEffect(() => {
    if (delivery === undefined || writing || !active) return;
    setDelivery(undefined);
    if (delivery === html) return;
    if (dirty || saved) setPrompt({ kind: "replace", html: delivery });
    else setDraft({ ...empty, html: delivery });
  }, [delivery, writing, active, dirty, saved, html]);

  function edit(change: Partial<Pick<Draft, "name" | "html">>) {
    if (writeLock.current || prompt) return;
    cancelNavigation();
    setDraft({ ...draft, ...change });
  }

  async function open(id: string) {
    cancelNavigation();
    if (!id) {
      setDraft(empty);
      return;
    }
    const ticket = navigation.current;
    setReading(true);
    try {
      const page = await request<Page>("webRead", { id });
      if (ticket !== navigation.current) return;
      if (page.id !== id) throw new Error("Unexpected page");
      // A fresh read supersedes a stale list entry, but a list must never
      // silently advance the editor's saved base.
      setPages(items => items.map(item => item.id === id ? { id, name: page.name, revision: page.revision } : item));
      setDraft({ saved: page, name: page.name, html: page.html });
    } catch {
      if (ticket === navigation.current) setError("readFailed");
    } finally {
      if (ticket === navigation.current) setReading(false);
    }
  }

  function select(id: string) {
    if (!active || writeLock.current || prompt) return;
    if (dirty) {
      cancelNavigation();
      setPrompt({ kind: "open", id });
    } else void open(id);
  }

  async function write(action: "save" | "delete", copy = false) {
    if (writeLock.current || !active || reading || (action === "save" ? !!saveHint : !saved)) return;
    writeLock.current = true;
    cancelNavigation();
    setWriting(action);
    const id = copy ? null : saved?.id ?? null;
    const revision = copy ? null : saved?.revision ?? null;
    try {
      if (action === "delete") {
        await request<null>("webDelete", { id, revision });
        setPages(items => items.filter(item => item.id !== id));
        setDraft(empty);
      } else {
        const page = await request<Page>("webSave", { id, revision, name: name.trim(), html });
        setPages(items => [page, ...items.filter(item => item.id !== page.id)]);
        setDraft({ saved: page, name: page.name, html: page.html });
      }
    } catch (reason) {
      const code = reason instanceof Error ? reason.message : String(reason);
      if (code === "studio_conflict" || code === "studio_not_found") setError("conflict");
      else if (code === "studio_limit") setError("pageLimit");
      else setError(action === "save" ? "saveFailed" : "deleteFailed");
    } finally {
      writeLock.current = false;
      setWriting(null);
    }
  }

  async function run() {
    if (blocked || invalidSource || preview !== null) return;
    const ticket = ++runId.current;
    setShowSource(false);
    setPreview("");
    setError("");
    try {
      const { token } = await request<{ token: string }>("webRun", { html });
      if (ticket === runId.current) setPreview(studioWebUrl(token));
    } catch {
      if (ticket !== runId.current) return;
      setPreview(null);
      setError("runFailed");
    }
  }

  function confirm() {
    setPrompt(null);
    if (prompt?.kind === "open") void open(prompt.id);
    if (prompt?.kind === "delete") void write("delete");
    if (prompt?.kind === "replace") setDraft({ ...draft, html: prompt.html });
  }

  function askAI(mode: "create" | "edit") {
    if (blocked || (mode === "edit" && invalidSource)) return;
    if (!direct) {
      stop();
      if (mode === "create") onCreate();
      else onCreate(html);
      return;
    }
    // A dirty buffer is a separate source, never an overwrite target.
    const base = mode === "edit" && !dirty ? saved : null;
    const page = {
      workspaceId, workspacePath, id: base?.id ?? "", revision: base?.revision ?? "",
      name: mode === "edit" ? name.trim() : "",
    };
    if (startWebAuthor(page, mode, mode === "edit" && !base ? html : undefined)) stop();
  }

  const running = active && preview !== null;
  const outdated = saved && !dirty && !listing && !listFailed &&
    !pages.some(item => item.id === saved.id && item.revision === saved.revision);
  return (
    <div className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-3 text-body-2-regular text-text-primary">
      <section className="chat-glass-surface relative flex min-h-[22rem] flex-1 flex-col gap-3 rounded-2xl border border-text-primary/10 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t("pages")}
            value={outdated ? "" : saved?.id ?? ""}
            disabled={!!writing || !active}
            className="h-8 min-w-0 max-w-full truncate rounded-lg border border-text-primary/10 bg-background-primary-default px-2 outline-none hover:border-border-button-hover focus-visible:ring-2 focus-visible:ring-border-focus-ring"
            onChange={event => select(event.target.value)}
          >
            <option value="" disabled>{t("pages")} · {pages.length}</option>
            {saved && !pages.some(item => item.id === saved.id) && <option value={saved.id}>{saved.name}</option>}
            {pages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <Button variant="secondary" size="small" leadingIcon={Plus} disabled={!!writing} onClick={() => select("")}>
            {t("new")}
          </Button>
          <Input
            aria-label={t("name")}
            placeholder={t("name")}
            size="small"
            className="min-w-32 flex-1"
            isReadOnly={!!writing}
            value={name}
            onChange={value => edit({ name: value })}
          />
          <Button
            size="small" leadingIcon={Save} disabled={blocked || !dirty}
            title={saveHint ? t(saveHint) : undefined} aria-disabled={!!saveHint}
            onClick={() => void write("save")}
          >
            {t(writing === "save" ? "saving" : "save")}
          </Button>
          {saved && (
            <Button
              size="small" variant="ghost" iconOnly leadingIcon={Trash2} disabled={blocked}
              aria-label={t("delete")} title={t("delete")}
              onClick={() => { cancelNavigation(); setPrompt({ kind: "delete" }); }}
            />
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <Button size="xs" variant="secondary" leadingIcon={CodeXml}
              aria-pressed={showSource} onClick={() => setShowSource(value => !value)}>
              {t(showSource ? "hideSource" : "showSource")}
            </Button>
          ) : (
            <>
              <CodeXml aria-hidden="true" className="size-4 text-text-secondary" />
              <h2 className="text-body-2-medium">{t("source")}</h2>
            </>
          )}
          <span className="text-caption-1-regular text-text-secondary tabular-nums">
            {bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(2)} MiB`} / {MAX_WEB_MIB} MiB
          </span>
          <span role="status" className="mr-auto text-caption-1-regular text-text-secondary">
            {listing || reading ? t("loading") : dirty ? t("unsaved") : saved ? t("saved") : ""}
          </span>
          <Button size="xs" variant="ghost" leadingIcon={Sparkles} disabled={blocked} onClick={() => askAI("create")}>
            {t("create")}
          </Button>
          <Button
            size="xs" variant="secondary" leadingIcon={Sparkles} disabled={blocked || (direct && !!outdated)}
            aria-disabled={!!invalidSource} title={invalidSource ? t(invalidSource) : undefined}
            aria-describedby={direct ? authorHint : undefined}
            onClick={() => askAI("edit")}
          >
            {t("modify")}
          </Button>
        </div>

        {direct && (
          <p id={authorHint} className="text-caption-1-regular text-text-secondary">
            {t("authorHint")}{dirty && !invalidSource && <> {t("authorCopy")}</>}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {outdated ? (
            <span role="status" className="text-caption-1-regular text-text-secondary">{chat("outdated")}</span>
          ) : saved && active && !dirty ? (
            <WebSessionPicker
              key={saved.id}
              page={{ workspaceId, workspacePath, id: saved.id, name: saved.name, revision: saved.revision }}
              disabled={blocked || listing || !!saveHint} onStart={stop}
            />
          ) : (
            <Button size="xs" variant="secondary" disabled title={chat("save")}>{chat("start")}</Button>
          )}
        </div>

        <div className={running && showSource
          ? "grid min-h-0 flex-1 grid-rows-[minmax(5rem,1fr)_minmax(10rem,3fr)] gap-3 @min-[700px]:grid-cols-[minmax(14rem,1fr)_2fr] @min-[700px]:grid-rows-1"
          : "flex min-h-0 flex-1"}>
          <TextArea
            mono spellCheck={false} aria-label={t("source")} placeholder={t("hint")}
            value={html} isReadOnly={!!writing} onChange={value => edit({ html: value })}
            className={running && !showSource ? "hidden" : "h-full min-h-0 min-w-0 flex-1"}
            fieldClassName="h-full min-h-0 bg-text-primary/5 p-3"
            inputClassName="h-full resize-none leading-5 [tab-size:2]"
          />
          {running && (preview ? (
            <iframe
              title={t("preview")} src={preview} sandbox="allow-scripts" referrerPolicy="no-referrer"
              className="h-full min-w-0 w-full rounded-xl border border-separator-border bg-background-primary-default"
            />
          ) : (
            <div role="status" className="grid place-items-center rounded-xl border border-dashed border-text-primary/15 text-text-secondary">
              {t("starting")}
            </div>
          ))}
        </div>

        {listFailed && <p role="alert" className="text-text-error-primary">{t("listFailed")}</p>}
        {storageFailed && <p role="alert" className="text-text-error-primary">{t("draftFailed")}</p>}
        {error && (
          <div role="alert" className="flex items-center gap-2 text-text-error-primary">
            {t(error)}
            {saved && (error === "conflict" || error === "saveFailed") && (
              <Button variant="secondary" size="xs" disabled={blocked || !!saveHint} onClick={() => void write("save", true)}>
                {t("saveCopy")}
              </Button>
            )}
          </div>
        )}
        {(bytes > MAX_WEB_BYTES || (name && invalidName)) && (
          <p role="alert" className="text-text-error-primary">{t(bytes > MAX_WEB_BYTES ? "tooLarge" : "invalidName")}</p>
        )}
        <div className="flex items-center gap-2">
          <ShieldAlert aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          <p id={warning} className="mr-auto text-caption-1-regular text-text-secondary">{t("risk")}</p>
          {running ? (
            <Button size="small" variant="secondary" leadingIcon={Square} className="shrink-0" onClick={stop}>{t("stop")}</Button>
          ) : (
            <Button
              size="small" leadingIcon={Play} className="shrink-0" disabled={blocked}
              aria-disabled={!!invalidSource} aria-describedby={warning} title={invalidSource ? t(invalidSource) : t("risk")}
              onClick={() => void run()}
            >
              {t("run")}
            </Button>
          )}
        </div>
      </section>

      {active && prompt && (
        <ConfirmDialog
          danger initialFocus="none"
          message={prompt.kind === "delete" ? t("confirmDelete", { name: saved?.name })
            : t(prompt.kind === "open" ? "confirmDiscard" : "confirmReplace")}
          confirmLabel={t(prompt.kind === "open" ? "discard" : prompt.kind)}
          onCancel={() => setPrompt(null)} onConfirm={confirm}
        >
          {prompt.kind === "replace" && (
            <pre className="mt-3 max-h-[40vh] overflow-auto rounded-lg bg-text-primary/5 p-2 font-mono text-caption-1-regular whitespace-pre-wrap text-text-secondary wrap-anywhere">
              {prompt.html}
            </pre>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
