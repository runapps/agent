// Where the agent's model calls go: a ModelProvider. One method is
// required — a streamed Chat Completions call; the rest are optional. Two
// come with the package: runappsProvider (the RunApps SDK client) and
// openAIProvider (any OpenAI-compatible endpoint, plain fetch). A host can
// write its own: its server, another SDK, a local model.

import type { ChatCompletion, ChatCompletionChunk, ChatCompletionParams } from "./llm.js";

/** A model in the provider's catalogue (all but `id` optional). */
export interface ModelInfo {
  id: string;
  /** The provider's default (used when the agent names no model). */
  is_default?: boolean;
  /** "text" for chat models; others are left out of the model picker. */
  capability?: string;
  /** Context window in tokens. */
  max_input_tokens?: number;
  /** Most tokens one reply may have. */
  max_tokens?: number;
  /**
   * The model's request body as JSON Schema (RunApps' `/v1/models`);
   * `properties.reasoning_effort.enum` lists its thinking levels.
   */
  input_schema?: { properties?: Record<string, { enum?: unknown[]; default?: unknown } | boolean> };
  /** @deprecated The old form of `input_schema`, read when a model has none. */
  options?: { inputs?: Record<string, { enum?: unknown[]; default?: unknown }> };
  /** What the model takes as input: `["text", "image"]`, also `"video"`, `"audio"` (RunApps' `/v1/models`). */
  input_modalities?: string[];
  /** What a call costs whoever makes it; the chat's settings and `/context` show it. */
  price?: ModelPrice;
}

/**
 * A model's price to its caller: `input` / `output` per million tokens and
 * `per_call` added to every call, all in `currency` (an ISO code, default
 * `"USD"`). The provider's `usage.total_cost` is in the same currency.
 */
export interface ModelPrice {
  input?: number;
  output?: number;
  per_call?: number;
  currency?: string;
}

/** A model slot of the host app and the catalogue model it runs on now. */
export interface ModelSlotInfo {
  name: string;
  model?: string;
}

/**
 * The slot an agent runs on when its host names no model: an app that
 * declares a model slot of this name (RunApps: `"models": {"assistant": …}`
 * in `bundle.json`) has its assistant on it with nothing else to write.
 */
export const DEFAULT_SLOT = "assistant";

/** What a host that names no model runs on: the app's `"assistant"` slot when it declares one, else nothing (the provider's default). */
export const defaultSlotOf = (slots: ModelSlotInfo[]): string | undefined => (slots.some((s) => s.name === DEFAULT_SLOT) ? `@${DEFAULT_SLOT}` : undefined);

/** Whether `model` names a slot (`"@assistant"`) and not a model. */
export const isSlot = (model: string | undefined): model is string => typeof model === "string" && model.startsWith("@");

/**
 * The catalogue's entry for what `model` stands for: the model of that
 * name, the model a slot (`"@name"`) runs on now, and — for no name, or a
 * slot the provider does not know — the provider's default chat model.
 */
export function catalogueEntry(models: ModelInfo[], slots: ModelSlotInfo[], model: string | undefined): ModelInfo | undefined {
  let want = model;
  if (isSlot(want)) {
    const slot = want.slice(1).trim().toLowerCase();
    want = slots.find((s) => s.name === slot)?.model;
  }
  const w = want?.toLowerCase();
  return w ? models.find((x) => x.id.toLowerCase() === w) : models.find((x) => x.is_default && (!x.capability || x.capability === "text" || x.capability === "vision"));
}

/** A provider's slots, or none: when it has none, or cannot be asked now. */
export async function slotsOf(provider: ModelProvider): Promise<ModelSlotInfo[]> {
  if (!provider.slots) return [];
  try { return (await provider.slots()) ?? []; } catch { return []; }
}

/** A kind of input a model may or may not take besides text. */
export type InputKind = "image" | "video" | "audio";

/**
 * Whether `model` takes `kind` as input: from its `input_modalities`, or —
 * for pictures — its `vision` capability. Undefined when the catalogue does
 * not say (an OpenAI-style `/models`, a model it does not list).
 */
