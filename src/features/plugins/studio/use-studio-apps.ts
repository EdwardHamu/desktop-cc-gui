import { useCallback, useEffect, useRef, useState } from "react";
import { studioRequest, type StudioApp, type StudioSpec } from "./api";
import { studioTranslations } from "./translations";

export function errorKey(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  return code.startsWith("studio_") && Object.hasOwn(studioTranslations.en, code)
    ? `pluginsStudio.${code}`
    : "pluginsStudio.error";
}

export type StudioWrite =
  | { action: "apply"; spec: StudioSpec; revision: string | null }
  | { action: "rollback" | "enable" | "disable" | "uninstall"; id: string; revision: string }
  | { action: "remove"; id: string; revision: string; rowId: string }
  | { action: "add"; id: string; revision: string; values: Record<string, string> };

// Owned by a workspace-keyed component. Writes serialize, and invalidate older
// reads even for row changes (which do not advance the revision).
export function useStudioApps(workspacePath: string) {
  const [apps, setApps] = useState<StudioApp[] | null>(null);
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);
  const reading = useRef(0);
  const writing = useRef(false);
  const pendingRefresh = useRef(false);

  const refresh = useCallback(async () => {
    // A write may overtake a list started by an external notification.
    // Replay that notification after saving instead of dropping its changes
    // to other apps when we invalidate the in-flight response.
    pendingRefresh.current = true;
    if (writing.current) return false;
    const token = ++reading.current;
    try {
      const result = await studioRequest<StudioApp[]>(workspacePath, { action: "list" });
      if (token !== reading.current) return false;
      setApps(result);
      setReadError("");
      return true;
    } catch (error) {
      if (token === reading.current) setReadError(errorKey(error));
      return false;
    } finally {
      if (token === reading.current) pendingRefresh.current = false;
    }
  }, [workspacePath]);

  useEffect(() => {
    mounted.current = true;
    window.addEventListener("ccgui-studio-changed", refresh);
    void refresh();
    return () => {
      mounted.current = false;
      reading.current++;
      window.removeEventListener("ccgui-studio-changed", refresh);
    };
  }, [refresh]);

  async function save(request: StudioWrite) {
    if (writing.current || !mounted.current || !apps || readError) return;
    writing.current = true;
    reading.current++;
    setSaving(true);
    setWriteError("");
    try {
      if (request.action === "uninstall") {
        await studioRequest<null>(workspacePath, request);
        if (mounted.current) setApps(current => current?.filter(app => app.spec.id !== request.id) ?? null);
        return;
      }
      const result = await studioRequest<StudioApp>(workspacePath, request);
      if (!mounted.current) return;
      setApps((current) => {
        const next = [...(current ?? [])];
        const index = next.findIndex((app) => app.spec.id === result.spec.id);
        if (index < 0) next.push(result);
        else next[index] = result;
        return next;
      });
      return result;
    } catch (error) {
      if (!mounted.current) return;
      setWriteError(errorKey(error));
      pendingRefresh.current = true;
    } finally {
      writing.current = false;
      if (mounted.current) {
        setSaving(false);
        if (pendingRefresh.current) void refresh();
      }
    }
  }

  return { apps, readError, writeError, saving, refresh, save };
}
