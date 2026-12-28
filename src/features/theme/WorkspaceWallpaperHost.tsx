/**
 * Renders the workspace wallpaper behind the app shell.
 *
 * Mounted once at the app root. Sits in a fixed, pointer-events-none layer at
 * z-index 0 with the shell above it; when mode is "none" it renders nothing at
 * all, so the default opaque canvas is completely unaffected.
 *
 * Local files use Tauri assets. HTTPS media can display even when the
 * remote host disallows canvas access for the separate glass snapshot.
 */
import { useEffect, useRef } from "react";
import { wallpaperSource } from "./wallpaper-source";
import {
  cssObjectFit,
  isVideoWallpaper,
  type WorkspaceWallpaperSettings,
} from "./workspaceWallpaper";

export function WorkspaceWallpaperHost({
  wallpaper,
  ready,
  onReady,
  onError,
}: {
  wallpaper: WorkspaceWallpaperSettings;
  ready: boolean;
  onReady: () => void;
  onError: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { mode, mediaPath, blur, darken, objectFit, paused } = wallpaper;
  const isVideo = isVideoWallpaper(mediaPath);

  // Keep playback in sync with the setting without remounting the element,
  // which would restart the video and flash the canvas.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (paused) {
      el.pause();
    } else {
      void el.play().catch(() => undefined);
    }
  }, [paused, mediaPath]);

  if (mode !== "custom" || !mediaPath) {
    return null;
  }

  const src = wallpaperSource(mediaPath);
  const fit = cssObjectFit(objectFit);
  const mediaStyle = {
    width: "100%",
    height: "100%",
    objectFit: fit as React.CSSProperties["objectFit"],
    filter: blur > 0 ? `blur(${blur}px)` : undefined,
    // Blur samples transparent pixels past the edge and leaves a soft border;
    // scaling up slightly pushes that fringe outside the viewport.
    transform: blur > 0 ? `scale(${1 + blur / 100})` : undefined,
  } satisfies React.CSSProperties;

  return (
    <div
      key={mediaPath}
      className="workspace-wallpaper-host"
      aria-hidden="true"
      data-media-kind={isVideo ? "video" : "image"}
      style={{ visibility: ready ? "visible" : "hidden" }}
    >
      {isVideo ? (
        <video
          ref={videoRef}
          src={src}
          style={mediaStyle}
          autoPlay={!paused}
          loop
          muted
          playsInline
          preload="auto"
          onLoadedData={onReady}
          onError={onError}
        />
      ) : (
        <img
          referrerPolicy="no-referrer"
          src={src}
          alt=""
          style={mediaStyle}
          onLoad={onReady}
          onError={onError}
        />
      )}
      {ready && darken > 0 ? (
        <div className="workspace-wallpaper-scrim" style={{ opacity: darken / 100 }} />
      ) : null}
    </div>
  );
}
