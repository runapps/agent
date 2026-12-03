// ask_user and forms with choices: several questions go to the UI as one form when it has one,
// and one at a time (as before) when it has not or when there is only one. Runs against dist/.

import { test } from "node:test";
import assert from "node:assert/strict";

import { askUserTool, validateSchema } from "../dist/index.js";

const tool = askUserTool();
const ctx = (ui) => ({ ui, signal: new AbortController().signal });
const run = (args, ui) => tool.execute(args, ctx(ui));

const three = {
  questions: [
    { question: "Which exchange?", options: [{ label: "Binance" }, { label: "OKX", description: "OKX spot" }] },
    { question: "Which assets?", options: [{ label: "BTC" }, { label: "ETH" }], multi: true, allow_other: false },
    { question: "Budget in USDT?" },
  ],
};

test("ask_user — several questions are one form call, the answers in the old Q/A text", async () => {
  const calls = [];
  const ui = {
    select: async () => assert.fail("select must not be called"),
    input: async () => assert.fail("input must not be called"),
    form: async (title, fields) => { calls.push({ title, fields }); return { q1: "OKX", q2: ["BTC", "ETH"], q3: "500" }; },
  };
  const r = await run(three, ui);
  assert.equal(calls.length, 1);
  const [f1, f2, f3] = calls[0].fields;
  assert.deepEqual(f1, { name: "q1", label: "Which exchange?", options: [{ value: "Binance", label: "Binance", description: undefined }, { value: "OKX", label: "OKX", description: "OKX spot" }], multi: false, allowOther: true });
  assert.equal(f2.multi, true);
  assert.equal(f2.allowOther, false);
  assert.deepEqual(f3, { name: "q3", label: "Budget in USDT?", required: true });
  assert.equal(r.content, "Q: Which exchange?\nA: OKX\n\nQ: Which assets?\nA: BTC, ETH\n\nQ: Budget in USDT?\nA: 500");
  assert.deepEqual(r.details.answers[1], { question: "Which assets?", answer: ["BTC", "ETH"] });
});

test("ask_user — a dismissed form is 'not answered'", async () => {
  const r = await run(three, { select: async () => null, input: async () => null, form: async () => null });
  assert.match(r.content, /dismissed the question/);
});

test("ask_user — without form, questions are asked one at a time as before", async () => {
  const seen = [];
  const ui = {
    select: async (title, options, o) => { seen.push(["select", title, !!o.multi]); return o.multi ? ["BTC"] : ["Binance"]; },
    input: async (title) => { seen.push(["input", title]); return "100"; },
  };
  const r = await run(three, ui);
  assert.deepEqual(seen, [["select", "Which exchange?", false], ["select", "Which assets?", true], ["input", "Budget in USDT?"]]);
  assert.equal(r.content, "Q: Which exchange?\nA: Binance\n\nQ: Which assets?\nA: BTC\n\nQ: Budget in USDT?\nA: 100");
});

test("ask_user — a single question keeps its own card even when the UI has forms", async () => {
  let formCalled = false;
  const ui = { select: async () => ["OKX"], input: async () => null, form: async () => { formCalled = true; return {}; } };
  const r = await run({ questions: [three.questions[0]] }, ui);
  assert.equal(formCalled, false);
  assert.equal(r.content, "Q: Which exchange?\nA: OKX");
});

test("ask_user — up to four questions, not five", () => {
  const q = { question: "x" };
  assert.deepEqual(validateSchema(tool.parameters, { questions: [q, q, q, q] }), []);
  assert.ok(validateSchema(tool.parameters, { questions: [q, q, q, q, q] }).length > 0);
});
