import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import "@/lib/i18n";
import { useTerminalStore } from "./store";
import { TerminalDock } from "./TerminalDock";

vi.mock("./TerminalView", () => ({ TerminalView: () => null }));

it("frosts terminal rows, not the separate close and new controls", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const closeTab = vi.fn();
  const newTab = vi.fn();
  useTerminalStore.setState({
    open: true,
    tabsByWorkspace: { ws: [{ id: "a" }, { id: "b" }] },
    activeByWorkspace: { ws: "a" },
    closeTab,
    newTab,
  });
  try {
    await act(async () => root.render(<TerminalDock workspacePath="ws" />));
    const list = host.querySelector('[role="tablist"]')!;
    const rows = list.querySelectorAll(':scope > [role="presentation"].chat-glass-surface.relative');
    expect(rows).toHaveLength(2);
    expect(list.querySelectorAll(".chat-glass-surface")).toHaveLength(rows.length);
    const tab = rows[1].querySelector<HTMLElement>('[role="tab"]')!;
    expect(tab.getAttribute("aria-selected")).toBe("false");
    await act(async () => tab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(tab.getAttribute("aria-selected")).toBe("true");
    await act(async () => rows[1].querySelector("button")!.click());
    expect(closeTab).toHaveBeenCalledWith("ws", "b");
    await act(async () => list.querySelector<HTMLButtonElement>(":scope > button")!.click());
    expect(newTab).toHaveBeenCalledWith("ws");
  } finally {
    await act(async () => root.unmount());
    useTerminalStore.setState(useTerminalStore.getInitialState(), true);
  }
});
