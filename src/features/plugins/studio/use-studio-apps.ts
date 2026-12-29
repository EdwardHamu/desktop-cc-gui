import { useCallback, useEffect, useRef, useState } from "react";
import { studioRequest, type DevReceipt, type DevState, type StudioApp, type StudioSpec } from "./api";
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
  | { action: "restore"; id: string; revision: string; versionId: string }
  | { action: "remove"; id: string; revision: string; rowId: string }
  | { action: "add"; id: string; revision: string; values: Record<string, string> };

export type DevWrite =
  | { action: "policy"; mode: DevState["mode"]; enabled: boolean; forceVerification: boolean }
  | { action: "discard"; draftId: string }
  | { action: "approve" | "reject"; proposalId: string };

// Owned by a workspace-keyed component. Writes serialize, and invalidate older
// reads even for row changes (which do not advance the revision).
export function useStudioApps(workspacePath: string) {
  const [apps, setApps] = useState<StudioApp[] | null>(null);
  const [development, setDevelopment] = useState<DevState | null>(null);
  const [devError, setDevError] = useState("");
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [writeError, setWriteError] = useState("");
  const [saving, setSaving] = useState(false);
  const [verification, setVerification] = useState<{ id: string; revision: string; verified: boolean }>();
  const mounted = useRef(false);
  const reading = useRef(0);
  const writing = useRef(false);
  const pendingRefresh = useRef(false);

  const refresh = useCallback(async () => {
    // A write may overtake a list started by an external notification.
    // Replay that notification after saving instead of dropping its changes
    // to other apps when we invalidate the in-flight response.
    pendingRefresh.current = true;
    setLoading(true);
    if (writing.current) return false;
    const token = ++reading.current;
    const [list, dev] = await Promise.allSettled([
      studioRequest<StudioApp[]>(workspacePath, { action: "list" }),
      studioRequest<DevState>(workspacePath, { action: "development" }),
    ]);
    if (token !== reading.current) return false;
    pendingRefresh.current = false;
    setLoading(false);
    if (list.status === "fulfilled") {
      setApps(list.value);
      setReadError("");
    } else setReadError(errorKey(list.reason));
    if (dev.status === "fulfilled") {
      setDevelopment(dev.value);
      setDevError("");
    } else setDevError(errorKey(dev.reason));
    return list.status === "fulfilled" && dev.status === "fulfilled";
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

  async function write<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (writing.current || !mounted.current || !apps || readError) return;
    writing.current = true;
    reading.current++;
    setSaving(true);
    setWriteError("");
    setVerification(undefined);
    try {
      return await operation();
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

  function save(request: StudioWrite) {
    return write(async () => {
      if (request.action === "uninstall") {
        await studioRequest<null>(workspacePath, request);
        if (mounted.current) setApps(current => current?.filter(app => app.spec.id !== request.id) ?? null);
        return;
      }
      const result = await studioRequest<StudioApp & { verified?: boolean }>(workspacePath, request);
      if (!mounted.current) return;
      if (result.verified === true && result.revision &&
          (request.action === "apply" || request.action === "rollback" || request.action === "restore")) {
        setVerification({ id: result.spec.id, revision: result.revision, verified: true });
      }
      setApps((current) => {
        const next = [...(current ?? [])];
        const index = next.findIndex((app) => app.spec.id === result.spec.id);
        if (index < 0) next.push(result);
        else next[index] = result;
        return next;
      });
      return result;
    });
  }

  function manage(request: DevWrite) {
    return write(async () => {
      if (request.action === "policy" || request.action === "discard") {
        const result = await studioRequest<DevState>(workspacePath, request);
        if (mounted.current) setDevelopment(result);
      } else {
        const result = await studioRequest<DevReceipt>(workspacePath, request);
        pendingRefresh.current = true;
        if (result.status !== (request.action === "approve" ? "applied" : "rejected")) {
          throw new Error("studio_conflict");
        }
        if (mounted.current && request.action === "approve" && typeof result.verified === "boolean" && result.revision &&
            (result.action === "publish" || result.action === "rollback")) {
          const proposal = development?.pending.find(p => p.proposalId === request.proposalId);
          if (proposal && proposal.id === result.id && proposal.action === result.action) {
            setVerification({ id: result.id, revision: result.revision, verified: result.verified });
          }
        }
      }
    });
  }

  return { apps, development, devError, loading, readError, writeError, saving, verification, refresh, save, manage };
}
