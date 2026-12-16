// Providers: an OpenAI-compatible endpoint through plain fetch, a provider
// written by hand, and errors that are retried — no RunApps SDK involved.

import { test } from "node:test";
import assert from "node:assert/strict";

import { catalogueEntry, createAgent, defaultSlotOf, defineTool, isSlot, openAIProvider, ProviderError, sseData, Workspace } from "../dist/index.js";

const enc = new TextEncoder();
/** An SSE response split at awkward places (mid-line, CRLF framing), as proxies do. */
function sse(chunks, { crlf = false } = {}) {
  const nl = crlf ? "\r\n" : "\n";
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}${nl}${nl}`).join("") + `data: [DONE]${nl}${nl}`;
  const parts = text.match(/.{1,37}/gs);
  return new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}
const chunk = (delta, finish) => ({ choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] });
const weather = defineTool({
  name: "get_weather",
  description: "Weather for a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
  execute: ({ city }) => ({ city, temp_c: 17 }),
});

test("openAIProvider — streams a tool round trip from an OpenAI-compatible endpoint with plain fetch", async () => {
  const requests = [];
  const script = [
    () => sse([chunk({ role: "assistant", reasoning_content: "need weather" }), chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_weather", arguments: "{\"ci" } }] }), chunk({ tool_calls: [{ index: 0, function: { arguments: "ty\":\"Rome\"}" } }] }), chunk({}, "tool_calls")], { crlf: true }),
    () => sse([chunk({ content: "Rome is " }), chunk({ content: "17°C." }), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 6 } }]),
  ];
  const fetch = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return script.shift()();
  };
  const provider = openAIProvider({ baseURL: "https://llm.example.com/v1/", apiKey: "sk-test", fetch, models: [{ id: "my-model", is_default: true, max_input_tokens: 32000, max_tokens: 4096 }] });
  const agent = createAgent(provider, { model: "my-model", tools: [weather], sandbox: false, askUser: false });
  const r = await agent.prompt("Weather in Rome?");
  assert.equal(r.reason, "done");
  assert.equal(r.text, "Rome is 17°C.");
  assert.equal(requests[0].url, "https://llm.example.com/v1/chat/completions");
  assert.equal(requests[0].headers.Authorization, "Bearer sk-test");
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
  assert.equal(requests[0].body.max_tokens, 4096, "the catalogue's output limit");
  assert.equal(requests[0].body.tools[0].function.name, "get_weather");
  const tool = requests[1].body.messages.find((m) => m.role === "tool");
  assert.deepEqual(JSON.parse(tool.content), { city: "Rome", temp_c: 17 });
  assert.equal(agent.usage.prompt_tokens, 50);
  assert.equal(agent.usage.total_cost, 0, "no cost from a provider that does not say");
  assert.deepEqual(await agent.limits(), { input: 32000, output: 4096 });
});

test("openAIProvider — a 429 with Retry-After is retried; a 400 is not, and says why", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: { message: "slow down", type: "rate_limit" } }), { status: 429, headers: { "Retry-After": "0.01" } });
    if (calls === 2) return sse([chunk({ content: "ok" }), chunk({}, "stop")]);
    return new Response(JSON.stringify({ error: { message: "model not found", code: "model_not_found" } }), { status: 400 });
  };
  const agent = createAgent(openAIProvider({ baseURL: "https://x/v1", fetch }), { model: "m", sandbox: false, askUser: false });
  assert.equal((await agent.prompt("hi")).text, "ok");
  assert.equal(calls, 2);
  const r = await agent.prompt("again");
  assert.equal(r.reason, "error");
  assert.ok(r.error instanceof ProviderError);
  assert.equal(r.error.status, 400);
  assert.equal(r.error.code, "model_not_found");
  assert.match(r.error.message, /model not found/);
  assert.equal(calls, 3, "not retried");
});

test("a provider written by hand: stream only — compaction collects the stream; no catalogue means defaults; no model is sent when none is set", async () => {
  const seen = [];
  const provider = {
    name: "my-app",
    async *stream(params) {
      seen.push(params);
      const last = params.messages.at(-1);
      const text = typeof last.content === "string" && last.content.includes("<conversation>") ? "SUMMARY" : `echo ${seen.length}`;
      yield chunk({ content: text });
      yield { ...chunk({}, "stop"), usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  };
  const ws = await Workspace.open(provider, { id: "hand", indexedDB: null });
  assert.equal(ws.dbName, "__runapps_agent_ws:my-app", "the provider's name scopes the storage");
  const agent = createAgent(provider, { workspace: ws, sandbox: false, askUser: false });
  await agent.prompt("one " + "x".repeat(2000));
  await agent.prompt("two " + "x".repeat(2000));
  assert.equal("model" in seen[0], false);
  assert.deepEqual(await agent.limits(), { input: 128000, output: 8192 });
  assert.equal(await agent.compact(), true);
  assert.match(agent.messages[0].content, /SUMMARY/);
});

test("sseData — events split across reads, CRLF framing, comments and multi-line data", async () => {
  const text = ": keep-alive\r\n\r\ndata: {\"a\":1}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n";
  const body = new ReadableStream({ start(c) { for (const p of text.match(/.{1,5}/gs)) c.enqueue(enc.encode(p)); c.close(); } });
  const out = [];
  for await (const d of sseData(body)) out.push(d);
  assert.deepEqual(out, ["{\"a\":1}", "line1\nline2", "[DONE]"]);
});

test("a slot as the model — sent as it is, its limits those of the model the slot runs on now", async () => {
  const seen = [];
  const models = [
    { id: "Std", is_default: true, capability: "text", max_input_tokens: 64000, max_tokens: 4096 },
    { id: "Big", capability: "vision", max_input_tokens: 400000, max_tokens: 32000, input_modalities: ["text", "image"] },
  ];
  let slots = [{ name: "assistant", model: "Big" }, { name: "empty" }];
  const provider = {
    name: "slotted",
    models: async () => models,
    slots: async () => slots,
    async *stream(params) {
      seen.push(params);
      yield chunk({ content: "ok" });
      yield { ...chunk({}, "stop"), usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  };
  const agent = createAgent(provider, { model: "@assistant", workspace: null, sandbox: false, askUser: false });
  await agent.prompt("hello");
  assert.equal(seen[0].model, "@assistant", "the platform resolves the slot, not the agent");
  assert.equal((await agent.modelInfo()).id, "Big");
  assert.deepEqual(await agent.limits(), { input: 400000, output: 32000 });
  assert.equal(await agent.accepts("image"), true);

  // A slot nothing is chosen for, or one the app does not declare, runs on the provider's default.
  for (const model of ["@empty", "@nope"]) {
    const a = createAgent(provider, { model, workspace: null, sandbox: false, askUser: false });
    assert.equal((await a.modelInfo()).id, "Std", model);
  }
  // A provider that cannot say (no slots(), or it fails): the default's limits, and the slot still goes out.
  slots = null;
  const failing = { ...provider, slots: async () => { throw new Error("offline"); } };
  assert.equal((await createAgent(failing, { model: "@assistant", workspace: null, sandbox: false, askUser: false }).modelInfo()).id, "Std");
  const { slots: _none, ...bare } = provider;
  assert.equal((await createAgent(bare, { model: "@assistant", workspace: null, sandbox: false, askUser: false }).modelInfo()).id, "Std");
  assert.equal(catalogueEntry(models, [{ name: "assistant", model: "big" }], "@Assistant").id, "Big");
  assert.equal(isSlot("@x"), true);
  assert.equal(isSlot("Big"), false);
});

test("no model named — the app's \"assistant\" slot when it declares one, else the provider's default", async () => {
  const seen = [];
  const models = [
    { id: "Std", is_default: true, capability: "text", max_input_tokens: 64000, max_tokens: 4096 },
    { id: "Big", capability: "vision", max_input_tokens: 400000, max_tokens: 32000, input_modalities: ["text", "image"] },
  ];
  const make = (slots) => ({
    name: "slotted",
    models: async () => models,
    ...(slots === undefined ? {} : { slots: typeof slots === "function" ? slots : async () => slots }),
    async *stream(params) {
      seen.push(params);
      yield chunk({ content: "ok" });
      yield { ...chunk({}, "stop"), usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
  });
  const opts = { workspace: null, sandbox: false, askUser: false };

  // The app declares an assistant slot: the agent runs on it with nothing said, and reads its model's limits.
  let agent = createAgent(make([{ name: "assistant", model: "Big" }, { name: "text", model: "Std" }]), opts);
  await agent.prompt("hello");
  assert.equal(seen.at(-1).model, "@assistant");
  assert.equal(agent.model, undefined, "the host named none: nothing is stored as its choice");
  assert.equal((await agent.modelInfo()).id, "Big");
  assert.deepEqual(await agent.limits(), { input: 400000, output: 32000 });
  // A model named by the host or the user comes first, and taking it away goes back to the slot.
  agent.model = "Std";
  await agent.prompt("again");
  assert.equal(seen.at(-1).model, "Std");
  assert.equal((await agent.modelInfo()).id, "Std");
  agent.model = undefined;
  await agent.prompt("and again");
  assert.equal(seen.at(-1).model, "@assistant");

  // No such slot declared (other slots, or none), or a provider without slots: no model goes out — the provider's default.
  for (const slots of [[{ name: "text", model: "Big" }], [], undefined]) {
    agent = createAgent(make(slots), opts);
    await agent.prompt("hello");
    assert.equal("model" in seen.at(-1), false, JSON.stringify(slots));
    assert.equal((await agent.modelInfo()).id, "Std");
  }
  // The slots could not be asked: this request names no model, the next one asks again.
  let fail = true;
  agent = createAgent(make(async () => { if (fail) throw new Error("offline"); return [{ name: "assistant", model: "Big" }]; }), opts);
  await agent.prompt("hello");
  assert.equal("model" in seen.at(-1), false);
  fail = false;
  await agent.prompt("hello");
  assert.equal(seen.at(-1).model, "@assistant");
  assert.equal(defaultSlotOf([{ name: "assistant" }]), "@assistant");
  assert.equal(defaultSlotOf([{ name: "text" }]), undefined);
});
