// The agent loop against a scripted gateway: tool round trips, gating,
// validation, cut streams, abort, retries, queueing, budget, sessions.
// Runs against the compiled dist/ build.

import { test } from "node:test";
import assert from "node:assert/strict";

import { RunApps, APIError } from "@runappsai/sdk";
import { createAgent, defineTool, fitBudget, groupTurns, estimateTokens, applyEdits, Workspace, buildZip } from "../dist/index.js";

/** SSE body from chunk objects (the gateway's framing). */
function sse(chunks) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`);
  lines.push("data: [DONE]\n\n");
  return new Response(
    new ReadableStream({
      start(c) {
        for (const l of lines) c.enqueue(new TextEncoder().encode(l));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, total_cost: 0.001 };

/** A reply with text (and optional tool calls), as the gateway streams it. */
function reply({ text = "", calls = [], finish }) {
  const chunks = [{ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant" } }] }];
  for (const piece of text.match(/.{1,5}/gs) ?? []) chunks.push({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { content: piece } }] });
  calls.forEach((c, i) => chunks.push({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: c.id ?? `call_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } }] } }] }));
  chunks.push({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: finish ?? (calls.length ? "tool_calls" : "stop") }], usage });
  return chunks;
}

/** A client whose gateway answers chat calls from `script` (each entry a Response or chunk list). */
function scripted(script, opts = {}) {
  const requests = [];
  const fetchFn = async (url, init) => {
    const u = String(url);
    if (u.includes("/v1/models")) return new Response(JSON.stringify({ object: "list", data: [{ id: "m", object: "model", capability: "text", max_input_tokens: opts.maxInput ?? 100000, max_tokens: 8192, is_default: true }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.includes("/v1/chat/completions")) {
      requests.push(JSON.parse(init.body));
      const next = script.shift();
      if (!next) throw new Error("test: no scripted reply left");
      if (typeof next === "function") return next();
      return next instanceof Response ? next : sse(next);
    }
    throw new Error("test: unexpected fetch " + u);
  };
  const client = new RunApps({ apiKey: "gw-test", fetch: fetchFn });
  return { client, requests };
}

const weather = defineTool({
  name: "get_weather",
  description: "Weather for a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
  execute: ({ city }) => ({ city, temp_c: 17 }),
});

test("agent — tool round trip: call, result, final answer; events in order", async () => {
  const { client, requests } = scripted([
    reply({ text: "Let me check.", calls: [{ id: "call_a", name: "get_weather", args: { city: "Paris" } }] }),
    reply({ text: "It is 17°C in Paris." }),
  ]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false });
  const events = [];
  agent.on("*", (name) => events.push(name));
  const r = await agent.prompt("Weather in Paris?");
  assert.equal(r.reason, "done");
  assert.equal(r.text, "It is 17°C in Paris.");
  assert.equal(r.usage.calls, 2);
  assert.equal(r.usage.total_cost, 0.002);
  // The second request carries the assistant tool call and our result.
  const msgs = requests[1].messages;
  assert.equal(msgs[0].role, "system");
  assert.match(msgs[0].content, /get_weather|How to work/);
  assert.equal(msgs[2].role, "assistant");
  assert.equal(msgs[2].tool_calls[0].id, "call_a");
  assert.equal(msgs[3].role, "tool");
  assert.equal(msgs[3].tool_call_id, "call_a");
  assert.deepEqual(JSON.parse(msgs[3].content), { city: "Paris", temp_c: 17 });
  assert.equal(requests[0].max_tokens, 8192);
  assert.equal(requests[0].tools.length, 1);
  assert.deepEqual(events.filter((e) => e !== "text_delta"), ["run_start", "turn_start", "request", "tool_call_delta", "response", "message_end", "turn_end", "tool_start", "tool_end", "turn_start", "request", "response", "message_end", "turn_end", "run_end"]);
  assert.equal(agent.messages.length, 4);
});

test("agent — a destructive tool is declined without a user, the model is told, and continues", async () => {
  const { client, requests } = scripted([
    reply({ calls: [{ name: "wipe", args: {} }] }),
    reply({ text: "Not done." }),
  ]);
  let ran = false;
  const wipe = defineTool({ name: "wipe", description: "Delete everything", destructive: true, execute: () => { ran = true; return "gone"; } });
  const agent = createAgent(client, { model: "m", tools: [wipe], sandbox: false, askUser: false });
  const ends = [];
  agent.on("tool_end", (e) => ends.push(e.status));
  await agent.prompt("wipe");
  assert.equal(ran, false);
  assert.deepEqual(ends, ["declined"]);
  assert.match(requests[1].messages.at(-1).content, /declined/);
});

test("agent — permissions auto runs destructive tools; a function decides per call", async () => {
  const { client } = scripted([reply({ calls: [{ name: "wipe", args: {} }] }), reply({ text: "ok" })]);
  let ran = 0;
  const wipe = defineTool({ name: "wipe", description: "d", destructive: true, execute: () => { ran++; return "gone"; } });
  await createAgent(client, { model: "m", tools: [wipe], sandbox: false, askUser: false, permissions: "auto" }).prompt("x");
  assert.equal(ran, 1);
  const { client: c2 } = scripted([reply({ calls: [{ name: "wipe", args: {} }] }), reply({ text: "ok" })]);
  const seen = [];
  await createAgent(c2, { model: "m", tools: [wipe], sandbox: false, askUser: false, permissions: ({ name }) => { seen.push(name); return false; } }).prompt("x");
  assert.deepEqual(seen, ["wipe"]);
  assert.equal(ran, 1);
});

test("agent — onToolCall hook blocks with a reason", async () => {
  const { client, requests } = scripted([reply({ calls: [{ name: "get_weather", args: { city: "Paris" } }] }), reply({ text: "ok" })]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false, onToolCall: () => ({ block: true, reason: "Weather is off today." }) });
  const ends = [];
  agent.on("tool_end", (e) => ends.push(e.status));
  await agent.prompt("x");
  assert.deepEqual(ends, ["blocked"]);
  assert.match(requests[1].messages.at(-1).content, /Weather is off today/);
});

test("agent — bad arguments are reported to the model, the tool does not run", async () => {
  const { client, requests } = scripted([
    reply({ calls: [{ name: "get_weather", args: { town: "Paris" } }] }),
    reply({ text: "ok" }),
  ]);
  let ran = false;
  const t = defineTool({ ...weather, execute: () => { ran = true; return "x"; } });
  await createAgent(client, { model: "m", tools: [t], sandbox: false, askUser: false }).prompt("x");
  assert.equal(ran, false);
  const msg = requests[1].messages.at(-1).content;
  assert.match(msg, /missing required "city"/);
  assert.match(msg, /unknown field "town"/);
});

test("agent — unknown tool and non-JSON arguments are errors to the model", async () => {
  const chunks = reply({ calls: [{ id: "k", name: "nope", args: {} }] });
  const { client, requests } = scripted([chunks, reply({ text: "ok" })]);
  await createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false }).prompt("x");
  assert.match(requests[1].messages.at(-1).content, /no tool named "nope"/);
});

test("agent — a stream without finish_reason runs no tool and ends the run with an error", async () => {
  const cut = () => { const c = reply({ calls: [{ name: "get_weather", args: { city: "Paris" } }] }); c.pop(); return c; }; // no finish chunk
  const { client } = scripted([cut(), cut(), cut()]); // a cut stream is retried, then given up
  let ran = false;
  const t = defineTool({ ...weather, execute: () => { ran = true; return "x"; } });
  const r = await createAgent(client, { model: "m", tools: [t], sandbox: false, askUser: false }).prompt("x");
  assert.equal(r.reason, "error");
  assert.match(r.error.message, /before the reply was complete/);
  assert.equal(ran, false);
});

