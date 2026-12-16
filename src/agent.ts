// Agent: the model ↔ tool loop. One `prompt()` is a run; a run is turns
// of one model call each followed by that call's tool batch, until the
// model answers without tools (or the run is stopped). Everything the
// app shows comes through `on()` events; what the app owns (dialogs,
// files, skills, tools) comes in through the options.

import type { ChatCompletion, ChatCompletionParams, ChatMessage, ChatToolCall, ContentPart, Usage, Unsubscribe } from "./llm.js";
import { catalogueEntry, DEFAULT_SLOT, ContextOverflowError, errorStatus, isContextOverflow, isSlot, modelAccepts, overflowLimit, ProviderError, slotsOf, toProvider, type OverflowCause, type InputKind, type ModelInfo, type ModelProvider, type RunAppsClientLike } from "./provider.js";
import { planCut, resolveSettings, serializeConversation, shouldCompact, splitForSummary, summaryMessage, summaryOf, summarizationMessages, type CompactionChoice, type CompactionSettings, type CutPlan } from "./compaction.js";
import { collectCompletion } from "./completion.js";
import { buildSystemPrompt, estimateTokens, fitBudget, STATE_MARK } from "./context.js";
import { expandSlash } from "./templates.js";
import { fileTools } from "./file-tools.js";
import { validateSchema } from "./json-schema.js";
import { sandboxTool } from "./sandbox.js";
import { webTools as loadWebTools } from "./web-tools.js";
import { DEFAULT_MAX_RESULT_CHARS, normalizeResult, textOf, toChatTool, truncate } from "./tool.js";
import { needsRecall, RECALL_TOOL, recallTool, shapeResults } from "./results.js";
import type {
  AgentEventMap,
  AgentEventName,
  AgentOptions,
  AgentUI,
  AgentUsage,
  Permissions,
  RunEnd,
  RunEndReason,
  RunResult,
  SessionData,
  Tool,
  ToolConfirm,
  ToolStatus,
} from "./types.js";
import { askUserTool, domUI } from "./dialogs.js";
import { fileGuard } from "./file-guard.js";
import { isMachineTitle, normalizePath, titleOf, UNTITLED, type Workspace } from "./workspace.js";

const DEFAULT_MAX_TURNS = 100;
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_INPUT_TOKENS = 128_000;
const MEMORY_PATH = "/memory/notes.md";
const AGENTS_PATH = "/AGENTS.md";
const MAX_NOTES_CHARS = 6000;
const MAX_RETRIES = 3;
/** One tool call's result and what the loop guard needs to know about it. */
interface Outcome {
  message: ChatMessage;
  /** Name, status and result: the same key twice means nothing new. */
  key: string;
  /** A tool that changes things (not read-only) succeeded. */
  changed: boolean;
  /** What the tool said (ctx.progress), or what the outcome itself means; undefined: decided by the key. */
  progress: boolean | undefined;
  status: ToolStatus;
  details?: unknown;
}

/** The longest result a tool called from another tool (ctx.callTool) hands back. */
const NESTED_RESULT_CHARS = 2_000_000;

const LOOP_WARN = 3;
const LOOP_STOP = 6;

export type PromptContent = string | ContentPart[];

type Handler<K extends AgentEventName> = (event: AgentEventMap[K]) => void;
type AnyHandler = (name: AgentEventName, event: AgentEventMap[AgentEventName]) => void;

interface Queued {
  kind: "steer" | "followUp";
  message: ChatMessage;
  resolve?: (r: RunResult) => void;
}

/**
 * The message as the model sees it: without the chat's own bookkeeping
 * (`ts`), and without the reasoning of turns before the latest user
 * message — a thinking model needs it back only within the current tool
 * loop (DeepSeek), and older reasoning is just tokens.
 */
function toWire(m: ChatMessage, older: boolean): ChatMessage {
  const meta = "ts" in m || "typed" in m || "runUsage" in m;
  const dropReasoning = older && m.role === "assistant" && m.reasoning_content !== undefined;
  if (!meta && !dropReasoning) return m;
  const { ts: _ts, typed: _typed, runUsage: _runUsage, ...rest } = m as ChatMessage & { ts?: number; typed?: string; runUsage?: AgentUsage };
  if (dropReasoning) delete (rest as ChatMessage).reasoning_content;
  return rest as ChatMessage;
}

/**
 * A tool message may only carry text (OpenAI's format); pictures, audio or
 * video a tool returned go to the model in a user message right after the
 * batch's tool results, each named by the call it came from.
 */
function moveToolImages(messages: ChatMessage[]): ChatMessage[] {
  const hasMedia = (m: ChatMessage) => m.role === "tool" && Array.isArray(m.content) && m.content.some((p) => p.type !== "text");
  if (!messages.some(hasMedia)) return messages;
  // Only the latest batches' media are sent again (each costs thousands of tokens); older ones are named.
  // A batch is a run of tool messages; note where each one with media starts.
  const starts: number[] = [];
  let start = -1, counted = false;
  messages.forEach((m, i) => {
    if (m.role !== "tool") { start = -1; return; }
    if (start < 0) { start = i; counted = false; }
    if (!counted && hasMedia(m)) { starts.push(start); counted = true; }
  });
  const keepFrom = starts.length > KEEP_TOOL_MEDIA_BATCHES ? starts[starts.length - KEEP_TOOL_MEDIA_BATCHES]! : 0;
  const out: ChatMessage[] = [];
  let carried: ContentPart[] = [];
  const flush = () => {
    if (carried.length) out.push({ role: "user", content: carried });
    carried = [];
  };
  for (const [i, m] of messages.entries()) {
    if (m.role !== "tool") flush();
    if (hasMedia(m)) {
      const parts = m.content as ContentPart[];
      const media = parts.filter((p) => p.type !== "text");
      const text = parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
      const n = `${media.length} attachment${media.length === 1 ? "" : "s"}`;
      if (i < keepFrom) {
        out.push({ ...m, content: `${text}${text ? "\n" : ""}[${n} no longer shown; call the tool again to see the current state]` });
        continue;
      }
      out.push({ ...m, content: `${text}${text ? "\n" : ""}[${n} follow${media.length === 1 ? "s" : ""} in the next message]` });
      carried.push({ type: "text", text: `Attachments from tool call ${m.tool_call_id ?? ""}:`.trim() }, ...media);
      continue;
    }
    out.push(m);
  }
  flush();
  return out;
}

const KEEP_TOOL_MEDIA_BATCHES = 2;

const MEDIA_PART: Record<InputKind, ContentPart["type"]> = { image: "image_url", video: "video_url", audio: "audio_url" };
const MEDIA_NAME: Record<InputKind, string> = { image: "picture", video: "video", audio: "audio clip" };

/** Pictures (video, audio) the model is known not to take are replaced by a line saying one was there. */
function withoutMedia(messages: ChatMessage[], media: Partial<Record<InputKind, boolean | undefined>>, model?: string): ChatMessage[] {
  const refused = (Object.keys(MEDIA_PART) as InputKind[]).filter((k) => media[k] === false);
  if (!refused.length) return messages;
  const kindOf = (p: ContentPart) => refused.find((k) => MEDIA_PART[k] === p.type);
  return messages.map((m) => {
    if (!Array.isArray(m.content) || !m.content.some((p) => kindOf(p))) return m;
    const content = m.content.map((p): ContentPart => {
      const k = kindOf(p);
      return k ? { type: "text", text: `[A ${MEDIA_NAME[k]} was attached here; the model in use${model && !isSlot(model) ? ` (${model})` : ""} does not take ${MEDIA_NAME[k]}s, so it is not shown. Say so if it matters.]` } : p;
    });
    return { ...m, content };
  });
}

const emptyUsage = (): AgentUsage => ({ total_cost: 0, prompt_tokens: 0, completion_tokens: 0, calls: 0 });
const abortedResult = (): RunResult => ({ runId: "", reason: "aborted", text: "", usage: emptyUsage() });
const SKIPPED_STOP = "Skipped: the user stopped the run.";
const FILE_TOOL_NAMES = new Set(["read_file", "list_files", "search_files", "write_file", "edit_file", "move_file", "copy_file", "delete_file"]);

const balanceError = () => new ProviderError(402, "The reply was cut short because the balance could not cover a full answer; top up to continue", { code: "insufficient_balance" });

/** Settles with `p`, or rejects as soon as `signal` aborts (the work itself may go on; its result is ignored). */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The work may still fail (it may even be what aborted): its result is ignored, and so is its error.
    p.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then((v) => { signal.removeEventListener("abort", onAbort); resolve(v); }, (e) => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}

