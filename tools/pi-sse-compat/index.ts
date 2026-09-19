import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { wrapProvider } from './provider.mjs';

/** Pi 0.85.1+: provider-scoped SSE framing compatibility, no global fetch patch. */
export default function sseCompatibility(pi: ExtensionAPI) {
  const targets = new Set(
    (process.env.PI_SSE_COMPAT_PROVIDERS ?? 'jizhi-gpt').split(',').map(s => s.trim()).filter(Boolean),
  );
  const installed = new Set<string>();
  const state = { enabled: true, repairs: 0, streams: 0 };
  function install(ctx: ExtensionContext) {
    for (const id of targets) {
      if (installed.has(id)) continue;
      const original = ctx.modelRegistry.getProvider(id);
      if (!original) continue;
      // The full provider overload preserves auth, catalog and both stream paths.
      // Pi owns registration cleanup during extension reload; do not unregister
      // here, which could delete a provider installed later by another extension.
      pi.registerProvider(wrapProvider(original, state));
      installed.add(id);
    }
  }
  pi.on('session_start', (_event, ctx) => install(ctx));
  pi.on('model_select', (_event, ctx) => install(ctx));
  pi.registerCommand('sse-compat', {
    description: 'SSE compatibility: status | on | off (next request)',
    handler: async (args, ctx) => {
      const action = args.trim() || 'status';
      if (!['status', 'on', 'off'].includes(action)) {
        if (ctx.hasUI) ctx.ui.notify('Usage: /sse-compat [status|on|off]', 'warning');
        return;
      }
      if (action === 'on') { state.enabled = true; install(ctx); }
      if (action === 'off') state.enabled = false;
      const missing = [...targets].filter(id => !installed.has(id));
      const message = `SSE compatibility ${state.enabled ? 'ON' : 'OFF'}; providers: ${[...installed].join(', ') || '(none)'}; streams: ${state.streams}; inserted separators: ${state.repairs}${missing.length ? `; not found: ${missing.join(', ')}` : ''}`;
      if (ctx.hasUI) ctx.ui.notify(message, missing.length ? 'warning' : 'info');
      // Never write to stdout: it may carry Pi's JSON/RPC protocol.
    },
  });
}
