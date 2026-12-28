import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { wallpaperSource } from "./wallpaper-source";
import { GLASS_CACHE_RESIZE_DELAY } from "./glass-bitmap";
import { freezeWallpaper, renderGlassSnapshot, type FrozenWallpaper } from "./glass-snapshot";
import { isVideoWallpaper, type WorkspaceWallpaperSettings } from "./workspaceWallpaper";

const IMAGE_PROPERTY = "--glass-wallpaper-image";
type Viewport = { width: number; height: number };
type PendingTexture = { viewport: Viewport; controller: AbortController; url?: string };

function visibleViewport(): Viewport | null {
  if (document.hidden || document.visibilityState === "hidden") return null;
  const width = window.innerWidth, height = window.innerHeight;
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? { width, height } : null;
}

function sameSize(viewport: Viewport, other?: Viewport | null) {
  return viewport.width === other?.width && viewport.height === other.height;
}

/** One cache owner at App's wallpaper gate, not one cache per glass container. */
export function useGlassWallpaper(wallpaper: WorkspaceWallpaperSettings) {
  const key = wallpaper.mode === "custom" ? wallpaper.mediaPath : null;
  const { blur, darken, objectFit } = wallpaper;
  const [frozen, setFrozen] = useState<{ key: string; frame: FrozenWallpaper } | null>(null);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const published = useRef<{ url: string; viewport: Viewport } | null>(null);

  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.classList.contains("dark")));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  // The published texture belongs to the enabled cache, not to one source or
  // render. Keep it through replacement, including failed or cancelled loads.
  const enabled = !!key;
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!enabled) root.dataset.glassCache = "none";
    return () => {
      root.style.removeProperty(IMAGE_PROPERTY);
      delete root.dataset.glassCache;
      if (published.current) URL.revokeObjectURL(published.current.url);
      published.current = null;
    };
  }, [enabled]);

  // No paused/currentTime/timeupdate dependency: video keeps playing behind the
  // UI, but its glass texture remains the first decoded frame until source change.
  useLayoutEffect(() => {
    setFrozen(null);
    if (!key) return;
    const controller = new AbortController();
    const root = document.documentElement;
    root.dataset.glassCache = "loading";
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) return freezeWallpaper(wallpaperSource(key), isVideoWallpaper(key), controller.signal);
    }).then((frame) => {
      if (frame && !controller.signal.aborted) setFrozen({ key, frame });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      root.dataset.glassCache = "error";
      console.warn("[glass-cache] snapshot unavailable; retaining last static texture or theme color", error);
    });
    return () => controller.abort();
  }, [key]);

  useLayoutEffect(() => {
    if (!key || frozen?.key !== key) return;
    const root = document.documentElement;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: PendingTexture | undefined;
    // Before the first publish, debounce changes relative to the initial size.
    // Only a successful publish for this frame/config counts as a cache hit.
    const initialSize = published.current?.viewport ?? visibleViewport();
    let rendered: Viewport | undefined;

    const cancel = () => {
      clearTimeout(timer);
      pending?.controller.abort();
      if (pending?.url) URL.revokeObjectURL(pending.url);
      pending = undefined;
    };

    const rebuild = async (viewport: Viewport) => {
      if (!sameSize(viewport, visibleViewport())) return;
      const task: PendingTexture = { viewport, controller: new AbortController() };
      pending = task;
      const { signal } = task.controller;
      try {
        const blob = await renderGlassSnapshot(frozen.frame, { blur, darken, objectFit }, viewport, dark, signal);
        if (signal.aborted || !sameSize(viewport, visibleViewport())) return;
        const image = new Image();
        task.url = URL.createObjectURL(blob);
        image.src = task.url;
        await image.decode();
        if (signal.aborted || !sameSize(viewport, visibleViewport())) return;

        const previous = published.current;
        root.style.setProperty(IMAGE_PROPERTY, `url("${task.url}")`);
        root.dataset.glassCache = "ready";
        published.current = { url: task.url, viewport };
        rendered = viewport;
        pending = undefined; // Ownership transferred to the published texture.
        if (previous) URL.revokeObjectURL(previous.url);
      } catch (error) {
        if (signal.aborted) return;
        root.dataset.glassCache = "error";
        console.warn("[glass-cache] rebuild failed; retaining last static texture or theme color", error);
      } finally {
        if (pending === task) cancel();
      }
    };

    const refresh = () => {
      const viewport = visibleViewport();
      if (viewport && sameSize(viewport, pending?.viewport)) return;
      cancel();
      if (!viewport || sameSize(viewport, rendered)) return;
      // A hidden or empty window never replaces the last published dimensions.
      if (!sameSize(viewport, rendered ?? initialSize)) {
        timer = setTimeout(() => void rebuild(viewport), GLASS_CACHE_RESIZE_DELAY);
      } else {
        void rebuild(viewport);
      }
    };

    window.addEventListener("resize", refresh);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      cancel();
      window.removeEventListener("resize", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key, frozen, blur, darken, objectFit, dark]);
}