export function modelAccepts(model: ModelInfo | undefined, kind: InputKind): boolean | undefined {
  if (!model) return undefined;
  if (Array.isArray(model.input_modalities)) return model.input_modalities.includes(kind);
  if (kind === "image" && model.capability === "vision") return true;
  return undefined;
}

export interface ModelProvider {
  /**
   * One streamed chat completion: OpenAI's `chat.completion.chunk`s —
   * `delta.content`, `delta.reasoning_content` (or `reasoning`),
   * `delta.tool_calls` by `index`, `finish_reason`, `usage`. Stop when
   * `signal` aborts. Throw a `ProviderError` with the HTTP status for
   * failures, so 408/429/5xx are retried (and `retryAfter` honoured).
   */
  stream(params: ChatCompletionParams, init?: { signal?: AbortSignal }): AsyncIterable<ChatCompletionChunk>;
  /** One whole completion (compaction summaries). Without it, `stream` is collected. */
  complete?(params: ChatCompletionParams, init?: { signal?: AbortSignal }): Promise<ChatCompletion>;
  /** The catalogue: context windows, output limits, the default model, thinking levels. Without it, safe defaults. */
  models?(opts?: { capability?: string }): Promise<ModelInfo[]>;
  /**
   * The host app's model slots: the places it uses a model, each with the
   * model it runs on now (RunApps: `"models"` in `bundle.json`,
   * `client.models.slots()`). An agent whose `model` is `"@<slot>"` sends
   * that name as it is — the platform picks the model — and reads the
   * model's limits here. Without it a slot's limits are the safe defaults.
   */
  slots?(): Promise<ModelSlotInfo[]>;
  /**
   * A file from the provider's own storage, for `files:<path>` skills
   * sources; `etag` is the one read last time — answer null when unchanged.
   */
  readFile?(path: string, opts?: { etag?: string }): Promise<{ bytes: Uint8Array; etag?: string } | null>;
  /** Names the app's local storage (IndexedDB) when the host gives no `project`. */
  name?: string;
  /**
   * Tools the provider's platform runs (web search, reading pages), which
   * the agent offers as its own with `webTools`. The RunApps client has
   * them (`client.tools`); another provider leaves this out.
   */
  platformTools?: PlatformTools;
}

/** A platform's own tools: the list (with JSON Schema and price) and one call. */
export interface PlatformTools {
  list(opts?: { signal?: AbortSignal }): Promise<Array<{ name: string; description: string; parameters: Record<string, unknown>; price?: number }>>;
  call(name: string, args: Record<string, unknown>, init?: { signal?: AbortSignal }): Promise<{ content: string; data?: unknown; usage?: { total_cost?: number } }>;
}

/** A failed model call. `status` is the HTTP status (0: no answer at all). */
export class ProviderError extends Error {
  readonly status: number;
  readonly code?: string;
  /** Seconds to wait before trying again, when the server said. */
  readonly retryAfter?: number;
  constructor(status: number, message: string, opts: { code?: string; retryAfter?: number } = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.code = opts.code;
    this.retryAfter = opts.retryAfter;
  }
  /** The RunApps SDK's name for `status`. */
  get statusCode(): number { return this.status; }
}

/** What takes up the room when a request does not fit the model's context. */
export type OverflowCause = "attachments" | "message" | "tools" | "history" | "model";

/** Why a request did not fit: the biggest part of it, and its size against the window (estimated tokens). */
export interface ContextOverflow { cause: OverflowCause; used: number; window: number }

const OVERFLOW_MESSAGES: Record<OverflowCause, string> = {
  attachments: "The attachments on this message are too large for the model's context",
  message: "This message is too long for the model's context",
  tools: "The connected tools take up too much of the model's context",
  history: "This conversation is too long for the model's context",
  model: "This request does not fit the model's context",
};

/**
 * A request that still did not fit after the agent compacted and trimmed the
 * conversation. `overflow` says what takes up the room; `detail` is the
 * provider's own words, when it was the provider that refused.
 */
