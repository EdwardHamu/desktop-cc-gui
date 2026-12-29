import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { AppSettings } from "@/lib/ipc";

const { getAppSettings, updateAppSettings, chooseReplyMarkdownDirectory, updateCache, platform } = vi.hoisted(() => ({
  updateCache: vi.fn(),
  chooseReplyMarkdownDirectory: vi.fn<(title: string, reset: boolean) => Promise<string | null>>(),
  platform: { isWeb: false, IS_WINDOWS: true, pickFile: vi.fn() },
  getAppSettings: vi.fn(),
  updateAppSettings: vi.fn(async (_settings: AppSettings) => null),
}));
vi.mock("@/lib/ipc", () => ({ ipc: { getAppSettings, updateAppSettings, chooseReplyMarkdownDirectory } }));
vi.mock("@/lib/platform", () => platform);
vi.mock("@/lib/notifications", () => ({
  ensureNotificationPermission: vi.fn(),
  updateCachedNotificationPreferences: updateCache,
}));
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
  WallpaperSettings: ({ value, onChange }: {
    value: NonNullable<AppSettings["workspaceWallpaper"]>;
    onChange: (next: AppSettings["workspaceWallpaper"]) => void;
  }) => (
    <button data-test="wallpaper" onClick={() => onChange({ ...value, mode: "custom", mediaPath: "E:/wallpaper.png" })}>
      {value.mediaPath ?? "Wallpaper"}
    </button>
  ),
}));
vi.mock("./CompletionNotificationSettings", () => ({
  CompletionNotificationSettings: ({ settings, onSave }: {
    settings: AppSettings;
    onSave: (patch: Partial<AppSettings>) => Promise<void>;
  }) => (
    <button data-test="notifications" aria-pressed={!!settings.sessionCompletionToast}
      onClick={() => void onSave({ sessionCompletionToast: true })}>Notifications</button>
  ),
}));

import i18n from "@/lib/i18n";
import { GeneralSection } from "./GeneralSection";

let host: HTMLDivElement;
let root: Root;
let settings: AppSettings;
beforeEach(async () => {
  vi.clearAllMocks();
  platform.isWeb = false;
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
    workspaceWallpaper: expect.objectContaining({ mediaPath: "E:/wallpaper.png" }),
  }));
  expect(host.querySelector('[data-test="wallpaper"]')!.textContent).toBe("E:/wallpaper.png");
  expect(host.querySelector('[data-setting-anchor="chatColumnWidth"]')).not.toBeNull();
  expect(host.querySelector('[data-setting-anchor="fileTreeHideIgnored"]')).not.toBeNull();
});

it("passes the extracted settings hook save function to completion notifications", async () => {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-test="notifications"]')!.click());
  expect(updateAppSettings).toHaveBeenLastCalledWith(expect.objectContaining({ sessionCompletionToast: true }));
  expect(updateCache).toHaveBeenCalledWith({ sessionCompletionToast: true });
  expect(host.querySelector('[data-test="notifications"]')!.getAttribute("aria-pressed")).toBe("true");
});

it("does not transfer toast ownership when saving fails", async () => {
  updateAppSettings.mockRejectedValueOnce(new Error("write failed"));
  const button = host.querySelector<HTMLButtonElement>('[data-test="notifications"]')!;
  await act(async () => button.click());
  expect(updateCache).not.toHaveBeenCalled();
  expect(button.getAttribute("aria-pressed")).toBe("false");
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("write failed");
});

function directoryRow() {
  return host.querySelector<HTMLElement>('[data-setting-anchor="replyMarkdownDirectory"]')!;
}