export class Agent {
  readonly id: string;
  /** Where the model calls go. */
  readonly provider: ModelProvider;
  readonly ui: AgentUI;
  readonly workspace: Workspace | null;
  readonly tools: Tool[];
  private readonly opts: AgentOptions;
  /** `webTools` as configured (a function is read every turn). */
  private web: boolean | (() => boolean);
  /** Whether the loop summarises older turns (else it only trims them): `compaction !== false`, or `configure({ compaction })`. */
  private compactSummaries: boolean;
  /** The compaction thresholds set (an unset one is the default): the `compaction` object, or `configure({ compaction })`. */
  private compactThresholds: Partial<CompactionSettings>;
  /** The platform's web tools, loaded the first time they are offered. */
  private webCache: Promise<Tool[]> | null = null;
  private history: ChatMessage[] = [];
  private recall: Tool | null = null;
  private committed = 0;
  private droppedTurns = 0;
  private _usage: AgentUsage = emptyUsage();
  private readonly handlers = new Map<AgentEventName, Set<Handler<AgentEventName>>>();
  private readonly anyHandlers = new Set<AnyHandler>();
  private queue: Queued[] = [];
  private current: { controller: AbortController; promise: Promise<RunResult> } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pendingSkills: string[] = [];
  /** The catalogue's entry for the model in use (undefined: not listed, or no catalogue); asked once per model. */
  private catalogue: Promise<ModelInfo | undefined> | null = null;
  /** The guard against calls that go nowhere: results seen since the last change, rounds in a row without anything new. */
  private loop = { seen: new Set<string>(), idle: 0, warned: false };
  /** The turn of the running run (0 outside one), for events of calls made outside the turn's own request. */
  private turnNow = 0;
  private readonly loaded: Promise<void>;
  private createdAt = Date.now();
  /** The session's title, fixed once known (a later compaction must not turn it into the summary's first words). */
  private fixedTitle: string | undefined;

  /** The conversation's title as the session list shows it (the first thing the user wrote, unless `setTitle` fixed another); undefined before there is one. */
  get title(): string | undefined { return this.fixedTitle; }

  /** Fixes the conversation's title (a scheduled task's name, say); saved with the session. */
  setTitle(title: string): void { this.fixedTitle = title.trim() || undefined; }
  private _ended: RunEnd | null = null;
  private persist: boolean;

