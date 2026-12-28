/**
 * Loads the persisted wallpaper once and feeds WorkspaceWallpaperHost.
 *
 * Split from the host so the host stays a pure function of its props (easy to
 * test and to drive from a live preview in Settings). Settings broadcasts
 * changes on the shared event below so the wallpaper updates without a reload.
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { ipc, type AppSettings } from "@/lib/ipc";
import { isWeb } from "@/lib/platform";
import { useGlassWallpaper } from "./use-glass-wallpaper";
import { WorkspaceWallpaperHost } from "./WorkspaceWallpaperHost";
import {
  DEFAULT_WORKSPACE_WALLPAPER,
  resolveWorkspaceWallpaper,
  wallpaperUrl,
  type WorkspaceWallpaperSettings,
} from "./workspaceWallpaper";

/** Fired by Settings after a wallpaper change is saved. */
export const WALLPAPER_CHANGE_EVENT = "ccgui:workspace-wallpaper-changed";

export function publishWallpaperChange(next: WorkspaceWallpaperSettings): void {
  window.dispatchEvent(new CustomEvent(WALLPAPER_CHANGE_EVENT, { detail: next }));
}

export function WorkspaceWallpaperGate() {
  const [wallpaper, setWallpaper] = useState<WorkspaceWallpaperSettings>(
    DEFAULT_WORKSPACE_WALLPAPER,
  );

  const [readyPath, setReadyPath] = useState<string | null>(null);

  useEffect(() => {
    let initial = true;
    const apply = (raw: AppSettings["workspaceWallpaper"]) => {
      const next = resolveWorkspaceWallpaper(raw);
      // Web Access receives desktop settings, but has no Tauri asset protocol.
      if (isWeb && next.mediaPath && !wallpaperUrl(next.mediaPath)) {
        setWallpaper(DEFAULT_WORKSPACE_WALLPAPER);
        setReadyPath(null);
        return;
      }
      setWallpaper(next);
      setReadyPath((path) => next.mode === "custom" && path === next.mediaPath ? path : null);
    };
    const onChange = (event: Event) => {
      initial = false;
      apply((event as CustomEvent<WorkspaceWallpaperSettings>).detail);
    };
    window.addEventListener(WALLPAPER_CHANGE_EVENT, onChange);
    void ipc
      .getAppSettings()
      .then((settings) => {
        if (initial) apply(settings.workspaceWallpaper);
      })
      .catch(() => undefined);
    return () => {
      initial = false;
      window.removeEventListener(WALLPAPER_CHANGE_EVENT, onChange);
    };
  }, []);

  // A saved path is not proof that the file still exists or can be decoded.
  // Start glass only after visible media succeeds, never the other way round:
  // HTTPS images can display even when CORS prevents taking a snapshot.
  const ready = readyPath !== null && readyPath === wallpaper.mediaPath;
  useGlassWallpaper(ready ? wallpaper : DEFAULT_WORKSPACE_WALLPAPER);
  useLayoutEffect(() => {
    if (!ready) return;
    const root = document.documentElement;
    root.setAttribute("data-wallpaper", "on");
    return () => root.removeAttribute("data-wallpaper");
  }, [ready]);

  return (
    <WorkspaceWallpaperHost
      wallpaper={wallpaper}
      ready={ready}
      onReady={() => setReadyPath(wallpaper.mediaPath)}
      onError={() => {
        setReadyPath(null);
        setWallpaper(DEFAULT_WORKSPACE_WALLPAPER);
      }}
    />
  );
}
