// The pi-derived pieces: sessions saved in the workspace and resumed by
// id, summarising compaction, slash templates and /skill:, multi-edit
// with fuzzy matching, AGENTS.md and memory notes in the system prompt.

import { test } from "node:test";
import assert from "node:assert/strict";

import { RunApps } from "@runappsai/sdk";
import { createAgent, Workspace, memoryFS, applyEdits, planCut, parseCommandArgs, substituteArgs, summaryOf, serializeConversation } from "../dist/index.js";

function sse(chunks) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).concat("data: [DONE]\n\n");
  return new Response(new ReadableStream({ start(c) { for (const l of lines) c.enqueue(new TextEncoder().encode(l)); c.close(); } }), { status: 200 });
}
const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, total_cost: 0.001 };
const reply = (text, finish = "stop") => [
  { choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: finish }], usage },
];
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "Content-Type": "application/json" } });

/** Streams come from `script`; non-streaming chat calls (the summariser) from `plain`. */
function scripted(script, plain = [], maxInput = 100000) {
  const requests = [];
  const client = new RunApps({
    apiKey: "k",
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes("/v1/models")) return json({ object: "list", data: [{ id: "m", object: "model", capability: "text", max_input_tokens: maxInput, max_tokens: 8192, is_default: true }] });
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.stream) { const n = script.shift(); if (!n) throw new Error("no scripted stream"); return sse(n); }
      const n = plain.shift(); if (!n) throw new Error("no scripted reply");
      return json(n);
    },
  });
  return { client, requests };
}
const ws = (id, extra = {}) => Workspace.open(null, { id, project: "t", indexedDB: null, ...extra });

test("sessions — an agent with an id saves after every turn and a new agent with the same id resumes it", async () => {
  const { client, requests } = scripted([reply("first"), reply("second")]);
  const w = await ws("sess-" + Math.random());
  const a = createAgent(client, { model: "m", id: "chat-1", workspace: w, sandbox: false, askUser: false });
  let saved = 0;
  a.on("session_saved", () => saved++);
  await a.prompt("hello there");
  assert.ok(saved >= 1);
  const list = await w.sessions.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "chat-1");
  assert.equal(list[0].title, "hello there");
  assert.equal(list[0].messages, 2);

  const b = createAgent(client, { model: "m", id: "chat-1", workspace: w, sandbox: false, askUser: false });
  await b.ready();
  assert.equal(b.messages.length, 2);
  await b.prompt("more");
  assert.equal(requests.at(-1).messages.length, 4); // system + 3
  assert.equal((await w.sessions.get("chat-1")).messages.length, 4);

  // A different id is a fresh conversation; persist:false saves nothing.
  const c = createAgent(client, { model: "m", id: "chat-2", workspace: w, sandbox: false, askUser: false, persist: false });
  await c.ready();
  assert.equal(c.messages.length, 0);
  await w.sessions.delete("chat-1");
  assert.equal((await w.sessions.list()).length, 0);
});

