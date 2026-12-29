import { describe, expect, it } from "vitest";
import { studioBlock } from "./delivery";

describe("Studio deliveries", () => {
  const block = '```ccgui-app\r\n{"name":"试验"}\r\n```';
  it("offers a single complete block, even when surrounded by prose", () => {
    expect(studioBlock("说明\n" + block + "\n预览")).toBe('{"name":"试验"}');
  });
  it.each(["```json\n{}\n```", block.slice(0, -1), block + "\n" + block, block.replace("试验", "a".repeat(32769))])(
    "ignores unrelated, partial, ambiguous or oversized input %#",
    text => expect(studioBlock(text)).toBeNull(),
  );
});
