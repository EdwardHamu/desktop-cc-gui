/** The untrusted document never receives a workspace, page ID, or IPC handle. */
export interface WebSnapshot {
  stateRev: number;
  values: Record<string, unknown>;
  revisions: Record<string, number>;
}

type Fields = Record<string, unknown>;
const MAX_BYTES = 1024 * 1024 + 64 * 1024;
const TIMEOUT_MS = 15_000;
const OPERATION_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
const encoder = new TextEncoder();

function record(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(args: Fields, ...names: string[]) {
  return Object.keys(args).length === names.length && names.every(name => Object.hasOwn(args, name));
}

function string(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length <= bytes && !!value.trim() &&
    encoder.encode(value).length <= bytes;
}

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Only JSON text crosses into the host. Reject deeply nested values and
// overflowed numbers (JSON.parse("1e999") produces Infinity).
function validValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (value === null || typeof value !== "object") return true;
  return Object.values(value).every(item => validValue(item, depth + 1));
}

function validOp(op: unknown) {
  if (!record(op) || !string(op.key, 128) || !revision(op.expectedKeyRev)) return false;
  return op.op === "set"
    ? exact(op, "op", "key", "expectedKeyRev", "value") && validValue(op.value)
    : op.op === "delete" && exact(op, "op", "key", "expectedKeyRev");
}

function allowed(action: string, args: Fields) {
  switch (action) {
    case "snapshot":
      return exact(args);
    case "patch":
      return exact(args, "operationId", "ops") && typeof args.operationId === "string" &&
        OPERATION_ID.test(args.operationId) &&
        Array.isArray(args.ops) && args.ops.length > 0 && args.ops.length <= 100 &&
        args.ops.every(validOp);
    case "selection":
      return exact(args, "keys") && Array.isArray(args.keys) && args.keys.length <= 100 &&
        args.keys.every(key => string(key, 128));
    case "requestAgent":
      return exact(args, "text") && string(args.text, 8192);
    case "errors":
      return exact(args, "message") && string(args.message, 2048);
    default:
      return false;
  }
}

// Project the response as well: never relay raw backend errors, receipts,
// metadata, or a return value from a draft/selection/error handler.
function snapshot(result: unknown): WebSnapshot {
  if (!record(result) || !revision(result.stateRev) || !record(result.values) ||
    !record(result.revisions) || !Object.values(result.revisions).every(revision)) {
    throw new Error("studio_invalid_values");
  }
  return { stateRev: result.stateRev, values: result.values, revisions: result.revisions as Record<string, number> };
}

function errorCode(reason: unknown) {
  const code = reason instanceof Error ? reason.message : reason;
  return typeof code === "string" && /^(?:studio_[a-z_]{1,48}|conflict)$/.test(code)
    ? code : "studio_request_failed";
}

export function connectWebFrame(
  frame: HTMLIFrameElement,
  nonce: string,
  request: (action: string, args: Fields) => Promise<unknown>,
  onStop: () => void,
): { update: (snapshot: WebSnapshot) => void; close: () => void } {
  const source = frame.contentWindow;
  let port: MessagePort | undefined;
  let closed = false;
  let loaded = false;
  let latest: WebSnapshot | undefined;
  let lastId = 0;
  let windowStart = performance.now();
  let messages = 0;
  let bytes = 0;
  const pending = new Set<number>();
  const handshake = window.setTimeout(stop, TIMEOUT_MS);

  function close() {
    if (closed) return;
    closed = true;
    window.clearTimeout(handshake);
    pending.forEach(timer => window.clearTimeout(timer));
    pending.clear();
    window.removeEventListener("message", hello);
    frame.removeEventListener("load", load);
    if (port) {
      port.onmessage = port.onmessageerror = null;
      port.postMessage(null);
      port.close();
      port = undefined;
    }
    latest = undefined;
  }

  function stop() {
    if (closed) return;
    close();
    onStop();
  }

  function load() {
    if (loaded) stop();
    loaded = true;
  }

  function update(next: WebSnapshot) {
    if (closed || (latest && latest.stateRev >= next.stateRev)) return;
    latest = snapshot(next);
    port?.postMessage({ update: latest });
  }

  function hello(event: MessageEvent) {
    // The SDK transfers the port *out* before any user script runs. Never
    // post data/a capability back to a WindowProxy that may have navigated.
    if (closed || port || !source || event.source !== source || source !== frame.contentWindow ||
      event.origin !== "null" || !nonce || event.data !== "ccgui-web:" + nonce ||
      event.ports.length !== 1) return;
    window.removeEventListener("message", hello);
    window.clearTimeout(handshake);
    port = event.ports[0];
    port.onmessageerror = stop;
    port.onmessage = receive;
    if (latest) port.postMessage({ update: latest });
  }

  async function receive(event: MessageEvent) {
    if (closed) return;
    const raw: unknown = event.data;
    if (typeof raw !== "string" || raw.length > MAX_BYTES || event.ports.length) return stop();
    const now = performance.now();
    if (now - windowStart >= 1000) {
      windowStart = now;
      messages = bytes = 0;
    }
    const size = encoder.encode(raw).length;
    bytes += size;
    if (++messages > 60 || size > MAX_BYTES || bytes > 4 * MAX_BYTES || pending.size >= 16) return stop();

    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return stop();
    }
    if (!record(message) || !exact(message, "id", "action", "args") ||
      !revision(message.id) || message.id <= lastId) return stop();
    const { id, action, args } = message;
    lastId = id;
    if (typeof action !== "string" || !record(args) || !allowed(action, args)) {
      port?.postMessage({ id, error: "studio_invalid_request" });
      return;
    }
    const timer = window.setTimeout(stop, TIMEOUT_MS);
    pending.add(timer);
    try {
      const result = await request(action, args);
      if (closed) return;
      const value = action === "snapshot" || action === "patch" ? snapshot(result) : null;
      port?.postMessage({ id, value });
    } catch (reason) {
      port?.postMessage({ id, error: errorCode(reason) });
    } finally {
      window.clearTimeout(timer);
      pending.delete(timer);
    }
  }

  frame.addEventListener("load", load);
  window.addEventListener("message", hello);
  return { update, close };
}