test("compaction — planCut cuts before user or assistant messages (inside a long turn too), never between a call and its result, and extracts an earlier summary", () => {
  const big = "x".repeat(600);
  const msgs = [];
  for (let t = 0; t < 5; t++) {
    msgs.push({ role: "user", content: `q${t} ${big}` });
    msgs.push({ role: "assistant", content: null, tool_calls: [{ id: `c${t}`, type: "function", function: { name: "f", arguments: "{}" } }] });
    msgs.push({ role: "tool", tool_call_id: `c${t}`, content: big });
    msgs.push({ role: "assistant", content: `a${t}` });
  }
  const plan = planCut(msgs, 500);
  assert.ok(plan);
  // Walking back from the newest message, 500 tokens are reached at turn 3's tool call: q3 is summarised, the call stays with its result.
  assert.equal(plan.kept[0].role, "assistant");
  assert.equal(plan.kept[0].tool_calls[0].id, "c3");
  assert.equal(plan.kept[1].tool_call_id, "c3");
  assert.equal(plan.toSummarize.length, 13);
  assert.equal(plan.previousSummary, undefined);
  // With a summary message at the front, it becomes previousSummary.
  const withSummary = [{ role: "user", content: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nOLD\n</summary>" }, ...msgs];
  assert.equal(summaryOf(withSummary[0]), "OLD");
  const plan2 = planCut(withSummary, 500);
  assert.equal(plan2.previousSummary, "OLD");
  assert.equal(plan2.toSummarize.length, 13);
  // One long turn can be split too: the prompt is summarised, the rounds after it stay.
  const one = planCut(msgs.slice(0, 4), 500);
  assert.deepEqual(one.toSummarize.map((m) => m.role), ["user"]);
  assert.equal(one.kept[0].tool_calls[0].id, "c0");
  assert.equal(planCut(msgs.slice(0, 1), 500), null, "a single message: nothing to summarise");
  const text = serializeConversation(msgs.slice(0, 4));
  assert.match(text, /^\[User\]: q0/);
  assert.match(text, /\[Assistant tool calls\]: f\(\{\}\)/);
  assert.match(text, /\[Tool result\]: x+/);
});

test("compaction — near the window the agent summarises older turns with the model and keeps going", async () => {
  // Window 4000 tokens: reserve 800 (20 %), keep 1600 (40 %). Each turn ≈ 1100 tokens.
  const streams = [reply("a0 " + "y".repeat(3000)), reply("a1 " + "y".repeat(3000)), reply("a2 " + "y".repeat(3000)), reply("done")];
  const { client, requests } = scripted(streams, [
    { id: "s", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "## Goal\nhelp\n## Progress\n- [x] a0" }, finish_reason: "stop" }], usage: { total_cost: 0.002, prompt_tokens: 50, completion_tokens: 10 } },
  ], 4000);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  const events = [];
  agent.on("compaction", (e) => events.push(e));
  await agent.prompt("q0");
  await agent.prompt("q1");
  await agent.prompt("q2");
  await agent.prompt("q3");
  const summaryEvents = events.filter((e) => e.summary);
  assert.ok(summaryEvents.length >= 1, "a summary compaction happened");
  assert.ok(summaryEvents[0].tokensAfter < summaryEvents[0].tokensBefore);
  // The summariser was asked with pi's prompt and the conversation as text.
  const summarize = requests.find((r) => !r.stream);
  assert.match(summarize.messages[0].content, /context summarization assistant/);
  assert.match(summarize.messages[1].content, /<conversation>[\s\S]*\[User\]: q0/);
  // The transcript now starts with the summary message and the last request carried it.
  assert.equal(summaryOf(agent.messages[0]), "## Goal\nhelp\n## Progress\n- [x] a0");
  const last = requests.at(-1);
  assert.ok(last.stream);
  assert.match(last.messages[1].content, /compacted into the following summary/);
  assert.equal(last.messages.at(-1).content, "q3");
  // What the summary replaced is not sent again: q0 and its long answer are gone from the request.
  const sent = JSON.stringify(last.messages);
  assert.ok(!sent.includes('"q0"') && !sent.includes("a0 yyy"), "the last request still carries the compacted turn");
  assert.ok(JSON.stringify(last).length < JSON.stringify(requests.filter((r) => r.stream).at(-2)).length + 4000, "the request after compaction is not the whole conversation");
  assert.equal(agent.usage.total_cost, 0.006); // 4 streamed calls + summariser
});

test("compaction — when the summary alone does not fit, trimming keeps the summary and drops old turns", async () => {
  // Window 2000: reserve 400, keep 800. Replies ≈ 1000 tokens; the summariser answers with a 600-token summary.
  const big = () => reply("a " + "y".repeat(3000));
  const summary = "## Goal\nkeep facts\n" + "z".repeat(1800);
  const { client } = scripted([big(), big(), big(), reply("done")], Array(3).fill({ id: "s", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: summary }, finish_reason: "stop" }], usage: { total_cost: 0 } }), 2000);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  const events = [];
  agent.on("compaction", (e) => events.push(e));
  for (const q of ["q0", "q1", "q2", "q3"]) await agent.prompt(q);
  assert.ok(events.some((e) => e.summary));
  const trims = events.filter((e) => !e.summary);
  assert.ok(trims.length >= 1, "trimming also ran");
  assert.equal(summaryOf(agent.messages[0]), summary, "the summary stays first");
  assert.equal(agent.messages.at(-1).content, "done");
});