export class ContextOverflowError extends ProviderError {
  readonly overflow: ContextOverflow;
  readonly detail?: string;
  constructor(overflow: ContextOverflow, detail?: string, status = 400) {
    super(status, OVERFLOW_MESSAGES[overflow.cause], { code: "context_overflow" });
    this.name = "ContextOverflowError";
    this.overflow = overflow;
    this.detail = detail;
  }
}

// Each provider's wording for "the prompt is larger than the model takes". Limits on the reply (max_tokens) and rate limits per minute are something else.
const OVERFLOW_TEXT = /context[_ ]length|context[_ ]window|maximum context|(?:prompt|input|request|message)s? (?:is |are )?too (?:long|large)|too many (?:input |prompt )?tokens|prompt tokens too many|exceed\w* .{0,30}(?:context|token limit|input token)|input token count|max_input_tokens|range of input length|payload too large|entity too large/i;

/** Whether a failed model call means the request is larger than the model's context. */
export function isContextOverflow(err: unknown): boolean {
  if (err instanceof ContextOverflowError) return true;
  const s = errorStatus(err);
  if (s === 401 || s === 402 || s === 403 || s === 404 || s === 429) return false;
  if (s === 413) return true;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "context_length_exceeded" || code === "context_overflow") return true;
  return err instanceof Error && OVERFLOW_TEXT.test(err.message);
}

/** The model's real limit, when the provider's refusal states it. */
export function overflowLimit(err: unknown): number | undefined {
  const text = err instanceof Error ? err.message : "";
  const m = /its ([\d,]+) max_input_tokens|maximum context length is ([\d,]+)|> ?([\d,]+) maximum|context (?:window|length) of ([\d,]+)|token limit\D{0,5}([\d,]+)|\[1, ?([\d,]+)\]/i.exec(text);
  const raw = m?.slice(1).find(Boolean);
  const n = raw ? Number(raw.replace(/,/g, "")) : NaN;
  return n >= 1000 ? n : undefined;
}

/** The status of any provider's error: ProviderError, the RunApps SDK's APIError, or anything with a `status`. */
export function errorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { status?: unknown; statusCode?: unknown };
  const s = typeof e.statusCode === "number" ? e.statusCode : typeof e.status === "number" ? e.status : undefined;
  return s;
}

/** The parts of the RunApps SDK client a provider needs. */
export interface RunAppsClientLike {
  chat: {
    stream(params: ChatCompletionParams, init?: { signal?: AbortSignal }): AsyncIterable<ChatCompletionChunk>;
    create?(params: ChatCompletionParams, init?: { signal?: AbortSignal }): Promise<ChatCompletion>;
  };
  models?: { list?(opts?: { capability?: string }): Promise<unknown[]>; /** SDK 0.34+: the app's model slots. */ slots?(): Promise<unknown[]> };
  files?: { stat(path: string): Promise<{ etag?: string }>; get(path: string): Promise<Blob> };
  /** SDK 0.19+: the platform's tools (`webTools`). */
  tools?: PlatformTools;
  projectName?: string;
}

/** The RunApps SDK client as a provider: the gateway's models and catalogue, the user's RunApps storage for `files:` skills. */
export function runappsProvider(client: RunAppsClientLike): ModelProvider {
  const files = client.files;
  return {
    name: client.projectName,
    stream: (p, init) => client.chat.stream(p, init),
    // Only what the client really has: a stand-in without create() or a catalogue is still a provider.
    complete: client.chat.create ? (p, init) => client.chat.create!(p, init) : undefined,
    models: client.models?.list ? async (o) => (await client.models!.list!(o)) as ModelInfo[] : undefined,
    slots: client.models?.slots ? async () => (await client.models!.slots!()) as ModelSlotInfo[] : undefined,
    platformTools: client.tools,
    readFile: files
      ? async (path, o) => {
          const st = await files.stat(path);
          if (o?.etag && st.etag && o.etag === st.etag) return null;
          return { bytes: new Uint8Array(await (await files.get(path)).arrayBuffer()), etag: st.etag };
        }
      : undefined,
  };
}

