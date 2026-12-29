import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@/lib/transport";
import type { Workspace } from "@/lib/ipc";
import { usePluginHubStore } from "../hub/store";
import { PluginStudio } from "./PluginStudio";
import type { StudioSpec } from "./api";

export interface StudioHostProps {
  workspaces: Workspace[];
  currentPath?: string;
  onCreate: (path: string, spec?: StudioSpec) => void;
}

export function StudioHost({ workspaces, currentPath, onCreate }: StudioHostProps) {
  const { t } = useTranslation();
  const incoming = usePluginHubStore(s => s.studioDraft);
  const local = workspaces.filter(w => !(w.meta && "wsl" in w.meta) && !/^[\\/]{2}/.test(w.path));
  const selected = usePluginHubStore(s => s.studioWorkspace);
  const requested = incoming?.workspacePath ?? selected ?? currentPath;
  // Never route a chat delivery into the first available *other* workspace.
  const workspace = local.find(w => w.path === requested) ?? (incoming ? undefined : local[0]);

  useEffect(() => {
    if (!incoming || !workspace) return;
    if (usePluginHubStore.getState().studioDraft === incoming) {
      usePluginHubStore.setState({ studioDraft: null });
    }
  }, [incoming, workspace]);

  useEffect(() => {
    let disposed = false;
    const subscription = listen("ccgui-studio-changed", () => {
      if (!disposed) window.dispatchEvent(new Event("ccgui-studio-changed"));
    }).catch(() => {
      console.warn("[studio] could not subscribe to workspace app changes");
    });
    return () => {
      disposed = true;
      void subscription.then(stop => stop?.());
    };
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <label className="flex items-center gap-3 border-b border-separator-border px-5 py-2 text-body-2-medium text-text-secondary">
        {t("studioEntry.workspace")}
        <select
          className="min-w-0 max-w-full truncate rounded-lg border border-separator-border bg-background-primary-default px-2 py-1 text-text-primary"
          value={workspace?.path ?? ""}
          disabled={!local.length}
          onChange={event => {
            usePluginHubStore.setState({ studioDraft: null, studioWorkspace: event.target.value });
          }}
        >
          {!workspace && <option value="" disabled>—</option>}
          {local.map(w => <option key={w.id} value={w.path}>{w.name} · {w.path}</option>)}
        </select>
      </label>
      {workspace ? (
        <PluginStudio
          key={workspace.id}
          workspacePath={workspace.path}
          initialDraft={incoming?.text}
          onCreate={spec => onCreate(workspace.path, spec)}
        />
      ) : (
        <p className="p-6 text-body-regular text-text-secondary">{t("studioEntry.local")}</p>
      )}
    </div>
  );
}
