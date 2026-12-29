import {
  lazy, Suspense, useCallback, useLayoutEffect, useRef, useState,
  type ComponentType, type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/base/buttons/button";
import { CenteredSpinner } from "@/components/base/empty-state";
import { usePluginHubStore, type WebChatBinding } from "@/features/plugins/hub/store";
import { currentWebChat, matchesChat, matchesWorkspace } from "@/features/plugins/studio/web-chat";
import type { Workspace } from "@/lib/ipc";
import { cx } from "@/utils/cx";
import { captureCenterSelection } from "./center-surfaces";
import { TimelineVisibleContext } from "./components/timeline-visibility";
import { focusedComposerHandle } from "./split/composer-bridge";
import { paneIdForSession, useSplitStore } from "./split/store";
import { sessionKey, useChatStore, type ActiveSession } from "./store";

type PanelProps = WebChatBinding & { onStop: () => void; onDraft: (text: string) => boolean };
const DRAWER_BELOW = 720;
const MIN_SIDE = 320;

const WebAuthorPanel = lazy(() => import("@/features/plugins/studio/WebAuthorPanel")
  .then(module => ({ default: module.WebAuthorPanel })));

function panelIdentity(binding: WebChatBinding | null) {
  return binding?.author?.panelId ?? binding;
}

function panelBinding(identity: ReturnType<typeof panelIdentity>) {
  const { webChat } = usePluginHubStore.getState();
  return panelIdentity(webChat) === identity ? webChat : null;
}

/** Keep the original conversation tree in place. Only the explicitly bound
 * web panel has a destructive lifetime; opening the drawer never reloads it. */
export function WebChatLayout({ visible, active, workspaces, panel: Panel, children }: {
  visible: boolean;
  active: ActiveSession | null;
  workspaces: Workspace[];
  panel: ComponentType<PanelProps>;
  children: ReactNode;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "webChat" });
  const binding = usePluginHubStore(s => s.webChat);
  const stop = usePluginHubStore(s => s.stopWebChat);
  const identity = panelIdentity(binding);
  const live = binding && visible && matchesChat(binding, active) && matchesWorkspace(binding, workspaces);
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [ratio, setRatio] = useState(0.45);
  const [mode, setMode] = useState<"auto" | "page" | "chat">("auto");
  const [occupied, setOccupied] = useState(false);
  const focusFrame = useRef<number>();
  const centerUnchanged = useRef<() => boolean>(() => false);
  const narrow = width < DRAWER_BELOW;
  const showChat = !live || mode === "chat" || (mode === "auto" && (!narrow || !!binding?.author));
  const split = live && !narrow && showChat;
  const drawer = live && narrow && showChat;
  const clamp = (value: number) => Math.min(1 - MIN_SIDE / width, Math.max(MIN_SIDE / width, value));
  const share = split ? clamp(ratio) : 1;

  useLayoutEffect(() => {
    const binding = panelBinding(identity);
    if (!binding) return;
    if (!live || !currentWebChat(binding, useChatStore.getState())) {
      stop(binding);
      return;
    }
    setMode("auto");
    setOccupied(false);
    centerUnchanged.current = captureCenterSelection();
    // A switch away and back within one React batch still ends the binding.
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      const binding = panelBinding(identity);
      if (!binding) return;
      const key = sessionKey("pi", binding.sessionId, binding.workspacePath);
      if ((state.drafts !== previous.drafts || state.composerAttachments !== previous.composerAttachments) &&
          !state.drafts[key] && !state.composerAttachments[key]) setOccupied(false);
      if ((state.active !== previous.active || state.workspaces !== previous.workspaces ||
          state.sessions !== previous.sessions || state.engines !== previous.engines) && !currentWebChat(binding, state)) {
        stop(binding);
      }
    });
    const node = row.current!;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      unsubscribe();
      if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
      observer.disconnect();
      const latest = panelBinding(identity);
      if (latest) stop(latest);
    };
  }, [identity, live, stop]);

  const onStop = useCallback(() => {
    const latest = panelBinding(identity);
    if (latest) stop(latest);
  }, [identity, stop]);

  const onDraft = useCallback((text: string) => {
    if (!binding || binding !== usePluginHubStore.getState().webChat ||
        !centerUnchanged.current() || !currentWebChat(binding, useChatStore.getState()) || !text.trim()) return false;
    const chat = useChatStore.getState();
    const key = sessionKey("pi", binding.sessionId, binding.workspacePath);
    const pane = paneIdForSession(chat.active);
    if (pane) useSplitStore.getState().focusPane(pane);
    setMode(narrow ? "chat" : "auto");
    if (chat.drafts[key] || chat.composerAttachments[key]) {
      setOccupied(true);
      return false;
    }
    setOccupied(false);
    chat.setDraft(key, text);
    focusFrame.current = requestAnimationFrame(() => {
      if (binding === usePluginHubStore.getState().webChat && centerUnchanged.current() && currentWebChat(binding, useChatStore.getState())) {
        focusedComposerHandle()?.focus();
      }
    });
    return true;
  }, [binding, narrow]);

  return (
    <>
      {live && (
        <div className="flex shrink-0 items-center gap-2 border-b border-separator-border px-2 py-1">
          <Button size="xs" variant="secondary"
            onClick={() => setMode(showChat ? "page" : narrow ? "chat" : "auto")}>
            {narrow ? t(showChat ? "hideChat" : "showChat") : t(showChat ? "webOnly" : "split")}
          </Button>
          {occupied && <span role="alert" className="text-caption-1-regular text-text-error-primary">{t("occupied")}</span>}
        </div>
      )}
      <div ref={row} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          className={cx(
            "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background-primary-default",
            !showChat && "invisible absolute inset-0",
            drawer && "absolute inset-y-0 left-0 z-20 w-[min(90%,28rem)] shadow-xl",
            split ? "shrink-0" : !live && "flex-1",
          )}
          style={split ? { width: `${share * 100}%` } : undefined}
        >
          <TimelineVisibleContext.Provider value={visible && showChat}>
            {children}
          </TimelineVisibleContext.Provider>
        </div>
        {split && (
          <div
            role="separator" aria-orientation="vertical" tabIndex={0} aria-label={t("resize")}
            aria-valuenow={Math.round(share * 100)}
            aria-valuemin={Math.round(clamp(0) * 100)} aria-valuemax={Math.round(clamp(1) * 100)}
            className="relative z-10 -mx-1 flex w-2 shrink-0 cursor-col-resize touch-none justify-center outline-none hover:bg-border-focus-ring/30 focus-visible:bg-border-focus-ring/30"
            onPointerDown={event => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const box = row.current!.getBoundingClientRect();
              if (box.width) setRatio(clamp((event.clientX - box.left) / box.width));
            }}
            onKeyDown={event => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              setRatio(clamp(share + (event.key === "ArrowLeft" ? -0.02 : 0.02)));
            }}
          >
            <span className="h-full w-px bg-separator-border" />
          </div>
        )}
        {drawer && (
          <button type="button" aria-label={t("hideChat")} onClick={() => setMode("page")}
            className="absolute inset-0 z-10 bg-black/25" />
        )}
        {live && (
          <div {...(drawer ? { inert: "" } : {})}
            className="chat-glass-surface relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <Suspense fallback={<CenteredSpinner />}>
              {binding.author
                ? <WebAuthorPanel key={binding.author.panelId} binding={binding} onStop={onStop} onDraft={onDraft} />
                : <Panel {...binding} onStop={onStop} onDraft={onDraft} />}
            </Suspense>
          </div>
        )}
      </div>
    </>
  );
}
