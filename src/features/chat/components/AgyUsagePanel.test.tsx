import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { ipc, type AgyQuotaBucket, type AgySnapshot } from "@/lib/ipc";
import { AgyUsagePanel } from "./AgyUsagePanel";

vi.mock("@/lib/ipc", () => ({ ipc: { agyQuota: vi.fn(), agySnapshot: vi.fn() } }));

const quota = vi.mocked(ipc.agyQuota);
const snapshot = vi.mocked(ipc.agySnapshot);
const start = Date.parse("2026-12-28T02:00:00Z");
let host: HTMLDivElement;
let root: Root;

function bucket(remainingFraction: number, window: AgyQuotaBucket["window"] = "5h"): AgyQuotaBucket {
  return {
    id: "gemini-" + window,
    group: "Gemini",
    window,
    remainingFraction,
    resetTime: new Date(start + (window === "weekly" ? 168 : 1) * 3_600_000).toISOString(),
  };
}

async function show(
  workspacePath: string,
  sessionId: string | null = null,
  running = false,
  reading?: Partial<AgySnapshot>,
  onSnapshotPercent?: (value: number | null) => void,
) {
  await act(async () => {
    root.render(
      <StrictMode>
        <AgyUsagePanel workspacePath={workspacePath} sessionId={sessionId} running={running}
          reading={reading} onSnapshotPercent={onSnapshotPercent} />
      </StrictMode>,
    );
  });
}

async function close() {
  await act(async () => { root.render(null); });
}

function refreshButton() {
  return host.querySelector<HTMLButtonElement>('button[aria-label="Refresh quota"]')!;
}

