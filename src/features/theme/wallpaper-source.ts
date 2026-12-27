import { convertFileSrc } from "@tauri-apps/api/core";
import { wallpaperUrl } from "./workspaceWallpaper";

/** Both the visible media and the independent glass snapshot use this source. */
export function wallpaperSource(path: string): string {
  return wallpaperUrl(path)?.href ?? convertFileSrc(path);
}