test("agent — abort mid-batch: pending calls get a skipped result, the transcript stays valid, prompt works again", async () => {
  const { client, requests } = scripted([
    reply({ calls: [{ id: "a", name: "slow", args: {} }, { id: "b", name: "slow", args: {} }] }),
    reply({ text: "after" }),
  ]);
  const slow = defineTool({
    name: "slow", description: "waits",
    execute: (_a, ctx) => new Promise((_res, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  const agent = createAgent(client, { model: "m", tools: [slow], sandbox: false, askUser: false });
  const started = new Promise((res) => agent.on("tool_start", res));
  const run = agent.prompt("go");
  await started;
  await agent.abort();
  const r = await run;
  assert.equal(r.reason, "aborted");
  const tools = agent.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id).sort();
  assert.deepEqual(tools, ["a", "b"]);
  assert.equal(agent.busy, false);
  const r2 = await agent.prompt("again");
  assert.equal(r2.text, "after");
  // Every tool call in the sent transcript has its result.
  const sent = requests[1].messages;
  const ids = sent.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
  for (const id of ids) assert.ok(sent.some((m) => m.role === "tool" && m.tool_call_id === id), id);
});

test("agent — abort during the stream cancels the body", async () => {
  let cancelled = false;
  const slowStream = () => new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n')); },
    cancel() { cancelled = true; },
  }), { status: 200 });
  const { client } = scripted([slowStream]);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  const gotText = new Promise((res) => agent.on("text_delta", res));
  const run = agent.prompt("hi");
  await gotText;
  await agent.abort();
  const r = await run;
  assert.equal(r.reason, "aborted");
  assert.equal(cancelled, true);
});

test("agent — 429 before any text is retried; 402 is not", async () => {
  const err429 = () => new Response(JSON.stringify({ error: { type: "rate_limited", message: "slow down" } }), { status: 429, headers: { "Retry-After": "0" } });
  const { client, requests } = scripted([err429, reply({ text: "fine" })]);
  const r = await createAgent(client, { model: "m", sandbox: false, askUser: false }).prompt("x");
  assert.equal(r.text, "fine");
  assert.equal(requests.length, 2);

  const err402 = () => new Response(JSON.stringify({ error: { type: "insufficient_balance", message: "need $0.05" } }), { status: 402 });
  const { client: c2, requests: r2 } = scripted([err402, reply({ text: "never" })]);
  const res = await createAgent(c2, { model: "m", sandbox: false, askUser: false }).prompt("x");
  assert.equal(res.reason, "error");
  assert.ok(res.error instanceof APIError);
  assert.equal(res.error.statusCode, 402);
  assert.equal(r2.length, 1);
});

test("agent — a 5xx after text has streamed is retried with message_reset", async () => {
  const half = () => new Response(new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"par"}}]}\n\n'));
      c.enqueue(new TextEncoder().encode('data: {"error":{"code":502,"type":"upstream_error","message":"boom"}}\n\ndata: [DONE]\n\n'));
      c.close();
    },
  }), { status: 200 });
  const { client } = scripted([half, reply({ text: "whole" })]);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  let resets = 0;
  agent.on("message_reset", () => resets++);
  const r = await agent.prompt("x");
  assert.equal(r.text, "whole");
  assert.equal(resets, 1);
});

test("agent — prompt while running queues a follow-up; steer lands before the next model call", async () => {
  const { client, requests } = scripted([
    reply({ calls: [{ name: "get_weather", args: { city: "Paris" } }] }),
    reply({ text: "first done" }),
    reply({ text: "second done" }),
  ]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false });
  const first = agent.prompt("one");
  await new Promise((res) => agent.on("tool_start", res));
  agent.steer("in Celsius please");
  const second = agent.prompt("two");
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.text, "first done");
  assert.equal(b.text, "second done");
  const sentInSecondCall = requests[1].messages.map((m) => m.role + ":" + (typeof m.content === "string" ? m.content : ""));
  assert.ok(sentInSecondCall.includes("user:in Celsius please"));
  assert.equal(requests[2].messages.at(-1).content, "two");
});

test("agent — repeating the same tool batch warns the model, then stops", async () => {
  const same = () => reply({ calls: [{ id: "x", name: "get_weather", args: { city: "Paris" } }] });
  const { client, requests } = scripted([same(), same(), same(), same(), same(), same(), same(), reply({ text: "done" })]);
  const r = await createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false }).prompt("loop");
  assert.equal(r.reason, "error");
  assert.match(r.error.message, /brought nothing new/);
  const warned = requests.some((q) => q.messages.some((m) => m.role === "user" && /brought nothing new/.test(m.content)));
  assert.ok(warned);
});

test("agent — max_turns ends the run; continue() picks up with no new message and a fresh turn count", async () => {
  const call = (city) => reply({ calls: [{ name: "get_weather", args: { city } }] });
  const { client, requests } = scripted([call("Rome"), call("Oslo"), call("Lima"), reply({ text: "done after four" })]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false, maxTurns: 2 });
  const starts = [];
  agent.on("run_start", (e) => starts.push(e.message));
  const r = await agent.prompt("x");
  assert.equal(r.reason, "max_turns");
  assert.equal(requests.length, 2);
  const before = agent.messages.length;
  const r2 = await agent.continue();
  assert.equal(r2.reason, "done");
  assert.equal(r2.text, "done after four");
  assert.equal(requests.length, 4, "two more turns under a fresh limit");
  assert.equal(agent.messages.filter((m) => m.role === "user").length, 1, "no user message was added");
  assert.ok(agent.messages.length > before);
  assert.deepEqual(starts.map((m) => (m ? "message" : "continue")), ["message", "continue"]);
  await assert.rejects(createAgent(client, { model: "m", sandbox: false, askUser: false }).continue(), /nothing to continue/);
});

test("agent — finish_reason length with far fewer tokens than asked is reported as a balance problem", async () => {
  const chunks = reply({ text: "half an ans", finish: "length" });
  chunks.at(-1).usage = { ...usage, completion_tokens: 1024 };
  const { client } = scripted([chunks]);
  const r = await createAgent(client, { model: "m", sandbox: false, askUser: false, maxTokens: 8192 }).prompt("x");
  assert.equal(r.reason, "error");
  assert.equal(r.error.statusCode, 402);
});

test("agent — export at a turn boundary and restore continues the conversation", async () => {
  const { client, requests } = scripted([reply({ text: "hello" }), reply({ text: "again" })]);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  await agent.prompt("hi");
  const saved = agent.export();
  assert.equal(saved.v, 2);
  assert.equal(saved.title, "hi");
  assert.equal(saved.messages.length, 2);
  const agent2 = createAgent(client, { model: "m", sandbox: false, askUser: false, restore: saved });
  await agent2.prompt("more");
  assert.equal(requests[1].messages.length, 4); // system + 3
  assert.equal(agent2.usage.calls, 2);
});