function snapshotButton() {
  return Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Load plan and context snapshot"),
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  vi.setSystemTime(start);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  quota.mockReset().mockResolvedValue([]);
  snapshot.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("AgyUsagePanel quota", () => {
  it("deduplicates pending opens even without a session; binds remaining to the right window", async () => {
    const first = Promise.withResolvers<AgyQuotaBucket[]>();
    quota.mockReturnValueOnce(first.promise);
    await show("/new");
    expect(refreshButton().disabled).toBe(true);
    expect(snapshotButton()).toBeUndefined();
    await close();
    await show("/new");
    expect(quota).toHaveBeenCalledExactlyOnceWith("/new");
    await act(async () => { first.resolve([bucket(0.375, "weekly"), bucket(0)]); });

    const values = Array.from(host.querySelectorAll('[role="progressbar"]'), (row) =>
      [row.getAttribute("aria-label"), row.getAttribute("aria-valuenow")],
    );
    expect(values).toHaveLength(2);
    expect(values).toContainEqual(["Gemini · Weekly", "37.5"]);
    expect(values).toContainEqual(["Gemini · 5 hours", "0"]);
    expect(host.textContent).toContain("Resets in 7d 0h");
    expect(host.textContent).toContain("37.5%");
    expect(host.textContent).toContain("0%");
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("marks cached values stale after five minutes; reopening retries without clearing them", async () => {
    const second = Promise.withResolvers<AgyQuotaBucket[]>();
    quota.mockResolvedValueOnce([bucket(0.4)]).mockReturnValueOnce(second.promise);
    await show("/ttl");
    await close();
    vi.setSystemTime(start + 299_000);
    await show("/ttl", "id");
    expect(quota).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("stale");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(host.textContent).toContain("stale");
    expect(quota).toHaveBeenCalledTimes(1);
    await close();
    await show("/ttl");
    expect(quota).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("40%");
    await act(async () => { second.reject(new Error("private CLI diagnostics")); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load quota");
    expect(host.textContent).not.toContain("private");
    expect(host.textContent).toContain("40%");
    quota.mockResolvedValueOnce([bucket(0.25)]);
    await act(async () => refreshButton().click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("stale");
    expect(host.textContent).toContain("25%");
  });

  it("marks even fresh results stale on manual failure and retries on reopen", async () => {
    quota.mockResolvedValueOnce([bucket(0.35)]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([bucket(0.3)]);
    await show("/manual");
    await act(async () => refreshButton().click());
    expect(host.textContent).toContain("35%");
    expect(host.textContent).toContain("stale");
    await close();
    await show("/manual");
    expect(quota).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("30%");
    expect(host.textContent).not.toContain("stale");
  });

  it("does not poll or refill an expired window; stops its display clock on close", async () => {
    quota.mockResolvedValueOnce([{ ...bucket(0), resetTime: "2026-12-28T10:00:02+08:00" }]);
    await show("/reset");
    expect(host.textContent).toContain("Resets in 2");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(host.textContent).toContain("Resets in 1");
    act(() => { vi.advanceTimersByTime(1000); });
    expect(host.textContent).toContain("Reset due");
    expect(host.textContent).toContain("0%");
    expect(host.textContent).not.toContain("100%");
    expect(quota).toHaveBeenCalledTimes(1);
    await close();
    expect(vi.getTimerCount()).toBe(0);
    await show("/reset");
    expect(quota).toHaveBeenCalledTimes(2);
  });

  it("isolates late results by workspace and bounds successful entries", async () => {
    const slow = Promise.withResolvers<AgyQuotaBucket[]>();
    quota.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([bucket(0.8)]);
    await show("/slow");
    await show("/other");
    await act(async () => { slow.resolve([bucket(0.2)]); });
    expect(host.textContent).toContain("80%");
    expect(host.textContent).not.toContain("20%");
    await show("/slow");
    expect(host.textContent).toContain("20%");
    expect(quota).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 16; i++) await show("/evict-" + i);
    await show("/slow");
    expect(quota).toHaveBeenCalledTimes(19);
  });
});

describe("AgyUsagePanel ACP snapshot", () => {
  it("shows one contextual reading with live, last-read and transient snapshot sources", async () => {
    quota.mockResolvedValueOnce([bucket(0.1), bucket(0.8, "weekly")]);
    const reading = { tier: "Pro", used: 17614, size: 1048576 };
    await show("/live", null, true, { tier: "Pro" });
    expect(host.textContent).toContain("Plan · livePro");
    expect(host.querySelectorAll('[role="progressbar"]')).toHaveLength(2);
    await show("/live", "a", true, reading);
    expect(host.textContent).toContain("ACP context · live");
    expect(host.textContent).toContain("17,614 / 1,048,576 (1.68%)");
    expect(snapshotButton()).toBeUndefined();
    expect(snapshot).not.toHaveBeenCalled();

    const ring = vi.fn();
    await show("/live", "a", false, reading, ring);
    expect(host.textContent).toContain("Plan · last readPro");
    expect(host.textContent).toContain("ACP context · last read");
    expect(host.textContent).not.toContain("· live");
    expect(host.querySelectorAll('[role="progressbar"]')).toHaveLength(3);
    snapshot.mockResolvedValueOnce({ tier: null, used: 0, size: 8192 });
    await act(async () => snapshotButton()!.click());
    expect(host.textContent).toContain("0 / 8,192 (0%)");
    expect(host.textContent).toContain("Plan · last readPro");
    expect(host.textContent).not.toContain("1.68%");
    expect(host.querySelectorAll('[role="progressbar"]')).toHaveLength(3);
    expect(ring).toHaveBeenLastCalledWith(0);
    await show("/live", "a", true, { tier: "Next" }, ring);
    expect(ring).toHaveBeenLastCalledWith(null);
    expect(host.textContent).not.toMatch(/8,192|Pro/);
    expect(quota).toHaveBeenCalledTimes(1);
  });

  it("reads only on its own action and shows partial results without invented usage or costs", async () => {
    snapshot.mockRejectedValueOnce(new Error("private replay"))
      .mockResolvedValueOnce({ tier: "Pro", used: null, size: null })
      .mockResolvedValueOnce({ tier: null, used: 0, size: 512000 })
      .mockResolvedValueOnce({ tier: null, used: null, size: null });
    await show("/idle", "a", true);
    expect(snapshotButton()).toBeUndefined();
    await show("/idle", "a");
    await act(async () => refreshButton().click());
    expect(quota).toHaveBeenCalledTimes(2);
    expect(snapshot).not.toHaveBeenCalled();
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    await act(async () => snapshotButton()!.click());
    expect(snapshot).toHaveBeenCalledExactlyOnceWith("/idle", "a");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
    expect(host.textContent).not.toContain("private");
    await act(async () => snapshotButton()!.click());
    expect(host.textContent).toContain("Pro");
    expect(host.textContent).not.toContain("ACP context snapshot");
    await act(async () => snapshotButton()!.click());
    expect(host.textContent).toContain("0 / 512,000 (0%)");
    expect(host.textContent).not.toMatch(/Pro|USD|\$/);
    await act(async () => snapshotButton()!.click());
    expect(host.textContent).toContain("No plan or context");
    expect(host.textContent).not.toContain("512,000");
  });

  it.each(["turn", "session", "workspace", "close"])("discards late ACP replies across a %s change", async (change) => {
    const old = Promise.withResolvers<AgySnapshot>();
    snapshot.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ tier: "Current", used: 17614, size: 1048576 });
    await show("/acp-" + change, "same");
    await act(async () => snapshotButton()!.click());
    if (change === "turn") await show("/acp-" + change, "same", true);
    if (change === "session") await show("/acp-" + change, "other");
    if (change === "workspace") await show("/different", "same");
    if (change === "close") await close();
    await show("/acp-" + change, "same");
    expect(snapshot).toHaveBeenCalledTimes(1);
    await act(async () => snapshotButton()!.click());
    await act(async () => { old.resolve({ tier: "Previous", used: 11, size: 99 }); });
    expect(host.textContent).toContain("Current");
    expect(host.textContent).toContain("17,614 / 1,048,576 (1.68%)");
    const bar = host.querySelector('[role="progressbar"][aria-label="ACP context snapshot"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("1.68");
    expect(host.textContent).not.toContain("Previous");
  });
});
