import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AppSettings } from "@/lib/ipc";

const { getAppSettings, updateAppSettings } = vi.hoisted(() => ({
  getAppSettings: vi.fn(),
  updateAppSettings: vi.fn(async (_settings: AppSettings) => null),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { getAppSettings, updateAppSettings } }));
vi.mock("@/lib/platform", () => ({ IS_WINDOWS: true, isWeb: false, pickFile: vi.fn() }));
vi.mock("./titlebar", () => ({ useTitlebarStyle: () => "internal" }));
vi.mock("./theme", () => ({ applyTheme: vi.fn() }));
vi.mock("@/lib/zoom", () => ({
  changeZoom: vi.fn(), onZoomChange: () => () => {}, readZoomPct: () => 100,
  ZOOM_MIN: 50, ZOOM_MAX: 150, ZOOM_STEP: 10,
}));
vi.mock("./PromptHistorySettings", () => ({ PromptHistoryManager: () => null, PromptHistoryToggleRow: () => null }));
vi.mock("@/features/chat/store", () => ({ useChatStore: { getState: () => ({}) } }));
vi.mock("@/components/base/select/select", () => ({
  Select: ({ children, selectedKey, onSelectionChange, "aria-label": label }: {
    children: ReactNode; selectedKey: string; onSelectionChange: (key: string) => void; "aria-label": string;
  }) => <select aria-label={label} value={selectedKey} onChange={(event) => onSelectionChange(event.target.value)}>{children}</select>,
  SelectItem: ({ id, children }: { id: string; children: ReactNode }) => <option value={id}>{children}</option>,
}));
vi.mock("./WallpaperSettings", () => ({
  WallpaperSettings: ({ onChange }: { onChange: (value: unknown) => void }) => (
    <button data-test="wallpaper" onClick={() => onChange({ kind: "image", path: "E:/wallpaper.png", fit: "cover", darken: 0.2 })}>Wallpaper</button>
  ),
}));
vi.mock("./CompletionNotificationSettings", () => ({
  CompletionNotificationSettings: ({ onSave }: { onSave: (patch: Partial<AppSettings>) => Promise<void> }) => (
    <button data-test="notifications" onClick={() => void onSave({ sessionCompletionToast: true })}>Notifications</button>
  ),
}));

import i18n from "@/lib/i18n";
import { GeneralSection } from "./GeneralSection";

let host: HTMLDivElement;
let root: Root;
let settings: AppSettings;
beforeEach(async () => {
  vi.clearAllMocks();
  settings = {
    theme: "light", titlebar: "internal", language: "en", sidebarThreadLimit: 5,
    fontFamily: "", codeFontFamily: "", fontFile: "", codeFontFile: "",
    composerSendShortcut: "enter", thinkingAutoCollapse: true,
  } as AppSettings;
  getAppSettings.mockImplementation(async () => settings);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<GeneralSection />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("keeps fork wallpaper persistence beside upstream font and zoom settings", async () => {
  expect(host.querySelector('[data-setting-anchor="fontFamily"]')).not.toBeNull();
  expect(host.querySelector('[data-setting-anchor="codeFontFamily"]')).not.toBeNull();
  expect(host.querySelector('[data-setting-anchor="uiZoom"]')).not.toBeNull();
  settings = { ...settings, codeFontFile: "E:/concurrent-font.ttf" };
  await act(async () => host.querySelector<HTMLButtonElement>('[data-test="wallpaper"]')!.click());
  expect(updateAppSettings).toHaveBeenLastCalledWith(expect.objectContaining({
    codeFontFile: "E:/concurrent-font.ttf",
    workspaceWallpaper: expect.objectContaining({ path: "E:/wallpaper.png" }),
  }));
});

it("passes the extracted settings hook save function to completion notifications", async () => {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-test="notifications"]')!.click());
  expect(updateAppSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sessionCompletionToast: true }));
});

it("retains all three titlebar modes and compares restart against the startup mode", async () => {
  const row = host.querySelector<HTMLElement>('[data-setting-anchor="titlebar"]')!;
  const select = row.querySelector("select")!;
  expect([...select.options].map((option) => option.value)).toEqual(["internal", "native", "mac"]);
  expect(row.querySelector("button")!.disabled).toBe(true);
  await act(async () => {
    select.value = "mac";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(updateAppSettings).toHaveBeenLastCalledWith(expect.objectContaining({ titlebar: "mac" }));
  expect(row.querySelector("button")!.disabled).toBe(false);
});
