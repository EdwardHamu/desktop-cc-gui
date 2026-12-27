import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "@/lib/i18n";
import { WallpaperLinkDialog } from "./WallpaperLinkDialog";

let root: Root;
const apply = vi.fn();
const submit = () => act(() => {
  document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

async function open(initial: string) {
  await act(async () => {
    root.render(<WallpaperLinkDialog initial={initial} onApply={apply} onClose={() => root.render(null)} />);
  });
}

beforeEach(() => {
  root = createRoot(document.createElement("div"));
  apply.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("does not make requests for unsaved text or invalid URLs", async () => {
  await open("file:///private.png");
  await submit();
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(document.querySelector("form img, form video")).toBeNull();
  expect(apply).not.toHaveBeenCalled();
});

it("only applies a direct image link after it loads", async () => {
  const url = "https://example.org/daily?x=1";
  await open(url);
  expect(document.querySelector("form img")).toBeNull();
  await submit();
  const image = document.querySelector("form img")!;
  expect(image.getAttribute("src")).toBe(url);
  expect(apply).not.toHaveBeenCalled();
  act(() => { image.dispatchEvent(new Event("load")); });
  expect(apply).toHaveBeenCalledWith(url);
});

it("allows retry after video failure or timeout without replacing the previous wallpaper", async () => {
  await open("https://example.org/movie.mp4?hd=1");
  vi.useFakeTimers();
  await submit();
  act(() => { document.querySelector("form video")!.dispatchEvent(new Event("error")); });
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  await submit();
  act(() => { vi.advanceTimersByTime(20001); });
  expect(document.querySelector("form video")).toBeNull();
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
  expect(apply).not.toHaveBeenCalled();
});
