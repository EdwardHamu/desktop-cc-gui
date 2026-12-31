import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ipc, type EngineCatalog, type PiCompactionSnapshot } from "@/lib/ipc";
import { isWeb } from "@/lib/transport";
import type { AutoCompactControlSettings } from "@/components/application/agent-limits/agent-limits-card";
import type { ActiveSession } from "../store";
import { usePiRuntime } from "./use-pi-runtime";

const changed = "ccgui:pi-compaction-changed";

interface View {
  key: string;
  data?: PiCompactionSnapshot;
  busy?: boolean;
  error?: "read" | "write";
}

/** Read the policy for the next Pi process. Never convert the meter's
 * fallback window or a previous model's usage into a persisted token count. */
export function usePiCompaction(
  active: ActiveSession | null,
  selected: string | undefined,
  catalog: EngineCatalog | undefined,
  streaming: boolean,
) {
  const { t } = useTranslation();
  const runtime = usePiRuntime(active?.sessionId, active?.workspacePath);
  const context = runtime?.context;
  const workspace = active?.workspacePath;
  const pick = selected?.trim();
  const unresolved = !!pick && !/^[^/]+\/.+/.test(pick);
  // A short alias is not proof of a provider. It must not block the
  // independent switch or silently target the CLI's default model.
  const model = unresolved ? null : pick || context?.model || null;
  const remote = isWeb || catalog?.remote === true;
  const key = JSON.stringify([workspace, active?.sessionId, pick, model, remote]);
  const [state, setState] = useState<View>();
  const view = state?.key === key ? state : undefined;
  const data = view?.data;
  const generation = useRef(0);
  const saving = useRef(new Set<string>());

  const read = useCallback(async () => {
    if (!workspace || remote || saving.current.has(key)) return;
    const id = ++generation.current;
    setState(prev => ({ key, busy: true, data: prev?.key === key ? prev.data : undefined }));
    try {
      const snapshot = await ipc.piCompactionRead(workspace, model);
      if (generation.current === id) setState({ key, data: snapshot });
    } catch {
      if (generation.current === id) setState({ key, error: "read" });
    }
  }, [key, workspace, model, remote]);

  useEffect(() => {
    if (!workspace || remote) return;
    void read();
    const reload = () => { void read(); };
    window.addEventListener(changed, reload);
    return () => {
      generation.current++;
      window.removeEventListener(changed, reload);
    };
  }, [read, workspace, remote]);

  async function save(patch: { enabled: boolean } | { reserveTokens: number }) {
    if (!workspace || remote || !data || view?.busy || saving.current.has(key)) return;
    const id = ++generation.current;
    saving.current.add(key);
    setState({ key, data, busy: true });
    try {
      const snapshot = await ipc.piCompactionWrite(workspace, model, data.revision, patch);
      if (generation.current === id) {
        setState({ key, data: snapshot });
        // Other mounted tabs share the global switch and model overrides.
        window.dispatchEvent(new Event(changed));
      }
    } catch {
      // A conflicting editor may have changed the file. Never pretend the old
      // value or an optimistic change was committed. Reopen to read again.
      if (generation.current === id) setState({ key, error: "write" });
    } finally {
      saving.current.delete(key);
      // A → B → A while the write was in flight skipped A's read. Refresh
      // from disk rather than restoring the response into a newer view.
      if (generation.current !== id) window.dispatchEvent(new Event(changed));
    }
  }

  const selector = unresolved ? null : data?.model;
  const reported = selector && context?.model === selector ? context.window : undefined;
  const listed = catalog?.models.find(m => m.id === selector)?.contextWindow;
  const resident = streaming || !!runtime?.parkedRunId;
  const size = resident ? reported ?? listed : listed ?? reported;
  const windowSize = size && Number.isSafeInteger(size) && size > 0 ? size : null;
  const locked = data?.reserveScope === "project" || data?.reserveScope === "projectModel";
  const threshold = windowSize && data
    ? Math.max(0, Math.round((1 - data.reserveTokens / windowSize) * 10000) / 100)
    : 0;
  const hints: string[] = [];
  if (remote) hints.push(t("chat.piCompactDesktop"));
  else if (data) {
    hints.push(t(data.enabledScope === "project" ? "chat.piCompactSwitchProject" : "chat.piCompactSwitch"));
    if (!selector || !windowSize) hints.push(t("chat.piCompactUnknown"));
    else hints.push(t(locked ? "chat.piCompactProject" : "chat.piCompactModel", {
      model: selector, tokens: data.reserveTokens, window: windowSize,
    }));
    if (resident) {
      hints.push(t("chat.piCompactResident"));
      if (context?.autoCompactionEnabled !== undefined && context.autoCompactionEnabled !== data.enabled) {
        hints.push(t(context.autoCompactionEnabled ? "chat.piCompactStartedOn" : "chat.piCompactStartedOff"));
      }
    }
  } else if (!view?.error) hints.push(t("chat.piCompactLoading"));

  const controls: AutoCompactControlSettings = {
    native: true,
    unavailable: !data || remote,
    enabled: data?.enabled ?? false,
    enabledDisabled: view?.busy || data?.enabledScope === "project",
    threshold,
    thresholdUnknown: !selector || !windowSize,
    thresholdDisabled: view?.busy || locked,
    hint: hints.join(" "),
    error: view?.error ? t(view.error === "write" ? "chat.piCompactWriteFailed" : "chat.piCompactReadFailed") : undefined,
    onOpen: read,
  };
  return {
    controls,
    setEnabled(enabled: boolean) {
      if (!controls.enabledDisabled && enabled !== data?.enabled) void save({ enabled });
    },
    setThreshold(value: number) {
      if (!selector || !windowSize || controls.thresholdDisabled || !Number.isFinite(value) ||
          value < 0 || value > 100 || value === threshold) return;
      const reserveTokens = Math.round(windowSize * (100 - value) / 100);
      if (reserveTokens !== data?.reserveTokens) void save({ reserveTokens });
    },
  };
}
