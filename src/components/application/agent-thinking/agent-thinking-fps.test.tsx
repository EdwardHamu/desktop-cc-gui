import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { AgentThinking } from "./agent-thinking";
import { STATUS_FRAME_MS, statusStepEnd } from "@/utils/status-animation";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["wave", "spin"] as const)("samples %s only at 200ms boundaries without opacity interpolation", (variant) => {
  act(() => root.render(<AgentThinking label="Thinking" variant={variant} showTimer={false} />));
  expect(vi.getTimerCount()).toBe(0);
  const dots = [...host.querySelectorAll<HTMLElement>(".grid > .bui-agent-thinking-dot")];
  expect(dots).toHaveLength(9);
  const css = readFileSync("src/styles/globals.css", "utf8").replace(/\r\n/g, "\n");
  expect(css).toMatch(/\.bui-agent-thinking-dot \{[^}]*animation-timing-function: step-end;/);
  const pulse = css.match(/@keyframes bui-agent-thinking-dot \{([\s\S]*?)\n\}/)![1];
  const samples = [...pulse.matchAll(/([\d.]+)%\s*\{\s*opacity: ([\d.]+);/g)];
  expect(samples).toHaveLength(17);
  samples.forEach(([, position], frame) => expect(Number(position) * 32).toBe(frame * 200));

  // jsdom doesn't advance CSS animations. Replay every phase of the CSS loop
  // against the original wave/spin formula, including the wrap at 3200ms.
  dots.forEach(({ style }, i) => {
    expect(style.animationDuration).toBe("3200ms");
    const advance = -parseFloat(style.animationDelay);
    expect(advance).toBeGreaterThanOrEqual(0);
    expect(advance / 200).toBe(Math.round(advance / 200));
    const x = i % 3;
    const y = Math.floor(i / 3);
    const scalar = variant === "wave" ? (x + y) * 3 / 16 : Math.atan2(y - 1, x - 1) / (2 * Math.PI);
    for (let frame = 0; frame <= 16; frame++) {
      const behind = (frame * 200 / 640 - scalar + 1) % 1;
      const opacity = 0.12 + 0.88 * Math.max(0, 1 - behind / 0.3) ** 1.5;
      expect(Number(samples[(frame + advance / 200) % 16][2])).toBeCloseTo(opacity, 4);
    }
  });
  act(() => root.render(null));
  expect(vi.getTimerCount()).toBe(0);
});

it("refreshes elapsed time every 500ms and still uses wall time", () => {
  act(() => root.render(<AgentThinking label="Thinking" variant="stars" startedAt={8000} />));
  expect(host.textContent).toContain("2.0s");
  act(() => vi.advanceTimersByTime(499));
  expect(host.textContent).toContain("2.0s");
  act(() => vi.advanceTimersByTime(1));
  expect(host.textContent).toContain("2.5s");
});

it("does not run the dot timer for reduced motion", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  act(() => root.render(<AgentThinking label="Thinking" showTimer={false} />));
  expect(vi.getTimerCount()).toBe(0);
  const css = readFileSync("src/styles/globals.css", "utf8");
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.bui-agent-thinking-label[^}]*\}\s*\.bui-agent-thinking-dot\s*\{\s*animation: none;/);
});

it("aligns staggered stars to the same 200ms frame grid", () => {
  act(() => root.render(<AgentThinking label="Thinking" variant="stars" showTimer={false} />));
  const stars = [...host.querySelectorAll<SVGElement>(".bui-agent-thinking-star")];
  expect(stars.map((el) => el.style.animationDelay)).toEqual(["0ms", "200ms", "400ms", "600ms", "800ms"]);
  expect(stars.every((el) => el.style.animationDuration === "1.4s")).toBe(true);
});

it("uses five samples per second for CSS timelines, not five steps per keyframe segment", () => {
  const css = readFileSync("src/styles/globals.css", "utf8").replace(/\r\n/g, "\n");
  expect(css).toContain("ai-chat-text-shimmer 2.6s steps(13, end)");
  expect(css).toContain("animation-timing-function: steps(6, end)");
  expect(css).toContain("sidebar-thread-status-heartbeat 1s step-end infinite");
  const star = css.match(/@keyframes bui-agent-thinking-star \{([\s\S]*?)\n\}/)![1];
  const positions = [...star.matchAll(/([\d.]+)%/g)].map((m) => Number(m[1]));
  expect(positions).toHaveLength(8);
  for (let i = 1; i < positions.length; i++) expect((positions[i] - positions[i - 1]) * 14).toBeCloseTo(200, 3);
  expect(css).toContain(".sidebar-thread-status-processing {\n    animation: none;");
});

it("holds the short status-toast animation until its 200ms final frame", () => {
  expect(STATUS_FRAME_MS).toBe(200);
  expect([0, 0.1, 0.5, 0.99].map(statusStepEnd)).toEqual([0, 0, 0, 0]);
  expect(statusStepEnd(1)).toBe(1);
});