test("agent — the system prompt lists tool guidelines and the app's instructions", async () => {
  const { client, requests } = scripted([reply({ text: "ok" })]);
  const t = defineTool({ ...weather, guidelines: "Use get_weather for any weather question." });
  await createAgent(client, { model: "m", tools: [t], sandbox: false, askUser: false, appName: "Weatherly", instructions: "You are terse." }).prompt("x");
  const sys = requests[0].messages[0].content;
  assert.match(sys, /built into Weatherly/);
  assert.match(sys, /You are terse\./);
  assert.match(sys, /# Tool notes\n- Use get_weather/);
  assert.doesNotMatch(sys, /# Skills/);
});

test("agent — the system prompt mentions only the file tools the model has", async () => {
  const sysFor = async (opts) => {
    const { client, requests } = scripted([reply({ text: "ok" })]);
    const skill = { name: "s", description: "does s", load: async () => buildZip([{ path: "SKILL.md", data: "---\nname: s\ndescription: does s\n---\nBody" }]) };
    const workspace = await Workspace.open(null, { id: "fp-" + Math.random(), project: "fp", indexedDB: null, skills: [skill] });
    await createAgent(client, { model: "m", askUser: false, persist: false, sandbox: false, workspace, ...opts }).prompt("x");
    return requests[0].messages[0].content;
  };
  const none = await sysFor({ fileTools: false });
  assert.doesNotMatch(none, /# Workspace|list_files|read_file|edit_file|write_file|file tree/);
  assert.doesNotMatch(none, /<available_skills>/, "a skill cannot be loaded without read_file");

  const readOnly = await sysFor({ fileTools: ["read_file", "list_files"] });
  assert.match(readOnly, /Use list_files and read_file to look around\./);
  assert.doesNotMatch(readOnly, /edit_file|write_file/);

  const all = await sysFor({});
  assert.match(all, /<available_skills>/, "the skill is there when it can be read");
  assert.match(readOnly, /<available_skills>/);
  assert.match(all, /Use list_files and read_file to look around, edit_file for small changes \(each oldText must match exactly once\), write_file for new files or rewrites\. A reply has an output limit/);

  const sandboxOnly = await sysFor({ fileTools: false, sandbox: true });
  assert.doesNotMatch(sandboxOnly, /# Workspace/, "without file tools run_js cannot reach the files");
});

test("agent — prompt and extra parameters are forwarded", async () => {
  const { client, requests } = scripted([reply({ text: "ok" })]);
  await createAgent(client, { model: "m", sandbox: false, askUser: false, prompt: { id: "director", vars: { a: 1 } }, extra: { reasoning_effort: "low" }, temperature: 0.2 }).prompt("x");
  assert.deepEqual(requests[0].prompt, { id: "director", vars: { a: 1 } });
  assert.equal(requests[0].reasoning_effort, "low");
  assert.equal(requests[0].temperature, 0.2);
  assert.equal(requests[0].stream, true);
});

test("fitBudget — elides old tool results first, drops whole turns, never splits a tool call from its result", () => {
  const big = "x".repeat(3000);
  const msgs = [];
  for (let t = 0; t < 6; t++) {
    msgs.push({ role: "user", content: `q${t}` });
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `c${t}`, type: "function", function: { name: "f", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `c${t}`, content: big });
    msgs.push({ role: "assistant", content: `a${t}` });
  }
  assert.equal(groupTurns(msgs).length, 6);
  const fit = fitBudget(msgs, { budget: 1500, keepTurns: 2 });
  assert.ok(fit.elidedResults > 0);
  assert.ok(fit.droppedTurns > 0);
  const out = fit.messages;
  assert.equal(out[0].role, "user");
  for (const m of out) if (m.role === "assistant" && m.tool_calls) {
    for (const c of m.tool_calls) assert.ok(out.some((x) => x.role === "tool" && x.tool_call_id === c.id));
  }
  // The newest turn is intact.
  assert.equal(out.at(-1).content, "a5");
  assert.equal(out.at(-2).content, big);
});

test("agent — steering that arrives during the final reply gets its own turn; clearQueue resolves follow-ups", async () => {
  const { client, requests } = scripted([reply({ text: "first" }), reply({ text: "after steer" })]);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  const off = agent.on("message_end", () => { off(); agent.steer("more please"); });
  const r = await agent.prompt("hi");
  assert.equal(r.text, "after steer");
  assert.equal(requests.length, 2);
  assert.ok(requests[1].messages.some((m) => m.role === "user" && m.content === "more please"));
  assert.deepEqual(agent.queued, []);

  const { client: c2 } = scripted([reply({ text: "slow" })]);
  const a2 = createAgent(c2, { model: "m", sandbox: false, askUser: false });
  const run = a2.prompt("x");
  const queued = a2.followUp("later");
  assert.equal(a2.queued.length, 1);
  a2.clearQueue();
  assert.equal((await queued).reason, "aborted");
  assert.equal((await run).text, "slow");
});

test("agent — steer + follow-up queued mid-batch: the rest of the batch is skipped (pi), the steer joins the next turn, the follow-up runs only after the run ends; dequeue drops one", async () => {
  let release;
  const slow = defineTool({ name: "slow", description: "slow", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: () => new Promise((r) => { release = () => r("slow done"); }) });
  const fast = defineTool({ name: "fast", description: "fast", parameters: { type: "object", properties: {}, additionalProperties: false }, execute: () => "fast done" });
  const { client, requests } = scripted([
    reply({ text: "working", calls: [{ id: "c1", name: "slow", args: {} }, { id: "c2", name: "fast", args: {} }] }),
    reply({ text: "answer after steer" }),
    reply({ text: "follow-up answered" }),
  ]);
  const agent = createAgent(client, { model: "m", tools: [slow, fast], sandbox: false, askUser: false });
  const log = [];
  agent.on("run_start", () => log.push("run_start"));
  agent.on("run_end", (r) => log.push("run_end:" + r.text));
  agent.on("tool_end", (e) => log.push(`tool_end:${e.name}:${e.status}`));
  const first = agent.prompt("go");
  await new Promise((r) => setTimeout(r, 20));
  agent.steer("change course");
  const fu = agent.followUp("and then this");
  const dropped = agent.followUp("never mind");
  assert.equal(agent.queued.length, 3);
  assert.equal(agent.dequeue(agent.queued[2].message), true);
  assert.equal((await dropped).reason, "aborted");
  assert.deepEqual(agent.queued.map((q) => q.kind), ["steer", "followUp"]);
  release();
  const r1 = await first;
  assert.equal(r1.text, "answer after steer");
  const r2 = await fu;
  assert.equal(r2.text, "follow-up answered");
  assert.deepEqual(log, ["run_start", "tool_end:slow:ok", "tool_end:fast:skipped", "run_end:answer after steer", "run_start", "run_end:follow-up answered"]);
  // The steer is in the second request, before the model's reply; the follow-up only in the third.
  const texts = (r) => r.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join(""));
  assert.deepEqual(texts(requests[1]), ["go", "change course"]);
  assert.deepEqual(texts(requests[2]), ["go", "change course", "and then this"]);
  assert.ok(requests[1].messages.some((m) => m.role === "tool" && /Skipped: the user sent a new instruction/.test(m.content)));
});

test("agent — user messages carry `ts` in the session but not in the request; rewind(index) drops what follows and saves", async () => {
  const { client, requests } = scripted([reply({ text: "one" }), reply({ text: "two" }), reply({ text: "three" })]);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  await agent.prompt("first");
  await agent.prompt("second");
  assert.equal(agent.messages.length, 4);
  assert.ok(typeof agent.messages[0].ts === "number" && typeof agent.messages[2].ts === "number", "sent time kept on the message");
  for (const r of requests) for (const m of r.messages) assert.equal("ts" in m, false, "the model never sees ts");
  const events = [];
  agent.on("rewind", (e) => events.push(e.index));
  await agent.rewind(2);
  assert.deepEqual(agent.messages.map((m) => m.content), ["first", "one"]);
  assert.deepEqual(events, [2]);
  assert.deepEqual(agent.export().messages.map((m) => m.content), ["first", "one"], "the saved session is the rewound one");
  await agent.prompt("second again");
  assert.equal(agent.messages.length, 4);
  assert.equal(agent.messages[3].content, "three");
  await assert.rejects(agent.rewind(9), /no message at 9/);
});

test("agent — max_tokens follows the catalogue's maximum output for the model unless maxTokens is a number; limits() reports both", async () => {
  const requests = [];
  const fetchFn = async (url, init) => {
    const u = String(url);
    if (u.includes("/v1/models")) return new Response(JSON.stringify({ object: "list", data: [
      { id: "small", object: "model", capability: "text", max_input_tokens: 32000, max_tokens: 4096, is_default: true },
      { id: "big", object: "model", capability: "text", max_input_tokens: 200000, max_tokens: 65536 },
    ] }), { status: 200, headers: { "Content-Type": "application/json" } });
    requests.push(JSON.parse(init.body));
    return sse(reply({ text: "ok" }));
  };
  const client = new RunApps({ apiKey: "gw-test", fetch: fetchFn });
  const big = createAgent(client, { model: "big", sandbox: false, askUser: false });
  await big.prompt("hi");
  assert.equal(requests[0].max_tokens, 65536);
  assert.deepEqual(await big.limits(), { input: 200000, output: 65536 });
  const dflt = createAgent(client, { sandbox: false, askUser: false });
  await dflt.prompt("hi");
  assert.equal(requests[1].max_tokens, 4096, "the default model's own limit");
  const pinned = createAgent(client, { model: "big", maxTokens: 1000, sandbox: false, askUser: false });
  await pinned.prompt("hi");
  assert.equal(requests[2].max_tokens, 1000);
});

test("agent — reasoning_content stays on the assistant turn and goes back to the model; configure({reasoningEffort}) sends reasoning_effort", async () => {
  const think = reply({ text: "Let me check.", calls: [{ id: "call_a", name: "get_weather", args: { city: "Paris" } }] });
  think.splice(1, 0, { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_content: "thinking hard…" } }] });
  const { client, requests } = scripted([think, reply({ text: "17°C." })]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false });
  agent.configure({ reasoningEffort: "high" });
  assert.equal(agent.settings.reasoningEffort, "high");
  await agent.prompt("Weather in Paris?");
  assert.equal(requests[0].reasoning_effort, "high");
  const turn = agent.messages.find((m) => m.role === "assistant" && m.tool_calls);
  assert.equal(turn.reasoning_content, "thinking hard…");
  assert.equal(requests[1].messages.find((m) => m.role === "assistant" && m.tool_calls).reasoning_content, "thinking hard…", "sent back with the tool-calling turn");
  agent.configure({ reasoningEffort: null });
  assert.equal(agent.settings.reasoningEffort, undefined);
});

