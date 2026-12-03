// What a request carries of tool results. The conversation keeps every result as the
// tool returned it (up to its maxResultChars); each request is shaped here, so one big
// result does not ride along in every later call:
//   - a result over SEND_MAX characters goes as its head and tail, with a note;
//   - a result from before the latest user message over KEEP_OLD goes as a one-line notice;
//   - while a request is over its budget, this run's older results get the notice too,
//     all but the newest KEEP_RECENT.
// Earlier turns are shaped the same way for the whole run, so the start of what is sent
// stays the same from one call to the next (the provider's prompt cache keeps hitting).
// recall_result reads any of them again from the conversation.

import type { ChatMessage, ContentPart } from "./llm.js";
import { estimateTokens } from "./context.js";
import { defineTool } from "./tool.js";
import type { Tool } from "./types.js";

const SEND_MAX = 20_000, HEAD = 16_000, TAIL = 3_000;
const KEEP_OLD = 2_000;
const KEEP_RECENT = 4;
const RECALL_MAX = 18_000;
export const RECALL_TOOL = "recall_result";

function callIndex(messages: ChatMessage[]): Map<string, { name: string; args: string }> {
  const calls = new Map<string, { name: string; args: string }>();
  for (const m of messages) for (const c of m.tool_calls ?? []) calls.set(c.id ?? "", { name: c.function.name, args: c.function.arguments ?? "" });
  return calls;
}

function notice(m: ChatMessage, text: string, call?: { name: string; args: string }): ChatMessage {
  let args = call?.args ?? "";
  if (args.length > 200) args = `${args.slice(0, 200)}…`;
  return { ...m, content: `[The result of ${call?.name ?? "this call"} ${args} is not repeated here (${text.length} characters). ${RECALL_TOOL} {"id":"${m.tool_call_id}"} reads it again; give offset or grep for a part of it.]` };
}

function clip(m: ChatMessage, text: string): ChatMessage {
  if (text.length <= SEND_MAX) return m;
  return { ...m, content: `${text.slice(0, HEAD)}\n\n[… ${text.length - HEAD - TAIL} characters left out of ${text.length}. ${RECALL_TOOL} {"id":"${m.tool_call_id}","offset":${HEAD}} reads on from here; grep finds lines.]\n\n${text.slice(text.length - TAIL)}` };
}

/** `messages` as the model is sent them (see the top of this file); `budget` in tokens, 0 for none. */
export function shapeResults(messages: ChatMessage[], budget: number, system?: string): ChatMessage[] {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user") { start = i; break; }
  let calls: ReturnType<typeof callIndex> | null = null;
  const out = messages.map((m, i) => {
    if (m.role !== "tool" || typeof m.content !== "string") return m; // pictures are moved and dropped elsewhere
    if (i < start && m.content.length > KEEP_OLD) return notice(m, m.content, (calls ??= callIndex(messages)).get(m.tool_call_id ?? ""));
    return clip(m, m.content);
  });
  if (!(budget > 0) || estimateTokens(out, system) <= budget) return out;
  const mine: number[] = [];
  for (let i = start; i < out.length; i++) {
    const m = messages[i]!;
    if (m.role === "tool" && typeof m.content === "string" && m.content.length > KEEP_OLD) mine.push(i);
  }
  for (let q = 0; q < mine.length - KEEP_RECENT; q++) {
    const i = mine[q]!, m = messages[i]!;
    out[i] = notice(m, m.content as string, (calls ??= callIndex(messages)).get(m.tool_call_id ?? ""));
    if (estimateTokens(out, system) <= budget) break;
  }
  return out;
}

function textOf(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return (content as ContentPart[] | null ?? []).map((p) => (p.type === "text" ? p.text : "")).join("");
}

/** Whether the conversation has a result that a request may carry only part of (recall_result is offered then). */
export function needsRecall(messages: ChatMessage[]): boolean {
  return messages.some((m) => m.role === "tool" && typeof m.content === "string" && m.content.length > KEEP_OLD);
}

/** recall_result: a tool result of the conversation read again, whole or in part. */
export function recallTool(history: () => ChatMessage[]): Tool {
  return defineTool<{ id: string; offset?: number; grep?: string }>({
    name: RECALL_TOOL,
    description: "Read again a tool result of this conversation that was shortened or left out of what you were sent (the notice in its place gives the id). Without offset or grep it returns the start; offset continues from a character position; grep returns only the lines that contain the text, numbered.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "The tool call id from the notice" },
        offset: { type: "number", description: "Character position to read from (default 0)" },
        grep: { type: "string", description: "Only the lines containing this text (case-insensitive)" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: true,
    maxResultChars: RECALL_MAX + 200,
    execute({ id, offset, grep }) {
      const found = [...history()].reverse().find((m) => m.role === "tool" && m.tool_call_id === id);
      if (!found) throw new Error(`no result with id ${id} in this conversation (it may be from before a compaction): call the original tool again`);
      const c = textOf(found.content);
      if (grep) {
        let text = c;
        if (!text.includes("\n")) { try { text = JSON.stringify(JSON.parse(text), null, 1); } catch { /* not JSON */ } } // one-line JSON: a field a line
        const lines = text.split("\n"), want = grep.toLowerCase(), hits: string[] = [];
        let size = 0, n = 0;
        lines.forEach((l, i) => {
          if (!l.toLowerCase().includes(want)) return;
          n++;
          const line = `${i + 1}: ${l.length > 500 ? `${l.slice(0, 500)}…` : l}`;
          if (size + line.length > RECALL_MAX) return;
          hits.push(line); size += line.length + 1;
        });
        if (!n) return `No line of the ${lines.length} contains "${grep}".`;
        return hits.join("\n") + (hits.length < n ? `\n[${n - hits.length} more matching lines left out: narrow the text]` : "");
      }
      const from = Math.max(0, Math.floor(offset ?? 0));
      if (from >= c.length) return `The result is ${c.length} characters long; offset ${from} is past its end.`;
      const part = c.slice(from, from + RECALL_MAX), end = from + part.length;
      return part + (end < c.length ? `\n[characters ${from}-${end} of ${c.length}; offset ${end} reads on]` : "");
    },
  });
}