  /** `provider`: a ModelProvider, or a RunApps SDK client (wrapped in runappsProvider). */
  constructor(provider: ModelProvider | RunAppsClientLike, opts: AgentOptions = {}) {
    this.provider = toProvider(provider);
    this.opts = opts;
    this.compactSummaries = opts.compaction !== false;
    this.compactThresholds = typeof opts.compaction === "object" ? { ...opts.compaction } : {};
    this.id = opts.id || `agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.ui = opts.ui ?? domUI();
    this.workspace = opts.workspace ?? null;
    const tools: Tool[] = [...(opts.tools ?? [])];
    // What the model has read, for the file tools; forgotten when the conversation is compacted or rewound.
    const guard = this.workspace ? fileGuard(this.workspace, { enabled: opts.readBeforeWrite !== false }) : undefined;
    if (guard) {
      const sync = () => guard.retain(this.filesInView());
      this.on("compaction", sync);
      this.on("rewind", sync);
    }
    if (this.workspace && opts.fileTools !== false) {
      const want = Array.isArray(opts.fileTools) ? new Set(opts.fileTools) : null;
      tools.push(...fileTools(this.workspace, { guard }).filter((t) => !want || want.has(t.name)));
    }
    if (opts.askUser !== false) tools.push(askUserTool());
    if (opts.sandbox !== false) tools.push(sandboxTool(typeof opts.sandbox === "object" ? opts.sandbox : {}));
    const seen = new Set<string>();
    for (const t of tools) {
      if (seen.has(t.name)) throw new Error(`two tools are named "${t.name}"`);
      seen.add(t.name);
    }
    this.tools = tools;
    this.web = opts.webTools ?? false;
    if (opts.serverTools?.length && (opts.tools?.length || this.workspace || opts.sandbox !== false || opts.askUser !== false)) {
      throw new Error("serverTools work only for an agent with no tools of its own (tools: [], workspace: null, sandbox: false, askUser: false) — the gateway runs that loop");
    }
    this.persist = !!this.workspace && opts.persist !== false;
    if (opts.restore) {
      this.applySession(opts.restore);
      this.loaded = Promise.resolve();
    } else if (this.persist && opts.id) {
      // An id names a session: continue it when the workspace has one.
      this.loaded = this.workspace!.sessions.get(opts.id).then((saved) => {
        if (saved) this.applySession(saved);
      }).catch((err) => {
        // Saving now would overwrite a session we could not read: stay in memory only.
        this.persist = false;
        console.warn(`agent: could not load session ${opts.id}; it will not be saved over`, err);
      });
    } else {
      this.loaded = Promise.resolve();
    }
  }

  private applySession(data: SessionData): void {
    if (data.v !== 1 && data.v !== 2) throw new Error("unknown session format");
    this.history = data.messages.slice();
    this.committed = this.history.length;
    this.droppedTurns = data.droppedTurns ?? 0;
    this._usage = { ...data.usage };
    this.createdAt = data.createdAt ?? data.savedAt ?? Date.now();
    this._ended = data.ended ?? null;
    // Titles saved before titleOf skipped summaries and expanded commands are worked out again.
    this.fixedTitle = data.title && !isMachineTitle(data.title) ? data.title : undefined;
    if (data.model && !this.opts.model) { this.opts.model = data.model; this.catalogue = null; }
  }

  /** Resolves once a saved session (if any) has been loaded. */
  ready(): Promise<void> {
    return this.loaded;
  }

  private async saveSession(): Promise<void> {
    if (!this.persist || !this.workspace) return;
    try {
      await this.workspace.sessions.save(this.export());
      this.emit("session_saved", { id: this.id });
    } catch (err) {
      console.warn("[agent] could not save the session:", err);
    }
  }

  /* ---------------- events ---------------- */

  on<K extends AgentEventName>(name: K, handler: Handler<K>): Unsubscribe;
  on(name: "*", handler: AnyHandler): Unsubscribe;
  on(name: AgentEventName | "*", handler: Handler<AgentEventName> | AnyHandler): Unsubscribe {
    if (name === "*") {
      this.anyHandlers.add(handler as AnyHandler);
      return () => { this.anyHandlers.delete(handler as AnyHandler); };
    }
    let set = this.handlers.get(name);
    if (!set) {
      set = new Set();
      this.handlers.set(name, set);
    }
    set.add(handler as Handler<AgentEventName>);
    return () => { this.handlers.get(name)?.delete(handler as Handler<AgentEventName>); };
  }

  private emit<K extends AgentEventName>(name: K, event: AgentEventMap[K]): void {
    for (const h of this.handlers.get(name) ?? []) {
      try { (h as Handler<K>)(event); } catch (err) { console.error("[agent] listener for", name, "threw:", err); }
    }
    for (const h of this.anyHandlers) {
      try { h(name, event); } catch (err) { console.error("[agent] listener threw:", err); }
    }
  }

  /* ---------------- state ---------------- */

  /** The transcript (a copy), without the system prompt. */
  get messages(): ChatMessage[] {
    return this.history.slice();
  }

  get usage(): AgentUsage {
    return { ...this._usage };
  }

  /** How the last run ended when it did not finish (stopped, turn limit, error) — kept with the session until another run starts. */
  get lastEnd(): RunEnd | null {
    return this._ended;
  }

  get busy(): boolean {
    return this.current !== null;
  }

  get model(): string | undefined {
    return this.opts.model;
  }

  set model(name: string | undefined) {
    this.opts.model = name;
    this.catalogue = null;
  }

  private slotDefault: Promise<string | undefined> | null = null;
  /**
   * The model a request names: the host's (or the user's), else the app's
   * "assistant" model slot when the app declares one — the platform then
   * picks the model for this place of this app — else none: the provider's
   * default.
   */
  private async wireModel(): Promise<string | undefined> {
    if (this.opts.model) return this.opts.model;
    const provider = this.provider;
    if (!provider.slots) return undefined;
    // Asked once; a failed answer is not kept, so the next request asks again.
    this.slotDefault ??= provider.slots().then(
      (slots) => ((slots ?? []).some((s) => s.name === DEFAULT_SLOT) ? `@${DEFAULT_SLOT}` : undefined),
      () => { this.slotDefault = null; queueMicrotask(() => { this.catalogue = null; }); return undefined; },
    );
    return this.slotDefault;
  }

  /** The settings a user may change mid-conversation. */
  get settings(): { model?: string; maxTurns: number; maxTokens: number | "auto"; permissions: "ask" | "auto" | "custom"; reasoningEffort?: string; compaction: CompactionChoice } {
    const p = this.opts.permissions ?? "ask";
    const re = (this.opts.extra as { reasoning_effort?: unknown } | undefined)?.reasoning_effort;
    return { model: this.opts.model, maxTurns: this.opts.maxTurns ?? DEFAULT_MAX_TURNS, maxTokens: typeof this.opts.maxTokens === "number" ? this.opts.maxTokens : "auto", permissions: typeof p === "function" ? "custom" : p, reasoningEffort: typeof re === "string" ? re : undefined, compaction: { summarize: this.compactSummaries, ...this.compactThresholds } };
  }
  /** Changes settings for the runs that follow (a run in progress keeps its own). `undefined` leaves a field alone; `reasoningEffort: null` takes the model's default. */
  configure(patch: { model?: string; maxTurns?: number; maxTokens?: number | "auto"; permissions?: Permissions; reasoningEffort?: string | null; webTools?: boolean; compaction?: CompactionChoice }): void {
    if (patch.compaction) {
      const c = patch.compaction;
      if (typeof c.summarize === "boolean") this.compactSummaries = c.summarize;
      // A threshold named with no number goes back to its default.
      for (const k of ["reserveTokens", "keepRecentTokens"] as const) {
        if (!(k in c)) continue;
        const v = c[k];
        if (typeof v === "number" && Number.isFinite(v) && v > 0) this.compactThresholds[k] = Math.floor(v);
        else delete this.compactThresholds[k];
      }
    }
    if ("model" in patch) this.model = patch.model || undefined;
    if (typeof patch.webTools === "boolean") this.web = patch.webTools;
    if ("reasoningEffort" in patch) {
      const extra = { ...(this.opts.extra ?? {}) } as Record<string, unknown>;
      if (patch.reasoningEffort) extra.reasoning_effort = patch.reasoningEffort; else delete extra.reasoning_effort;
      this.opts.extra = extra as typeof this.opts.extra;
    }
    if (typeof patch.maxTurns === "number" && patch.maxTurns > 0) this.opts.maxTurns = Math.floor(patch.maxTurns);
    if (patch.maxTokens !== undefined) this.opts.maxTokens = patch.maxTokens;
    if (patch.permissions !== undefined) this.opts.permissions = patch.permissions;
  }

  /**
   * Compaction as it applies to a window of `window` tokens: whether older
   * turns are summarised (else only trimmed), at how many tokens left it
   * starts (`reserveTokens`) and how much of the newest it keeps verbatim
   * (`keepRecentTokens`), each capped by the window (20 % / 40 %).
   */
  compactionFor(window: number): CompactionSettings & { summarize: boolean } {
    return { summarize: this.compactSummaries, ...resolveSettings(window, this.compactThresholds) };
  }

  /** A snapshot to save (`restore` continues it). Taken at the last complete turn. */
  export(): SessionData {
    const messages = this.history.slice(0, this.committed);
    const data: SessionData = {
      v: 2,
      id: this.id,
      model: this.opts.model,
      messages,
      usage: { ...this._usage },
      droppedTurns: this.droppedTurns,
      createdAt: this.createdAt,
      savedAt: Date.now(),
      ...(this._ended ? { ended: this._ended } : {}),
    };
    if (!this.fixedTitle) { const tt = titleOf(data); if (tt !== UNTITLED) this.fixedTitle = tt; }
    data.title = this.fixedTitle ?? UNTITLED;
    return data;
  }

  /** Forgets the conversation (the workspace stays). */
  reset(): void {
    if (this.current) throw new Error("cannot reset while a run is active; abort() first");
    this.history = [];
    this.fixedTitle = undefined;
    this._ended = null;
    this.committed = 0;
    this.droppedTurns = 0;
    this.resetLoop();
  }

  /**
   * Loads a skill for the next prompt: its instructions are placed before
   * the user's message, as if the user had asked for that skill.
   */
  useSkill(name: string): void {
    if (!this.workspace) throw new Error("useSkill needs a workspace");
    this.pendingSkills.push(name);
  }

  /* ---------------- input ---------------- */

  /**
   * Sends a user message and runs until the model answers. While a run is
   * active the message is queued as a follow-up (same as `followUp`).
   */
  prompt(content: PromptContent, init: { signal?: AbortSignal } = {}): Promise<RunResult> {
    const message = this.userMessage(content);
    if (this.current) return this.enqueue("followUp", message);
    return this.start(message, init.signal);
  }

  /** Adds guidance that the model sees after the current tool batch; queued when idle like `prompt`. */
  steer(content: PromptContent): Promise<RunResult> | void {
    const message = this.userMessage(content);
    if (!this.current) return this.start(message);
    this.queue.push({ kind: "steer", message });
    this.emit("queued", { kind: "steer", message });
  }

  /** Runs after the current run has finished. */
  followUp(content: PromptContent): Promise<RunResult> {
    const message = this.userMessage(content);
    if (!this.current) return this.start(message);
    return this.enqueue("followUp", message);
  }

  /** What waits for the current run: steering (joins the next turn) and follow-ups (run after it). */
  get queued(): Array<{ kind: "steer" | "followUp"; message: ChatMessage }> {
    return this.queue.map((q) => ({ kind: q.kind, message: q.message }));
  }
  /** Drops one queued message (by the object `queued` lists); a waiting `followUp()` resolves as aborted. */
  dequeue(message: ChatMessage): boolean {
    const q = this.queue.find((q) => q.message === message);
    if (!q) return false;
    this.queue = this.queue.filter((x) => x !== q);
    q.resolve?.(abortedResult());
    return true;
  }
  /** Drops everything queued; a waiting `followUp()` resolves as aborted. */
  clearQueue(): void {
    const dropped = this.queue;
    this.queue = [];
    for (const q of dropped) q.resolve?.(abortedResult());
  }
  /** Stops the current run (pending tool calls get a "skipped" result) and drops the queue. */
  async abort(): Promise<void> {
    this.clearQueue();
    const cur = this.current;
    if (!cur) return;
    cur.controller.abort();
    await cur.promise.catch(() => undefined);
  }

  private enqueue(kind: "followUp", message: ChatMessage): Promise<RunResult> {
    return new Promise<RunResult>((resolve) => {
      this.queue.push({ kind, message, resolve });
      this.emit("queued", { kind, message });
    });
  }

  /**
   * A user message joining the conversation, with the host's state (`messageContext`) as it is now
   * as its last part. Done when it joins, not when it is typed: a queued message carries the state
   * it is answered in. State the conversation already ends on is not said again.
   */
  private withState(m: ChatMessage, last = this.lastState()): ChatMessage {
    let state: string | undefined;
    try { state = this.opts.messageContext?.(); } catch { state = undefined; }
    if (!state || state === last) return m;
    const parts: ContentPart[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : [...(m.content ?? [])];
    parts.push({ type: "text", text: STATE_MARK + state });
    return { ...m, content: parts } as ChatMessage;
  }

  /**
   * The newest state still in the conversation. Read from the history itself, not remembered:
   * compaction, a rewind or a reload can take the message that carried it away.
   */
  private lastState(messages: ChatMessage[] = this.history): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role !== "user" || !Array.isArray(m.content)) continue;
      for (let j = m.content.length - 1; j >= 0; j--) {
        const part = m.content[j] as ContentPart;
        if (part.type === "text" && part.text.startsWith(STATE_MARK)) return part.text.slice(STATE_MARK.length);
      }
    }
    return undefined;
  }

  private userMessage(content: PromptContent): ChatMessage {
    const parts: ContentPart[] = typeof content === "string" ? [{ type: "text", text: content }] : content.slice();
    // `ts` (when it was sent) rides along in the saved session and is stripped before the model sees it.
    return { role: "user", content: parts.length === 1 && parts[0]!.type === "text" ? parts[0]!.text : parts, ts: Date.now() } as ChatMessage;
  }

  /**
   * Goes back to before message `index` (as in `messages`): later messages
   * are dropped and the session saved. The caller re-sends or edits the
   * message. Not while a run is active.
   */
  async rewind(index: number): Promise<void> {
    await this.loaded;
    if (this.current) throw new Error("cannot rewind while a run is active; abort() first");
    if (!Number.isInteger(index) || index < 0 || index > this.history.length) throw new Error(`no message at ${index}`);
    this.clearQueue();
    this.history = this.history.slice(0, index);
    this.committed = this.history.length;
    this._ended = null;
    this.resetLoop();
    await this.saveSession();
    this.emit("rewind", { index });
  }

  /**
   * Deletes messages `start` to `end` (exclusive; default the end) — a
   * question and its answer, say — and saves. Delete whole turns (from a
   * user message to the next one), so every tool call keeps its result.
   * Listeners get a `rewind` event with index `start`.
   */
  async remove(start: number, end = this.history.length): Promise<void> {
    await this.loaded;
    if (this.current) throw new Error("Cannot delete messages while a run is active; abort() first");
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > this.history.length || start >= end) throw new Error(`No messages ${start}–${end}`);
    this.clearQueue();
    this.history.splice(start, end - start);
    this.committed = this.history.length;
    this._ended = null;
    this.resetLoop();
    await this.saveSession();
    this.emit("rewind", { index: start });
  }

  /**
   * Starts the conversation over, keeping its id: stops a run, drops the
   * queue, the messages, the title, how the last run ended and the usage,
   * and saves that. The workspace's files are not touched. Listeners get a
   * `rewind` event with index 0.
   */
  async clear(): Promise<void> {
    await this.loaded;
    await this.abort();
    this.reset();
    this._usage = emptyUsage();
    await this.saveSession();
    this.emit("rewind", { index: 0 });
  }

  /**
   * Picks the conversation up where it stopped — after a turn limit, an
   * error or a stop — with no new user message and a fresh turn count
   * (pi's `agent.continue()`). The model is called on the history as it
   * is. Not while a run is active; nothing to continue is an error.
   */
  async continue(): Promise<RunResult> {
    await this.loaded;
    if (this.current) throw new Error("cannot continue while a run is active");
    if (!this.history.length) throw new Error("nothing to continue");
    return this.start(null);
  }

  private start(message: ChatMessage | null, signal?: AbortSignal): Promise<RunResult> {
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    const promise = this.chain.then(() => this.run(message, controller)).finally(() => {
      if (this.current?.controller === controller) this.current = null;
      this.drainFollowUps();
    });
    this.current = { controller, promise };
    this.chain = promise.catch(() => undefined);
    return promise;
  }

  private drainFollowUps(): void {
    const next = this.queue.find((q) => q.kind === "followUp");
    if (!next) return;
    this.queue = this.queue.filter((q) => q !== next);
    this.start(next.message).then((r) => next.resolve?.(r), (err) => next.resolve?.({ ...abortedResult(), reason: "error", error: err instanceof Error ? err : new Error(String(err)) }));
  }

  /* ---------------- the loop ---------------- */

  private async run(message: ChatMessage | null, controller: AbortController): Promise<RunResult> {
    await this.loaded;
    const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const signal = controller.signal;
    let reason: RunEndReason = "done";
    let error: Error | undefined;
    let lastText = "";
    let truncatedRounds = 0;
    // What this run spends (calls, compaction included): put on its last reply when it ends.
    const usageBefore = { ...this._usage };
    const historyBefore = this.history.length;

    // Steering left over from a run that ended (turn limit, error) goes in before the new message, in the order it was typed.
    this.applySteering(runId);

    let prefaced: ChatMessage | null = null;
    let prefaceError: Error | undefined;
    if (message) {
      try {
        prefaced = await this.withSkillPrefaces(await this.expandSlashes(message));
      } catch (err) {
        prefaced = message;
        prefaceError = err instanceof Error ? err : new Error(String(err));
      }
      prefaced = this.withState(prefaced);
      this.history.push(prefaced);
    }
    this._ended = null;
    this.emit("run_start", { runId, message: prefaced });

    const maxTurns = this.opts.maxTurns ?? DEFAULT_MAX_TURNS;
    const { output: maxTokens, input: catalogueWindow } = await this.limits();
    // A refusal that states the model's real limit corrects the window for the rest of the run.
    let window = catalogueWindow;
    let compaction = resolveSettings(window, this.compactThresholds);
    let overflowRetries = 0;

    try {
      if (prefaceError) throw prefaceError;
      for (let turn = 1; ; turn++) {
        if (signal.aborted) { reason = "aborted"; break; }
        if (turn > maxTurns) { reason = "max_turns"; break; }
        this.turnNow = turn;
        this.emit("turn_start", { runId, turn });

        // Steering arrives between tool batches.
        this.applySteering(runId);

        const system = await this.systemPrompt();
        // What every request carries besides the transcript: the system prompt and the tools' schemas.
        const fixed = this.fixedText(system);
        // Context management, pi-style: summarise older turns when the
        // window is nearly full; elide/drop as the fallback.
        const tokensBefore = estimateTokens(this.history, fixed);
        if (shouldCompact(tokensBefore, window, compaction)) {
          const summarized = !this.compactSummaries ? false : await this.compactWith(compaction, runId, signal);
          const after = estimateTokens(this.history, fixed);
          if (!summarized || shouldCompact(after, window, compaction)) {
            // Trim, keeping a compaction summary at the front pinned: it
            // is the memory of everything already dropped.
            const pinned = this.history.length && summaryOf(this.history[0]!) !== null ? [this.history[0]!] : [];
            const rest = this.history.slice(pinned.length);
            const fit = fitBudget(rest, { budget: window - compaction.reserveTokens - estimateTokens(pinned), keepTurns: this.opts.keepTurns ?? 4, system: fixed });
            if (fit.droppedTurns || fit.elidedResults) {
              this.history = [...pinned, ...fit.messages];
              this.droppedTurns += fit.droppedTurns;
              this.committed = Math.min(this.committed, this.history.length);
              this.emit("compaction", { runId, summary: false, tokensBefore: after, tokensAfter: estimateTokens(this.history, fixed), droppedTurns: fit.droppedTurns, elidedResults: fit.elidedResults });
            }
          }
        }

        const tools = await this.activeTools();
        const params: ChatCompletionParams = {
          ...(this.opts.extra ?? {}),
          model: (await this.wireModel()) ?? "",
          messages: [{ role: "system", content: system }, ...this.toWireHistory(await this.mediaSupport(), Math.floor(window * 0.6), fixed)],
          max_tokens: maxTokens,
        };
        if (!params.model) delete (params as Partial<ChatCompletionParams>).model;
        if (tools.length) params.tools = tools.map((t) => toChatTool(t as Tool<unknown>));
        if (this.opts.serverTools?.length) params.server_tools = this.opts.serverTools;
        if (this.opts.prompt) params.prompt = this.opts.prompt;
        if (this.opts.temperature !== undefined) params.temperature = this.opts.temperature;
        if (this.opts.top_p !== undefined) params.top_p = this.opts.top_p;

        // For debugging views: what went to the model and what came back.
        this.emit("request", { runId, turn, params });
        const asked = Date.now();
        let completion: Awaited<ReturnType<Agent["callModel"]>>;
        try {
          // Far beyond a window the catalogue vouches for: refused without sending it.
          if (estimateTokens(this.history, fixed) > window * 2 && (typeof this.opts.maxInputTokens === "number" || typeof (await this.modelInfo())?.max_input_tokens === "number")) {
            throw new ProviderError(413, "the request is far larger than the model's context");
          }
          completion = await this.callModel(params, runId, signal);
        } catch (err) {
          this.emit("response", { runId, turn, durationMs: Date.now() - asked, error: err instanceof Error ? err.message : String(err) });
          if (signal.aborted || !isContextOverflow(err)) throw err;
          const limit = overflowLimit(err);
          if (limit !== undefined && limit < window) {
            window = limit;
            compaction = resolveSettings(window, this.compactThresholds);
          }
          // Asked twice at most: first with the older turns summarised, then with nothing left but what the latest needs.
          let smaller = false;
          while (!smaller && overflowRetries < 2) smaller = await this.squeeze(window, overflowRetries++, compaction, fixed, runId, signal);
          if (smaller) {
            turn--;
            continue;
          }
          throw new ContextOverflowError({ cause: this.overflowCause(window, fixed), used: estimateTokens(this.history, fixed), window }, err instanceof Error ? err.message : String(err), errorStatus(err) ?? 400);
        }
        this.emit("response", { runId, turn, durationMs: Date.now() - asked, finishReason: completion.finishReason, usage: completion.usage, message: completion.message });
        if (completion.usage) this.addUsage(completion.usage);
        // `ts` (when it ended) lets a transcript say how long a reply worked; requests never carry it.
        const assistant = { role: "assistant", content: completion.message.content, ts: Date.now() } as ChatMessage;
        if (completion.message.tool_calls?.length) assistant.tool_calls = completion.message.tool_calls;
        // A thinking model's reasoning stays with the turn: DeepSeek in thinking mode wants it back on tool-calling turns, and the transcript shows it.
        if (completion.reasoning) assistant.reasoning_content = completion.reasoning;
        this.history.push(assistant);
        if (typeof assistant.content === "string" && assistant.content) lastText = assistant.content;
        const truncated = completion.finishReason === "length";
        this.emit("message_end", { runId, message: assistant, truncated });
        this.emit("turn_end", { runId, turn, usage: completion.usage });

        const calls = assistant.tool_calls ?? [];
        if (!calls.length) {
          this.committed = this.history.length;
          await this.saveSession();
          if (truncated && this.balanceLimited(completion.usage, maxTokens)) {
            reason = "error";
            error = balanceError();
            break;
          }
          // pi: steering that arrived during the final reply still gets its turn.
          if (!signal.aborted && this.queue.some((q) => q.kind === "steer")) continue;
          break;
        }

        const results = await this.runBatch(calls, runId, signal, truncated);
        this.committed = this.history.length;
        await this.saveSession();
        if (signal.aborted) { reason = "aborted"; break; }
        // A reply that said its piece and called only tools that end the run (endsRun): done, no further call.
        if (!truncated && textOf(assistant.content as string | ContentPart[] | null).trim() && calls.every((c) => this.tools.find((x) => x.name === c.function.name)?.endsRun)) {
          if (this.queue.some((q) => q.kind === "steer")) continue;
          break;
        }
        if (truncated) {
          truncatedRounds++;
          if (this.balanceLimited(completion.usage, maxTokens)) {
            reason = "error";
            error = balanceError();
            break;
          }
          if (truncatedRounds >= 2) {
            reason = "error";
            error = new Error("the model's tool calls were cut off by the output limit twice in a row");
            break;
          }
        }
        const guard = this.checkLoop(results);
        if (guard === "stop") {
          reason = "error";
          error = new Error("stopped after several rounds of tool calls that brought nothing new (the same results, or lines already read)");
          break;
        }
        if (guard === "warn") {
          this.history.push({
            role: "user",
            content: "[environment] The last rounds of tool calls brought nothing new: the same results, the same errors, or parts of files you had already read. Do not repeat them. Use what you have already read (it is above), read only what is still missing, take a different approach, or explain the blocker and finish.",
          });
        }
      }
    } catch (err) {
      if (signal.aborted) reason = "aborted";
      else {
        reason = "error";
        error = err instanceof Error ? err : new Error(String(err));
      }
    }

    if (reason === "aborted") this.closeOpenToolCalls();
    this.markRunUsage(historyBefore, usageBefore);
    this.committed = this.history.length;
    this.resetLoop();
    const overflow = error instanceof ContextOverflowError ? { code: error.code, overflow: error.overflow } : {};
    this._ended = reason === "done" ? null : { reason, ...(error ? { error: error.message } : {}), ...overflow, at: Date.now() };
    await this.saveSession();
    const result: RunResult = {
      runId,
      reason,
      text: lastText,
      usage: this.usage,
      ...(error ? { error } : {}),
    };
    this.emit("run_end", result);
    return result;
  }

  /** Moves queued steering into the history and says so (`steered`), so a UI draws each message once, when it lands. */
  private applySteering(runId: string): void {
    const steer: ChatMessage[] = [];
    for (const q of this.queue) if (q.kind === "steer") steer.push(this.withState(q.message, this.lastState(steer) ?? this.lastState()));
    if (!steer.length) return;
    this.queue = this.queue.filter((q) => q.kind !== "steer");
    this.history.push(...steer);
    // New words from the user: whatever the guard counted starts over.
    this.loop.idle = 0;
    this.loop.warned = false;
    this.emit("steered", { runId, messages: steer });
  }

  /** `budget`: tokens a request should stay under (tool results are left out to get there, see results.ts); 0 for none. */
  private toWireHistory(media: Partial<Record<InputKind, boolean | undefined>> = {}, budget = 0, system?: string): ChatMessage[] {
    let lastUser = -1;
    for (let i = this.history.length - 1; i >= 0; i--) if (this.history[i]!.role === "user") { lastUser = i; break; }
    const wire = shapeResults(this.history.map((m, i) => toWire(m, i < lastUser)), budget, system);
    return withoutMedia(moveToolImages(wire), media, this.opts.model);
  }

  /** What the model in use takes besides text (undefined: not known — then it is sent). */
  private async mediaSupport(): Promise<Record<InputKind, boolean | undefined>> {
    const [image, video, audio] = await Promise.all([this.accepts("image"), this.accepts("video"), this.accepts("audio")]);
    return { image, video, audio };
  }

  /** Whether the platform's web tools are offered now (`webTools`, `configure({ webTools })`). */
  get webTools(): boolean {
    return this.webToolsAvailable && (typeof this.web === "function" ? !!this.web() : this.web);
  }

  /** The provider's platform has web tools (the RunApps client, SDK 0.19+). */
  get webToolsAvailable(): boolean {
    return !!this.provider.platformTools;
  }

  /** The tools offered this turn: `vision` tools only while the model is known to take pictures, the web tools while they are on. */
  private async activeTools(): Promise<Tool[]> {
    let tools = this.tools;
    // recall_result once a result could have been shortened in what is sent (results.ts)
    if (needsRecall(this.history) && !tools.some((t) => t.name === RECALL_TOOL)) tools = [...tools, (this.recall ??= recallTool(() => this.history))];
    if (tools.some((t) => t.vision)) {
      const sees = await this.accepts("image");
      tools = tools.filter((t) => !t.vision || sees === true);
    }
    if (this.webTools) {
      const web = await this.loadWeb();
      const own = new Set(tools.map((t) => t.name));
      const extra = web.filter((t) => !own.has(t.name));
      if (extra.length) tools = [...tools, ...extra];
    }
    return tools;
  }

  /** The web tools, asked of the platform once (a failure is asked again next turn). */
  private loadWeb(): Promise<Tool[]> {
    const platform = this.provider.platformTools;
    if (!platform) return Promise.resolve([]);
    this.webCache ??= loadWebTools(platform, { onCost: (usd) => this.addToolCost(usd) }).catch((err) => {
      this.webCache = null;
      console.warn("[agent] could not load the web tools:", err);
      return [];
    });
    return this.webCache;
  }

  /** The system prompt for the next request (what the model is told). */
  async systemPrompt(): Promise<string> {
    const ws = this.workspace;
    const readOpt = async (path: string, max: number) => {
      if (!ws) return undefined;
      try {
        const t = await ws.readText(path);
        return t.length > max ? t.slice(t.length - max) : t;
      } catch {
        return undefined;
      }
    };
    const tools = await this.activeTools();
    return buildSystemPrompt({
      appName: this.opts.appName,
      instructions: typeof this.opts.instructions === "function" ? this.opts.instructions() : this.opts.instructions,
      tools,
      // Without file tools the directory is only where the session is kept.
      workspaceDescription: ws && tools.some((t) => FILE_TOOL_NAMES.has(t.name)) ? ws.describe() : undefined,
      skills: ws ? await ws.skills() : [],
      hasSandbox: tools.some((t) => t.name === "run_js"),
      hasAskUser: tools.some((t) => t.name === "ask_user"),
      canWrite: tools.some((t) => t.name === "write_file" || t.name === "edit_file"),
      agentsMd: this.opts.instructionsFile === false ? undefined : await readOpt(this.opts.instructionsFile ?? AGENTS_PATH, 20_000),
      agentsPath: this.opts.instructionsFile || AGENTS_PATH,
      memory: this.opts.memoryFile === false ? undefined : await readOpt(this.opts.memoryFile ?? MEMORY_PATH, MAX_NOTES_CHARS),
      memoryPath: this.opts.memoryFile === false ? undefined : this.opts.memoryFile ?? MEMORY_PATH,
      droppedTurns: this.droppedTurns,
    });
  }

  /**
   * Summarises the older turns into a checkpoint now (the loop does this
   * by itself when the window is nearly full). Resolves true when a
   * summary replaced older turns. `focus` tells the summary what to keep
   * above all. Every turn before the latest may be summarised, even when
   * all of them would fit in `keepRecentTokens`.
   */
  compact(focus?: string): Promise<boolean> {
    return this.exclusive("compact", async (signal) => {
      const window = await this.contextTokens();
      const settings = this.squeezed(resolveSettings(window, this.compactThresholds));
      const done = await this.compactWith(settings, undefined, signal, focus);
      if (done) await this.saveSession();
      return done;
    });
  }

  /**
   * A summary of the conversation that stays out of it, to carry on in a new
   * one (`seed`): everything but `leaveOut`, usually the request to send again.
   * Null when there is nothing to summarise or the summary could not be written.
   */
  summarize(leaveOut?: ChatMessage): Promise<string | null> {
    return this.exclusive("summarize", async (signal) => {
      const rest = this.history.filter((m) => m !== leaveOut);
      const first = rest[0] ? summaryOf(rest[0]) : null;
      const toSummarize = first === null ? rest : rest.slice(1);
      if (!toSummarize.length) return first;
      const window = await this.contextTokens();
      const settings = resolveSettings(window, this.compactThresholds);
      this.emit("compaction_start", {});
      try {
        return await this.writeSummary({ toSummarize, previousSummary: first ?? undefined, kept: [] }, settings, undefined, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        console.warn("[agent] summary failed:", err);
        return null;
      }
    });
  }

  /** Starts an empty conversation from the summary of another (`summarize`). */
  async seed(summary: string): Promise<void> {
    await this.loaded;
    if (this.current) throw new Error("cannot seed while a run is active");
    if (this.history.length) throw new Error("seed needs an empty conversation");
    this.history = [summaryMessage(summary)];
    this.committed = 1;
    this._ended = null;
    await this.saveSession();
  }

  /** Runs like a run: messages sent meanwhile queue behind it instead of being lost when the history is replaced. */
  private exclusive<T>(what: string, job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.current) return Promise.reject(new Error(`cannot ${what} while a run is active`));
    const controller = new AbortController();
    const work = this.chain.then(async () => {
      await this.loaded;
      return job(controller.signal);
    });
    const promise = work.then(() => ({ ...abortedResult(), reason: "done" as const }), () => abortedResult());
    this.current = { controller, promise };
    this.chain = promise;
    void promise.finally(() => {
      if (this.current?.controller === controller) this.current = null;
      this.drainFollowUps();
    });
    return work;
  }

  /** Settings under which everything before the latest turn may be summarised, even when all of it would fit. */
  private squeezed(settings: CompactionSettings): CompactionSettings {
    const h = this.history;
    let last = h.length - 1;
    while (last > 0 && !(h[last]!.role === "user" && summaryOf(h[last]!) === null)) last--;
    const latestTurn = last > 0 ? h.slice(last).reduce((n, m) => n + estimateTokens([m]), 0) : Math.floor(estimateTokens(h) / 2);
    return { ...settings, keepRecentTokens: Math.min(settings.keepRecentTokens, latestTurn) };
  }

  /**
   * The model refused the request as too large: make it smaller. Round 0
   * summarises what is older than the latest turn and trims to 70% of the
   * window (the estimate may run low); round 1 trims to 40%, big results of the
   * latest turn included. True when the request did get smaller.
   */
  private async squeeze(window: number, round: number, settings: CompactionSettings, fixed: string, runId: string, signal: AbortSignal): Promise<boolean> {
    const before = estimateTokens(this.history, fixed);
    if (round === 0 && this.compactSummaries) await this.compactWith(this.squeezed(settings), runId, signal);
    const pinned = this.history.length && summaryOf(this.history[0]!) !== null ? [this.history[0]!] : [];
    const rest = this.history.slice(pinned.length);
    const budget = Math.floor(window * (round === 0 ? 0.7 : 0.4)) - estimateTokens(pinned);
    const fit = fitBudget(rest, { budget, keepTurns: 1, system: fixed, keepResults: round === 0 ? 3 : 0 });
    if (fit.droppedTurns || fit.elidedResults) {
      this.history = [...pinned, ...fit.messages];
      this.droppedTurns += fit.droppedTurns;
      this.committed = Math.min(this.committed, this.history.length);
      this.emit("compaction", { runId, summary: false, tokensBefore: before, tokensAfter: estimateTokens(this.history, fixed), droppedTurns: fit.droppedTurns, elidedResults: fit.elidedResults });
    }
    return estimateTokens(this.history, fixed) < before;
  }

  /** What takes up the room in a request that cannot be made smaller. */
  private overflowCause(window: number, fixed: string): OverflowCause {
    const tools = this.tools.length ? estimateTokens([], JSON.stringify(this.tools.map((t) => toChatTool(t as Tool<unknown>)))) : 0;
    const latest = [...this.history].reverse().find((m) => m.role === "user" && summaryOf(m) === null);
    const asked = latest ? estimateTokens([latest]) : 0;
    const others = estimateTokens(this.history) - asked;
    const biggest = Math.max(tools, asked, others);
    if (biggest * 2 < window) return "model";
    if (biggest === asked) {
      const files = Array.isArray(latest!.content) ? latest!.content.length > 1 : /(^|\n)\[attachments\]/.test(String(latest!.content ?? ""));
      return files ? "attachments" : "message";
    }
    return biggest === tools ? "tools" : "history";
  }

  /** The summary of a cut: the host's own summariser, or the model, piece by piece. */
  private async writeSummary(plan: CutPlan, settings: CompactionSettings, runId: string | undefined, signal: AbortSignal): Promise<string> {
    if (typeof this.opts.compaction === "function") return this.opts.compaction(plan, this);
    const limits = await this.limits();
    // pi: the summary may use most of the reserve, never the model's whole output limit.
    const maxTokens = Math.min(limits.output, Math.max(1024, Math.floor(settings.reserveTokens * 0.8)));
    // What one request can carry (3 characters a token, room for the prompt); a longer history is summarised piece by piece.
    const room = Math.max(6000, (limits.input - maxTokens - 1500) * 3);
    let previous = plan.previousSummary;
    for (const piece of splitForSummary(serializeConversation(plan.toSummarize), room)) {
      const params: ChatCompletionParams = { model: (await this.wireModel()) ?? "", messages: summarizationMessages(piece, previous, plan.focus), max_tokens: maxTokens };
      if (!params.model) delete (params as Partial<ChatCompletionParams>).model;
      const tag = { runId: runId ?? "", turn: this.turnNow, purpose: "compaction" as const };
      this.emit("request", { ...tag, params });
      // A listener may have stopped the run on seeing this request (a call limit): then it never goes out.
      signal.throwIfAborted();
      const asked = Date.now();
      let res: ChatCompletion;
      try {
        res = this.provider.complete
          ? await this.provider.complete(params, { signal })
          : await collectCompletion((p, init) => this.provider.stream(p, init), params, { signal }).then((c) => ({ choices: [{ message: { ...c.message, content: typeof c.message.content === "string" ? c.message.content : null }, finish_reason: c.finishReason }], usage: c.usage }) as unknown as ChatCompletion);
      } catch (err) {
        this.emit("response", { ...tag, durationMs: Date.now() - asked, error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
      if (res.usage) this.addUsage(res.usage);
      const choice = res.choices[0];
      this.emit("response", { ...tag, durationMs: Date.now() - asked, finishReason: choice?.finish_reason ?? undefined, usage: res.usage ?? undefined, message: choice?.message as ChatMessage | undefined });
      if (!choice || choice.finish_reason === "length") throw new Error("the summary is incomplete");
      if (choice.message.tool_calls?.length) throw new Error("the summariser attempted to call a tool");
      previous = (choice.message.content ?? "").trim();
      if (!previous) throw new Error("empty summary");
    }
    return previous!;
  }

  private async compactWith(settings: CompactionSettings, runId: string | undefined, signal: AbortSignal, focus?: string): Promise<boolean> {
    const plan = planCut(this.history, settings.keepRecentTokens);
    if (!plan) return false;
    if (focus?.trim()) plan.focus = focus.trim();
    this.emit("compaction_start", { runId });
    const tokensBefore = estimateTokens(this.history);
    let summary: string;
    try {
      summary = await this.writeSummary(plan, settings, runId, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      console.warn("[agent] compaction summary failed, falling back to trimming:", err);
      return false;
    }
    this.history = [summaryMessage(summary), ...plan.kept];
    this.committed = this.history.length;
    this.emit("compaction", { runId, summary: true, tokensBefore, tokensAfter: estimateTokens(this.history), droppedTurns: 0, elidedResults: 0 });
    return true;
  }

  /** `/skill:name args` and `/template args` in a user message. */
  private async expandSlashes(message: ChatMessage): Promise<ChatMessage> {
    if (!this.workspace) return message;
    // The typed text is the content, or the first text part of a message with attachments.
    const parts = Array.isArray(message.content) ? message.content : null;
    const first = parts?.[0];
    const typed = typeof message.content === "string" ? message.content : first?.type === "text" ? first.text : "";
    if (!typed.startsWith("/")) return message;
    const expanded = await expandSlash(this.workspace, typed);
    if (expanded === typed) return message;
    // `typed` (what the user wrote) rides along for the transcript and rewind; the model gets the expansion.
    const content = parts ? [{ type: "text" as const, text: expanded }, ...parts.slice(1)] : expanded;
    return { ...message, content, typed } as ChatMessage;
  }

  /** One model call with retries for transient failures. */
  private async callModel(params: ChatCompletionParams, runId: string, signal: AbortSignal) {
    let text = "";
    let reasoning = "";
    let streamed = false;
    for (let attempt = 1; ; attempt++) {
      text = "";
      reasoning = "";
      signal.throwIfAborted();
      try {
        return await collectCompletion(
          (p, init) => this.provider.stream(p, init),
          params,
          {
            signal,
            onText: (delta, all) => {
              streamed = true;
              text = all;
              this.emit("text_delta", { runId, delta, text: all });
            },
            onReasoning: (delta, all) => {
              streamed = true;
              reasoning = all;
              this.emit("reasoning_delta", { runId, delta, text: all });
            },
            onToolCall: (call, delta) => {
              streamed = true;
              this.emit("tool_call_delta", { runId, index: call.index, id: call.id, name: call.name, delta, arguments: call.arguments });
            },
          },
        );
      } catch (err) {
        if (signal.aborted) throw err;
        if (attempt >= MAX_RETRIES || !isTransient(err)) throw err;
        const wait = retryDelay(err, attempt);
        if (streamed) this.emit("message_reset", { runId, reason: (err as Error).message });
        streamed = false;
        await sleep(wait, signal);
      }
    }
  }

  private async runBatch(calls: ChatToolCall[], runId: string, signal: AbortSignal, truncated: boolean): Promise<Outcome[]> {
    const run = (call: ChatToolCall) => this.runTool(call, runId, signal, truncated);
    const outcomes = this.opts.parallelTools
      ? await Promise.all(calls.map((c) => run(c)))
      : await (async () => {
          const out: Outcome[] = [];
          let interrupted = false;
          for (const c of calls) {
            if (interrupted) { out.push(this.skipTool(c, runId, "Skipped: the user sent a new instruction; the following tool calls were not run.")); continue; }
            out.push(await run(c));
            // pi: steering is checked after each tool; when some arrived, the rest of the batch is skipped so the model sees it at once.
            if (this.queue.some((q) => q.kind === "steer")) interrupted = true;
          }
          return out;
        })();
    for (const o of outcomes) this.history.push(o.message);
    return outcomes;
  }

  private skipTool(call: ChatToolCall, runId: string, why: string): Outcome {
    const id = call.id ?? "", name = call.function.name;
    this.emit("tool_start", { runId, id, name, args: call.function.arguments });
    this.emit("tool_end", { runId, id, name, status: "skipped", result: why, durationMs: 0 });
    // A batch cut short by the user's new instruction: that is progress of its own.
    return { message: { role: "tool", tool_call_id: id, content: why }, key: "", changed: false, progress: true, status: "skipped" };
  }

  /** `parentId`: a call made from inside that tool call (ctx.callTool); its result goes back to the tool, not into the conversation. */
  private async runTool(call: ChatToolCall, runId: string, signal: AbortSignal, truncated: boolean, parentId?: string): Promise<Outcome> {
    const id = call.id ?? "";
    const nested = parentId ? { parentId } : {};
    const name = call.function.name;
    const started = Date.now();
    let progress: boolean | undefined;
    let tool: Tool | undefined;
    const finish = (status: ToolStatus, content: string | ContentPart[], details?: unknown): Outcome => {
      const result = textOf(content);
      this.emit("tool_end", { runId, id, name, status, result: parentId ? truncate(result, DEFAULT_MAX_RESULT_CHARS).text : result, details, durationMs: Date.now() - started, ...nested, ...(typeof content === "string" ? {} : { content }) });
      return {
        status,
        details,
        message: { role: "tool", tool_call_id: id, content },
        // A read is judged by what it returned (another range of the same lines is nothing new); a change by what it was asked to do too.
        key: tool?.readOnly ? `${name}|${status}|${result.slice(0, 4000)}` : `${name}|${call.function.arguments.slice(0, 4000)}|${status}|${result.slice(0, 2000)}`,
        changed: status === "ok" && !!tool && !tool.readOnly,
        // A user who declined or answered moved things on; a stop is not a loop.
        progress: status === "declined" || status === "skipped" ? true : status === "ok" ? progress : undefined,
      };
    };

    if (signal.aborted) return finish("skipped", SKIPPED_STOP);
    if (truncated) {
      // pi: nothing from a reply cut by the output limit runs.
      this.emit("tool_start", { runId, id, name, args: call.function.arguments, ...nested });
      return finish("error", `Tool call "${name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`);
    }
    const offered = await this.activeTools();
    tool = offered.find((t) => t.name === name);
    let args: unknown;
    try {
      args = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    } catch {
      this.emit("tool_start", { runId, id, name, args: call.function.arguments, ...nested });
      return finish("error", "Error: the arguments are not valid JSON.");
    }
    this.emit("tool_start", { runId, id, name, args, ...nested });
    if (!tool) return finish("error", `Error: there is no tool named "${name}". Available tools: ${offered.map((t) => t.name).join(", ")}.`);
    if (args === null || typeof args !== "object" || Array.isArray(args)) return finish("error", "Error: the arguments must be a JSON object.");
    const problems = validateSchema(tool.parameters, args);
    if (problems.length) return finish("error", `Error: invalid arguments for ${name}:\n- ${problems.join("\n- ")}\nFix the call and try again.`);
    // The tool's own check, before anyone is asked: a call that would fail is refused here.
    if (tool.validate) {
      let why: string | void;
      try { why = await raceAbort(Promise.resolve(tool.validate(args as Record<string, unknown>)), signal); } catch (err) { why = err instanceof Error ? err.message : String(err); }
      if (signal.aborted) return finish("skipped", SKIPPED_STOP);
      if (why) return finish("error", why.startsWith("Error:") ? why : `Error: ${why}`);
    }