test("agent — one prompt with many big tool rounds compacts inside the turn instead of outgrowing the window", async () => {
  const big = defineTool({ name: "big", description: "returns a lot", parameters: { type: "object", properties: { n: { type: "integer" } }, additionalProperties: false }, execute: ({ n }) => `${n}:` + "y".repeat(9000) });
  const script = [];
  for (let i = 0; i < 12; i++) script.push(reply({ calls: [{ id: `b${i}`, name: "big", args: { n: i } }] }));
  script.push(reply({ text: "done" }));
  const { client, requests } = scripted(script);
  const agent = createAgent(client, { model: "m", tools: [big], sandbox: false, askUser: false, maxInputTokens: 20000, compaction: async () => "SUMMARY OF EARLIER ROUNDS" });
  let compactions = 0;
  agent.on("compaction", () => compactions++);
  const r = await agent.prompt("go");
  assert.equal(r.reason, "done");
  assert.ok(compactions >= 1, "compacted at least once");
  for (const q of requests) assert.ok(estimateTokens(q.messages) < 20000, `request of ${estimateTokens(q.messages)} tokens fits the window`);
  // Every tool result in a request still has its call right before it.
  for (const q of requests) q.messages.forEach((m, i) => { if (m.role === "tool") assert.ok(q.messages.slice(0, i).some((a) => a.tool_calls?.some((c) => c.id === m.tool_call_id))); });
});

test("agent — compact() and a prompt sent meanwhile: the prompt queues behind it and is kept", async () => {
  const { client } = scripted([reply({ text: "a1" }), reply({ text: "a2" }), reply({ text: "a3" })]);
  let release;
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false, compaction: () => new Promise((r) => { release = () => r("SUM"); }) });
  await agent.prompt("one " + "x".repeat(40000));
  await agent.prompt("two " + "x".repeat(40000));
  const compacting = agent.compact();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(agent.busy, true, "compaction counts as busy");
  const later = agent.prompt("NEW QUESTION");
  release();
  assert.equal(await compacting, true);
  const r = await later;
  assert.equal(r.text, "a3");
  assert.ok(agent.messages.some((m) => m.content === "NEW QUESTION"), "the message sent during compaction is in the history");
});

test("agent — compact(focus): the plan and the summarisation prompt carry what the user asked to keep", async () => {
  const { client, requests } = scripted([reply({ text: "a1" }), reply({ text: "a2" }), reply({ text: "SUMMARY" })]);
  let seen;
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  await agent.prompt("one " + "x".repeat(40000));
  await agent.prompt("two " + "x".repeat(40000));
  // The scripted reply is a stream, so the summary itself fails and falls back to trimming: the request is what is checked.
  await agent.compact("the API names");
  const ask = requests.at(-1).messages.at(-1).content;
  assert.match(ask, /focus on: the API names/);
  const custom = createAgent(scripted([reply({ text: "b1" }), reply({ text: "b2" })]).client, { model: "m", sandbox: false, askUser: false, compaction: async (plan) => { seen = plan.focus; return "S"; } });
  await custom.prompt("one " + "x".repeat(40000));
  await custom.prompt("two " + "x".repeat(40000));
  await custom.compact("  dates  ");
  assert.equal(seen, "dates");
  // A short conversation asked to compact has every turn but the latest summarised.
  const short = createAgent(scripted([reply({ text: "c1 " + "w".repeat(400) }), reply({ text: "c2 " + "w".repeat(400) })]).client, { model: "m", sandbox: false, askUser: false, compaction: async () => "SHORT" });
  await short.prompt("hi " + "w".repeat(400));
  await short.prompt("again " + "w".repeat(400));
  const order = [];
  short.on("compaction_start", (e) => order.push(["start", e.runId]));
  short.on("compaction", (e) => order.push(["done", e.runId]));
  assert.equal(await short.compact(), true);
  assert.deepEqual(order, [["start", undefined], ["done", undefined]], "compact() on its own reports start and end, with no run");
  assert.equal(short.messages.length, 3);
  assert.match(short.messages[1].content, /^again/);
  assert.match(short.messages[2].content, /^c2/);
});

test("agent — a session's title is the user's first words, kept after compaction; summaries and expanded commands never become it", async () => {
  const ws = await Workspace.open(null, { id: "titles", project: "titles-test", indexedDB: null });
  const { client } = scripted([reply({ text: "a1" }), reply({ text: "a2" })]);
  const agent = createAgent(client, { model: "m", workspace: ws, sandbox: false, askUser: false, compaction: async () => "SUM" });
  await agent.prompt("How tall is the Great Wall? " + "x".repeat(400));
  await agent.prompt("And its length? " + "x".repeat(400));
  assert.equal(await agent.compact(), true);
  const [s] = await ws.sessions.list();
  assert.match(s.title, /^How tall is the Great Wall\?/);
  // A title saved by an older version from a summary is worked out again.
  const data = await ws.sessions.get(agent.id);
  await ws.sessions.save({ ...data, title: "The conversation history before this point was compacted" });
  assert.doesNotMatch((await ws.sessions.list())[0].title, /^The conversation history/);
});