it("selects, cancels and clears the reply directory through the native picker alone", async () => {
  const row = directoryRow();
  expect(row.previousElementSibling?.getAttribute("data-setting-anchor")).toBe("alwaysShowReplyDetails");
  expect(row.textContent).toContain(i18n.t("settings.replyMarkdownDirectoryDesc"));
  expect(row.textContent).toContain(i18n.t("settings.replyMarkdownDirectoryDefault"));
  expect(row.querySelectorAll("button")).toHaveLength(1);

  const choose = row.querySelector("button")!;
  chooseReplyMarkdownDirectory.mockResolvedValueOnce(null);
  await act(async () => choose.click());
  expect(row.textContent).toContain(i18n.t("settings.replyMarkdownDirectoryDefault"));
  expect(row.querySelector('[role="alert"]')).toBeNull();

  const path = "D:/我的文档/Markdown replies";
  chooseReplyMarkdownDirectory.mockResolvedValueOnce(path).mockResolvedValueOnce(path).mockResolvedValueOnce(null);
  await act(async () => choose.click());
  const title = i18n.t("settings.replyMarkdownDirectory");
  expect(chooseReplyMarkdownDirectory).toHaveBeenLastCalledWith(title, false);
  expect(row.textContent).toContain(path);
  expect(row.querySelector("span[title]")?.getAttribute("title")).toBe(path);

  await act(async () => choose.click()); // Native cancellation returns the previous path.
  expect(row.textContent).toContain(path);
  expect(row.querySelector('[role="alert"]')).toBeNull();
  const reset = row.querySelectorAll("button")[1]!;
  expect(reset.textContent).toBe(i18n.t("settings.replyMarkdownDirectoryReset"));
  await act(async () => reset.click());
  expect(chooseReplyMarkdownDirectory).toHaveBeenLastCalledWith(title, true);
  expect(row.textContent).toContain(i18n.t("settings.replyMarkdownDirectoryDefault"));
  expect(row.querySelectorAll("button")).toHaveLength(1);
  expect(updateAppSettings).not.toHaveBeenCalled();
});

it("keeps the saved directory on failure, allows retry and omits it from unrelated writes", async () => {
  settings = { ...settings, replyMarkdownDirectory: "/previous" };
  await act(async () => root.render(<GeneralSection key="reopened" />));
  const row = directoryRow();
  expect(row.textContent).toContain("/previous");
  chooseReplyMarkdownDirectory.mockRejectedValueOnce("access denied").mockResolvedValueOnce(null);
  const reset = row.querySelectorAll("button")[1]!;
  await act(async () => reset.click());
  expect(row.querySelector('[role="alert"]')?.textContent).toContain("access denied");
  expect(row.textContent).toContain("/previous");
  expect(reset.disabled).toBe(false);
  await act(async () => reset.click());
  expect(row.querySelector('[role="alert"]')).toBeNull();
  expect(row.textContent).toContain(i18n.t("settings.replyMarkdownDirectoryDefault"));
  expect(updateAppSettings).not.toHaveBeenCalled();

  await act(async () => host.querySelector<HTMLButtonElement>('[data-test="notifications"]')!.click());
  expect(updateAppSettings).toHaveBeenCalledTimes(1);
  expect(updateAppSettings.mock.calls[0]![0]).not.toHaveProperty("replyMarkdownDirectory");
});

it("blocks both controls while choosing and waits for persistence before reopening", async () => {
  settings = { ...settings, replyMarkdownDirectory: "/before" };
  await act(async () => root.render(<GeneralSection key="before" />));
  const pending = Promise.withResolvers<string | null>();
  chooseReplyMarkdownDirectory.mockReturnValueOnce(pending.promise);
  const [choose, reset] = directoryRow().querySelectorAll("button");
  try {
    await act(async () => {
      choose!.click();
      reset!.click(); // Before React commits the disabled state.
    });
    expect(choose!.disabled).toBe(true);
    expect(reset!.disabled).toBe(true);
    await act(async () => {
      choose!.click();
      reset!.click();
    });
    expect(chooseReplyMarkdownDirectory).toHaveBeenCalledTimes(1);
    getAppSettings.mockClear();
    await act(async () => root.render(<GeneralSection key="during" />));
    expect(getAppSettings).not.toHaveBeenCalled();
  } finally {
    settings = { ...settings, replyMarkdownDirectory: "/after" };
    await act(async () => pending.resolve("/after"));
  }
  expect(directoryRow().textContent).toContain("/after");
  expect(directoryRow().querySelector("button")!.disabled).toBe(false);
  expect(updateAppSettings).not.toHaveBeenCalled();
});

it("does not expose the native picker or a saved desktop directory on Web", async () => {
  platform.isWeb = true;
  settings = { ...settings, replyMarkdownDirectory: "/desktop-only" };
  await act(async () => root.render(<GeneralSection key="web" />));
  expect(directoryRow()).toBeNull();
  expect(host.textContent).not.toContain("/desktop-only");
  expect(chooseReplyMarkdownDirectory).not.toHaveBeenCalled();
});

it("shows browser notices without desktop-only controls on Windows Web", async () => {
  platform.isWeb = true;
  await act(async () => root.render(<GeneralSection />));
  expect(host.querySelector('[data-setting-anchor="titlebar"]')).toBeNull();
  expect(host.querySelector('[data-test="notifications"]')).toBeNull();
  expect(host.querySelector('[data-test="wallpaper"]')).toBeNull();
  expect(host.querySelector('[data-setting-anchor="notifyOnCompletion"]')).not.toBeNull();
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
