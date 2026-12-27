import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import "@/lib/i18n";
import { ConfirmDialog, ConfirmPopover } from "./dialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each(["modal", "popover"])("gives the %s confirmation its own glass background", async (kind) => {
  const root = createRoot(document.createElement("div"));
  const props = { message: "Delete?", onCancel: () => {}, onConfirm: () => {} };
  try {
    await act(async () => {
      root.render(
        kind === "modal" ? (
          <ConfirmDialog {...props} confirmLabel="Delete" />
        ) : (
          <ConfirmPopover {...props} anchor={{ x: 20, y: 20 }} />
        ),
      );
    });
    const panel = kind === "modal"
      ? document.querySelector('[role="dialog"]')?.parentElement
      : document.querySelector('dialog[role="alertdialog"]');
    expect(panel?.classList.contains("surface-frosted-strong")).toBe(true);
    expect(panel?.classList.contains("bg-background-primary-default")).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});