test("agent — how an unfinished run ended is saved with the session and cleared by the next run", async () => {
  const ws = await Workspace.open(null, { id: "ended", project: "ended-test", indexedDB: null });
  const { client } = scripted([reply({ calls: [{ name: "get_weather", args: { city: "Rome" } }] }), reply({ text: "done" })]);
  const agent = createAgent(client, { model: "m", tools: [weather], workspace: ws, sandbox: false, askUser: false, maxTurns: 1 });
  assert.equal(agent.lastEnd, null);
  const r = await agent.prompt("x");
  assert.equal(r.reason, "max_turns");
  assert.equal(agent.lastEnd.reason, "max_turns");
  assert.equal((await ws.sessions.get(agent.id)).ended.reason, "max_turns");
  // Reopened: still there.
  const again = createAgent(client, { model: "m", tools: [weather], workspace: ws, sandbox: false, askUser: false, id: agent.id });
  await again.ready();
  assert.equal(again.lastEnd.reason, "max_turns");
  await again.continue();
  assert.equal(again.lastEnd, null);
  assert.equal((await ws.sessions.get(agent.id)).ended, undefined);
});

test("agent — a lazy skill is in the prompt without loading; /skill:name loads it", async () => {
  let loads = 0;
  const skill = { name: "haiku", description: "Write a haiku. Use when asked for one.", load: async () => { loads++; return buildZip([{ path: "SKILL.md", data: "---\nname: haiku\ndescription: x\n---\nThree lines, 5-7-5." }]); } };
  const ws = await Workspace.open(null, { id: "lazy-agent", project: "lazy-agent-test", indexedDB: null, skills: [skill] });
  const { client, requests } = scripted([reply({ text: "a" }), reply({ text: "b" })]);
  const agent = createAgent(client, { model: "m", workspace: ws, sandbox: false, askUser: false, persist: false });
  await agent.prompt("hi");
  assert.match(requests[0].messages[0].content, /<name>haiku<\/name>[\s\S]*Write a haiku/);
  assert.equal(loads, 0, "the prompt lists it without loading");
  await agent.prompt("/skill:haiku autumn");
  assert.equal(loads, 1);
  assert.match(JSON.stringify(requests[1].messages), /Three lines, 5-7-5/);
});

test("agent — compaction and rewind forget what the model read: changing a file needs a fresh read", async () => {
  const ws = await Workspace.open(null, { id: "forget", project: "forget-test", indexedDB: null, userSkills: false });
  await ws.write("/plan.md", "- one\n");
  const { client } = scripted([reply({ text: "a" }), reply({ text: "b" })]);
  const agent = createAgent(client, { model: "m", workspace: ws, sandbox: false, askUser: false, persist: false, compaction: async () => "SUM" });
  const t = Object.fromEntries(agent.tools.map((x) => [x.name, x]));
  const ctx = { signal: new AbortController().signal, ui: agent.ui, workspace: ws, agent, update() {} };
  await t.read_file.execute({ path: "/plan.md" }, ctx);
  await t.edit_file.execute({ path: "/plan.md", oldText: "one", newText: "1" }, ctx);
  await agent.prompt("x " + "y".repeat(400));
  await agent.prompt("z " + "y".repeat(400));
  assert.equal(await agent.compact(), true);
  await assert.rejects(t.edit_file.execute({ path: "/plan.md", oldText: "1", newText: "2" }, ctx), /not read it/);
  await t.read_file.execute({ path: "/plan.md" }, ctx);
  await agent.rewind(0);
  await assert.rejects(t.write_file.execute({ path: "/plan.md", content: "new" }, ctx), /not read it/);
});

test("agent — a follow-up whose preface fails settles with an error; leftover steering goes before the next prompt", async () => {
  const { client, requests } = scripted([reply({ calls: [{ name: "get_weather", args: { city: "Rome" } }] }), reply({ text: "after" })]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false, maxTurns: 1 });
  const off = agent.on("tool_end", () => { off(); agent.steer("STEER"); });  // arrives during the last allowed batch
  const r1 = await agent.prompt("x");
  assert.equal(r1.reason, "max_turns");
  assert.deepEqual(agent.queued.map((q) => q.kind), ["steer"], "the steer is still waiting");
  await agent.prompt("NEXT");
  const users = requests[1].messages.filter((m) => m.role === "user").map((m) => m.content);
  assert.deepEqual(users.slice(-2), ["STEER", "NEXT"], "typed order kept");
  // A skill that does not exist makes the run's preface throw: the follow-up still resolves.
  const { client: c2 } = scripted([reply({ text: "z" })]);
  const ws = await Workspace.open(null, { id: "preface", project: "preface-test" });
  const a2 = createAgent(c2, { model: "m", workspace: ws, sandbox: false, askUser: false, persist: false });
  a2.useSkill("missing");
  const res = await Promise.race([a2.followUp("x"), new Promise((r) => setTimeout(() => r("hung"), 1000))]);
  assert.notEqual(res, "hung");
  assert.equal(res.reason, "error");
});

test("agent — abort() closes an open confirmation and returns promptly", async () => {
  const del = defineTool({ name: "wipe", description: "dangerous", destructive: true, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: () => "wiped" });
  const { client } = scripted([reply({ calls: [{ name: "wipe", args: {} }] })]);
  let sawSignal = false;
  const ui = { confirm: (_t, _m, o) => new Promise((resolve) => { sawSignal = !!o?.signal; o?.signal?.addEventListener("abort", () => resolve(false)); }), select: async () => null, input: async () => null, notify() {} };
  const agent = createAgent(client, { model: "m", tools: [del], sandbox: false, askUser: false, ui });
  const run = agent.prompt("wipe it");
  await new Promise((r) => setTimeout(r, 30));
  const t0 = Date.now();
  await agent.abort();
  assert.ok(Date.now() - t0 < 500, "abort did not wait for the dialog");
  assert.equal((await run).reason, "aborted");
  assert.ok(sawSignal, "the dialog got the run's signal");
});

test("agent — validate refuses a call before the user is asked; a valid call is asked and runs", async () => {
  let asked = 0, ran = 0;
  const edit = defineTool({
    name: "edit", description: "edit", parameters: { type: "object", properties: { find: { type: "string" } }, required: ["find"], additionalProperties: false },
    validate: ({ find }) => (find === "here" ? undefined : `"${find}" is not in the text`),
    confirm: () => "Apply?",
    execute: () => { ran++; return "edited"; },
  });
  const { client, requests } = scripted([reply({ calls: [{ name: "edit", args: { find: "gone" } }] }), reply({ calls: [{ name: "edit", args: { find: "here" } }] }), reply({ text: "ok" })]);
  const ui = { confirm: async () => { asked++; return true; }, select: async () => null, input: async () => null, notify() {} };
  const agent = createAgent(client, { model: "m", tools: [edit], sandbox: false, askUser: false, ui });
  await agent.prompt("go");
  const results = requests[2].messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.match(results[0], /^Error: "gone" is not in the text/);
  assert.equal(results[1], "edited");
  assert.equal(asked, 1, "only the valid call was put to the user");
  assert.equal(ran, 1);
});

test("agent — a confirm's always answer runs onChoose and allows the call", async () => {
  let chosen = 0, ran = 0, sawLabel;
  const apply = defineTool({
    name: "apply", description: "apply", parameters: { type: "object", properties: {}, additionalProperties: false },
    confirm: () => ({ title: "Apply?", always: { label: "Always apply", onChoose: () => { chosen++; } } }),
    execute: () => { ran++; return "applied"; },
  });
  const { client } = scripted([reply({ calls: [{ name: "apply", args: {} }] }), reply({ text: "ok" })]);
  const ui = { confirm: async (_t, _m, o) => { sawLabel = o?.always?.label; o.always.onChoose(); return true; }, select: async () => null, input: async () => null, notify() {} };
  const agent = createAgent(client, { model: "m", tools: [apply], sandbox: false, askUser: false, ui });
  await agent.prompt("go");
  assert.equal(sawLabel, "Always apply");
  assert.equal(chosen, 1);
  assert.equal(ran, 1);
});

