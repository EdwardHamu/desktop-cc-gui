import { useSyncExternalStore } from "react";
import { useChatStore } from "../store";
import { piRuntime } from "../store/pi-runtime";
import { ambiguousEventSource, sessionsByKey } from "../store/session-utils";
import type { ChatStore } from "../store/types";

// The host's parked-run snapshot is keyed only by native ID. Check the
// current catalog even after restoration: it may arrive after the snapshot.
export function canShowPiRuntime(state: ChatStore, key: string, workspace: string) {
  if (state.archivedSessionKeys?.[key] || ambiguousEventSource(state, key)) return false;
  const row = sessionsByKey(state.sessions ?? []).get(key);
  const source = state.bySession[key]?.historySource;
  return (!row || row.workspacePath === workspace) && (!source || source.workspacePath === workspace);
}

export function usePiRuntime(sessionId: string | null | undefined, workspace: string | undefined) {
  const visible = useChatStore((state) =>
    !!sessionId && !!workspace && canShowPiRuntime(state, "pi/" + sessionId, workspace),
  );
  return useSyncExternalStore(piRuntime.subscribe, () => visible ? piRuntime.get(sessionId) : undefined);
}
