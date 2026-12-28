import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ freeze: vi.fn(), render: vi.fn(), create: vi.fn(), revoke: vi.fn(), decode: vi.fn() }));
vi.mock("./glass-snapshot", () => ({ freezeWallpaper: mocks.freeze, renderGlassSnapshot: mocks.render }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (path: string) => `asset:${path}` }));
import { useGlassWallpaper } from "./use-glass-wallpaper";
import { DEFAULT_WORKSPACE_WALLPAPER, type WorkspaceWallpaperSettings } from "./workspaceWallpaper";

const settings: WorkspaceWallpaperSettings = { ...DEFAULT_WORKSPACE_WALLPAPER, mode: "custom", mediaPath: "wall.mp4" };
function Harness({ value }: { value: WorkspaceWallpaperSettings }) { useGlassWallpaper(value); return null; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
let root: Root, host: HTMLDivElement;
const frame = { canvas: {} as HTMLCanvasElement, naturalWidth: 1200, naturalHeight: 800 };
const draw = async (value = settings) => { await act(async () => { root.render(<Harness value={value} />); }); };
const texture = () => document.documentElement.style.getPropertyValue("--glass-wallpaper-image");
const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
function resize(width: number, height = 800) {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
  window.dispatchEvent(new Event("resize"));
}
let hidden: boolean;
function visibility(value: boolean) {
  hidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers();
  mocks.freeze.mockResolvedValue(frame); mocks.render.mockResolvedValue(new Blob(["snapshot"]));
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 800);
  mocks.decode.mockResolvedValue(undefined);
  vi.stubGlobal("Image", class {
    src = "";
    decode() { return mocks.decode(this.src); }
  });
  let id = 0; mocks.create.mockImplementation(() => `blob:glass-${++id}`);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = mocks.create;
    static revokeObjectURL = mocks.revoke;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  document.documentElement.classList.remove("dark");
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
it("sends HTTPS video directly to the snapshot decoder and converts local assets", async () => {
  const mediaPath = "https://example.org/a.mp4?quality=hd";
  await draw({ ...settings, mediaPath });
  expect(mocks.freeze).toHaveBeenCalledWith(mediaPath, true, expect.any(AbortSignal));
  await draw();
  expect(mocks.freeze).toHaveBeenLastCalledWith("asset:wall.mp4", true, expect.any(AbortSignal));
});

it("builds once, shares one URL and never rebuilds on playback or unrelated renders", async () => {
  await draw();
  expect(mocks.freeze).toHaveBeenCalledOnce(); expect(mocks.render).toHaveBeenCalledOnce();
  await draw({ ...settings, paused: true });
  await act(async () => vi.advanceTimersByTime(60000));
  expect(mocks.freeze).toHaveBeenCalledOnce(); expect(mocks.render).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.glassCache).toBe("ready");
  expect(document.documentElement.style.getPropertyValue("--glass-wallpaper-image")).toBe('url("blob:glass-1")');
});
it("reuses the frozen video frame on config changes and revokes replaced URLs", async () => {
  await draw(); await draw({ ...settings, darken: 30 });
  expect(mocks.freeze).toHaveBeenCalledOnce(); expect(mocks.render).toHaveBeenCalledTimes(2);
  expect(mocks.revoke).toHaveBeenCalledWith("blob:glass-1");
});
it("debounces resize bursts without capturing a new video frame", async () => {
  await draw();
  vi.stubGlobal("innerWidth", 1920);
  await act(async () => { window.dispatchEvent(new Event("resize")); vi.advanceTimersByTime(200); window.dispatchEvent(new Event("resize")); vi.advanceTimersByTime(249); });
  expect(mocks.render).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTime(1));
  expect(mocks.render).toHaveBeenCalledTimes(2); expect(mocks.freeze).toHaveBeenCalledOnce();
});
it("retains the published size across a long minimize and same-size restore", async () => {
  await draw();
  await act(async () => { resize(1500); vi.advanceTimersByTime(200); visibility(true); });
  await advance(60000);
  await act(async () => { resize(0, 0); });
  await advance(60000);
  await act(async () => { resize(1200); visibility(false); });
  await advance(1000);
  expect(mocks.render).toHaveBeenCalledOnce();
  expect(mocks.freeze).toHaveBeenCalledOnce();
  expect(mocks.revoke).not.toHaveBeenCalled();
  expect(texture()).toBe('url("blob:glass-1")');
});
it("debounces a changed size on visibility restore without a second resize event", async () => {
  await draw();
  await act(async () => { visibility(true); resize(1600); });
  await advance(60000);
  expect(mocks.render).toHaveBeenCalledOnce();
  await act(async () => { visibility(false); });
  await advance(249);
  expect(mocks.render).toHaveBeenCalledOnce();
  await advance(1);
  expect(mocks.render).toHaveBeenCalledTimes(2);
  expect(mocks.render.mock.calls[1][2]).toEqual({ width: 1600, height: 800 });
  expect(mocks.freeze).toHaveBeenCalledOnce();
});
it.each([[0, 800], [1200, 0], [-1, 800], [NaN, 800], [1200, Infinity]])(
  "ignores invalid %s × %s even while visible and reuses the original texture",
  async (width, height) => {
    await draw();
    await act(async () => { resize(width, height); });
    await advance(1000);
    await act(async () => { resize(1200); });
    await advance(1000);
    expect(mocks.render).toHaveBeenCalledOnce();
    expect(mocks.revoke).not.toHaveBeenCalled();
  },
);
it("defers initial rendering and hidden settings changes until the viewport is usable", async () => {
  visibility(true);
  await draw();
  await draw({ ...settings, blur: 20 });
  await act(async () => { resize(0); visibility(false); });
  await advance(1000);
  expect(mocks.render).not.toHaveBeenCalled();
  await act(async () => { resize(1200); });
  await advance(250);
  expect(mocks.render).toHaveBeenCalledOnce();
  expect(mocks.render.mock.calls[0][1].blur).toBe(20);
  expect(mocks.freeze).toHaveBeenCalledOnce();
});
it("debounces a real resize even during the first decode", async () => {
  const late = deferred<void>();
  mocks.decode.mockReturnValueOnce(late.promise);
  await draw();
  await act(async () => { resize(1400); late.resolve(); });
  await advance(249);
  expect(mocks.render).toHaveBeenCalledOnce();
  expect(texture()).toBe("");
  await advance(1);
  expect(mocks.render).toHaveBeenCalledTimes(2);
  expect(texture()).toBe('url("blob:glass-2")');
});
it("rebuilds matte colors on theme change without decoding again", async () => {
  await draw();
  await act(async () => { document.documentElement.classList.add("dark"); });
  expect(mocks.render).toHaveBeenCalledTimes(2);
  expect(mocks.render.mock.calls[1][3]).toBe(true); expect(mocks.freeze).toHaveBeenCalledOnce();
});
it("rejects late frames when switching wallpaper during decode", async () => {
  const late = deferred<typeof frame>(); mocks.freeze.mockReturnValueOnce(late.promise);
  await draw(); const oldSignal = mocks.freeze.mock.calls[0][2] as AbortSignal;
  await draw({ ...settings, mediaPath: "new.jpg" });
  await act(async () => late.resolve(frame));
  expect(oldSignal.aborted).toBe(true); expect(mocks.render).toHaveBeenCalledOnce();
});
it("does not publish a stale render result", async () => {
  const late = deferred<Blob>(); mocks.render.mockReturnValueOnce(late.promise);
  await draw(); const oldSignal = mocks.render.mock.calls[0][4] as AbortSignal;
  await draw({ ...settings, blur: 20 });
  await act(async () => late.resolve(new Blob(["stale"])));
  expect(oldSignal.aborted).toBe(true); expect(mocks.create).toHaveBeenCalledOnce();
});
it("keeps the old source through freeze and Blob decode, then swaps before revoking", async () => {
  const next = deferred<typeof frame>(), decode = deferred<void>();
  await draw();
  mocks.freeze.mockReturnValueOnce(next.promise);
  mocks.decode.mockReturnValueOnce(decode.promise);
  await draw({ ...settings, mediaPath: "next.jpg" });
  expect(texture()).toBe('url("blob:glass-1")');
  await act(async () => next.resolve(frame));
  expect(mocks.decode).toHaveBeenLastCalledWith("blob:glass-2");
  expect(texture()).toBe('url("blob:glass-1")');
  expect(mocks.revoke).not.toHaveBeenCalled();
  const atRevoke: string[] = [];
  mocks.revoke.mockImplementation(() => atRevoke.push(texture()));
  await act(async () => decode.resolve());
  expect(atRevoke).toEqual(['url("blob:glass-2")']);
  expect(mocks.revoke).toHaveBeenCalledWith("blob:glass-1");
});
it("discards a failed candidate and preserves the old texture even if a new source fails", async () => {
  await draw();
  mocks.decode.mockRejectedValueOnce(new Error("invalid JPEG"));
  await draw({ ...settings, darken: 30 });
  expect(document.documentElement.dataset.glassCache).toBe("error");
  expect(mocks.revoke.mock.calls).toEqual([["blob:glass-2"]]);
  mocks.freeze.mockRejectedValueOnce(new Error("CORS"));
  await draw({ ...settings, mediaPath: "broken.jpg" });
  expect(texture()).toBe('url("blob:glass-1")');
  expect(mocks.revoke).toHaveBeenCalledOnce();
});
it("cancels a pending resize texture on minimize and never publishes its late decode", async () => {
  const late = deferred<void>();
  await draw();
  mocks.decode.mockReturnValueOnce(late.promise);
  await act(async () => { resize(1600); });
  await advance(250);
  await act(async () => { visibility(true); });
  expect(mocks.revoke.mock.calls).toEqual([["blob:glass-2"]]);
  await act(async () => { resize(1200); visibility(false); late.resolve(); });
  await advance(1000);
  expect(texture()).toBe('url("blob:glass-1")');
  expect(mocks.render).toHaveBeenCalledTimes(2);
  expect(mocks.revoke).toHaveBeenCalledOnce();
});
it("checks the live viewport after decode even before a resize event arrives", async () => {
  const late = deferred<void>();
  await draw();
  mocks.decode.mockReturnValueOnce(late.promise);
  await draw({ ...settings, blur: 20 });
  vi.stubGlobal("innerHeight", 0);
  await act(async () => late.resolve());
  expect(texture()).toBe('url("blob:glass-1")');
  expect(mocks.revoke.mock.calls).toEqual([["blob:glass-2"]]);
  await act(async () => { resize(1200); });
  expect(texture()).toBe('url("blob:glass-3")');
  expect(mocks.freeze).toHaveBeenCalledOnce();
});
it("prevents an older decode from replacing a newer one", async () => {
  const late = deferred<void>();
  mocks.decode.mockReturnValueOnce(late.promise);
  await draw();
  expect(texture()).toBe("");
  await draw({ ...settings, blur: 20 });
  await act(async () => late.resolve());
  expect(texture()).toBe('url("blob:glass-2")');
  expect(mocks.revoke.mock.calls).toEqual([["blob:glass-1"]]);
});
it.each(["disable", "unmount"])("releases both URLs on %s without waiting for decode", async (action) => {
  const late = deferred<void>();
  await draw();
  mocks.decode.mockReturnValueOnce(late.promise);
  await draw({ ...settings, blur: 20 });
  expect(mocks.revoke).not.toHaveBeenCalled();
  if (action === "disable") await draw(DEFAULT_WORKSPACE_WALLPAPER);
  else await act(async () => root.render(null));
  expect(mocks.revoke.mock.calls.flat().sort()).toEqual(["blob:glass-1", "blob:glass-2"]);
  await act(async () => late.resolve());
  expect(mocks.revoke).toHaveBeenCalledTimes(2);
  expect(texture()).toBe("");
  expect(document.documentElement.dataset.glassCache).toBe(action === "disable" ? "none" : undefined);
});
it("clears and revokes cache when disabled; stale callbacks cannot restore it", async () => {
  await draw(); await draw(DEFAULT_WORKSPACE_WALLPAPER);
  expect(mocks.revoke).toHaveBeenCalledWith("blob:glass-1");
  expect(document.documentElement.style.getPropertyValue("--glass-wallpaper-image")).toBe("");
  expect(document.documentElement.dataset.glassCache).toBe("none");
});
it("falls back to a static color on decode error without starting a renderer", async () => {
  mocks.freeze.mockRejectedValue(new Error("CORS")); await draw();
  expect(mocks.render).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.glassCache).toBe("error");
  expect(document.documentElement.style.getPropertyValue("--glass-wallpaper-image")).toBe("");
});
it("keeps the last static texture on rebuild failure", async () => {
  await draw(); mocks.render.mockRejectedValue(new Error("worker"));
  await draw({ ...settings, darken: 40 });
  expect(document.documentElement.dataset.glassCache).toBe("error");
  expect(document.documentElement.style.getPropertyValue("--glass-wallpaper-image")).toBe('url("blob:glass-1")');
});
it("cleans up URL, root properties and pending resize on unmount", async () => {
  await draw(); window.dispatchEvent(new Event("resize"));
  await act(async () => root.render(null));
  expect(mocks.revoke).toHaveBeenCalledWith("blob:glass-1");
  expect(document.documentElement.style.getPropertyValue("--glass-wallpaper-image")).toBe("");
  expect(document.documentElement.dataset.glassCache).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