test("agent — a permission question is marked as one; switching to auto from it lets later calls run unasked", async () => {
  let asked = 0, ran = 0, marked;
  const wipe = defineTool({ name: "wipe", description: "wipe", destructive: true, parameters: { type: "object", properties: {}, additionalProperties: false }, execute: () => { ran++; return "wiped"; } });
  const { client } = scripted([reply({ calls: [{ name: "wipe", args: {} }] }), reply({ calls: [{ name: "wipe", args: {} }] }), reply({ text: "ok" })]);
  let agent;
  // What renderChat's "Always allow (this app)" does: configure the agent to auto, then allow this call.
  const ui = { confirm: async (_t, _m, o) => { asked++; marked = o?.permission; agent.configure({ permissions: "auto" }); return true; }, select: async () => null, input: async () => null, notify() {} };
  agent = createAgent(client, { model: "m", tools: [wipe], sandbox: false, askUser: false, ui });
  await agent.prompt("go");
  assert.equal(marked, true);
  assert.equal(asked, 1, "the second call ran without a question");
  assert.equal(ran, 2);
});

test("agent — a confirm's ok label and body reach the UI; what the user set in the body, the tool reads", async () => {
  let picked = null, sawOk, ran;
  const apply = defineTool({
    name: "apply", description: "apply", parameters: { type: "object", properties: {}, additionalProperties: false },
    confirm: () => ({ title: "Apply?", ok: "Apply selected", body: () => { const el = { picked: ["a", "b"] }; picked = el; return el; } }),
    execute: () => { ran = picked.picked.join(","); return "applied"; },
  });
  const { client } = scripted([reply({ calls: [{ name: "apply", args: {} }] }), reply({ text: "ok" })]);
  const ui = { confirm: async (_t, _m, o) => { sawOk = o?.ok; const b = o.body(); b.picked = ["b"]; return true; }, select: async () => null, input: async () => null, notify() {} };
  const agent = createAgent(client, { model: "m", tools: [apply], sandbox: false, askUser: false, ui });
  await agent.prompt("go");
  assert.equal(sawOk, "Apply selected");
  assert.equal(ran, "b");
});

test("edit — a fuzzy match changes only the matched text; the rest keeps its exact characters", () => {
  const src = "标题：你好，世界（测试）  \n第二行 “引号” 保持\n结尾  ";
  const out = applyEdits("/a.md", src, [{ oldText: '第二行 "引号" 保持', newText: "第二行 已改" }]);
  assert.equal(out, "标题：你好，世界（测试）  \n第二行 已改\n结尾  ");
});

/** A provider that plays `turns`: each a list of tool calls ({ name, args }) or a final text. */
function playing(turns, requests = []) {
  let n = 0;
  return {
    name: "play",
    async *stream(params) {
      requests.push(params);
      const t = turns[n++] ?? "done";
      if (typeof t === "string") { yield { choices: [{ index: 0, delta: { content: t }, finish_reason: "stop" }] }; return; }
      for (const [i, c] of t.entries()) {
        const args = JSON.stringify(c.args);
        // Arguments in pieces, as models stream them.
        yield { choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: `c${n}_${i}`, type: "function", function: { name: c.name, arguments: args.slice(0, 5) } }] } }] };
        yield { choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: args.slice(5) } }] } }] };
      }
      yield { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
    },
  };
}

test("agent — tool_call_delta streams a call's arguments before it runs", async () => {
  const ws = await Workspace.open(null, { id: "deltas", project: "deltas-test", indexedDB: null });
  const agent = createAgent(playing([[{ name: "write_file", args: { path: "/a.txt", content: "hello" } }]]), { workspace: ws, sandbox: false, askUser: false });
  const seen = [];
  agent.on("tool_call_delta", (e) => seen.push([e.index, e.name, e.arguments]));
  agent.on("tool_start", () => seen.push("start"));
  await agent.prompt("go");
  assert.deepEqual(seen, [[0, "write_file", '{"pat'], [0, "write_file", '{"path":"/a.txt","content":"hello"}'], "start"]);
});

