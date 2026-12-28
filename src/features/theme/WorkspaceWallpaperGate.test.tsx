import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishWallpaperChange, WorkspaceWallpaperGate } from "./WorkspaceWallpaperGate";
import { DEFAULT_WORKSPACE_WALLPAPER } from "./workspaceWallpaper";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  convert: vi.fn((path: string) => `asset:${path}`),
  glass: vi.fn(),
  web: false,
}));
vi.mock("@/lib/ipc", () => ({ ipc: { getAppSettings: mocks.get } }));
vi.mock("@/lib/platform", () => ({ get isWeb() { return mocks.web; } }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: mocks.convert }));
vi.mock("./use-glass-wallpaper", () => ({ useGlassWallpaper: mocks.glass }));

const image = { ...DEFAULT_WORKSPACE_WALLPAPER, mode: "custom" as const, mediaPath: "D:/壁纸/a.jpg", darken: 80 };
const video = { ...image, mediaPath: "https://example.org/a.mp4", paused: true };
const enabled = () => document.documentElement.dataset.wallpaper;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.web = false;
  mocks.get.mockResolvedValue({ workspaceWallpaper: image });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  expect(enabled()).toBeUndefined();
});

const mount = () => act(async () => root.render(<WorkspaceWallpaperGate />));
const emit = (el: Element, type: string) => act(async () => { el.dispatchEvent(new Event(type)); });

it("keeps the opaque shell on startup failure and retries the same file after re-selection", async () => {
  await mount();
  const failed = host.querySelector("img")!;
  expect(failed.getAttribute("src")).toBe(`asset:${image.mediaPath}`);
  expect(enabled()).toBeUndefined();
  expect(host.querySelector(".workspace-wallpaper-scrim")).toBeNull();
  await emit(failed, "error");
  expect(enabled()).toBeUndefined();
  expect(host.childElementCount).toBe(0);
  expect(mocks.glass).toHaveBeenLastCalledWith(DEFAULT_WORKSPACE_WALLPAPER);

  await act(async () => publishWallpaperChange(image));
  const retry = host.querySelector("img")!;
  expect(retry).not.toBe(failed);
  await emit(retry, "load");
  expect(enabled()).toBe("on");
  expect(host.querySelector(".workspace-wallpaper-scrim")).not.toBeNull();
  expect(mocks.glass).toHaveBeenLastCalledWith(image);
});

it("requires a first frame after switching sources and falls back on late playback failure", async () => {
  await mount();
  const previous = host.querySelector("img")!;
  await emit(previous, "load");
  await act(async () => publishWallpaperChange(video));
  const current = host.querySelector("video")!;
  await emit(previous, "load");
  expect(enabled()).toBeUndefined();
  await emit(current, "loadeddata");
  expect(enabled()).toBe("on");
  await act(async () => publishWallpaperChange({ ...video, blur: 5 }));
  expect(host.querySelector("video")).toBe(current);
  expect(enabled()).toBe("on");
  await emit(current, "error");
  expect(enabled()).toBeUndefined();
  expect(host.childElementCount).toBe(0);
});

it("can finish loading a changed path even when its normalized URL is unchanged", async () => {
  mocks.get.mockResolvedValueOnce({ workspaceWallpaper: video });
  await mount();
  const original = host.querySelector("video")!;
  await emit(original, "loadeddata");
  await act(async () => publishWallpaperChange({ ...video, mediaPath: "https://EXAMPLE.ORG/a.mp4" }));
  const replacement = host.querySelector("video")!;
  expect(replacement.src).toBe(original.src);
  expect(replacement).not.toBe(original);
  await emit(replacement, "loadeddata");
  expect(enabled()).toBe("on");
});

it("does not let a late settings read override a newer change", async () => {
  let finish!: (value: unknown) => void;
  mocks.get.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await mount();
  await act(async () => publishWallpaperChange(video));
  await act(async () => finish({ workspaceWallpaper: image }));
  expect(host.querySelector("video")?.src).toBe(video.mediaPath);
});

it("never converts a desktop path in Web Access but still supports HTTPS", async () => {
  mocks.web = true;
  await mount();
  expect(mocks.convert).not.toHaveBeenCalled();
  expect(host.childElementCount).toBe(0);
  await act(async () => publishWallpaperChange(video));
  expect(host.querySelector("video")?.src).toBe(video.mediaPath);
});
