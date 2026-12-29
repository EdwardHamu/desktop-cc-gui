import { describe, expect, it } from "vitest";
import { studioBlock, studioDelivery } from "./delivery";

describe("Studio deliveries", () => {
  const block = '```ccgui-app\r\n{"name":"试验"}\r\n```';
  it("offers a single complete block, even when surrounded by prose", () => {
    expect(studioBlock("说明\n" + block + "\n预览")).toBe('{"name":"试验"}');
  });
  it.each(["```json\n{}\n```", block.slice(0, -1), block + "\n" + block, block.replace("试验", "a".repeat(32769))])(
    "ignores unrelated, partial, ambiguous or oversized input %#",
    text => expect(studioBlock(text)).toBeNull(),
  );

  const web = (source: string, tag = "ccgui-web") => "```" + tag + "\r\n" + source + "\r\n```";
  const fragment = "  <main>网页</main>\r\n<script>demo()</script> ";
  const page = '<html lang="zh"><body>内容</body></html>';
  it("extracts only source and preserves its whitespace and line endings", () => {
    const message = "说明\n" + web(fragment) + "\n结束";
    expect(studioDelivery(message)).toEqual({ kind: "web", text: fragment });
    expect(studioBlock(message)).toBeNull();
  });

  it.each([page, "<!DOCTYPE html>\n" + page])("recognizes complete html documents %#", source => {
    expect(studioDelivery(web(source, "html"))).toEqual({ kind: "web", text: source });
  });

  it.each([
    web("  "), web(fragment).slice(0, -1), web(fragment, "html"),
    web("<!doctype html><html><body>", "html"), web(page, "xml"),
    "````markdown\n" + web(page) + "\n````",
    web(page) + "\n" + web(page), web(page) + "\n" + web(page, "html"),
    block + "\n" + web(page), web(page, "html") + "\n" + block,
    block + "\n```ccgui-web\n" + page, "```ccgui-app\n{}\n" + web(page),
  ])("rejects incomplete, nested or conflicting deliveries %#", message => {
    expect(studioDelivery(message)).toBeNull();
    expect(studioBlock(message)).toBeNull();
  });

  it("limits the source to 10 MiB of UTF-8, not UTF-16 units", () => {
    const source = "🌍".repeat(10 * 1024 * 1024 / 4);
    expect(studioDelivery(web(source))?.text).toBe(source);
    expect(studioDelivery(web(source + "x"))).toBeNull();
    expect(studioDelivery(web(" ".repeat(10 * 1024 * 1024) + page, "html"))).toBeNull();
  });
});
