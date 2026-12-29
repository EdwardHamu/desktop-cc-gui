import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ActiveSession } from "@/features/chat/store";
import type { ChatStore } from "@/features/chat/store/types";
import { isWeb } from "@/lib/transport";
import type { EngineInfo, SessionMeta, Workspace } from "@/lib/ipc";
import { usePluginHubStore, type WebChatBinding } from "../hub/store";
import { studioRequest } from "./api";

export function isMainDesktop() {
  if (isWeb) return false;
  try {
    return getCurrentWindow().label === "main";
  } catch {
    return false;
  }
}

export function localPi(session: SessionMeta, path: string) {
  return session.engine === "pi" && !session.remote && !!session.sessionId.trim() && session.workspacePath === path;
}

export function piAvailable(engines: EngineInfo[]) {
  return engines.some(engine => engine.id === "pi" && engine.enabled && engine.available);
}

export function matchesWorkspace(
  target: Pick<WebChatBinding, "workspaceId" | "workspacePath">,
  workspaces: Workspace[],
) {
  return workspaces.some(w => w.id === target.workspaceId && w.path === target.workspacePath &&
    !(w.meta && "wsl" in w.meta) && !/^[\\/]{2}/.test(w.path));
}

export function matchesChat(target: WebChatBinding, active: ActiveSession | null) {
  const sessionId = target.author && target.sessionId === "" ? null : target.sessionId;
  return active?.engine === "pi" && active.workspacePath === target.workspacePath && active.sessionId === sessionId;
}

export function currentWebChat(target: WebChatBinding, chat: ChatStore) {
  if (!matchesChat(target, chat.active) || !matchesWorkspace(target, chat.workspaces) || !piAvailable(chat.engines)) {
    return false;
  }
  // An authoring session isn't indexed until after its first native event.
  if (target.author && !target.sessionId) return true;
  const session = chat.sessions.find(s => s.engine === "pi" && s.sessionId === target.sessionId);
  return session ? localPi(session, target.workspacePath) : !!target.author;
}

export function pendingWebAuthor(tab: ActiveSession) {
  const { webChat } = usePluginHubStore.getState();
  return webChat?.author && webChat.sessionId === "" && matchesChat(webChat, tab) ? webChat : null;
}

export async function bindWebAuthor(
  binding: WebChatBinding, runId: string, get: () => ChatStore, ownsSend: () => boolean,
) {
  const current = () => ownsSend() && usePluginHubStore.getState().webChat === binding &&
    currentWebChat(binding, get()) && isMainDesktop();
  if (!binding.author || !current()) return false;
  const { panelId, mode, html } = binding.author;
  const { workspacePath, workspaceId, id, revision, name } = binding;
  const result = await studioRequest<null>(workspacePath, {
    action: "webCollab", op: "authorBind", workspaceId, panelId, runId, mode, id, revision, name,
    ...(html !== undefined && { html }),
  });
  if (result !== null || !current()) return false;
  usePluginHubStore.setState({ webChat: { ...binding, author: { ...binding.author, runId } } });
  return true;
}

/** Publish the exact run's native id before chat subscribers see active change. */
export function adoptWebAuthor(chat: ChatStore, runId: string, sessionId: string) {
  const binding = chat.active && pendingWebAuthor(chat.active);
  if (binding?.author?.runId === runId && sessionId && currentWebChat(binding, chat)) {
    usePluginHubStore.setState({ webChat: { ...binding, sessionId } });
  }
}