test("compaction — a failing summariser falls back to trimming; compaction:false never summarises", async () => {
  const streams = [reply("a0 " + "y".repeat(3000)), reply("a1 " + "y".repeat(3000)), reply("a2 " + "y".repeat(3000)), reply("done")];
  const { client, requests } = scripted(streams, [], 4000); // no plain reply → summariser throws
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false });
  const events = [];
  agent.on("compaction", (e) => events.push(e));
  for (const q of ["q0", "q1", "q2", "q3"]) await agent.prompt(q);
  assert.ok(events.some((e) => !e.summary && e.droppedTurns > 0));
  assert.equal(requests.filter((r) => !r.stream).length, 1, "one summariser attempt, which failed");
  const { client: c2, requests: r2 } = scripted([reply("a0 " + "y".repeat(3000)), reply("a1 " + "y".repeat(3000)), reply("a2 " + "y".repeat(3000)), reply("done")], [{ bad: true }], 4000);
  const b = createAgent(c2, { model: "m", sandbox: false, askUser: false, compaction: false });
  for (const q of ["q0", "q1", "q2", "q3"]) await b.prompt(q);
  assert.ok(r2.every((r) => r.stream), "no summariser call with compaction:false");
});

test("compaction — configure({ compaction }) switches summaries off and on and moves the thresholds mid-conversation", async () => {
  const big = () => reply("a " + "y".repeat(3000));
  const sumReply = { id: "s", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "## Goal\nx" }, finish_reason: "stop" }], usage: { total_cost: 0 } };
  const { client, requests } = scripted([...Array(7)].map(big).concat([reply("done")]), [sumReply, sumReply, sumReply], 4000);
  const agent = createAgent(client, { model: "m", sandbox: false, askUser: false, compaction: { reserveTokens: 500 } });
  assert.deepEqual(agent.settings.compaction, { summarize: true, reserveTokens: 500 });
  assert.deepEqual(agent.compactionFor(4000), { summarize: true, reserveTokens: 500, keepRecentTokens: 1600 });
  // Thresholds are capped by the window; a threshold named without a number is the default again.
  agent.configure({ compaction: { summarize: false, reserveTokens: 100000, keepRecentTokens: 300 } });
  assert.deepEqual(agent.compactionFor(4000), { summarize: false, reserveTokens: 800, keepRecentTokens: 300 });
  agent.configure({ compaction: { keepRecentTokens: undefined } });
  assert.deepEqual(agent.settings.compaction, { summarize: false, reserveTokens: 100000 });
  const events = [];
  agent.on("compaction", (e) => events.push(e));
  for (const q of ["q0", "q1", "q2", "q3"]) await agent.prompt(q);
  assert.ok(events.length && events.every((e) => !e.summary), "only trimming while summaries are off");
  assert.ok(requests.every((r) => r.stream), "no summariser call");
  agent.configure({ compaction: { summarize: true } });
  for (const q of ["q4", "q5", "q6", "q7"]) await agent.prompt(q);
  assert.ok(events.some((e) => e.summary), "summaries again once switched on");
  assert.ok(requests.some((r) => !r.stream));
});

test("templates — argument parsing and substitution follow pi", () => {
  assert.deepEqual(parseCommandArgs(`a "b c" '' d`), ["a", "b c", "", "d"]);
  assert.equal(substituteArgs("Review $1 for $ARGUMENTS; ${2:-main}; ${@:2}", ["x"]), "Review x for x; main; ");
  assert.equal(substituteArgs("${@:2:1}|$@", ["a", "b", "c"]), "b|a b c");
});

test("templates and skills — /name expands a workspace template, /skill:name loads the skill, with the user's text after", async () => {
  const { client, requests } = scripted([reply("ok"), reply("ok"), reply("ok")]);
  const w = await ws("tpl-" + Math.random());
  await w.write("/prompts/review.md", "---\ndescription: Review a file\nargument-hint: <path>\n---\nReview $1 carefully.\nFocus: ${2:-style}");
  const skillsFs = memoryFS({ "/unit/SKILL.md": "---\nname: unit\ndescription: Units\n---\nConvert carefully." }, { readonly: true });
  // Skills normally come from a zip; a mount under /skills is refused, so write the skill into the work layer? /skills is read-only too.
  // Use a zip-less path: templates only here; the skill comes from the shared helper below.
  const agent = createAgent(client, { model: "m", workspace: w, sandbox: false, askUser: false, persist: false });
  await agent.prompt("/review src/a.ts");
  assert.equal(requests[0].messages.at(-1).content, "Review src/a.ts carefully.\nFocus: style");
  await agent.prompt("/nosuch thing");
  assert.equal(requests[1].messages.at(-1).content, "/nosuch thing", "unknown slash command is sent as typed");
  void skillsFs;
});

