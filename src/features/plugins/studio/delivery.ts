/** Only an explicit, closed, single application block is offered. Nothing
 * from a message is interpreted as HTML or installed on receipt. */
export function studioBlock(text: string): string | null {
  if (!text.includes("```ccgui-app")) return null;
  const blocks = text.matchAll(/^```ccgui-app[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm);
  const first = blocks.next().value?.[1]?.trim();
  if (!first || first.length > 32768 || !blocks.next().done) return null;
  return first;
}
