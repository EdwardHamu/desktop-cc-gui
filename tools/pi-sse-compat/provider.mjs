import { compatibleFetch } from './sse.mjs';

// Explicit delegation retains method receivers, including private-field providers.
export function wrapProvider(original, state) {
  function options(model, supplied) {
    if (!state.enabled || model.api !== 'openai-responses') return supplied;
    return {
      ...supplied,
      transport: 'sse',
      fetch: compatibleFetch(supplied?.fetch ?? globalThis.fetch,
        () => state.repairs++, () => state.streams++),
    };
  }
  return {
    ...original,
    id: original.id,
    name: original.name,
    baseUrl: original.baseUrl,
    headers: original.headers,
    auth: original.auth,
    getModels: original.getModels.bind(original),
    refreshModels: original.refreshModels?.bind(original),
    filterModels: original.filterModels?.bind(original),
    fetchDeferred: original.fetchDeferred?.bind(original),
    cancelDeferred: original.cancelDeferred?.bind(original),
    stream: (model, context, supplied) => original.stream(model, context, options(model, supplied)),
    streamSimple: (model, context, supplied) => original.streamSimple(model, context, options(model, supplied)),
  };
}
