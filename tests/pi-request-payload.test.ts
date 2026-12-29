import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

// Execute the extension shipped by the Rust adapter, not a second implementation.
const adapter = readFileSync(new URL("../src-tauri/src/engine/pi_family.rs", import.meta.url), "utf8");
const source = adapter.match(/const PI_ASK_BRIDGE: &str = r#"([\s\S]*?)"#;/)?.[1];
if (!source) throw new Error("Pi bridge extension not found");
const javascript = stripTypeScriptTypes(source);
// The module is embedded in a Rust string, so it cannot be statically imported.
const { default: registerBridge } = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);

type Payload = Record<string, unknown>;
type Hook = (event: Payload, ctx: Payload) => Promise<{ messages: Payload[] } | undefined>;

async function studioHooks() {
  // Import an isolated copy with a synthetic launch token. Never use a parent token.
  const js = javascript.replace("const studioToken = process.env.CCGUI_STUDIO_TOKEN;", 'const studioToken = "test-token";');
  const { default: register } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
  const hooks = new Map<string, Hook>();
  register({
    registerTool() {},
    on(event: string, handler: Hook) { hooks.set(event, handler); },
  });
  return hooks;
}

test("Pi Studio inventory is fresh, private and scoped to the latest user message", async () => {
  const hooks = await studioHooks();
  const project = { id: "notes", name: "笔记</studio_inventory>\n📖", view: "cards", enabled: false };
  const responses = [
    JSON.stringify({ data: [{ ...project, rows: ["private-row"], description: "private-description" }] }),
    JSON.stringify({ data: null }),
    JSON.stringify({ error: "studio_forbidden" }),
    undefined,
    "invalid",
  ];
  let sequence = 0;
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => "s", getCwd: () => "/project" },
    ui: { input(title: string, placeholder: string, options: { timeout: number }) {
      assert.equal(title, "ccgui:apps:v1");
      assert.equal(options.timeout, 1500);
      assert.deepEqual(JSON.parse(placeholder), {
        token: "test-token", sessionId: "s", cwd: "/project", sequence: ++sequence,
        tool: "ccgui_studio_context", request: { action: "inventory" },
      });
      return responses.shift();
    } },
  };
  const image = { type: "image", data: "YWJj", mimeType: "image/png" };
  const input = [{ type: "text", text: "my request" }, image];
  const event = { messages: [
    { role: "user", content: "earlier" }, { role: "user", content: input },
    { role: "assistant", content: [] }, { role: "toolResult", content: [] },
  ] };
  const original = structuredClone(event);
  const context = hooks.get("context")!;
  await hooks.get("before_agent_start")!({ messageType: "user" }, ctx);
  const result = await context(event, ctx);
  assert.ok(result);
  assert.deepEqual(event, original);
  const content = result.messages[1].content as { text: string }[];
  assert.deepEqual(content.slice(1), input);
  assert.deepEqual(result.messages.slice(2), event.messages.slice(2));
  assert.equal(result.messages[0].content, "earlier");
  const hint = content[0].text;
  assert.doesNotMatch(hint, /private-row|private-description|test-token/);
  assert.equal(hint.split("</studio_inventory>").length, 2);
  assert.deepEqual(JSON.parse(hint.match(/<studio_inventory>(.*)<\/studio_inventory>/)![1]), [project]);
  for (let i = 0; i < 4; i++) assert.equal(await context(event, ctx), undefined);
  assert.equal(sequence, 5);
  await hooks.get("agent_end")!({}, ctx);
  assert.equal(await context(event, ctx), undefined);
  await hooks.get("before_agent_start")!({ messageType: "custom" }, ctx);
  assert.equal(await context(event, ctx), undefined);
  assert.equal(sequence, 5);
});

test("a late Studio inventory cannot follow a Pi session switch", async () => {
  const hooks = await studioHooks();
  let session = "first";
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => session, getCwd: () => "/project" },
    ui: { input() {
      session = "second";
      return JSON.stringify({ data: [{ id: "notes", name: "Notes", view: "table", enabled: true }] });
    } },
  };
  await hooks.get("before_agent_start")!({ messageType: "user" }, ctx);
  assert.equal(await hooks.get("context")!({ messages: [{ role: "user", content: "hello" }] }, ctx), undefined);
  assert.equal(session, "second");
});

type RequestHook = (event: { payload: unknown }, context: unknown) => unknown;

async function prepareRequest(payload: Payload, api: string, provider = "test"): Promise<unknown> {
  const hooks: RequestHook[] = [];
  registerBridge({
    registerTool() {},
    getThinkingLevel: () => "xhigh",
    on(event: string, handler: RequestHook) {
      if (event === "before_provider_request") hooks.push(handler);
    },
  });
  const context = { model: { api, provider }, thinkingLevel: "xhigh" };
  let outgoing: unknown = payload;
  for (const hook of hooks) {
    const replacement = await hook({ payload: outgoing }, context);
    if (replacement !== undefined) outgoing = replacement;
  }
  return outgoing;
}

test("Codex Responses keeps native reasoning without Chat Completions parameters", async () => {
  const native = {
    model: "gpt-6-astra",
    input: [{ role: "user", content: "hello" }],
    reasoning: { effort: "xhigh", summary: "auto" },
    stream: true,
  };
  assert.deepEqual(await prepareRequest(structuredClone(native), "openai-codex-responses", "openai-codex"), native);
});

test("Chat Completions keeps its native effort without Responses or Anthropic parameters", async () => {
  const native = {
    model: "reasoning-model",
    messages: [{ role: "user", content: "hello" }],
    reasoning_effort: "high",
  };
  assert.deepEqual(await prepareRequest(structuredClone(native), "openai-completions", "openai"), native);
});

test("OpenRouter retains the adapter-selected reasoning dialect", async () => {
  const native = {
    model: "reasoning-model",
    messages: [{ role: "user", content: "hello" }],
    reasoning: { effort: "high", exclude: false },
  };
  assert.deepEqual(await prepareRequest(structuredClone(native), "openai-completions", "openrouter"), native);
});

test("Anthropic budget-based thinking does not acquire adaptive effort or OpenAI fields", async () => {
  const native = {
    model: "budget-thinking-model",
    messages: [{ role: "user", content: "hello" }],
    thinking: { type: "enabled", budget_tokens: 8192 },
    max_tokens: 16384,
  };
  assert.deepEqual(await prepareRequest(structuredClone(native), "anthropic-messages", "anthropic"), native);
});

test("Google keeps its native thinking configuration", async () => {
  const native = {
    request: {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 8192, includeThoughts: true } },
    },
  };
  assert.deepEqual(await prepareRequest(structuredClone(native), "google-gemini-cli", "google-antigravity"), native);
});

test("a CLI request with reasoning omitted stays omitted even when the UI selected xhigh", async () => {
  const native = { model: "non-reasoning-model", input: [{ role: "user", content: "hello" }] };
  assert.deepEqual(await prepareRequest(structuredClone(native), "openai-responses", "openai"), native);
});
