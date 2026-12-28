import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync("src/styles/globals.css", "utf8");
const host = '[role="tablist"] > .chat-glass-surface';
const rules = css.slice(css.indexOf(host), css.indexOf("/* Uniform border color"));

it("keeps the tab tint between the cached texture and the content without clipping drag indicators", () => {
  const tint = rules.split("}")[0];
  expect(tint).toContain(host + "::after");
  expect(tint).toContain("z-index: -1");
  expect(tint).toContain("pointer-events: none");
  expect(tint).toContain("border-radius: inherit");
  expect(rules).not.toMatch(/overflow:|backdrop-filter:|opacity:|background-image:/);
});

it("distinguishes enabled hover, selection, keyboard focus and drop targets on direct and wrapped tabs", () => {
  expect(rules).toContain(":not(:disabled, [aria-disabled=\"true\"], [data-disabled])");
  expect(rules.indexOf(":hover")).toBeGreaterThan(0);
  expect(rules.indexOf('[aria-selected="true"]')).toBeGreaterThan(rules.indexOf(":hover"));
  for (const state of ['[aria-selected="true"]', ":focus-visible"]) {
    expect(rules).toContain(host + state + "::after");
    expect(rules).toContain(host + ':has(> [role="tab"]' + state + ")::after");
  }
  expect(rules).toContain(host + '[data-drop-hover="true"]::after');
  expect(rules).toContain("prefers-reduced-motion: no-preference");
});
