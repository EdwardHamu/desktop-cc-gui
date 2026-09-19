// Deliberately Responses-specific: this is not a generic SSE reformatter.
const LIMIT = 16 * 1024 * 1024;

function responseType(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      && typeof value.type === 'string' && value.type.startsWith('response.')
      ? value.type : undefined;
  } catch { return undefined; }
}

/** Insert missing blank lines, never change JSON payloads. */
export function repairSSE(onRepair = () => {}) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';
  let lastEnding = '\n';
  let event = '';
  let parts = [];
  let size = 0;
  let depth = 0;
  let started = false;
  let quoted = false;
  let escaped = false;
  let invalid = false;
  let cachedType;
  let checked = false;
  function reset() {
    event = ''; parts = []; size = 0; depth = 0; started = false;
    quoted = false; escaped = false; invalid = false;
    cachedType = undefined; checked = false;
  }
  function type() {
    if (invalid || !started || quoted || depth !== 0) return undefined;
    if (!checked) { cachedType = responseType(parts.join('\n')); checked = true; }
    return cachedType;
  }
  function append(value) {
    size += value.length + 1;
    if (size > LIMIT) throw new Error('SSE compatibility event exceeds 16 MiB character limit');
    parts.push(value);
    checked = false;
    // Structural scan avoids repeatedly JSON-parsing a growing multiline value.
    for (const ch of value + '\n') {
      if (invalid) break;
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (!started) {
        if (/\s/u.test(ch)) continue;
        if (ch !== '{') { invalid = true; break; }
        started = true; depth = 1;
      } else if (depth === 0) {
        if (!/\s/u.test(ch)) invalid = true;
      } else if (ch === '"') quoted = true;
      else if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
    }
  }
  function line(text, ending, output) {
    if (text.length > LIMIT) throw new Error('SSE compatibility line exceeds 16 MiB character limit');
    if (!text) { reset(); output.push(ending); return; }
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    const previous = type();
    // A repeated Responses event header after a matching complete JSON object.
    // Require an earlier event header; a lone legal trailing event field stays intact.
    const nextEvent = field === 'event' && event === previous && !!previous
      && value.startsWith('response.');
    // Some gateways omit both the separator and event header. Only split complete
    // Responses objects (or the terminal marker), never arbitrary data lines.
    const nextData = field === 'data' && !!previous
      && (!!responseType(value) || value === '[DONE]');
    if (nextEvent || nextData) { output.push(lastEnding); reset(); onRepair(); }
    if (field === 'event') event = value;
    if (field === 'data') append(value);
    output.push(text, ending);
    if (ending) lastEnding = ending;
  }
  function consume(text, final = false) {
    pending += text;
    const output = [];
    let start = 0;
    for (let i = 0; i < pending.length; i++) {
      const ch = pending[i];
      if (ch !== '\n' && ch !== '\r') continue;
      if (ch === '\r' && i === pending.length - 1 && !final) break;
      const end = i + (ch === '\r' && pending[i + 1] === '\n' ? 2 : 1);
      line(pending.slice(start, i), pending.slice(i, end), output);
      i = end - 1; start = end;
    }
    pending = pending.slice(start);
    if (pending.length > LIMIT) throw new Error('SSE compatibility line exceeds 16 MiB character limit');
    if (final && pending) { line(pending, '', output); pending = ''; }
    return encoder.encode(output.join(''));
  }
  return new TransformStream({
    transform(chunk, controller) {
      const bytes = consume(decoder.decode(chunk, { stream: true }));
      if (bytes.length) controller.enqueue(bytes);
    },
    flush(controller) {
      const bytes = consume(decoder.decode(), true);
      if (bytes.length) controller.enqueue(bytes);
    },
  });
}

/** Preserve the caller's transport, signal, authentication and SDK retry policy. */
export function compatibleFetch(fetchImpl, onRepair = () => {}, onStream = () => {}) {
  return async function (input, init) {
    const response = await fetchImpl(input, init);
    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!response.ok || !response.body || mime !== 'text/event-stream') return response;
    onStream();
    const headers = new Headers(response.headers);
    // fetch supplies decoded bytes; the transformed stream has a new wire length.
    headers.delete('content-length');
    headers.delete('content-encoding');
    const transformed = new Response(response.body.pipeThrough(repairSSE(onRepair)), {
      status: response.status, statusText: response.statusText, headers,
    });
    // Response constructor does not retain these useful fetch metadata fields.
    for (const key of ['url', 'redirected', 'type']) {
      Object.defineProperty(transformed, key, { value: response[key] });
    }
    return transformed;
  };
}