/** A provider, or a RunApps SDK client made into one. */
export function toProvider(p: ModelProvider | RunAppsClientLike): ModelProvider {
  if (typeof (p as ModelProvider).stream === "function") return p as ModelProvider;
  if (typeof (p as RunAppsClientLike).chat?.stream === "function") return runappsProvider(p as RunAppsClientLike);
  throw new Error("pass a ModelProvider (with stream()) or a RunApps client");
}

export interface OpenAIProviderOptions {
  /** The API root, e.g. `https://api.openai.com/v1` or your own proxy (`/api/llm`). */
  baseURL: string;
  /** Sent as `Authorization: Bearer …` (leave it out when your proxy adds it). */
  apiKey?: string;
  /** More request headers (an `Authorization` here replaces the apiKey's). */
  headers?: Record<string, string>;
  /** The catalogue: a fixed list, `"fetch"` for `GET /models` (ids, and limits where the endpoint lists them), or nothing. */
  models?: ModelInfo[] | "fetch";
  /** Asks for `usage` in the last streamed chunk (`stream_options.include_usage`, default true). */
  streamUsage?: boolean;
  fetch?: typeof fetch;
  name?: string;
}

/** Any OpenAI-compatible Chat Completions endpoint, with plain fetch and SSE. */
export function openAIProvider(o: OpenAIProviderOptions): ModelProvider {
  const base = o.baseURL.replace(/\/+$/, "");
  const doFetch = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const headers = (): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(o.apiKey ? { Authorization: `Bearer ${o.apiKey}` } : {}),
    ...(o.headers ?? {}),
  });
  const post = async (body: unknown, signal?: AbortSignal): Promise<Response> => {
    let res: Response;
    try {
      res = await doFetch(`${base}/chat/completions`, { method: "POST", headers: headers(), body: JSON.stringify(body), signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ProviderError(0, `network error: ${(err as Error).message}`);
    }
    if (!res.ok) throw await errorOf(res);
    return res;
  };
  return {
    name: o.name,
    async *stream(p, init) {
      const body = { ...p, stream: true, ...(o.streamUsage === false ? {} : { stream_options: { include_usage: true } }) };
      const res = await post(body, init?.signal);
      if (!res.body) throw new ProviderError(0, "the response has no body to stream");
      for await (const data of sseData(res.body, init?.signal)) {
        if (data === "[DONE]") return;
        let chunk: ChatCompletionChunk & { error?: { message?: string; code?: string } };
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.error) throw new ProviderError(500, chunk.error.message ?? "stream error", { code: chunk.error.code });
        yield chunk;
      }
    },
    async complete(p, init) {
      const res = await post({ ...p, stream: false }, init?.signal);
      return (await res.json()) as ChatCompletion;
    },
    models: o.models === undefined ? undefined : async () => {
      if (Array.isArray(o.models)) return o.models;
      const res = await doFetch(`${base}/models`, { headers: headers() });
      if (!res.ok) throw await errorOf(res);
      // OpenAI lists ids only; a gateway that says more (limits, capability, default) is taken at its word.
      const j = (await res.json()) as { data?: Array<ModelInfo & Record<string, unknown>> };
      return (j.data ?? []).map(({ id, is_default, capability, max_input_tokens, max_tokens, options }) => ({ id, is_default, capability: capability ?? "text", max_input_tokens, max_tokens, options }));
    },
  };
}

async function errorOf(res: Response): Promise<ProviderError> {
  let message = `HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const j = (await res.json()) as { error?: { message?: string; code?: string; type?: string } | string; message?: string };
    if (typeof j.error === "string") message = j.error;
    else if (j.error?.message) { message = j.error.message; code = j.error.code ?? j.error.type; }
    else if (j.message) message = j.message;
  } catch { /* not JSON */ }
  const ra = Number(res.headers.get("Retry-After"));
  return new ProviderError(res.status, message, { code, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : undefined });
}

/** The `data:` payloads of a server-sent event stream. */
export async function* sseData(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const onAbort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, nl);
        buf = buf.slice(nl).replace(/^\r?\n\r?\n/, "");
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (data) yield data;
      }
    }
    const rest = buf.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
    if (rest) yield rest;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  signal?.throwIfAborted();
}
