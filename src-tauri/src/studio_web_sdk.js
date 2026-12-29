// Inlined only into a saved page's isolated run copy. Create the private
// channel before the first page script; never accept a port from window.
(() => {
  "use strict";
  const script = document.currentScript;
  const { port1: port, port2 } = new MessageChannel();
  parent.postMessage("ccgui-web:" + script.dataset.run, "*", [port2]);
  script.remove();

  let closed = false;
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  let latest;
  let seen;

  function close() {
    if (closed) return;
    closed = true;
    port.postMessage(null);
    port.close();
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(new Error("studio_disconnected"));
    }
    pending.clear();
    listeners.clear();
  }
  addEventListener("pagehide", close, { capture: true, once: true });
  port.onmessageerror = close;
  port.onmessage = ({ data }) => {
    if (!data) return close();
    if (data.update) return accept(data.update);
    const task = pending.get(data.id);
    if (!task) return;
    pending.delete(data.id);
    clearTimeout(task.timer);
    if (data.error) task.reject(new Error(data.error));
    else task.resolve(data.value);
  };

  async function call(action, args) {
    if (closed) throw new Error("studio_disconnected");
    if (pending.size >= 16) throw new Error("studio_limit");
    const id = ++seq;
    const raw = JSON.stringify({ id, action, args }, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value) ||
          ["undefined", "symbol", "function"].includes(typeof value)) {
        throw new TypeError("studio_invalid_values");
      }
      return value;
    });
    if (new TextEncoder().encode(raw).length > 1088 * 1024) throw new Error("studio_limit");
    return new Promise((resolve, reject) => {
      port.postMessage(raw);
      pending.set(id, { resolve, reject, timer: setTimeout(close, 20_000) });
    });
  }

  function notify(cb) {
    seen = latest;
    try {
      cb(structuredClone(latest));
    } catch (error) {
      report(error);
    }
  }

  function accept(snapshot) {
    if (latest && snapshot.stateRev <= latest.stateRev) return;
    latest = snapshot;
    for (const cb of [...listeners]) {
      if (listeners.has(cb)) notify(cb);
    }
  }

  async function read(action, args) {
    accept(await call(action, args));
    seen = latest;
    return structuredClone(latest);
  }

  function get() {
    return read("snapshot", {});
  }

  function watch(cb) {
    if (closed) throw new Error("studio_disconnected");
    if (typeof cb !== "function") throw new TypeError("studio_invalid_request");
    listeners.add(cb);
    if (latest) notify(cb);
    else if (listeners.size === 1) call("snapshot", {}).then(accept).catch(report);
    return () => listeners.delete(cb);
  }

  async function patch(ops) {
    // Do not silently rebase a stale edit on a push the page never saw.
    // Only get(), delivered watches and patch replies advance this baseline.
    if (!seen && ops.some(op => op.expectedKeyRev === undefined)) await get();
    // crypto.randomUUID isn't available in every opaque-origin webview.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const operationId = Array.from(bytes, (n, i) =>
      ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
    return read("patch", {
      operationId,
      ops: ops.map(op => ({
        ...op,
        expectedKeyRev: op.expectedKeyRev !== undefined ? op.expectedKeyRev :
          Object.hasOwn(seen.revisions, op.key) ? seen.revisions[op.key] : 0,
      })),
    });
  }

  window.ccgui = {
    state: { get, watch, patch },
    selection: { set: keys => call("selection", { keys }) },
    requestAgent: text => call("requestAgent", { text }),
  };

  // Diagnostics are untrusted text. Never serialize arbitrary objects, stack
  // traces, resource URLs, or the entire console argument list.
  const reported = new Set();
  let since = performance.now();
  function report(error) {
    if (closed) return;
    if (performance.now() - since >= 10_000) {
      reported.clear();
      since = performance.now();
    }
    if (reported.size >= 5) return;
    const text = error instanceof Error ? error.message : error;
    if (typeof text !== "string" || !text.trim()) return;
    const message = Array.from(text.slice(0, 1024)).slice(0, 512).join("");
    if (reported.has(message)) return;
    reported.add(message);
    call("errors", { message }).catch(() => {});
  }
  addEventListener("error", event => report(event.message));
  addEventListener("unhandledrejection", event => report(event.reason));
  addEventListener("securitypolicyviolation", event => report("CSP: " + event.effectiveDirective));
  const original = console.error.bind(console);
  console.error = (...args) => {
    original(...args);
    report(args[0]);
  };
})();
