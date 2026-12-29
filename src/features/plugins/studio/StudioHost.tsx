import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@/lib/transport";
import type { Workspace } from "@/lib/ipc";
import { usePluginHubStore } from "../hub/store";
import { PluginStudio } from "./PluginStudio";
import { WebStudio } from "./WebStudio";
import { cx } from "@/utils/cx";
import type { StudioSpec } from "./api";

export interface StudioHostProps {
  workspaces: Workspace[];
  currentPath?: string;
  active?: boolean;
  onCreateWeb?: (path: string, html?: string) => void;
  onCreate: (path: string, spec?: StudioSpec) => void;
}

export function StudioHost({ workspaces, currentPath, active = false, onCreateWeb, onCreate }: StudioHostProps) {
  const { t } = useTranslation();
  const mode = usePluginHubStore(s => s.studioMode);
  const incoming = usePluginHubStore(s => s.studioDraft);
  const target = usePluginHubStore(s => s.studioTarget);
  const local = workspaces.filter(w => !(w.meta && "wsl" in w.meta) && !/^[\\/]{2}/.test(w.path));
  const selected = usePluginHubStore(s => s.studioWorkspace);
  const requested = target?.workspacePath ?? incoming?.workspacePath ?? selected ?? currentPath;
  // Never route a chat delivery into the first available *other* workspace.
  const workspace = local.find(w => w.path === requested) ?? (incoming || target || selected !== undefined ? undefined : local[0]);

  useEffect(() => {
    if (!target && (!incoming || !workspace)) return;
    const state = usePluginHubStore.getState();
    if (state.studioDraft === incoming && state.studioTarget === target) {
      usePluginHubStore.setState({ studioDraft: null, studioTarget: null, studioWorkspace: target?.workspacePath ?? workspace?.path });
    }
  }, [incoming, target, workspace]);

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
      <div className="flex flex-wrap items-center gap-3 border-b border-separator-border px-5 py-2 text-body-2-medium text-text-secondary">
        <div role="group" aria-label={t("studioEntry.tab")} className="flex shrink-0 gap-1">
          {(["web", "data"] as const).map(value => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              className={cx(
                "cursor-pointer rounded-lg px-3 py-1.5 focus-visible:outline-2 focus-visible:outline-border-focus-ring",
                mode === value ? "bg-background-tertiary-default text-text-primary" : "hover:bg-background-primary-hover",
              )}
              onClick={() => usePluginHubStore.setState({ studioMode: value, studioDraft: null, studioTarget: null })}
            >
              {t(`studioWeb.${value}`)}
            </button>
          ))}
        </div>
        <select
          aria-label={t("studioEntry.workspace")}
          className="ml-auto min-w-0 max-w-full truncate rounded-lg border border-separator-border bg-background-primary-default px-2 py-1 text-text-primary"
          value={workspace?.path ?? ""}
          disabled={!local.length}
          onChange={event => {
            usePluginHubStore.setState({ studioDraft: null, studioTarget: null, studioWorkspace: event.target.value });
          }}
        >
          {!workspace && <option value="" disabled>—</option>}
          {local.map(w => <option key={w.id} value={w.path}>{w.name} · {w.path}</option>)}
        </select>
      </div>
      {workspace && mode === "web" ? (
        <WebStudio
          key={workspace.id}
          workspaceId={workspace.id}
          workspacePath={workspace.path}
          active={active}
          incoming={incoming?.kind === "web" ? incoming.text : undefined}
          onCreate={html => onCreateWeb?.(workspace.path, html)}
        />
      ) : workspace ? (
        <PluginStudio
          key={workspace.id}
          workspacePath={workspace.path}
          initialDraft={target || incoming?.kind === "web" ? undefined : incoming?.text}
          initialTarget={target ?? undefined}
          onCreate={spec => onCreate(workspace.path, spec)}
        />
      ) : (
        <p className="p-6 text-body-regular text-text-secondary">{t("studioEntry.local")}</p>
      )}
    </div>
  );
}