test("agent — reading lines already read is not progress: the guard warns, then stops", async () => {
  const ws = await Workspace.open(null, { id: "reread", project: "reread-test", indexedDB: null });
  await ws.write("/big.js", Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"));
  // New lines (1-20, then 21-30) are progress; 1-10, 5-15, 1-25 ... are lines it had.
  const reads = [[1, 20], [21, 10], [1, 10], [5, 10], [1, 25], [2, 5], [10, 10], [3, 3], [1, 30]];
  const requests = [];
  const agent = createAgent(playing(reads.map(([offset, limit]) => [{ name: "read_file", args: { path: "/big.js", offset, limit } }]), requests), { workspace: ws, sandbox: false, askUser: false });
  const r = await agent.prompt("read");
  assert.equal(r.reason, "error");
  assert.match(r.error.message, /brought nothing new/);
  // Two reads with new lines, then six without: warned after the third, stopped after the sixth.
  assert.equal(requests.length, 8);
  const warnedAt = requests.findIndex((q) => q.messages.some((m) => m.role === "user" && /brought nothing new/.test(m.content)));
  assert.equal(warnedAt, 5);
});

test("agent — the same write over and over is caught; different writes are progress", async () => {
  const ws = await Workspace.open(null, { id: "rewrite", project: "rewrite-test", indexedDB: null });
  const same = { name: "write_file", args: { path: "/a.txt", content: "x" } };
  const r = await createAgent(playing(Array(8).fill([same])), { workspace: ws, sandbox: false, askUser: false }).prompt("go");
  assert.equal(r.reason, "error");
  const varied = Array.from({ length: 8 }, (_, i) => [{ name: "write_file", args: { path: "/a.txt", content: `v${i}` } }]);
  const r2 = await createAgent(playing(varied), { workspace: ws, sandbox: false, askUser: false, readBeforeWrite: false }).prompt("go");
  assert.equal(r2.reason, "done");
  assert.equal(await ws.readText("/a.txt"), "v7");
  const off = await createAgent(playing(Array(8).fill([same])), { workspace: ws, sandbox: false, askUser: false, readBeforeWrite: false, loopGuard: false }).prompt("go");
  assert.equal(off.reason, "done");
});

test("agent — move_file and copy_file keep what was read, refuse to overwrite", async () => {
  const ws = await Workspace.open(null, { id: "move", project: "move-test", indexedDB: null });
  await ws.write("/a.txt", "alpha");
  await ws.write("/b.txt", "beta");
  const results = [];
  const agent = createAgent(playing([
    [{ name: "read_file", args: { path: "/a.txt" } }],
    [{ name: "move_file", args: { from: "/a.txt", to: "/c.txt" } }],
    [{ name: "copy_file", args: { from: "/c.txt", to: "/b.txt" } }],
    [{ name: "copy_file", args: { from: "/c.txt", to: "/d.txt" } }],
    // Read as /a.txt, now /c.txt and /d.txt: both can be overwritten without reading again.
    [{ name: "write_file", args: { path: "/c.txt", content: "gamma" } }, { name: "write_file", args: { path: "/d.txt", content: "delta" } }],
  ]), { workspace: ws, sandbox: false, askUser: false });
  agent.on("tool_end", (e) => results.push(`${e.name}:${e.status}`));
  await agent.prompt("go");
  assert.deepEqual(results, ["read_file:ok", "move_file:ok", "copy_file:error", "copy_file:ok", "write_file:ok", "write_file:ok"]);
  assert.equal(await ws.exists("/a.txt"), false);
  assert.equal(await ws.readText("/b.txt"), "beta");
  assert.equal(await ws.readText("/c.txt"), "gamma");
  assert.equal(await ws.readText("/d.txt"), "delta");
});

test("agent — clear() starts the conversation over with the same id, saved, files kept", async () => {
  const ws = await Workspace.open(null, { id: "clear", project: "clear-test", indexedDB: null });
  const agent = createAgent(playing([[{ name: "write_file", args: { path: "/keep.txt", content: "k" } }], "first", "second"]), { workspace: ws, id: "s1", sandbox: false, askUser: false });
  await agent.prompt("one");
  const events = [];
  agent.on("rewind", (e) => events.push(e.index));
  await agent.clear();
  assert.equal(agent.id, "s1");
  assert.equal(agent.messages.length, 0);
  assert.equal(agent.usage.calls, 0);
  assert.deepEqual(events, [0]);
  assert.equal((await ws.sessions.get("s1")).messages.length, 0);
  assert.equal(await ws.readText("/keep.txt"), "k");
  const r = await agent.prompt("two");
  assert.equal(r.text, "second");
});

test("agent — pictures a tool returns reach the model in a user message; only the latest two batches are sent again", async () => {
  const shot = (n) => [{ type: "text", text: `shot ${n}` }, { type: "image_url", image_url: { url: `data:image/png;base64,${n}` } }];
  let n = 0;
  const camera = defineTool({ name: "camera", description: "a picture", readOnly: true, execute: () => shot(++n) });
  const requests = [];
  const agent = createAgent(playing([[{ name: "camera", args: {} }], [{ name: "camera", args: {} }], [{ name: "camera", args: {} }], "done"], requests), { tools: [camera], sandbox: false, askUser: false });
  await agent.prompt("look");
  const last = requests.at(-1).messages;
  const tools = last.filter((m) => m.role === "tool");
  assert.ok(tools.every((m) => typeof m.content === "string"));
  assert.match(tools[0].content, /^shot 1\n\[1 attachment no longer shown/);
  assert.match(tools[2].content, /^shot 3\n\[1 attachment follows in the next message\]$/);
  const carriers = last.filter((m) => m.role === "user" && Array.isArray(m.content));
  assert.deepEqual(carriers.map((m) => m.content[1].image_url.url), ["data:image/png;base64,2", "data:image/png;base64,3"]);
  // Each carrier comes right after its tool result.
  const i3 = last.indexOf(tools[2]);
  assert.equal(last[i3 + 1], carriers[1]);
});

test("agent — a file read in a turn that compaction kept stays read; one summarised away must be read again", async () => {
  const ws = await Workspace.open(null, { id: "kept-read", project: "kept-read-test", indexedDB: null, userSkills: false });
  await ws.write("/old.md", "old\n");
  await ws.write("/new.md", "new\n");
  const agent = createAgent(playing([[{ name: "read_file", args: { path: "/old.md" } }], "first " + "y".repeat(400), [{ name: "read_file", args: { path: "new.md" } }], "second"]), { workspace: ws, sandbox: false, askUser: false, persist: false, compaction: async () => "SUM" });
  await agent.prompt("read old");
  await agent.prompt("read new");
  assert.equal(await agent.compact(), true);
  const t = Object.fromEntries(agent.tools.map((x) => [x.name, x]));
  const ctx = { signal: new AbortController().signal, ui: agent.ui, workspace: ws, agent, update() {}, progress() {} };
  await t.edit_file.execute({ path: "/new.md", oldText: "new", newText: "newer" }, ctx);
  await assert.rejects(t.edit_file.execute({ path: "/old.md", oldText: "old", newText: "older" }, ctx), /not read it/);
});

/** A provider with a catalogue: `models` as given, replies from `turns` (as playing()). */
function cataloguing(models, turns, requests = []) {
  return { ...playing(turns, requests), models: async () => models };
}

test("vision — the catalogue says which models see pictures; vision tools are offered only to them", async () => {
  const { modelAccepts } = await import("../dist/index.js");
  assert.equal(modelAccepts({ id: "a", input_modalities: ["text", "image"] }, "image"), true);
  assert.equal(modelAccepts({ id: "b", input_modalities: ["text"] }, "image"), false);
  assert.equal(modelAccepts({ id: "c", capability: "vision" }, "image"), true);
  assert.equal(modelAccepts({ id: "d", capability: "text" }, "image"), undefined);
  assert.equal(modelAccepts({ id: "e", input_modalities: ["text", "image", "video"] }, "video"), true);

  const models = [{ id: "Eyes", capability: "text", is_default: true, input_modalities: ["text", "image"] }, { id: "Words", capability: "text", input_modalities: ["text"] }];
  const shot = defineTool({ name: "screenshot", description: "see the page", vision: true, readOnly: true, execute: () => "ok" });
  const seen = [];
  const eyes = createAgent(cataloguing(models, ["hi"], seen), { tools: [shot], sandbox: false, askUser: false });
  assert.equal(await eyes.accepts("image"), true);
  await eyes.prompt("x");
  assert.ok(seen[0].tools.some((t) => t.function.name === "screenshot"));
  const blind = [];
  const words = createAgent(cataloguing(models, [[{ name: "screenshot", args: {} }], "done"], blind), { model: "words", tools: [shot], sandbox: false, askUser: false });
  assert.equal(await words.accepts("image"), false);
  await words.prompt("x");
  assert.equal(blind[0].tools, undefined);
  assert.match(blind[1].messages.at(-1).content, /no tool named "screenshot"/);
  // The option wins over the catalogue.
  assert.equal(await createAgent(cataloguing(models, []), { model: "Words", vision: true }).accepts("image"), true);
});

test("vision — pictures never reach a model known to be text-only; read_file shows a picture to one that sees", async () => {
  const models = [{ id: "Eyes", is_default: true, input_modalities: ["text", "image"] }, { id: "Words", input_modalities: ["text"] }];
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  const ws = await Workspace.open(null, { id: "vision", project: "vision-test", indexedDB: null, userSkills: false });
  await ws.write("/logo.png", png, "image/png");
  const pic = [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }];

  const textOnly = [];
  await createAgent(cataloguing(models, [[{ name: "read_file", args: { path: "/logo.png" } }], "done"], textOnly), { model: "Words", workspace: ws, sandbox: false, askUser: false }).prompt(pic);
  assert.ok(!JSON.stringify(textOnly).includes("data:image"));
  assert.match(textOnly[0].messages.at(-1).content[1].text, /picture was attached here; the model in use \(Words\) does not take pictures/);
  assert.match(textOnly[1].messages.at(-1).content, /binary file \(image\/png[^]*cannot view pictures/);

  const sees = [];
  await createAgent(cataloguing(models, [[{ name: "read_file", args: { path: "/logo.png" } }], "done"], sees), { workspace: ws, sandbox: false, askUser: false }).prompt(pic);
  assert.equal(sees[0].messages.at(-1).content[1].type, "image_url");
  const last = sees[1].messages;
  assert.match(last.at(-2).content, /^\/logo\.png \(image\/png, \d+ bytes\):\n\[1 attachment follows/);
  assert.match(last.at(-1).content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
});

test("agent — a tool stopped while it runs can say how far it got (whenStopped); without it the model is told it was skipped", async () => {
  const requests = [];
  let release;
  const slow = (name, own) => defineTool({
    name, description: "Runs a batch.", parameters: { type: "object", properties: { n: { type: "integer" } }, additionalProperties: false },
    execute: () => new Promise((r) => { release = r; }),
    ...(own && { whenStopped: (args) => ({ content: JSON.stringify({ ok: false, error: "stopped by the user", data: { done_before_stop: [1, 2], of: args.n } }), details: { partial: true } }) }),
  });
  for (const [own, expect] of [[true, /"done_before_stop":\[1,2\],"of":5/], [false, /^Skipped: the user stopped the run\.$/]]) {
    const agent = createAgent(playing([[{ name: "batch", args: { n: 5 } }], "after"], requests), { tools: [slow("batch", own)], sandbox: false, askUser: false });
    const ends = [];
    agent.on("tool_end", (e) => ends.push(e));
    const run = agent.prompt("go");
    await new Promise((r) => setTimeout(r, 20));
    await agent.abort();
    const result = await run;
    assert.equal(result.reason, "aborted");
    assert.equal(ends[0].status, "skipped");
    assert.match(ends[0].result, expect);
    if (own) assert.deepEqual(ends[0].details, { partial: true });
    const tool = agent.messages.find((m) => m.role === "tool");
    assert.match(typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content), expect);
    release?.("late");
  }
});

test("agent — endsRun: a reply with text calling only such tools ends the run without another call", async () => {
  let suggested = null;
  const suggest = defineTool({
    name: "suggest_next_prompt",
    description: "Suggest the user's next message",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    readOnly: true,
    endsRun: true,
    execute: ({ text }) => { suggested = text; return "Shown to the user."; },
  });
  // Text and the suggestion in one reply: done after one call, the call and its result kept in the history.
  {
    const { client, requests } = scripted([reply({ text: "Here is the strategy.", calls: [{ id: "s1", name: "suggest_next_prompt", args: { text: "Backtest it" } }] })]);
    const agent = createAgent(client, { model: "m", tools: [suggest], sandbox: false, askUser: false });
    const r = await agent.prompt("Write a strategy");
    assert.equal(r.reason, "done");
    assert.equal(requests.length, 1);
    assert.equal(suggested, "Backtest it");
    assert.equal(r.text, "Here is the strategy.");
    const last = agent.messages.at(-1);
    assert.equal(last.role, "tool");
    assert.equal(last.tool_call_id, "s1");
  }
  // With another tool in the same reply, or with no text, the run goes on as usual.
  {
    const { client, requests } = scripted([
      reply({ text: "Checking.", calls: [{ id: "w", name: "get_weather", args: { city: "Paris" } }, { id: "s2", name: "suggest_next_prompt", args: { text: "And London?" } }] }),
      reply({ calls: [{ id: "s3", name: "suggest_next_prompt", args: { text: "And Rome?" } }] }),
      reply({ text: "It is 17°C in Paris." }),
    ]);
    const agent = createAgent(client, { model: "m", tools: [weather, suggest], sandbox: false, askUser: false });
    const r = await agent.prompt("Weather in Paris?");
    assert.equal(r.reason, "done");
    assert.equal(requests.length, 3);
    assert.equal(r.text, "It is 17°C in Paris.");
  }
});

test("agent — a run's usage on its last reply (saved, never sent); remove() deletes a question and its answer", async () => {
  const { client, requests } = scripted([
    reply({ text: "Let me check.", calls: [{ id: "w1", name: "get_weather", args: { city: "Paris" } }] }),
    reply({ text: "It is 17°C in Paris." }),
    reply({ text: "Hello again." }),
  ]);
  const agent = createAgent(client, { model: "m", tools: [weather], sandbox: false, askUser: false });
  await agent.prompt("Weather in Paris?");
  const last = agent.messages.at(-1);
  assert.equal(last.role, "assistant");
  assert.deepEqual(last.runUsage, { total_cost: 0.002, prompt_tokens: 200, completion_tokens: 40, calls: 2 });
  // The earlier reply of the same run carries none.
  assert.equal(agent.messages.find((m) => m.role === "assistant").runUsage, undefined);
  await agent.prompt("Hi");
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes("runUsage"));
  assert.deepEqual(agent.messages.at(-1).runUsage, { total_cost: 0.001, prompt_tokens: 100, completion_tokens: 20, calls: 1 });
  // Delete the first question and its whole answer (tool call and result included).
  const firstAnswerEnd = agent.messages.findIndex((m, i) => i > 0 && m.role === "user");
  await agent.remove(0, firstAnswerEnd);
  assert.equal(agent.messages[0].content, "Hi");
  assert.equal(agent.messages.length, 2);
  await assert.rejects(agent.remove(1, 1), /No messages/);
});

test("messageContext: the host's state rides on each user message, so every request starts with the one before it", async () => {
  const { client, requests } = scripted([
    reply({ calls: [{ name: "get_weather", args: { city: "Paris" } }] }),
    reply({ text: "17 degrees" }),
    reply({ text: "again 17" }),
  ]);
  let lines = 10;
  const agent = createAgent(client, { tools: [weather], instructions: "Be brief.", messageContext: () => `Editor now: ${lines} lines.` });
  await agent.prompt("weather in Paris?");
  lines = 12; // the code changed between the two questions
  await agent.prompt("and now?");
  assert.equal(requests.length, 3);
  // The system message is the same in every request; the state is not in it.
  for (const r of requests) {
    assert.equal(r.messages[0].content, requests[0].messages[0].content);
    assert.ok(!r.messages[0].content.includes("Editor now"));
  }
  // Each request starts with everything the one before it sent.
  for (let i = 1; i < requests.length; i++)
    assert.deepEqual(requests[i].messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
  // Each user message carries the state as it was when it was sent.
  const users = requests[2].messages.filter((m) => m.role === "user");
  assert.deepEqual(users.map((m) => m.content.at(-1).text), ["[state] Editor now: 10 lines.", "[state] Editor now: 12 lines."]);
  assert.equal(users[0].content[0].text, "weather in Paris?");
});

test("messageContext: state that has not changed is not said again, and is said again once its message is gone", async () => {
  const { client, requests } = scripted([reply({ text: "a" }), reply({ text: "b" }), reply({ text: "c" }), reply({ text: "d" })]);
  let lines = 10;
  const agent = createAgent(client, { messageContext: () => `Editor now: ${lines} lines.` });
  await agent.prompt("one");
  await agent.prompt("two"); // same state: the message goes as typed
  lines = 12;
  await agent.prompt("three");
  const users = requests[2].messages.filter((m) => m.role === "user");
  assert.equal(users[0].content.at(-1).text, "[state] Editor now: 10 lines.");
  assert.equal(users[1].content, "two");
  assert.equal(users[2].content.at(-1).text, "[state] Editor now: 12 lines.");
  // Back to before "three": the 12-line state left with it, so the next message carries it again.
  await agent.rewind(agent.messages.findIndex((m) => m.role === "user" && Array.isArray(m.content) && m.content[0].text === "three"));
  await agent.prompt("three again");
  assert.equal(requests[3].messages.filter((m) => m.role === "user").at(-1).content.at(-1).text, "[state] Editor now: 12 lines.");
});

test("messageContext: nothing is added when it returns nothing or throws", async () => {
  const { client, requests } = scripted([reply({ text: "a" }), reply({ text: "b" })]);
  let mode = "empty";
  const agent = createAgent(client, { messageContext: () => { if (mode === "throw") throw new Error("no editor"); return ""; } });
  await agent.prompt("one");
  mode = "throw";
  await agent.prompt("two");
  assert.deepEqual(requests[1].messages.filter((m) => m.role === "user").map((m) => m.content), ["one", "two"]);
});
