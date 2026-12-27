import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
describe("chat column alignment", () => {
  it("shows the workspace wallpaper directly behind the center panel", () => {
    const panel = source("../ChatPage.tsx").match(/<div\s+id="center-tabpanel"[^>]*>/)?.[0];
    const classes = panel?.match(/className="([^"]+)"/)?.[1].split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["relative", "bg-transparent"]));
    expect(classes).not.toContain("chat-glass-surface");
    expect(panel).not.toMatch(/surface-frosted|backdrop-blur/);
  });
  it("uses the composer maximum width for the virtual message surface", () => {
    expect(source("./MessageTimeline.tsx")).toContain('cx("chat-glass-surface rounded-2xl", centerColumnClass(wideLayout))');
    expect(source("./ConversationFooter.tsx")).toMatch(/<Composer\s+className=\{centerColumnClass\(wide\)\}/);
  });
  it("balances navigation and scrollbar space rather than shifting the center", () => {
    expect(source("./MessageAnchorRail.tsx")).toContain('MESSAGE_ANCHOR_RAIL_BAND_CLASS = "px-[72px]"');
    expect(source("./MessageTimeline.tsx")).toContain('[scrollbar-gutter:stable_both-edges]');
    expect(source("./MessageTimeline.tsx")).toContain('anchors.length > 0 ? MESSAGE_ANCHOR_RAIL_BAND_CLASS : "px-4"');
  });
  it("preserves the virtual rows' ten-pixel text insets", () => {
    expect(source("./MessageTimeline.tsx")).toMatch(/left: 10,\s+right: 10,/);
  });
  it("retains the drop hint alongside the fork's queue typography", () => {
    const footer = source("./ConversationFooter.tsx");
    expect(footer).toContain('t("chat.dropFilesHint")');
    expect(footer).toContain("conversation-footer-text ${centerColumnClass(wide)} text-text-primary");
    expect(footer).toMatch(/<MessageQueue[^>]+className=\{footerTextClass\(wideLayout\)\}/);
    expect(footer.match(/className=\{footerTextClass\(wide\)\}/g)).toHaveLength(3);
  });
});
