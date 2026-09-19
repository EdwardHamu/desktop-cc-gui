import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { repairSSE, compatibleFetch } from './sse.mjs';
import { wrapProvider } from './provider.mjs';

const enc = new TextEncoder();
const a = { type: 'response.created', response: { id: 'r1' } };
const b = { type: 'response.output_text.delta', delta: '中文🙂 \\" data: {}\n' };
const c = { type: 'response.function_call_arguments.delta', delta: '{"x":' };
const event = obj => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n`;
const merged = event(a) + ': ping\n' + event(b) + event(c) + '\n';
const fixed = event(a) + ': ping\n\n' + event(b) + '\n' + event(c) + '\n';
function source(bytes, cuts = []) {
  const ends = [...cuts, bytes.length]; let start = 0;
  return new ReadableStream({ pull(controller) {
    if (!ends.length) return controller.close();
    const end = ends.shift(); controller.enqueue(bytes.slice(start, end)); start = end;
  } });
}
async function repair(text, cuts = []) {
  let repairs = 0;
  const stream = source(enc.encode(text), cuts).pipeThrough(repairSSE(() => repairs++));
  return { text: await new Response(stream).text(), repairs };
}

test('merged Responses headers, heartbeat, Unicode and tool arguments', async () => {
  assert.deepEqual(await repair(merged), { text: fixed, repairs: 2 });
});
test('every possible two-chunk byte boundary, including inside UTF-8', async () => {
  for (let i = 1; i < enc.encode(merged).length; i++) {
    assert.equal((await repair(merged, [i])).text, fixed, `cut ${i}`);
  }
});
for (const ending of ['\n', '\r\n', '\r']) {
  test(`normal stream unchanged with ${JSON.stringify(ending)} and one-byte chunks`, async () => {
    const text = (event(a) + '\n: ping\n\n' + event(b) + '\n').replaceAll('\n', ending);
    const bytes = enc.encode(text);
    assert.deepEqual(await repair(text, Array.from({ length: bytes.length - 1 }, (_, i) => i + 1)), { text, repairs: 0 });
  });
  test(`repair merged stream with ${JSON.stringify(ending)}`, async () => {
    const text = merged.replaceAll('\n', ending);
    const result = await repair(text, Array.from({ length: enc.encode(text).length - 1 }, (_, i) => i + 1));
    assert.equal(result.repairs, 2);
    assert.equal(result.text.replaceAll('\r\n', '\n').replaceAll('\r', '\n'), fixed);
  });
}
test('legal multiline JSON plus comments and event metadata remains unchanged', async () => {
  const text = 'id: 3\nretry: 1000\nevent: response.created\ndata: {\n: ping\ndata: "type": "response.created",\ndata: "response": {"id":"x"}\ndata: }\n\n';
  assert.deepEqual(await repair(text), { text, repairs: 0 });
});
test('completed multiline JSON followed by merged event is repaired', async () => {
  const text = 'event: response.created\ndata: {\ndata: "type":"response.created"\ndata: }\n' + event(b) + '\n';
  assert.equal((await repair(text)).repairs, 1);
});
test('data-only complete Responses objects and DONE marker', async () => {
  const text = `data: ${JSON.stringify(a)}\ndata: ${JSON.stringify(b)}\ndata: [DONE]\n\n`;
  assert.deepEqual(await repair(text), {
    text: `data: ${JSON.stringify(a)}\n\ndata: ${JSON.stringify(b)}\n\ndata: [DONE]\n\n`, repairs: 2,
  });
});
for (const [name, text] of [
  ['ordinary multiline text', 'data: hello\ndata: world\n\n'],
  ['JSON without Responses type', 'data: {"a":1}\ndata: {"b":2}\n\n'],
  ['JSON in one data line', `data: ${JSON.stringify(a)} ${JSON.stringify(b)}\n\n`],
  ['trailing event field', `data: ${JSON.stringify(a)}\nevent: response.created\n\n`],
  ['incomplete JSON', 'event: response.created\ndata: {"type":"response.created",\nevent: response.completed\ndata: broken\n\n'],
  ['unterminated EOF', event(a).trimEnd()],
  ['blank data line', 'data:\ndata:\n\n'],
]) test(`${name} is not guessed or silently fixed`, async () => {
  assert.deepEqual(await repair(text), { text, repairs: 0 });
});
test('UTF-8 BOM is removed as required by SSE decoding', async () => {
  assert.equal((await repair('\uFEFF' + merged)).text, fixed);
});
test('successful SSE wrapper preserves request identity, signal, status and headers', async () => {
  const controller = new AbortController(); const init = { signal: controller.signal };
  let streams = 0; let repairs = 0;
  const fetcher = compatibleFetch(async (input, supplied) => {
    assert.equal(input, 'https://invalid.example/responses'); assert.equal(supplied, init);
    return new Response(merged, { status: 200, headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'x-request-id': 'test',
      'content-length': '123', 'content-encoding': 'gzip',
    } });
  }, () => repairs++, () => streams++);
  const response = await fetcher('https://invalid.example/responses', init);
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-request-id'), 'test');
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(await response.text(), fixed); assert.equal(streams, 1); assert.equal(repairs, 2);
});
for (const [status, mime] of [[200, 'application/json'], [400, 'text/event-stream'], [429, 'application/json'], [500, 'text/event-stream']]) {
  test(`non-success/non-SSE ${status} ${mime} passes through unchanged`, async () => {
    const response = new Response('original', { status, headers: { 'content-type': mime } });
    assert.equal(await compatibleFetch(async () => response)('test'), response);
  });
}
test('body-less response passes through unchanged', async () => {
  const response = new Response(null, { status: 204 });
  assert.equal(await compatibleFetch(async () => response)('test'), response);
});
test('network and body errors propagate, no extension retry', async () => {
  const error = new Error('synthetic network failure'); let calls = 0;
  await assert.rejects(compatibleFetch(async () => { calls++; throw error; })('test'), e => e === error);
  assert.equal(calls, 1);
  const body = new ReadableStream({ start(c) { c.error(error); } });
  const response = await compatibleFetch(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))('test');
  await assert.rejects(response.text(), e => e === error);
});
test('consumer cancellation reaches the source', async () => {
  let cancelReason;
  const body = new ReadableStream({ cancel(reason) { cancelReason = reason; } });
  const response = await compatibleFetch(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))('test');
  await response.body.cancel('stop');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelReason, 'stop');
});
test('upstream AbortError is propagated', async () => {
  const abort = new DOMException('synthetic cancellation', 'AbortError');
  const body = new ReadableStream({ start(c) { c.error(abort); } });
  const response = await compatibleFetch(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }))('test');
  await assert.rejects(response.text(), e => e === abort);
});
test('does not wait for EOF to deliver repaired events', async () => {
  let upstream;
  const source = new ReadableStream({ start(c) { upstream = c; } });
  const reader = source.pipeThrough(repairSSE()).getReader();
  upstream.enqueue(enc.encode(event(a) + event(b)));
  const { value } = await reader.read();
  assert.equal(new TextDecoder().decode(value), event(a) + '\n' + event(b));
  await reader.cancel();
});
test('concurrent streams have independent parser state', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, () => repair(merged)));
  for (const result of results) assert.deepEqual(result, { text: fixed, repairs: 2 });
});
test('provider delegation retains auth/catalog/receivers and only changes target API', async () => {
  const state = { enabled: true, streams: 0, repairs: 0 };
  class Original {
    #models = [{ api: 'openai-responses' }]; id = 'synthetic'; name = 'Synthetic'; auth = { opaque: true };
    getModels() { return this.#models; }
    stream(model, context, supplied) { assert.equal(this.#models.length, 1); return supplied; }
    streamSimple(...args) { return this.stream(...args); }
  }
  const original = new Original(); const wrapped = wrapProvider(original, state);
  assert.equal(wrapped.auth, original.auth); assert.equal(wrapped.getModels(), original.getModels());
  const supplied = { fetch: async () => new Response(merged, { headers: { 'content-type': 'text/event-stream' } }), marker: 'keep' };
  for (const method of ['stream', 'streamSimple']) {
    const options = wrapped[method]({ api: 'openai-responses' }, {}, supplied);
    assert.equal(options.marker, 'keep'); assert.equal(options.transport, 'sse');
    assert.notEqual(options.fetch, supplied.fetch);
    assert.equal(await (await options.fetch('test')).text(), fixed);
    assert.equal(wrapped[method]({ api: 'anthropic-messages' }, {}, supplied), supplied);
  }
  state.enabled = false;
  assert.equal(wrapped.streamSimple({ api: 'openai-responses' }, {}, supplied), supplied);
  assert.equal(state.repairs, 4); assert.equal(state.streams, 2);
});
test('installed OpenAI SDK rejects original and decodes repaired events', { skip: !process.env.PI_SSE_TEST_PI_ROOT }, async () => {
  const root = process.env.PI_SSE_TEST_PI_ROOT.replaceAll('\\', '/');
  const { Stream } = await import(pathToFileURL(`${root}/node_modules/openai/core/streaming.mjs`).href);
  async function collect(text) {
    const result = [];
    for await (const value of Stream.fromSSEResponse(new Response(text), new AbortController())) result.push(value);
    return result;
  }
  await assert.rejects(collect(merged), SyntaxError);
  assert.deepEqual(await collect((await repair(merged)).text), [a, b, c]);
});
test('extension lifecycle: idempotent install, missing providers and on/off', { skip: !process.env.PI_SSE_TEST_PI_ROOT }, async () => {
  const { default: extension } = await import('./index.ts');
  const handlers = new Map(); const commands = new Map(); const registrations = [];
  const original = { id: 'jizhi-gpt', name: 'test', auth: {}, getModels: () => [], stream: (m,c,o) => o, streamSimple: (m,c,o) => o };
  const notices = [];
  const ctx = { hasUI: true, ui: { notify: text => notices.push(text) }, modelRegistry: { getProvider: id => id === original.id ? original : undefined } };
  const prior = process.env.PI_SSE_COMPAT_PROVIDERS;
  process.env.PI_SSE_COMPAT_PROVIDERS = 'jizhi-gpt,missing';
  try {
    extension({ on: (name, fn) => handlers.set(name, fn), registerCommand: (name, config) => commands.set(name, config), registerProvider: p => registrations.push(p) });
    handlers.get('session_start')({}, ctx); handlers.get('model_select')({}, ctx);
    assert.equal(registrations.length, 1);
    const command = commands.get('sse-compat'); await command.handler('off', ctx);
    assert.equal(registrations[0].streamSimple({ api: 'openai-responses' }, {}, undefined), undefined);
    await command.handler('on', ctx);
    assert.equal(registrations[0].streamSimple({ api: 'openai-responses' }, {}, undefined).transport, 'sse');
    assert.match(notices.at(-1), /not found: missing/);
    assert.equal(registrations.length, 1);
  } finally {
    if (prior === undefined) delete process.env.PI_SSE_COMPAT_PROVIDERS;
    else process.env.PI_SSE_COMPAT_PROVIDERS = prior;
  }
});

test('installed Pi Responses adapter produces text/tool result with fake fetch only', { skip: !process.env.PI_SSE_TEST_PI_ROOT }, async () => {
  const root = process.env.PI_SSE_TEST_PI_ROOT.replaceAll('\\', '/');
  const { streamSimple } = await import(pathToFileURL(`${root}/node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js`).href);
  const message = { id: 'msg1', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const tool = { id: 'fc1', type: 'function_call', call_id: 'call1', name: 'echo', arguments: '' };
  const finalMessage = { ...message, status: 'completed', content: [{ type: 'output_text', text: '你好🙂', annotations: [] }] };
  const finalTool = { ...tool, status: 'completed', arguments: '{"x":1}' };
  const response = { id: 'r1', object: 'response', status: 'in_progress', output: [] };
  const events = [
    { type: 'response.created', response },
    { type: 'response.in_progress', response },
    { type: 'response.output_item.added', output_index: 0, item: message },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: 'msg1', part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'msg1', delta: '你好🙂' },
    { type: 'response.output_item.done', output_index: 0, item: finalMessage },
    { type: 'response.output_item.added', output_index: 1, item: tool },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc1', delta: '{"x":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc1', delta: '1}' },
    { type: 'response.output_item.done', output_index: 1, item: finalTool },
    { type: 'response.completed', response: { ...response, status: 'completed', output: [finalMessage, finalTool], usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } },
  ];
  const wire = events.map((e, i) => event({ ...e, sequence_number: i })).join('') + '\n';
  let requests = 0; let payloadHooks = 0; let responseHooks = 0;
  const model = { id: 'synthetic', name: 'synthetic', provider: 'jizhi-gpt', api: 'openai-responses', baseUrl: 'https://invalid.example/v1', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const context = { messages: [{ role: 'user', content: 'test', timestamp: 0 }], tools: [{ name: 'echo', description: 'echo', parameters: { type: 'object', properties: { x: { type: 'number' } } } }] };
  const stream = streamSimple(model, context, {
    apiKey: 'synthetic-not-a-real-key',
    fetch: compatibleFetch(async () => { requests++; return new Response(wire, { headers: { 'content-type': 'text/event-stream' } }); }),
    onPayload: () => { payloadHooks++; }, onResponse: () => { responseHooks++; },
  });
  const result = await stream.result();
  assert.notEqual(result.stopReason, 'error', result.errorMessage);
  assert.equal(result.content.find(p => p.type === 'text')?.text, '你好🙂');
  assert.deepEqual(result.content.find(p => p.type === 'toolCall')?.arguments, { x: 1 });
  assert.equal(requests, 1); assert.equal(payloadHooks, 1); assert.equal(responseHooks, 1);
});
