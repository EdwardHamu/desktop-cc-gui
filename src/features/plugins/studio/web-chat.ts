import type { ActiveSession } from "@/features/chat/store";
import type { EngineInfo, SessionMeta, Workspace } from "@/lib/ipc";
import type { WebChatBinding } from "../hub/store";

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
  return active?.engine === "pi" && active.workspacePath === target.workspacePath && active.sessionId === target.sessionId;
}