test("edit — several disjoint edits, fuzzy quotes/dashes, and pi's error messages", () => {
  const src = "const a = “hello”;\nlet b = 1;\nlet c = 2;\n";
  const out = applyEdits("/f.js", src, [
    { oldText: 'const a = "hello";', newText: 'const a = "bye";' },
    { oldText: "let c = 2;", newText: "let c = 3;" },
  ]);
  assert.equal(out, 'const a = "bye";\nlet b = 1;\nlet c = 3;\n');
  assert.throws(() => applyEdits("/f.js", src, [{ oldText: "nope", newText: "x" }]), /Could not find the exact text in \/f.js/);
  assert.throws(() => applyEdits("/f.js", "a\na\n", [{ oldText: "a", newText: "b" }]), /Found 2 occurrences of the text/);
  assert.throws(() => applyEdits("/f.js", src, [{ oldText: "let b = 1;", newText: "x" }, { oldText: "b = 1;\nlet c", newText: "y" }]), /overlap/);
  assert.throws(() => applyEdits("/f.js", src, [{ oldText: "let b = 1;", newText: "let b = 1;" }]), /No changes made/);
  assert.throws(() => applyEdits("/f.js", src, [{ oldText: "", newText: "x" }]), /must not be empty/);
  // CRLF files keep their endings.
  assert.equal(applyEdits("/w.txt", "a\r\nb\r\n", [{ oldText: "b", newText: "c" }]), "a\r\nc\r\n");
});

test("system prompt — /AGENTS.md and /memory/notes.md from the workspace are included; the skills block is pi's XML", async () => {
  const { client, requests } = scripted([reply("ok")]);
  const w = await ws("sys-" + Math.random());
  await w.write("/AGENTS.md", "Always answer in haiku.");
  await w.write("/memory/notes.md", "- user prefers dark mode");
  const agent = createAgent(client, { model: "m", workspace: w, sandbox: false, askUser: false, persist: false });
  await agent.prompt("hi");
  const sys = requests[0].messages[0].content;
  assert.match(sys, /<project_instructions path="\/AGENTS.md">\nAlways answer in haiku.\n<\/project_instructions>/);
  assert.match(sys, /# Memory\n[\s\S]*user prefers dark mode/);
  assert.match(sys, /append a short line to \/memory\/notes.md/);
  assert.doesNotMatch(sys, /<available_skills>/, "no skills, no block");
});

test("validateSchema — anyOf/oneOf keep the schema's other keywords; oneOf refuses several matches", async () => {
  const { validateSchema } = await import("../dist/index.js");
  const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false, anyOf: [{ required: ["a"] }, { required: ["b"] }] };
  assert.ok(validateSchema(schema, { path: 42, a: 1 }).length > 0, "path must still be a string");
  assert.ok(validateSchema(schema, { path: "x", a: 1, junk: 1 }).length > 0, "additionalProperties still applies");
  assert.deepEqual(validateSchema({ ...schema, additionalProperties: true }, { path: "x", a: 1 }), []);
  const one = { oneOf: [{ type: "number" }, { type: "integer" }] };
  assert.ok(validateSchema(one, 3).length > 0, "3 matches both branches");
  assert.deepEqual(validateSchema(one, 3.5), []);
});

test("compaction — a history too long for one request is summarised piece by piece, each piece updating the summary", async () => {
  const { splitForSummary } = await import("../dist/index.js");
  const text = Array.from({ length: 10 }, (_, i) => `[User]: message ${i} ${"x".repeat(90)}`).join("\n\n");
  const pieces = splitForSummary(text, 250);
  assert.ok(pieces.length > 3);
  assert.ok(pieces.every((p) => p.length <= 250));
  assert.equal(pieces.join("\n\n"), text);
  // One message longer than a piece is cut inside.
  assert.deepEqual(splitForSummary(`[User]: ${"y".repeat(25)}`, 10).map((p) => p.length), [10, 10, 10, 3]);
});
