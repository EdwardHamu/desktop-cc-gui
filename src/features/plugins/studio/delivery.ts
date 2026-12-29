export const MAX_WEB_MIB = 10;
export const MAX_WEB_BYTES = MAX_WEB_MIB * 1024 * 1024;

type StudioDelivery = { kind: "data" | "web"; text: string };

function deliveryFor(tag: string, source: string): StudioDelivery | null {
  if (tag === "ccgui-app") {
    const text = source.trim();
    return text && text.length <= 32768 ? { kind: "data", text } : null;
  }

  if (source.length > MAX_WEB_BYTES || new TextEncoder().encode(source).length > MAX_WEB_BYTES) return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  // Ordinary HTML examples need a document boundary; explicit web drafts may be fragments.
  if (tag === "html" && (!/^(?:<!doctype\s+html\b|<html(?=[\s>]))/i.test(trimmed) || !/<\/html\s*>$/i.test(trimmed))) {
    return null;
  }
  return { kind: "web", text: source };
}

/** Scan fences as text only. Never render the source or offer an example nested
 * in a larger code block. A second delivery, even unfinished, is ambiguous. */
export function studioDelivery(text: string): StudioDelivery | null {
  if (!text.includes("```") && !text.includes("~~~")) return null;
  let open: { fence: string; tag: string; start: number } | undefined;
  let result: StudioDelivery | null = null;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const fence = match[1];
    const info = match[2].trim().toLowerCase();
    const tag = info === "ccgui-app" || info === "ccgui-web" || info === "html" ? info : "";
    if (!open) {
      if (tag && result) return null;
      open = { fence, tag, start: match.index + match[0].length };
    } else if (!info && fence.startsWith(open.fence)) {
      if (open.tag) {
        const source = text.slice(open.start, match.index).replace(/\r?\n$/, "");
        result = deliveryFor(open.tag, source);
        if (!result) return null;
      }
      open = undefined;
    } else if (open.tag && tag) {
      return null;
    }
  }
  return result;
}

export function studioBlock(text: string): string | null {
  const delivery = studioDelivery(text);
  return delivery?.kind === "data" ? delivery.text : null;
}