    // Gate: hook, permissions, the tool's own confirm.
    try {
      const hook = await raceAbort(Promise.resolve(this.opts.onToolCall?.({ id, name, args, tool })), signal);
      if (hook && hook.block) return finish("blocked", `${hook.reason ?? "This action was not allowed."} Do not retry it another way; say what you would have done.`);
      const allowed = await raceAbort(this.permitted(tool, args, signal), signal);
      if (!allowed) return finish("declined", "The user declined this action. Do not retry it another way; say what you would have done.");
    } catch (err) {
      if (signal.aborted) return finish("skipped", SKIPPED_STOP);
      return finish("error", `Error: ${(err as Error).message}`);
    }

    if (signal.aborted) return finish("skipped", SKIPPED_STOP);
    // Stopped while it ran: the tool may say how far it got (whenStopped).
    const stoppedIn = () => {
      try {
        const own = tool.whenStopped?.(args as Record<string, unknown>);
        if (own !== undefined) { const norm = normalizeResult(own, parentId ? NESTED_RESULT_CHARS : tool.maxResultChars); return finish("skipped", norm.content, norm.details); }
      } catch { /* the default note */ }
      return finish("skipped", SKIPPED_STOP);
    };
    let inner = 0;
    try {
      const value = await raceAbort(Promise.resolve(tool.execute(args as Record<string, unknown>, {
        signal,
        ui: this.ui,
        workspace: this.workspace,
        agent: this,
        callId: id,
        parentId,
        update: (content) => this.emit("tool_update", { runId, id, name, content, ...nested }),
        progress: (made) => { progress = made; },
        callTool: async (toolName, toolArgs, o) => {
          const out = await this.runTool({ id: `${id}.${++inner}`, type: "function", function: { name: toolName, arguments: JSON.stringify(toolArgs ?? {}) } }, runId, o?.signal ?? signal, false, id);
          return { status: out.status, text: textOf(out.message.content as string | ContentPart[]), details: out.details };
        },
      })), signal);
      if (signal.aborted) return stoppedIn();
      const norm = normalizeResult(value, parentId ? NESTED_RESULT_CHARS : tool.maxResultChars);
      return finish("ok", norm.content, norm.details);
    } catch (err) {
      if (signal.aborted) return stoppedIn();
      const msg = err instanceof Error ? err.message : String(err);
      return finish("error", msg.startsWith("Error:") ? msg : `Error: ${msg}`);
    }
  }

  private async permitted(tool: Tool, args: unknown, signal?: AbortSignal): Promise<boolean> {
    const p = this.opts.permissions ?? "ask";
    if (typeof p === "function") return p({ name: tool.name, args, tool });
    if (p === "auto") return true;
    let question: ToolConfirm = false;
    if (tool.confirm) question = await tool.confirm(args as Record<string, unknown>);
    else if (tool.destructive) question = `Allow ${tool.name}?`;
    if (question === false) return true;
    const { title, message, always, ok, body } = typeof question === "string" ? { title: question, message: undefined, always: undefined, ok: undefined, body: undefined } : question;
    return this.ui.confirm(title, message, { danger: !!tool.destructive, signal, always, permission: true, ...(ok ? { ok } : {}), ...(body ? { body } : {}) });
  }

  /** After an abort, every open tool call gets a result so the transcript stays valid. */
  private closeOpenToolCalls(): void {
    const last = this.history[this.history.length - 1];
    if (!last) return;
    let i = this.history.length - 1;
    while (i >= 0 && this.history[i]!.role === "tool") i--;
    const assistant = this.history[i];
    if (!assistant || assistant.role !== "assistant" || !assistant.tool_calls?.length) return;
    const answered = new Set(this.history.slice(i + 1).map((m) => m.tool_call_id));
    for (const c of assistant.tool_calls) {
      if (c.id && !answered.has(c.id)) this.history.push({ role: "tool", tool_call_id: c.id, content: SKIPPED_STOP });
    }
  }

  /**
   * After each batch: did it bring anything new? A tool that changes things
   * succeeding with arguments it had not had is progress (and what was seen
   * before may be worth seeing again); otherwise a result counts when the
   * tool says so, or when the run has not had the same one since the last change.
   */
  private checkLoop(outcomes: Outcome[]): "ok" | "warn" | "stop" {
    const opt = this.opts.loopGuard;
    if (opt === false) return "ok";
    const warn = opt?.warn ?? LOOP_WARN, stop = opt?.stop ?? LOOP_STOP;
    const l = this.loop;
    const fresh = outcomes.map((o) => o.key !== "" && !l.seen.has(o.key));
    // A change it had not made before: what was read may be worth reading again.
    const changed = outcomes.some((o, i) => o.changed && fresh[i]);
    if (changed) l.seen.clear();
    for (const o of outcomes) if (o.key) l.seen.add(o.key);
    const progress = changed || outcomes.some((o, i) => o.progress ?? fresh[i]);
    if (l.seen.size > 512) l.seen.delete(l.seen.values().next().value!);
    if (progress) { l.idle = 0; l.warned = false; return "ok"; }
    l.idle++;
    if (l.idle >= stop) return "stop";
    if (l.idle >= warn && !l.warned) { l.warned = true; return "warn"; }
    return "ok";
  }

  private resetLoop(): void {
    this.loop = { seen: new Set(), idle: 0, warned: false };
  }

  private balanceLimited(usage: Usage | undefined, maxTokens: number): boolean {
    // The gateway lowers max_tokens to what the balance covers (never
    // below 1024); a reply cut well short of what we asked for says so.
    const out = usage?.completion_tokens;
    return typeof out === "number" && out > 0 && out < maxTokens * 0.9;
  }

  /**
   * Puts what the run spent on the last reply it wrote (`runUsage`): the
   * chat shows it under that reply, and it is saved with the conversation
   * (requests never carry it).
   */
  private markRunUsage(from: number, before: AgentUsage): void {
    const u = this._usage;
    if (u.calls === before.calls) return;
    for (let i = this.history.length - 1; i >= Math.min(from, this.history.length); i--) {
      const m = this.history[i]!;
      if (m.role !== "assistant") continue;
      (m as ChatMessage & { runUsage?: AgentUsage }).runUsage = {
        total_cost: round(u.total_cost - before.total_cost),
        prompt_tokens: u.prompt_tokens - before.prompt_tokens,
        completion_tokens: u.completion_tokens - before.completion_tokens,
        calls: u.calls - before.calls,
        ...((u.cached_tokens ?? 0) > (before.cached_tokens ?? 0) ? { cached_tokens: (u.cached_tokens ?? 0) - (before.cached_tokens ?? 0) } : {}),
      };
      return;
    }
  }

  /** A platform tool's charge: added to the cost, not counted as a model call. */
  private addToolCost(usd: number): void {
    this._usage.total_cost = round(this._usage.total_cost + usd);
  }

  private addUsage(u: Usage): void {
    this._usage.total_cost = round(this._usage.total_cost + (u.total_cost ?? 0));
    this._usage.prompt_tokens += u.prompt_tokens ?? 0;
    this._usage.completion_tokens += u.completion_tokens ?? 0;
    const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
    if (cached > 0) this._usage.cached_tokens = (this._usage.cached_tokens ?? 0) + cached;
    this._usage.calls++;
  }

  /** How full the model's context is: tokens the next call would send (estimated) against the window. */
  async context(): Promise<{ used: number; window: number }> {
    const [window, system] = await Promise.all([this.contextTokens(), this.systemPrompt().catch(() => "")]);
    return { used: estimateTokens(this.history, this.fixedText(system)), window };
  }

  /**
   * The files whose contents are still in the conversation: read (with the
   * result not trimmed away) or written by the model in a turn that was kept.
   * The rest were summarised or dropped, so the model must read them again.
   */
  private filesInView(): string[] {
    const trimmed = new Set(this.history.filter((m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[result elided")).map((m) => m.tool_call_id));
    const paths: string[] = [];
    for (const m of this.history) {
      for (const c of m.role === "assistant" ? m.tool_calls ?? [] : []) {
        if (trimmed.has(c.id)) continue;
        let args: { path?: unknown; to?: unknown };
        try { args = JSON.parse(c.function.arguments); } catch { continue; }
        const path = ["read_file", "write_file", "edit_file"].includes(c.function.name) ? args.path : ["move_file", "copy_file"].includes(c.function.name) ? args.to : undefined;
        if (typeof path === "string") paths.push(normalizePath(path));
      }
    }
    return paths;
  }

  /** The system prompt and the tools' schemas, as they count against the window. */
  private fixedText(system: string): string {
    return this.tools.length ? `${system}\n${JSON.stringify(this.tools.map((t) => toChatTool(t as Tool<unknown>)))}` : system;
  }

  /**
   * The model's limits as the agent uses them: `input` is the context
   * window, `output` the `max_tokens` of each call — the catalogue's
   * figures for the model (its `max_input_tokens` / `max_tokens`). A number
   * `maxInputTokens` caps the window (a budget: never more than the model
   * takes, when the catalogue says); a number `maxTokens` replaces the output.
   */
  async limits(): Promise<{ input: number; output: number }> {
    const cat = await this.catalogueLimits();
    const known = typeof (await this.modelInfo())?.max_input_tokens === "number";
    const cap = this.opts.maxInputTokens;
    return {
      input: typeof cap === "number" ? (known ? Math.min(cap, cat.input) : cap) : cat.input,
      output: typeof this.opts.maxTokens === "number" ? this.opts.maxTokens : cat.output,
    };
  }

  private contextTokens(): Promise<number> {
    return this.limits().then((l) => l.input);
  }

  private async catalogueLimits(): Promise<{ input: number; output: number }> {
    const m = await this.modelInfo();
    const input = typeof m?.max_input_tokens === "number" && m.max_input_tokens > 0 ? m.max_input_tokens : DEFAULT_INPUT_TOKENS;
    const output = typeof m?.max_tokens === "number" && m.max_tokens > 0 ? m.max_tokens : DEFAULT_MAX_TOKENS;
    return { input, output };
  }

  /**
   * The catalogue's entry for the model in use — the named model, the model
   * a slot (`"@name"`) runs on now, else the provider's default chat model —
   * or undefined when the provider has no
   * catalogue or does not list it.
   */
  modelInfo(): Promise<ModelInfo | undefined> {
    if (!this.catalogue) {
      this.catalogue = (async () => {
        try {
          if (!this.provider.models) return undefined;
          const models = await this.provider.models();
          // A slot ("@assistant") is the platform's choice: its limits are those of the model it runs on now.
          const model = await this.wireModel();
          return catalogueEntry(models, isSlot(model) ? await slotsOf(this.provider) : [], model);
        } catch {
          // Offline for a moment: nothing known now, ask the catalogue again next time.
          queueMicrotask(() => { this.catalogue = null; });
          return undefined;
        }
      })();
    }
    return this.catalogue;
  }

  /**
   * Whether the model in use takes pictures (`"image"`), video or audio as
   * input: the `vision` option when given (for pictures), else the
   * catalogue's `input_modalities`. Undefined when nothing says.
   */
  async accepts(kind: InputKind): Promise<boolean | undefined> {
    if (kind === "image" && typeof this.opts.vision === "boolean") return this.opts.vision;
    return modelAccepts(await this.modelInfo(), kind);
  }

  private async withSkillPrefaces(message: ChatMessage): Promise<ChatMessage> {
    if (!this.pendingSkills.length || !this.workspace) return message;
    const names = this.pendingSkills.splice(0);
    const parts: ContentPart[] = [];
    for (const name of names) {
      const { skill, body } = await this.workspace.skillBody(name);
      parts.push({ type: "text", text: `[The user invoked the skill "${skill.name}" (${skill.path}). Follow these instructions for the request below.]\n\n${body}` });
    }
    const own: ContentPart[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content ?? []);
    const typed = (message as { typed?: string }).typed ?? (typeof message.content === "string" ? message.content : undefined);
    return { ...message, role: "user", content: [...parts, ...own], ...(typed !== undefined ? { typed } : {}) } as ChatMessage;
  }

  /** Tokens of the transcript alone (estimate, no system prompt); `context()` gives the full figure and the window. */
  estimateContext(): number {
    return estimateTokens(this.history);
  }

  /** The model's context window in tokens (from the catalogue); same as `(await limits()).input`. */
  contextWindow(): Promise<number> {
    return this.contextTokens();
  }
}

/* ------------------------------------------------------------------ */

function isTransient(err: unknown): boolean {
  // Any provider's error with an HTTP status (ProviderError, the RunApps SDK's APIError, …).
  const s = errorStatus(err);
  if (s !== undefined) return s === 408 || s === 429 || s >= 500 || s === 0;
  if (err instanceof Error) return /network|fetch failed|ECONNRESET|socket|stream ended before/i.test(err.message) || err.name === "TypeError";
  return false;
}

function retryDelay(err: unknown, attempt: number): number {
  const ra = err && typeof err === "object" ? (err as { retryAfter?: unknown }).retryAfter : undefined;
  if (typeof ra === "number" && ra > 0) return Math.min(30_000, ra * 1000);
  return Math.min(8000, 800 * 2 ** (attempt - 1)) + Math.random() * 300;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); };
    const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * What the chat UI (`renderChat`) needs of an agent. `Agent` is one; a host
 * may give `renderChat` its own object with these members instead — say one
 * whose loop runs on a server, with `prompt` a request and the events relayed
 * from a stream. Such an agent keeps three promises the UI relies on:
 * - the objects in `messages` are stable: the message a `run_start` or
 *   `steered` event carried is the very object later found in `messages`;
 * - `busy` is true from `run_start` until after `run_end`;
 * - `rewind`, and `remove` / `clear` when it has them, emit `rewind` (or
 *   `history`) so the transcript is drawn again.
 * The members in the second group belong to features a host can switch off
 * (`queue`, `replyActions`, `clearButton`, `commands`, `debug` in ChatOptions);
 * an agent without one of them must have its feature off.
 */
export type ChatAgent =
  Pick<Agent, "id" | "provider" | "workspace" | "tools" | "messages" | "usage" | "lastEnd" | "busy" | "model" | "settings" | "title"
    | "on" | "ready" | "configure" | "prompt" | "abort" | "rewind" | "continue" | "compact" | "context" | "limits" | "modelInfo" | "accepts" | "compactionFor">
  & Partial<Pick<Agent, "queued" | "steer" | "followUp" | "dequeue" | "remove" | "clear" | "summarize" | "seed" | "setTitle" | "systemPrompt">>
  & {
    /** There are messages older than the first of `messages` that `loadOlder` can bring in. */
    readonly hasOlder?: boolean;
    /** Puts older messages before the ones in `messages`, then emits `history` (`reason: "older"`). */
    loadOlder?(): Promise<void>;
  };

