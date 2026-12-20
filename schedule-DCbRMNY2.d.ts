interface ChatMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string | ContentPart[] | null;
    name?: string;
    tool_call_id?: string;
    tool_calls?: ChatToolCall[];
    /** A thinking model's reasoning (DeepSeek's field; sent back on tool-calling turns). */
    reasoning_content?: string;
}
type ContentPart = {
    type: "text";
    text: string;
} | {
    type: "image_url";
    image_url: {
        url: string;
        detail?: "auto" | "low" | "high";
    };
} | {
    type: "video_url";
    video_url: {
        url: string;
    };
} | {
    type: "audio_url";
    audio_url: {
        url: string;
    };
};
interface ChatTool {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters?: Record<string, unknown>;
        strict?: boolean;
    };
}
interface ChatToolCall {
    index?: number;
    id?: string;
    type?: string;
    function: {
        name: string;
        arguments: string;
    };
}
/** One request. Fields a provider does not know it may drop. */
interface ChatCompletionParams {
    model: string;
    messages: ChatMessage[];
    tools?: ChatTool[];
    max_tokens?: number;
    stream?: boolean;
    reasoning_effort?: string;
    [extra: string]: unknown;
}
interface Usage {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /** cached_tokens: the part of prompt_tokens the provider read from its prompt cache. */
    prompt_tokens_details?: {
        cached_tokens?: number;
    };
    /** What the call cost in USD, when the provider says (RunApps does). */
    total_cost?: number;
}
/** A streamed piece of a reply (`chat.completion.chunk`). */
interface ChatCompletionChunk {
    choices: Array<{
        index?: number;
        delta?: {
            role?: string;
            content?: string | null;
            tool_calls?: ChatToolCall[];
            reasoning_content?: string;
            reasoning?: string;
        };
        finish_reason?: string | null;
    }>;
    usage?: Usage | null;
}
/** A whole reply (`chat.completion`). */
interface ChatCompletion {
    choices: Array<{
        index?: number;
        message: {
            role: string;
            content: string | null;
            tool_calls?: ChatToolCall[];
            reasoning_content?: string;
            reasoning?: string;
        };
        finish_reason: string;
    }>;
    usage?: Usage | null;
}
type Unsubscribe = () => void;

/** A model in the provider's catalogue (all but `id` optional). */
interface ModelInfo {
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
    input_schema?: {
        properties?: Record<string, {
            enum?: unknown[];
            default?: unknown;
        } | boolean>;
    };
    /** @deprecated The old form of `input_schema`, read when a model has none. */
    options?: {
        inputs?: Record<string, {
            enum?: unknown[];
            default?: unknown;
        }>;
    };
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
interface ModelPrice {
    input?: number;
    output?: number;
    per_call?: number;
    currency?: string;
}
/** A model slot of the host app and the catalogue model it runs on now. */
interface ModelSlotInfo {
    name: string;
    model?: string;
}
/**
 * The slot an agent runs on when its host names no model: an app that
 * declares a model slot of this name (RunApps: `"models": {"assistant": …}`
 * in `bundle.json`) has its assistant on it with nothing else to write.
 */
declare const DEFAULT_SLOT = "assistant";
/** What a host that names no model runs on: the app's `"assistant"` slot when it declares one, else nothing (the provider's default). */
declare const defaultSlotOf: (slots: ModelSlotInfo[]) => string | undefined;
/** Whether `model` names a slot (`"@assistant"`) and not a model. */
declare const isSlot: (model: string | undefined) => model is string;
/**
 * The catalogue's entry for what `model` stands for: the model of that
 * name, the model a slot (`"@name"`) runs on now, and — for no name, or a
 * slot the provider does not know — the provider's default chat model.
 */
declare function catalogueEntry(models: ModelInfo[], slots: ModelSlotInfo[], model: string | undefined): ModelInfo | undefined;
/** A provider's slots, or none: when it has none, or cannot be asked now. */
declare function slotsOf(provider: ModelProvider): Promise<ModelSlotInfo[]>;
/** A kind of input a model may or may not take besides text. */
type InputKind = "image" | "video" | "audio";
/**
 * Whether `model` takes `kind` as input: from its `input_modalities`, or —
 * for pictures — its `vision` capability. Undefined when the catalogue does
 * not say (an OpenAI-style `/models`, a model it does not list).
 */
declare function modelAccepts(model: ModelInfo | undefined, kind: InputKind): boolean | undefined;
interface ModelProvider {
    /**
     * One streamed chat completion: OpenAI's `chat.completion.chunk`s —
     * `delta.content`, `delta.reasoning_content` (or `reasoning`),
     * `delta.tool_calls` by `index`, `finish_reason`, `usage`. Stop when
     * `signal` aborts. Throw a `ProviderError` with the HTTP status for
     * failures, so 408/429/5xx are retried (and `retryAfter` honoured).
     */
    stream(params: ChatCompletionParams, init?: {
        signal?: AbortSignal;
    }): AsyncIterable<ChatCompletionChunk>;
    /** One whole completion (compaction summaries). Without it, `stream` is collected. */
    complete?(params: ChatCompletionParams, init?: {
        signal?: AbortSignal;
    }): Promise<ChatCompletion>;
    /** The catalogue: context windows, output limits, the default model, thinking levels. Without it, safe defaults. */
    models?(opts?: {
        capability?: string;
    }): Promise<ModelInfo[]>;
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
    readFile?(path: string, opts?: {
        etag?: string;
    }): Promise<{
        bytes: Uint8Array;
        etag?: string;
    } | null>;
    /** Names the app's local storage (IndexedDB) when the host gives no `project`. */
    name?: string;
    /**
     * Tools the provider's platform runs (web search, reading pages), which
     * the agent offers as its own with `webTools`. The RunApps client has
     * them (`client.tools`); another provider leaves this out.
     */
    platformTools?: PlatformTools;
    /**
     * The platform's own file window, which the chat opens and saves files
     * with (RunApps: the user's drive or this device). Without it, the
     * browser's chooser and downloads.
     */
    fileDialog?: FileDialog;
}
/** A file window the chat uses instead of the browser's own chooser and downloads. */
interface FileDialog {
    /** Files to open; [] when cancelled. */
    openFiles(opts: {
        accept?: string;
        multiple?: boolean;
    }): Promise<File[]>;
    /** Save a file (the dialog may download it); resolves null when cancelled. */
    saveFile(blob: Blob, name: string): Promise<unknown>;
}
/** A platform's own tools: the list (with JSON Schema and price) and one call. */
interface PlatformTools {
    list(opts?: {
        signal?: AbortSignal;
    }): Promise<Array<{
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        price?: number;
    }>>;
    call(name: string, args: Record<string, unknown>, init?: {
        signal?: AbortSignal;
    }): Promise<{
        content: string;
        data?: unknown;
        usage?: {
            total_cost?: number;
        };
    }>;
}
/** A failed model call. `status` is the HTTP status (0: no answer at all). */
declare class ProviderError extends Error {
    readonly status: number;
    readonly code?: string;
    /** Seconds to wait before trying again, when the server said. */
    readonly retryAfter?: number;
    constructor(status: number, message: string, opts?: {
        code?: string;
        retryAfter?: number;
    });
    /** The RunApps SDK's name for `status`. */
    get statusCode(): number;
}
/** What takes up the room when a request does not fit the model's context. */
type OverflowCause = "attachments" | "message" | "tools" | "history" | "model";
/** Why a request did not fit: the biggest part of it, and its size against the window (estimated tokens). */
interface ContextOverflow {
    cause: OverflowCause;
    used: number;
    window: number;
}
/**
 * A request that still did not fit after the agent compacted and trimmed the
 * conversation. `overflow` says what takes up the room; `detail` is the
 * provider's own words, when it was the provider that refused.
 */
declare class ContextOverflowError extends ProviderError {
    readonly overflow: ContextOverflow;
    readonly detail?: string;
    constructor(overflow: ContextOverflow, detail?: string, status?: number);
}
/** Whether a failed model call means the request is larger than the model's context. */
declare function isContextOverflow(err: unknown): boolean;
/** The parts of the RunApps SDK client a provider needs. */
interface RunAppsClientLike {
    chat: {
        stream(params: any, init?: {
            signal?: AbortSignal;
        }): AsyncIterable<any>;
        create?(params: any, init?: {
            signal?: AbortSignal;
        }): Promise<any>;
    };
    models?: {
        list?(opts?: {
            capability?: any;
        }): Promise<unknown[]>; /** SDK 0.34+: the app's model slots. */
        slots?(): Promise<unknown[]>;
    };
    files?: {
        stat(path: string): Promise<{
            etag?: string;
        }>;
        get(path: string): Promise<Blob>;
    };
    /** SDK 0.19+: the platform's tools (`webTools`). */
    tools?: PlatformTools;
    /** SDK 0.39+: the platform's file window. */
    drive?: {
        open(o: {
            accept?: string;
            multiple?: boolean;
        }): Promise<Array<{
            file(): Promise<File>;
        }>>;
        saveAs(body: Blob, o: {
            name: string;
        }): Promise<unknown>;
    };
    projectName?: string;
}
/** The RunApps SDK client as a provider: the gateway's models and catalogue, the user's RunApps storage for `files:` skills. */
declare function runappsProvider(client: RunAppsClientLike): ModelProvider;
/** A provider, or a RunApps SDK client made into one. */
declare function toProvider(p: ModelProvider | RunAppsClientLike): ModelProvider;
interface OpenAIProviderOptions {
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
declare function openAIProvider(o: OpenAIProviderOptions): ModelProvider;
/** The `data:` payloads of a server-sent event stream. */
declare function sseData(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<string>;

interface CompactionSettings {
    /** Compact when the context is within this many tokens of the window (default 16 384, at most 20 % of the window). */
    reserveTokens: number;
    /** Keep about this many tokens of recent turns verbatim (default 20 000, at most 40 % of the window). */
    keepRecentTokens: number;
}
/**
 * Compaction as a user may change it mid-conversation
 * (`agent.configure({ compaction })`, `agent.settings.compaction`):
 * `summarize: false` only trims (old tool results elided, oldest turns
 * dropped), never asking the model for a summary; a threshold left out
 * (or set to undefined in `configure`) is the default.
 */
interface CompactionChoice extends Partial<CompactionSettings> {
    summarize?: boolean;
}
declare const DEFAULT_COMPACTION: CompactionSettings;
/** The summary a compaction message carries, or null for any other message. */
declare function summaryOf(m: ChatMessage): string | null;
declare function summaryMessage(summary: string): ChatMessage;
interface CutPlan {
    /** Turns to summarise (whole turns, oldest first), minus any earlier summary message. */
    toSummarize: ChatMessage[];
    /** The earlier summary, when the transcript already had one. */
    previousSummary?: string;
    /** Turns kept verbatim. */
    kept: ChatMessage[];
    /** What the user asked the summary to focus on (`compact(focus)`). */
    focus?: string;
}
/**
 * Splits the transcript so that about `keepRecentTokens` of the newest
 * messages stay verbatim. A cut falls before a user message or before an
 * assistant message — inside a long agentic turn too (pi's split turn),
 * so one prompt followed by many tool rounds can still be summarised —
 * and never between a tool call and its result. The newest message
 * always stays; null when there is nothing older to summarise.
 */
declare function planCut(messages: ChatMessage[], keepRecentTokens: number): CutPlan | null;
/** The conversation as text, so the summariser describes it instead of continuing it. */
declare function serializeConversation(messages: ChatMessage[]): string;
/**
 * A serialized conversation in pieces of at most `maxChars`, cut between
 * messages where it can be (a single message longer than that is cut
 * inside): each piece is summarised in turn, updating the summary so far,
 * when the whole would not fit in one request.
 */
declare function splitForSummary(text: string, maxChars: number): string[];

interface ZipEntry {
    /** Path inside the zip, `/`-separated, no leading slash. */
    name: string;
    size: number;
    compressedSize: number;
    method: number;
    isDir: boolean;
    /** Offset of the local header. */
    offset: number;
    /** CRC-32 of the uncompressed bytes, from the central directory. */
    crc?: number;
}
type Inflate = (compressed: Uint8Array) => Promise<Uint8Array> | Uint8Array;
declare function listZip(bytes: Uint8Array): ZipEntry[];
declare function readZipEntry(bytes: Uint8Array, entry: ZipEntry, inflate?: Inflate): Promise<Uint8Array>;
/**
 * A zip of `entries` (paths relative, `/`-separated; data as bytes or
 * text), deflated when the runtime can, UTF-8 names. For downloads of a
 * directory from the browser; no external dependency.
 */
declare function buildZip(entries: Array<{
    path: string;
    data: Uint8Array | string;
    mtime?: number;
}>): Promise<Uint8Array>;

interface TextEdit {
    oldText: string;
    newText: string;
}
declare function normalizeForFuzzyMatch(text: string): string;
/**
 * Applies `edits` to `content`. Each oldText must occur exactly once and
 * the matches must not overlap. Returns the new content; throws with
 * pi's wording when an edit cannot be applied.
 */
declare function applyEdits(path: string, content: string, edits: TextEdit[]): string;

/** Where a workspace keeps its skills unless `skillsDir` says otherwise. */
declare const DEFAULT_SKILLS_DIR = "/.agent/skills";
/** Where the user's skills live unless `userSkillsDir` says otherwise. */
declare const DEFAULT_USER_SKILLS_DIR = "/skills";
/**
 * A skill known up front by its name and description, whose zip is fetched only the first time
 * it is used (the agent reads a file of it, or `/skill:name`): `load` returns the zip — a Blob,
 * an ArrayBuffer, a Uint8Array, or a URL / `files:` path to fetch. Loaded once per page.
 */
interface LazySkill {
    name: string;
    description: string;
    load: () => Blob | ArrayBuffer | Uint8Array | string | Promise<Blob | ArrayBuffer | Uint8Array | string>;
    /** Only used when asked for (`/skill:name`), never picked by the model. */
    disableModelInvocation?: boolean;
}
/** A skills zip the app provides: a URL / bundle path / `files:<path>`, the bytes, either with a name, or a LazySkill. */
type SkillSource = string | Blob | Uint8Array | {
    name: string;
    data: string | Blob | Uint8Array;
} | LazySkill;
type Layer = "skills" | "work";
/** A file as a WorkspaceStore keeps it. */
interface FileRecord {
    /** The directory (workspace id) the file belongs to. */
    space?: string;
    path: string;
    data: string | Uint8Array;
    contentType?: string;
    mtime: number;
    layer: Layer;
    /** The skills source the file came from (skills layer). */
    source?: string;
}
/**
 * Where a workspace keeps its files (when it has no `dir`), its meta data
 * and the app's sessions: one store per directory (`space`) of an app's
 * database. IndexedDB in browsers, memory elsewhere, or a store of your
 * own through the `store` option (`nodeStore()` keeps it on disk).
 */
interface WorkspaceStore {
    get(path: string): Promise<FileRecord | undefined>;
    /** A file's size and time without its content (optional; else `get`). */
    stat?(path: string): Promise<FileStat | null>;
    put(rec: FileRecord): Promise<void>;
    delete(path: string): Promise<void>;
    list(prefix: string): Promise<FileRecord[]>;
    /** The files under `prefix` without their content (optional; else `list`). */
    listStats?(prefix: string): Promise<FileStat[]>;
    getMeta<T>(key: string): Promise<T | undefined>;
    putMeta(key: string, value: unknown): Promise<void>;
    deleteMeta(key: string): Promise<void>;
    /** Meta values whose key starts with `prefix`. */
    listMeta<T>(prefix: string): Promise<T[]>;
    /** Meta keys that start with `prefix`. */
    listMetaKeys(prefix: string): Promise<string[]>;
    getSession(space: string, id: string): Promise<SessionData | undefined>;
    /** Saved under `data.space`. */
    putSession(data: SessionData): Promise<void>;
    deleteSession(space: string, id: string): Promise<void>;
    /** Every session in the app's database, whichever directory saved it. */
    listSessions(): Promise<SessionData[]>;
    /** Drops a directory's files, meta and sessions (this one by default). */
    clear(space?: string): Promise<void>;
    close(): void;
}
/** Opens the store of one directory (`space`) of an app's database (`dbName`). */
interface WorkspaceStoreFactory {
    open(dbName: string, space: string): Promise<WorkspaceStore>;
}
/** Saved agent sessions of a workspace (`workspace.sessions`). */
interface SessionStore {
    /** Newest first. */
    list(): Promise<SessionSummary[]>;
    get(id: string): Promise<SessionData | null>;
    save(data: SessionData): Promise<void>;
    /**
     * Deletes a session — of this directory, else the one in the directory
     * named after it (the chat's layout); `space` picks one exactly (a
     * summary's `workspace`). A session saved from a directory of its own
     * id takes that directory with it.
     */
    delete(id: string, space?: string): Promise<void>;
    /** Deletes every session of the app (and the directories made for them). */
    clear(): Promise<void>;
}
interface WorkspaceOptions {
    /**
     * Which directory: ids are separate trees in the app's database (give
     * each chat session its own id to isolate them); the same id (default
     * `"default"`) opens the same tree, also across tabs and reloads.
     */
    id?: string;
    /** The app the database belongs to; `openWorkspace` fills it in from the provider's `name`. */
    project?: string;
    /**
     * The app's skills zip(s): a path or URL (`/skills.zip` in the bundle,
     * a public link), `files:<path>` for a file in the user's RunApps
     * storage (fetched with the SDK's token), a Blob / File / Uint8Array,
     * or `{ name, data }`. Read in place each time the page opens them —
     * never stored; a URL is fetched once per page. They are the app's:
     * the user cannot remove them. A `LazySkill` (`{ name, description,
     * load }`) is listed at once and its zip fetched only when first used.
     * A function returning the list (sync or async) is called at open and
     * on `refreshSkills()`.
     */
    skills?: SkillSource | SkillSource[] | (() => SkillSource[] | Promise<SkillSource[]>);
    /** The generated, read-only skills folder, `<skillsDir>/<name>/SKILL.md` (default `/.agent/skills`). */
    skillsDir?: string;
    /**
     * The user's skills, shared by every directory of the app (default
     * `/skills`; `false`: none): skill zips (read in place) and skill
     * folders (`<userSkillsDir>/<name>/SKILL.md`, which the agent may
     * write). Each shows up in `skillsDir`.
     */
    userSkillsDir?: string | false;
    /**
     * Whether the user has skills of their own (default true). `false`:
     * only the app's `skills` — no `userSkillsDir`, nothing to upload,
     * remove or write, and the agent is not told it may make skills.
     */
    userSkills?: boolean;
    /**
     * The directory itself, instead of the IndexedDB tree: `directoryFS(handle)`
     * for a folder picked with `showDirectoryPicker()`, or any `AgentFS`.
     * Sessions and skills-zip bookkeeping still go to IndexedDB under `id`.
     */
    dir?: AgentFS;
    /** Inflate for runtimes without DecompressionStream (tests: zlib.inflateRawSync). */
    inflate?: Inflate;
    fetch?: typeof fetch;
    /** IndexedDB to use (an `IDBFactory`; tests pass fake-indexeddb's); in-memory when the runtime has none and no `store` is given. */
    indexedDB?: object | null;
    /** Keep the workspace somewhere other than IndexedDB — `nodeStore(dir)` from `@runappsai/agent/node` keeps it on disk. */
    store?: WorkspaceStoreFactory;
}
/** A file of the directory was written or deleted — by this page, or (`remote`) by another tab of the app. */
interface WorkspaceChange {
    path: string;
    kind: "write" | "delete";
    remote?: boolean;
}
interface WorkspaceRead {
    data: string | Uint8Array;
    contentType?: string;
    size: number;
}
declare class Workspace {
    /** The directory's id. */
    readonly id: string;
    /** The app's database (shared by every id of the app). */
    readonly dbName: string;
    /** The generated, read-only skills folder (`<skillsDir>/<name>/SKILL.md`). */
    readonly skillsDir: string;
    /** The user's skills folder, shared by the app's directories (null: none). */
    readonly userSkillsDir: string | null;
    /** The folder the directory lives in when opened with `dir` (null: IndexedDB). */
    readonly root: AgentFS | null;
    private store;
    /** The user's skills folder (one tree for the whole app). */
    private lib;
    private readonly mounts;
    /** The skills in `skillsDir`, by folder name. */
    private skillViews;
    /** The app's zips, loaded at open. */
    private builtins;
    /** The app's skills that load on first use. */
    private lazySkills;
    /** The `skills` option resolved (a function called): what loadBuiltins worked from. */
    private resolvedSources;
    private readonly changeListeners;
    private channel;
    private readonly sources;
    /** Reads `files:` skills sources (the provider's own storage). */
    private readonly provider;
    private readonly inflate?;
    private readonly fetchFn;
    /** Part of the page cache key for the app's zips: a host's own fetch is its own cache. */
    private readonly fetchKey;
    private readonly idb;
    private readonly storeFactory;
    private skillCache;
    private opened;
    /**
     * The agent sessions saved in the app's database — every directory's,
     * each summary naming its `workspace` (the directory id it was saved
     * from), so a chat that gives each session its own directory can list
     * them all from any one.
     */
    readonly sessions: SessionStore;
    constructor(provider: ModelProvider | RunAppsClientLike | null, opts?: WorkspaceOptions);
    /** Opens the database and brings the skills layer up to date. */
    static open(provider: ModelProvider | RunAppsClientLike | null, opts?: WorkspaceOptions): Promise<Workspace>;
    /** Resolves once the database is open and skills are unpacked (idempotent). */
    ready(): Promise<void>;
    /**
     * Releases the database connection and the change channel. The
     * workspace stays usable: the next call opens them again. A host that
     * makes a workspace per session closes the ones it no longer shows.
     */
    close(): void;
    /** Exposes `fs` under `prefix` (e.g. `/doc`); its paths are relative to the prefix. */
    mount(prefix: string, fs: AgentFS): void;
    unmount(prefix: string): void;
    /**
     * Called for every write and delete in this directory, from any code in
     * this page and from other tabs of the app (`remote: true`, relayed over
     * a BroadcastChannel). Returns the unsubscribe function. A files view
     * refreshes on this instead of guessing when the agent wrote something.
     */
    onChange(fn: (change: WorkspaceChange) => void): () => void;
    private openChannel;
    private emitChange;
    /** What the system prompt says about the tree. */
    describe(): string;
    /** The mount (or the root directory) that serves `path`; null means the IndexedDB tree. */
    private route;
    private inSkills;
    private putFile;
    private rmFile;
    list(prefix?: string): Promise<FileStat[]>;
    stat(path: string): Promise<FileStat | null>;
    exists(path: string): Promise<boolean>;
    read(path: string): Promise<WorkspaceRead>;
    /** Whether `path` has files under it (a folder, in a tree that stores only files). */
    isFolder(path: string): Promise<boolean>;
    private missing;
    /** The file as text; throws for binary files. */
    readText(path: string): Promise<string>;
    /**
     * A file as text for reading: text files as they are, a PDF as the text
     * of its pages (pdf.js, loaded on first use; the result is cached with
     * the directory and redone when the file changes); null for other
     * binary files.
     */
    readAsText(path: string): Promise<{
        text: string;
        kind: "text" | "pdf";
    } | null>;
    write(path: string, content: string | Uint8Array, contentType?: string): Promise<void>;
    /**
     * Replaces each `oldText` (found once, in the original) by its `newText`.
     * A mount (or `dir`) that implements `edit` gets the edits as they are;
     * otherwise the file is read, edited (`applyEdits`: exact, then tolerant
     * of quotes, dashes and trailing spaces) and written back whole.
     */
    edit(path: string, edits: TextEdit[]): Promise<void>;
    delete(path: string): Promise<void>;
    /** The mount a path falls under, or null for the directory itself. */
    mountOf(path: string): string | null;
    /** Whether writes to a path are refused (a read-only mount, or a `dir` root without write). */
    isReadOnly(path: string): boolean;
    /** Whether a path is under the skills folder or the user's skills folder. */
    isSkillPath(path: string): boolean;
    /** A value of the host's kept with this directory (checkpoints, settings); `null` deletes it. */
    getData<T>(key: string): Promise<T | undefined>;
    putData(key: string, value: unknown): Promise<void>;
    deleteData(key: string): Promise<void>;
    /** Removes every file outside the skills folder (mounts and skills stay). */
    clearWork(): Promise<void>;
    /** The skills: every `<skillsDir>/<name>/SKILL.md` (parsed once, until a skill changes). */
    skills(): Promise<Skill[]>;
    /**
     * Adds a skill (or a pack of skills) from a zip — a URL / bundle path /
     * `files:<path>` string, or the bytes (a `File` from an
     * `<input type=file>`, a Blob, a Uint8Array) — to the user's skills:
     * the zip is saved as `<userSkillsDir>/<name>.zip` (the same name
     * replaces it) and read in place; `unpack: true` writes its skill
     * folders there instead, as files that can be edited. A zip with
     * SKILL.md at its root is one skill named `name` (else after the file);
     * otherwise each folder with a SKILL.md is one. Returns what was added.
     */
    installSkill(source: string | Blob | Uint8Array, opts?: {
        name?: string;
        unpack?: boolean;
    }): Promise<Skill[]>;
    /**
     * Removes one of the user's skills: its zip in `userSkillsDir` (with
     * every skill the zip holds) or its folder there. The app's skills
     * cannot be removed. Returns false when there is no such skill.
     */
    removeSkill(name: string): Promise<boolean>;
    /** The body (instructions) of a skill, by name. */
    skillBody(name: string): Promise<{
        skill: Skill;
        body: string;
    }>;
    /** Fetches the app's skills zips again (bypassing the page's copy; lazy ones load again when next used) and regenerates the skills folder. */
    refreshSkills(): Promise<void>;
    /** The app's zips, from the `skills` option (a failed one is left out and logged); lazy ones are only noted. */
    private loadBuiltins;
    /** Regenerates `skillsDir`: the app's zips, then the user's zips and folders (a user's skill of the same name wins). */
    private rebuildSkills;
    /**
     * A lazy skill's files: its SKILL.md is listed before anything is loaded; the first read (or a
     * look at any other file) loads the zip — once per page — and from then on it is the zip's tree.
     */
    private lazyFS;
    /** The generated skills folder: read-only, one subtree per skill. */
    private skillsFS;
    /** The user's skills folder: one tree in the app's database, shared by every directory. */
    private userFS;
    /** A file of the user's skills changed here: regenerate, tell the app's other workspaces and this one's listeners. */
    private userSkillsChanged;
    /**
     * Moves skills from before the generated folder: once per app, the
     * user's uploads kept in the old library become zips in the user's
     * skills; once per directory, skill files stored in its `skillsDir`
     * (hand-written, written by the agent, unpacked uploads) move to the
     * user's skills and copies unpacked from the app's zips are dropped.
     */
    private migrateSkills;
    private fetchSource;
    /** Deletes this directory: its files, its skills bookkeeping and the sessions saved from it. Other ids of the app stay. */
    destroy(): Promise<void>;
}
/** Absolute, `/`-separated, no `.`/`..`/doubled slashes, no trailing slash. */
declare function normalizePath(path: string): string;
declare function guessType(path: string, data: string | Uint8Array): string;
/** UTF-8 text of `bytes`, or null when it is not text. */
declare function decodeText(bytes: Uint8Array): string | null;
/** A title for a session without one: its first user message, shortened. */
declare const UNTITLED = "Untitled";
/** The first thing the user wrote: what they typed for an expanded command, never a compaction summary, an agent note or an attachment list. */
declare function titleOf(d: SessionData): string;
/** An in-memory AgentFS, for tests and for documents an app builds on the fly. */
declare function memoryFS(initial?: Record<string, string | Uint8Array>, opts?: {
    description?: string;
    readonly?: boolean;
}): AgentFS & {
    files: Map<string, string | Uint8Array>;
};

/** A JSON Schema object (draft 7 / 2020-12 subset — see json-schema.ts). */
type JSONSchema = Record<string, unknown>;
/** What a tool's `execute` receives besides its arguments. */
interface ToolContext {
    /** Aborted when the user stops the run; long tools should honour it. */
    signal: AbortSignal;
    /** The agent's dialogs (confirm / select / input / notify). */
    ui: AgentUI;
    /** The agent's workspace, when it has one. */
    workspace: Workspace | null;
    agent: Agent;
    /** The model's id for this call (`tool_call_id`). */
    callId: string;
    /** Set when another tool made this call (`ctx.callTool`, `tools.x()` in run_js): the result is for code, not for the model to read, so a tool need not page it. */
    parentId?: string;
    /** Report progress; the app sees it as a `tool_update` event. */
    update(content: string): void;
    /**
     * Say whether this call brought anything new, for the guard against
     * repeated calls (by default a result counts as new unless the run has
     * already had the same one). `read_file` says false for lines already read.
     */
    progress(made: boolean): void;
    /**
     * Calls another of the agent's tools from inside this one, through the same
     * gate as the model's calls: schema, the tool's `validate`, `onToolCall`,
     * permissions and its `confirm`, the stop button. The app sees `tool_start`
     * and `tool_end` with `parentId` set to this call. The result is not cut to
     * the tool's `maxResultChars` (2 000 000 chars at most) and is not added to
     * the conversation.
     */
    callTool(name: string, args: unknown, opts?: {
        signal?: AbortSignal;
    }): Promise<ToolCallResult>;
}
/** How a call made with `ctx.callTool` ended. */
interface ToolCallResult {
    status: ToolStatus;
    /** The result, or what the model would be told about a call that did not succeed. */
    text: string;
    details?: unknown;
}
/**
 * What `execute` may return. A string goes to the model as is; content
 * parts let a tool answer with an image; any other value is serialised as
 * JSON. `{ content, details }` keeps `details` for the app (events) and
 * sends only `content` to the model.
 */
type ToolResultValue = string | ContentPart[] | {
    content: string | ContentPart[];
    details?: unknown;
} | number | boolean | object | null | undefined | void;
interface ToolDefinition<A = Record<string, unknown>> {
    /** `^[A-Za-z0-9_-]{1,64}$`, what the model calls. */
    name: string;
    /** What it does and when to use it — the model reads this. */
    description: string;
    /** JSON Schema of the arguments object. Default: no arguments. */
    parameters?: JSONSchema;
    /**
     * Extra guidance placed in the system prompt (one or more sentences
     * that name the tool), for rules too long for `description`.
     */
    guidelines?: string | string[];
    /**
     * Asked before running under permissions `"ask"`: return the question
     * to put to the user (a short sentence naming what will happen), or
     * `false` to run without asking this time. Without `confirm`, a tool
     * asks when it is `destructive`.
     */
    confirm?: (args: A) => ToolConfirm | Promise<ToolConfirm>;
    /**
     * Checks a call before the user is asked or anything runs (after the
     * arguments matched the schema): return or throw the reason to refuse it,
     * which the model gets as the call's error. Use it for what the schema
     * cannot say (the text to replace is not there, the target changed), so
     * the user is never asked to approve a call that would fail.
     */
    validate?: (args: A) => string | void | Promise<string | void>;
    /** Changes or removes something the user may not want gone. */
    destructive?: boolean;
    /**
     * How the chat UI (`renderChat`) shows a call of this tool; the model
     * never sees it. Every function is the app's own: an exception in one
     * falls back to the default display.
     */
    display?: ToolDisplay<A>;
    /**
     * What the model is told when the run is stopped while this call runs
     * (default: that it was stopped). The call's own work may go on; this is
     * where a tool says how far it got, so a later turn does not redo it.
     */
    whenStopped?: (args: A) => ToolResultValue;
    /**
     * Only looks (reads, lists, searches): running it changes nothing. A
     * successful call of a tool that is not read-only counts as progress for
     * the guard against repeated calls; a read-only one only when its result is new.
     */
    readOnly?: boolean;
    /**
     * Ends the run: when a reply has text and calls only tools like this one,
     * the agent runs them and stops instead of asking the model to go on — no
     * further call for a tool whose result the model does not need (the chat's
     * next-message suggestion). Called alongside other tools, or in a reply
     * with no text, the run goes on as usual.
     */
    endsRun?: boolean;
    /** Longest result kept in the conversation, in characters (default 120 000); a request carries at most 20 000 of it, recall_result reads the rest. */
    maxResultChars?: number;
    /** `false`: the model may call it, code in `run_js` may not (`tools.x()` says so). Default: both. */
    callableFromCode?: boolean;
    /**
     * Only useful to a model that sees pictures (a screenshot tool, say): it
     * is offered only while the model in use is known to take images
     * (`agent.accepts("image")`).
     */
    vision?: boolean;
    execute(args: A, ctx: ToolContext): Promise<ToolResultValue> | ToolResultValue;
}
/** A confirmation question: a title, or a title and a message (the details: arguments, what will happen); `false` runs without asking. */
/**
 * What `confirm` asks: the question, or `{ title, message }` with details
 * under it; `always` adds a third answer ("Always allow") that allows this
 * call and runs `onChoose` (where the tool stops asking, e.g. turns on its
 * app's auto-apply setting).
 */
type ToolConfirm = string | false | {
    title: string;
    message?: string;
    always?: {
        label: string;
        onChoose: () => void;
    };
    /** The confirm button's text ("Apply"); the UI's own word when absent. */
    ok?: string;
    /**
     * Content of the tool's own in the question (a diff the user picks
     * changes in): the chat's card shows it under the message. Whatever
     * the user sets in it, the tool reads when it runs. UIs without a
     * document (a terminal) leave it out.
     */
    body?: () => HTMLElement;
};
/** A tool as the agent holds it (`defineTool` normalises a definition). */
interface Tool<A = any> extends ToolDefinition<A> {
    parameters: JSONSchema;
}
type ToolStatus = "ok" | "error" | "declined" | "blocked" | "skipped";
/** A tool's look in the chat UI (see `ToolDefinition.display`). */
interface ToolDisplay<A = any> {
    /** No card in the conversation or its export: a call the user need not see. */
    hidden?: boolean;
    /** The call in words, e.g. "Run 3 nodes": the card's title and the folded line of a reply's calls. Default: the tool's name and its arguments. */
    label?: (args: A) => string;
    /** The card's icon (SVG markup, about 14px). */
    icon?: string;
    /** Marks the card's icon for a call the reader should notice: `warning` (it spends or acts for the user), `danger` (it deletes or publishes). */
    tone?: "warning" | "danger";
    /**
     * Content of the app's own on the card, under its title and visible while
     * it is folded (a card's arguments and raw result stay behind it): called
     * when the call starts (`status: "running"`) and again with its result.
     * `details` is what `execute` returned as details (live calls only).
     */
    render?: (call: {
        args: A;
        status: ToolStatus | "running";
        result?: string;
        details?: unknown;
    }) => HTMLElement | null | undefined;
    /** The workspace file this call is about: its card then offers to open and download it. Default: the built-in `read_file`, `write_file` and `edit_file` only, so a `path` argument of your own is not taken for a file. */
    file?: (args: A) => string | null | undefined;
    /** A short outcome beside the status mark when the call ends ("$0.12", "3 nodes"). */
    outcome?: (call: {
        args: A;
        status: ToolStatus;
        result: string;
        details?: unknown;
    }) => string | undefined;
}
interface SelectOption {
    value: string;
    label?: string;
    description?: string;
}
/**
 * The dialogs the harness and its built-in tools use. `domUI()` is the
 * default (plain `<dialog>`s); an app with its own design passes an
 * object implementing this interface.
 */
/** The agent's dialogs. A question given `signal` closes (as if dismissed) when the run is stopped. */
interface AgentUI {
    /**
     * Yes/no question; resolves false when dismissed. With `always`, a UI may
     * offer a third answer under its label ("Always allow"): it calls
     * `onChoose` and resolves true. A UI that does not just answers yes or no.
     * `permission` is set when the question is the agent asking whether a
     * tool may run (`permissions: "ask"`), not a tool's own question.
     */
    confirm(title: string, message?: string, opts?: {
        ok?: string;
        cancel?: string;
        danger?: boolean;
        signal?: AbortSignal;
        always?: {
            label: string;
            onChoose: () => void;
        };
        body?: () => HTMLElement;
        permission?: boolean;
    }): Promise<boolean>;
    /**
     * Pick one (or several with `multi`) of `options`; `allowOther` adds a
     * free-text choice. Resolves the chosen values, or null when dismissed.
     */
    select(title: string, options: SelectOption[], opts?: {
        message?: string;
        multi?: boolean;
        allowOther?: boolean; /** With `multi`: how many may be picked (default at least 1); OK waits until the count fits. */
        min?: number;
        max?: number;
        signal?: AbortSignal;
    }): Promise<string[] | null>;
    /** Free text; null when dismissed. */
    input(title: string, opts?: {
        message?: string;
        placeholder?: string;
        multiline?: boolean;
        initial?: string;
        signal?: AbortSignal;
    }): Promise<string | null>;
    /**
     * Several fields in one question; resolves the values by field name (a
     * `number` field gives a number, an empty optional field is left out), or
     * null when dismissed. Optional: a UI without it cannot be asked for a form.
     */
    form?(title: string, fields: FormField[], opts?: {
        message?: string;
        ok?: string;
        signal?: AbortSignal;
    }): Promise<FormValues | null>;
    notify(message: string, level?: "info" | "warning" | "error"): void;
}
/**
 * What `AgentUI.form` resolves: a value per answered field — a number for a `number` field, true or false
 * for a `boolean` one, `YYYY-MM-DD` for a `date`, `YYYY-MM-DDTHH:mm` for a `datetime`, the picked values
 * for a `multi` choice, text for the rest.
 */
type FormValues = Record<string, string | number | boolean | string[]>;
/**
 * One field of `AgentUI.form`. A field with `options` is a choice question
 * (answered by default; `required: false` lets it go unanswered); one without
 * is a text or number box. In the built-in chat a form with a choice in it is
 * asked one question at a time.
 */
interface FormField {
    name: string;
    label?: string;
    /**
     * The input when there are no `options`: a one-line box (`text`, the default), `number`, `textarea`
     * (several lines), `date`, `datetime` (date and time) or `boolean` (a switch, always answered).
     */
    type?: "text" | "number" | "textarea" | "date" | "datetime" | "boolean";
    required?: boolean;
    placeholder?: string;
    /** The starting value: text, a number, a date as `YYYY-MM-DD`, or true / false for a switch. */
    initial?: string | number | boolean;
    /** The choices; the answer is the picked option's `value`. */
    options?: SelectOption[];
    /** Several may be picked (a choice only): the answer is an array. */
    multi?: boolean;
    /** Adds "Other…" with a box for the user's own answer (a choice only). */
    allowOther?: boolean;
}
interface FileStat {
    /** Absolute POSIX path inside the workspace. */
    path: string;
    size: number;
    contentType?: string;
    /** Milliseconds since the epoch, when known. */
    mtime?: number;
}
/**
 * A file tree an app mounts into the agent's workspace (its document as
 * files, a cloud folder, …). Paths given to it are relative to the mount
 * point, absolute POSIX style (`/notes/today.md`). Read-only mounts leave
 * `write`/`delete` out.
 */
interface AgentFS {
    /** Every file under `prefix` (recursive). */
    list(prefix: string): Promise<FileStat[]>;
    /** Text as a string, anything else as bytes; throws when missing. */
    read(path: string): Promise<string | Uint8Array>;
    write?(path: string, content: string | Uint8Array, contentType?: string): Promise<void>;
    delete?(path: string): Promise<void>;
    stat?(path: string): Promise<FileStat | null>;
    /**
     * Applies the agent's `edit_file` replacements itself (optional): each
     * `oldText` is to be found once in the file and replaced by its `newText`
     * — all of them against the original, none overlapping. Implement it to
     * change your data in place (one node of a document, a range of a text
     * buffer) instead of receiving the whole file. Throw an Error with a
     * message for the model when an edit does not apply. Without it, the
     * workspace reads the file, applies the edits (`applyEdits`) and writes
     * the whole result back.
     */
    edit?(path: string, edits: TextEdit[]): Promise<void>;
    /** Shown to the model in the workspace description. */
    description?: string;
}
/** A skill folder found in the workspace (`<skillsDir>/<name>/SKILL.md`, default `/.agent/skills`). */
interface Skill {
    name: string;
    description: string;
    /** Path of SKILL.md in the workspace. */
    path: string;
    /** The skill's folder. */
    dir: string;
    /** Only loaded when the app or user asks for it, never picked by the model. */
    disableModelInvocation?: boolean;
    /** It comes with the app (the workspace's `skills` option): the user cannot remove it. */
    builtin?: boolean;
    /** Where the user's skill is kept: its zip (`/skills/pack.zip`) or folder (`/skills/name`) in `userSkillsDir`. */
    from?: string;
    /** Its zip is loaded the first time it is used (a LazySkill of the app's). */
    lazy?: boolean;
    license?: string;
    compatibility?: string;
    allowedTools?: string[];
    metadata?: Record<string, string>;
}
type RunEndReason = "done" | "aborted" | "max_turns" | "error";
interface AgentUsage {
    /** Sum of every model call's `total_cost` (the gateway's figure, before platform markup and creator fee), plus what the web tools charged. */
    total_cost: number;
    prompt_tokens: number;
    completion_tokens: number;
    /** Model calls made (turns), including retries that returned usage. */
    calls: number;
    /** Of prompt_tokens, those the provider read from its prompt cache (usage.prompt_tokens_details.cached_tokens), when it says. */
    cached_tokens?: number;
}
interface RunResult {
    runId: string;
    reason: RunEndReason;
    error?: Error;
    /** The last assistant text of the run. */
    text: string;
    usage: AgentUsage;
}
interface AgentEventMap {
    /** `message` is null for `continue()`, which adds no user message. */
    run_start: {
        runId: string;
        message: ChatMessage | null;
    };
    turn_start: {
        runId: string;
        turn: number;
    };
    /** Streamed assistant text: the new piece and the text so far. */
    text_delta: {
        runId: string;
        delta: string;
        text: string;
    };
    reasoning_delta: {
        runId: string;
        delta: string;
        text: string;
    };
    /** A model call is retried after it had already streamed text: discard what was shown. */
    message_reset: {
        runId: string;
        reason: string;
    };
    message_end: {
        runId: string;
        message: ChatMessage;
        truncated: boolean;
    };
    /**
     * A tool call's arguments as they stream in, before the call is complete
     * (`arguments` is the raw JSON so far; it may stop anywhere). Nothing runs
     * until the reply has ended; after a `message_reset` the calls start over.
     */
    tool_call_delta: {
        runId: string;
        index: number;
        id: string;
        name: string;
        delta: string;
        arguments: string;
    };
    /** `parentId`: the call this one was made from (`ctx.callTool`, `tools.x()` in run_js); not in the conversation. */
    tool_start: {
        runId: string;
        id: string;
        parentId?: string;
        name: string;
        args: unknown;
    };
    tool_update: {
        runId: string;
        id: string;
        parentId?: string;
        name: string;
        content: string;
    };
    tool_end: {
        runId: string;
        id: string;
        parentId?: string;
        name: string;
        status: ToolStatus;
        /** What the model was told (as text: pictures are named). */
        result: string;
        /** The result as the model got it, pictures included (when it had any). */
        content?: string | ContentPart[];
        details?: unknown;
        durationMs: number;
    };
    turn_end: {
        runId: string;
        turn: number;
        usage?: Usage;
    };
    /** The transcript was shortened: by a model-written summary (`summary: true`) or by eliding/dropping. */
    /** A summary of older turns is being written (by the loop, or `compact()`; no runId then). A `compaction` event follows when it replaced them. */
    compaction_start: {
        runId?: string;
    };
    compaction: {
        runId?: string;
        summary: boolean;
        tokensBefore: number;
        tokensAfter: number;
        droppedTurns: number;
        elidedResults: number; /** The summary's text, from an agent that does not keep it as its first message. */
        summaryText?: string;
    };
    /** The session was written to the workspace. */
    session_saved: {
        id: string;
    };
    /**
     * A model call is about to be made: the request as sent (debugging views,
     * counting calls). `purpose: "compaction"` for a call that writes a
     * summary of older turns (a long history may take several).
     */
    request: {
        runId: string;
        turn: number;
        params: ChatCompletionParams;
        purpose?: "compaction";
    };
    /** A model call came back (or failed): timing, finish reason, usage, the assembled message. */
    response: {
        runId: string;
        turn: number;
        durationMs: number;
        finishReason?: string;
        usage?: Usage;
        message?: ChatMessage;
        error?: string;
        purpose?: "compaction";
    };
    /** Queued steering entered the history (at a turn, or before a new prompt): draw these messages now. */
    steered: {
        runId: string;
        messages: ChatMessage[];
    };
    /** `rewind(index)` dropped the messages from `index` on. */
    rewind: {
        index: number;
    };
    /**
     * The messages changed from outside a run of this agent (an agent whose
     * conversation lives elsewhere: see ChatAgent): the transcript is drawn
     * again. `older`: messages were put before the first one, the view stays
     * on what it showed; `newer`: messages were added at the end, the view
     * follows them when it was at the end; `replace`: another set, shown from its end.
     */
    history: {
        reason: "older" | "newer" | "replace";
    };
    queued: {
        kind: "steer" | "followUp";
        message: ChatMessage;
    };
    run_end: RunResult;
}
type AgentEventName = keyof AgentEventMap;
type Permissions = "ask" | "auto" | ((call: {
    name: string;
    args: unknown;
    tool: Tool;
}) => boolean | Promise<boolean>);
interface ToolCallHookEvent {
    id: string;
    name: string;
    args: unknown;
    tool: Tool;
}
interface SessionData {
    v: 1 | 2;
    /** The agent's id (v2). */
    id?: string;
    /** The workspace (directory) id it was saved from; set by the store. */
    space?: string;
    /** The first user message, shortened (v2). */
    title?: string;
    model?: string;
    messages: ChatMessage[];
    usage: AgentUsage;
    droppedTurns: number;
    createdAt?: number;
    savedAt: number;
    /** How the last run ended when it did not finish (stopped, turn limit, error); gone once another run starts. */
    ended?: RunEnd;
}
/** A run that did not finish: why, and when. */
interface RunEnd {
    reason: Exclude<RunEndReason, "done">;
    error?: string; /** `"context_overflow"`: the request did not fit the model's context; `overflow` says why. */
    code?: string;
    overflow?: ContextOverflow;
    at: number;
}
/** What a workspace lists for each saved session. */
interface SessionSummary {
    id: string;
    /** The workspace (directory) id the session was saved from. */
    workspace?: string;
    title: string;
    model?: string;
    messages: number;
    createdAt: number;
    savedAt: number;
}
interface AgentOptions {
    /**
     * Model name from the catalogue. Omitted: on RunApps the app's
     * `"assistant"` model slot when its `bundle.json` declares one, else the
     * platform default. On RunApps also another slot of the app, `"@<slot>"`:
     * the platform picks the model (see docs/providers.md).
     */
    model?: string;
    /** The app's own system instructions (a function is re-read every turn). */
    instructions?: string | (() => string);
    /**
     * The app's state as it is now (what an editor holds, what is selected, ...), added to each user
     * message when it joins the conversation and kept with it. Put what changes here rather than in
     * `instructions`: a system prompt that changes from one request to the next keeps the provider's
     * prompt cache from ever hitting, while this text, once sent, stays the same in every later request.
     * State the conversation already ends on is not added again. Empty or a throw: nothing is added.
     */
    messageContext?: () => string | undefined;
    /** A short name for the app, used in the system prompt. */
    appName?: string;
    /** Private prompt reference(s) (RunApps: `{id, vars}`), forwarded on every request. */
    prompt?: unknown;
    tools?: Tool[];
    /** Adds the file tools and the skills list; `client.workspace()` makes one. */
    workspace?: Workspace | null;
    /**
     * Which of the workspace's file tools to offer (default all:
     * list_files, read_file, write_file, edit_file, delete_file,
     * move_file, copy_file, search_files). `["read_file", "list_files"]`
     * gives a read-only agent.
     */
    fileTools?: boolean | string[];
    /**
     * The file tools refuse to overwrite or edit an existing file the model
     * has not read in this conversation, or that changed since it read it
     * (the user edited it meanwhile), and ask it to read the file again —
     * so nobody's changes are overwritten from a stale copy. Default true.
     */
    readBeforeWrite?: boolean;
    /** Dialogs; `domUI()` when omitted. */
    ui?: AgentUI;
    /**
     * `"ask"` (default): destructive tools and tools with `confirm` ask the
     * user first. `"auto"`: never ask. A function decides per call.
     */
    permissions?: Permissions;
    /** Model calls per run (default 100 — a safety net; pi, opencode and Claude Code have none, the loop guard and the user's stop button are the real limits). */
    maxTurns?: number;
    /** `max_tokens` of each model call; `"auto"` (default) uses the catalogue's maximum output for the model (8192 when unknown). */
    maxTokens?: number | "auto";
    /** Context budget in tokens; `"auto"` (default) reads the catalogue. */
    /** The context budget: `"auto"` is the model's window; a number caps it (never above the window the catalogue gives). */
    maxInputTokens?: number | "auto";
    /** Run a turn's tool calls at once instead of one after another. */
    parallelTools?: boolean;
    /** Keep this many recent turns intact when the context is trimmed (default 4). */
    keepTurns?: number;
    /**
     * Whether the model sees pictures, when you know better than the
     * catalogue (default: its `input_modalities`; unknown when it has none).
     * `true` offers `vision` tools and lets read_file show pictures; `false`
     * never sends a picture — attached or returned by a tool — to the model.
     */
    vision?: boolean;
    /**
     * The memory notes file in the workspace (default `/memory/notes.md`):
     * shown to the model at the start of every conversation, and it is told
     * to append to it. `false` for none — when the workspace is the user's own
     * project, say, and you keep memory elsewhere.
     */
    memoryFile?: string | false;
    /** The project instructions file added to the system prompt (default `/AGENTS.md`); `false` for none. */
    instructionsFile?: string | false;
    /**
     * The guard against tool calls that go nowhere: after `warn` rounds in a
     * row that brought nothing new (the same results, lines already read,
     * the same errors) the model is told to use what it has; after `stop` the
     * run ends with an error. A round in which a tool that changes things
     * succeeded is progress. Default `{ warn: 3, stop: 6 }`; `false` turns it off.
     */
    loopGuard?: false | {
        warn?: number;
        stop?: number;
    };
    temperature?: number;
    top_p?: number;
    /** Any other chat parameter, sent as is (`reasoning_effort`, …). */
    extra?: Record<string, unknown>;
    /** Continue a saved session. */
    restore?: SessionData;
    /** Runs before every tool call; return `{ block: true }` to refuse it. */
    onToolCall?: (ev: ToolCallHookEvent) => void | {
        block: boolean;
        reason?: string;
    } | Promise<void | {
        block: boolean;
        reason?: string;
    }>;
    /**
     * The platform's web tools — `web_search` and `web_fetch` — offered to
     * the model beside the agent's own tools, run and billed by the platform
     * per call (needs the RunApps client, SDK 0.19+; `agent.webToolsAvailable`).
     * A function is read every turn; `agent.configure({ webTools })` switches
     * it; the chat's globe button does that for the user.
     */
    webTools?: boolean | (() => boolean);
    /**
     * @deprecated Use `webTools`. The gateway's server tools, run inside the
     * chat call, for an agent with no tools of its own.
     */
    serverTools?: Array<"web_search" | "web_fetch" | "twitter_search">;
    /**
     * The `run_js` sandbox tool (default on): the model computes and runs
     * scripts in a Worker with no DOM and no network. `false` removes it;
     * an object configures it (timeout, network, limits). The code calls the
     * agent's other tools as `tools.read_file({ path })`.
     */
    sandbox?: boolean | {
        timeoutMs?: number;
        network?: boolean;
        maxLogChars?: number;
        maxToolCalls?: number;
        maxCodeChars?: number;
    };
    /** The `ask_user` tool (default on). */
    askUser?: boolean;
    /**
     * Session id (default: a random id). With a workspace, an agent whose
     * id has a saved session continues it, and every turn is saved under
     * it (`persist: false` turns that off).
     */
    id?: string;
    /** Save the session in the workspace after every turn (default true when there is a workspace). */
    persist?: boolean;
    /**
     * When the transcript nears the model's window, older turns are
     * summarised by the model (pi-style checkpoint) and replaced by the
     * summary; the newest turns stay verbatim. `false` falls back to
     * eliding old tool results and dropping old turns; an object tunes
     * the thresholds; a function writes the summary itself.
     */
    compaction?: false | Partial<CompactionSettings> | ((plan: CutPlan, agent: Agent) => Promise<string>);
}

type PromptContent = string | ContentPart[];
type Handler<K extends AgentEventName> = (event: AgentEventMap[K]) => void;
type AnyHandler = (name: AgentEventName, event: AgentEventMap[AgentEventName]) => void;
declare class Agent {
    readonly id: string;
    /** Where the model calls go. */
    readonly provider: ModelProvider;
    readonly ui: AgentUI;
    readonly workspace: Workspace | null;
    readonly tools: Tool[];
    private readonly opts;
    /** `webTools` as configured (a function is read every turn). */
    private web;
    /** Whether the loop summarises older turns (else it only trims them): `compaction !== false`, or `configure({ compaction })`. */
    private compactSummaries;
    /** The compaction thresholds set (an unset one is the default): the `compaction` object, or `configure({ compaction })`. */
    private compactThresholds;
    /** The platform's web tools, loaded the first time they are offered. */
    private webCache;
    private history;
    private recall;
    private committed;
    private droppedTurns;
    private _usage;
    private readonly handlers;
    private readonly anyHandlers;
    private queue;
    private current;
    private chain;
    private pendingSkills;
    /** The catalogue's entry for the model in use (undefined: not listed, or no catalogue); asked once per model. */
    private catalogue;
    /** The guard against calls that go nowhere: results seen since the last change, rounds in a row without anything new. */
    private loop;
    /** The turn of the running run (0 outside one), for events of calls made outside the turn's own request. */
    private turnNow;
    private readonly loaded;
    private createdAt;
    /** The session's title, fixed once known (a later compaction must not turn it into the summary's first words). */
    private fixedTitle;
    /** The conversation's title as the session list shows it (the first thing the user wrote, unless `setTitle` fixed another); undefined before there is one. */
    get title(): string | undefined;
    /** Fixes the conversation's title (a scheduled task's name, say); saved with the session. */
    setTitle(title: string): void;
    private _ended;
    private persist;
    /** `provider`: a ModelProvider, or a RunApps SDK client (wrapped in runappsProvider). */
    constructor(provider: ModelProvider | RunAppsClientLike, opts?: AgentOptions);
    private applySession;
    /** Resolves once a saved session (if any) has been loaded. */
    ready(): Promise<void>;
    private saveSession;
    on<K extends AgentEventName>(name: K, handler: Handler<K>): Unsubscribe;
    on(name: "*", handler: AnyHandler): Unsubscribe;
    private emit;
    /** The transcript (a copy), without the system prompt. */
    get messages(): ChatMessage[];
    get usage(): AgentUsage;
    /** How the last run ended when it did not finish (stopped, turn limit, error) — kept with the session until another run starts. */
    get lastEnd(): RunEnd | null;
    get busy(): boolean;
    get model(): string | undefined;
    set model(name: string | undefined);
    private slotDefault;
    /**
     * The model a request names: the host's (or the user's), else the app's
     * "assistant" model slot when the app declares one — the platform then
     * picks the model for this place of this app — else none: the provider's
     * default.
     */
    private wireModel;
    /** The settings a user may change mid-conversation. */
    get settings(): {
        model?: string;
        maxTurns: number;
        maxTokens: number | "auto";
        permissions: "ask" | "auto" | "custom";
        reasoningEffort?: string;
        compaction: CompactionChoice;
    };
    /** Changes settings for the runs that follow (a run in progress keeps its own). `undefined` leaves a field alone; `reasoningEffort: null` takes the model's default. */
    configure(patch: {
        model?: string;
        maxTurns?: number;
        maxTokens?: number | "auto";
        permissions?: Permissions;
        reasoningEffort?: string | null;
        webTools?: boolean;
        compaction?: CompactionChoice;
    }): void;
    /**
     * Compaction as it applies to a window of `window` tokens: whether older
     * turns are summarised (else only trimmed), at how many tokens left it
     * starts (`reserveTokens`) and how much of the newest it keeps verbatim
     * (`keepRecentTokens`), each capped by the window (20 % / 40 %).
     */
    compactionFor(window: number): CompactionSettings & {
        summarize: boolean;
    };
    /** A snapshot to save (`restore` continues it). Taken at the last complete turn. */
    export(): SessionData;
    /** Forgets the conversation (the workspace stays). */
    reset(): void;
    /**
     * Loads a skill for the next prompt: its instructions are placed before
     * the user's message, as if the user had asked for that skill.
     */
    useSkill(name: string): void;
    /**
     * Sends a user message and runs until the model answers. While a run is
     * active the message is queued as a follow-up (same as `followUp`).
     */
    prompt(content: PromptContent, init?: {
        signal?: AbortSignal;
    }): Promise<RunResult>;
    /** Adds guidance that the model sees after the current tool batch; queued when idle like `prompt`. */
    steer(content: PromptContent): Promise<RunResult> | void;
    /** Runs after the current run has finished. */
    followUp(content: PromptContent): Promise<RunResult>;
    /** What waits for the current run: steering (joins the next turn) and follow-ups (run after it). */
    get queued(): Array<{
        kind: "steer" | "followUp";
        message: ChatMessage;
    }>;
    /** Drops one queued message (by the object `queued` lists); a waiting `followUp()` resolves as aborted. */
    dequeue(message: ChatMessage): boolean;
    /** Drops everything queued; a waiting `followUp()` resolves as aborted. */
    clearQueue(): void;
    /** Stops the current run (pending tool calls get a "skipped" result) and drops the queue. */
    abort(): Promise<void>;
    private enqueue;
    /**
     * A user message joining the conversation, with the host's state (`messageContext`) as it is now
     * as its last part. Done when it joins, not when it is typed: a queued message carries the state
     * it is answered in. State the conversation already ends on is not said again.
     */
    private withState;
    /**
     * The newest state still in the conversation. Read from the history itself, not remembered:
     * compaction, a rewind or a reload can take the message that carried it away.
     */
    private lastState;
    private userMessage;
    /**
     * Goes back to before message `index` (as in `messages`): later messages
     * are dropped and the session saved. The caller re-sends or edits the
     * message. Not while a run is active.
     */
    rewind(index: number): Promise<void>;
    /**
     * Deletes messages `start` to `end` (exclusive; default the end) — a
     * question and its answer, say — and saves. Delete whole turns (from a
     * user message to the next one), so every tool call keeps its result.
     * Listeners get a `rewind` event with index `start`.
     */
    remove(start: number, end?: number): Promise<void>;
    /**
     * Starts the conversation over, keeping its id: stops a run, drops the
     * queue, the messages, the title, how the last run ended and the usage,
     * and saves that. The workspace's files are not touched. Listeners get a
     * `rewind` event with index 0.
     */
    clear(): Promise<void>;
    /**
     * Picks the conversation up where it stopped — after a turn limit, an
     * error or a stop — with no new user message and a fresh turn count
     * (pi's `agent.continue()`). The model is called on the history as it
     * is. Not while a run is active; nothing to continue is an error.
     */
    continue(): Promise<RunResult>;
    private start;
    private drainFollowUps;
    private run;
    /** Moves queued steering into the history and says so (`steered`), so a UI draws each message once, when it lands. */
    private applySteering;
    /** `budget`: tokens a request should stay under (tool results are left out to get there, see results.ts); 0 for none. */
    private toWireHistory;
    /** What the model in use takes besides text (undefined: not known — then it is sent). */
    private mediaSupport;
    /** Whether the platform's web tools are offered now (`webTools`, `configure({ webTools })`). */
    get webTools(): boolean;
    /** The provider's platform has web tools (the RunApps client, SDK 0.19+). */
    get webToolsAvailable(): boolean;
    /** The tools offered this turn: `vision` tools only while the model is known to take pictures, the web tools while they are on. */
    private activeTools;
    /** The web tools, asked of the platform once (a failure is asked again next turn). */
    private loadWeb;
    /** The system prompt for the next request (what the model is told). */
    systemPrompt(): Promise<string>;
    /**
     * Summarises the older turns into a checkpoint now (the loop does this
     * by itself when the window is nearly full). Resolves true when a
     * summary replaced older turns. `focus` tells the summary what to keep
     * above all. Every turn before the latest may be summarised, even when
     * all of them would fit in `keepRecentTokens`.
     */
    compact(focus?: string): Promise<boolean>;
    /**
     * A summary of the conversation that stays out of it, to carry on in a new
     * one (`seed`): everything but `leaveOut`, usually the request to send again.
     * Null when there is nothing to summarise or the summary could not be written.
     */
    summarize(leaveOut?: ChatMessage): Promise<string | null>;
    /** Starts an empty conversation from the summary of another (`summarize`). */
    seed(summary: string): Promise<void>;
    /** Runs like a run: messages sent meanwhile queue behind it instead of being lost when the history is replaced. */
    private exclusive;
    /** Settings under which everything before the latest turn may be summarised, even when all of it would fit. */
    private squeezed;
    /**
     * The model refused the request as too large: make it smaller. Round 0
     * summarises what is older than the latest turn and trims to 70% of the
     * window (the estimate may run low); round 1 trims to 40%, big results of the
     * latest turn included. True when the request did get smaller.
     */
    private squeeze;
    /** What takes up the room in a request that cannot be made smaller. */
    private overflowCause;
    /** The summary of a cut: the host's own summariser, or the model, piece by piece. */
    private writeSummary;
    private compactWith;
    /** `/skill:name args` and `/template args` in a user message. */
    private expandSlashes;
    /** One model call with retries for transient failures. */
    private callModel;
    private runBatch;
    private skipTool;
    /** `parentId`: a call made from inside that tool call (ctx.callTool); its result goes back to the tool, not into the conversation. */
    private runTool;
    private permitted;
    /** After an abort, every open tool call gets a result so the transcript stays valid. */
    private closeOpenToolCalls;
    /**
     * After each batch: did it bring anything new? A tool that changes things
     * succeeding with arguments it had not had is progress (and what was seen
     * before may be worth seeing again); otherwise a result counts when the
     * tool says so, or when the run has not had the same one since the last change.
     */
    private checkLoop;
    private resetLoop;
    private balanceLimited;
    /**
     * Puts what the run spent on the last reply it wrote (`runUsage`): the
     * chat shows it under that reply, and it is saved with the conversation
     * (requests never carry it).
     */
    private markRunUsage;
    /** A platform tool's charge: added to the cost, not counted as a model call. */
    private addToolCost;
    private addUsage;
    /** How full the model's context is: tokens the next call would send (estimated) against the window. */
    context(): Promise<{
        used: number;
        window: number;
    }>;
    /**
     * The files whose contents are still in the conversation: read (with the
     * result not trimmed away) or written by the model in a turn that was kept.
     * The rest were summarised or dropped, so the model must read them again.
     */
    private filesInView;
    /** The system prompt and the tools' schemas, as they count against the window. */
    private fixedText;
    /**
     * The model's limits as the agent uses them: `input` is the context
     * window, `output` the `max_tokens` of each call — the catalogue's
     * figures for the model (its `max_input_tokens` / `max_tokens`). A number
     * `maxInputTokens` caps the window (a budget: never more than the model
     * takes, when the catalogue says); a number `maxTokens` replaces the output.
     */
    limits(): Promise<{
        input: number;
        output: number;
    }>;
    private contextTokens;
    private catalogueLimits;
    /**
     * The catalogue's entry for the model in use — the named model, the model
     * a slot (`"@name"`) runs on now, else the provider's default chat model —
     * or undefined when the provider has no
     * catalogue or does not list it.
     */
    modelInfo(): Promise<ModelInfo | undefined>;
    /**
     * Whether the model in use takes pictures (`"image"`), video or audio as
     * input: the `vision` option when given (for pictures), else the
     * catalogue's `input_modalities`. Undefined when nothing says.
     */
    accepts(kind: InputKind): Promise<boolean | undefined>;
    private withSkillPrefaces;
    /** Tokens of the transcript alone (estimate, no system prompt); `context()` gives the full figure and the window. */
    estimateContext(): number;
    /** The model's context window in tokens (from the catalogue); same as `(await limits()).input`. */
    contextWindow(): Promise<number>;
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
type ChatAgent = Pick<Agent, "id" | "provider" | "workspace" | "tools" | "messages" | "usage" | "lastEnd" | "busy" | "model" | "settings" | "title" | "on" | "ready" | "configure" | "prompt" | "abort" | "rewind" | "continue" | "compact" | "context" | "limits" | "modelInfo" | "accepts" | "compactionFor"> & Partial<Pick<Agent, "queued" | "steer" | "followUp" | "dequeue" | "remove" | "clear" | "summarize" | "seed" | "setTitle" | "systemPrompt">> & {
    /** There are messages older than the first of `messages` that `loadOlder` can bring in. */
    readonly hasOlder?: boolean;
    /** Puts older messages before the ones in `messages`, then emits `history` (`reason: "older"`). */
    loadOlder?(): Promise<void>;
};

/** When a task runs. Times are the user's local time. */
type Schedule = 
/** Once, at `at` (local "YYYY-MM-DDTHH:mm", or an ISO time with a zone). */
{
    type: "once";
    at: string;
}
/** Every `minutes` minutes, the first `minutes` after it is set. */
 | {
    type: "every";
    minutes: number;
}
/** Daily at `time` ("HH:mm"), only on `days` (0 = Sunday … 6 = Saturday) when given. */
 | {
    type: "daily";
    time: string;
    days?: number[];
}
/** A five-field cron expression (minute hour day-of-month month day-of-week), local time. */
 | {
    type: "cron";
    cron: string;
};
type ScheduleRunStatus = "ok" | "error" | "stopped";
interface ScheduledTask {
    id: string;
    name: string;
    /** What the agent is told each time it runs. */
    prompt: string;
    schedule: Schedule;
    enabled: boolean;
    /** Next run (ms since epoch); null when it will not run again (a past one-off, or off). */
    next: number | null;
    /** Who set it up. */
    by: "agent" | "user";
    created: number;
    updated: number;
    runs: number;
    last?: {
        at: number;
        status: ScheduleRunStatus;
        note?: string;
        cost?: number;
    };
    /** The conversation its runs go to (the chat's choice; one per task). */
    session?: string;
}
/** Where tasks are kept. `localSchedules` (the default) keeps them in localStorage. */
interface ScheduleStore {
    list(): Promise<ScheduledTask[]>;
    get(id: string): Promise<ScheduledTask | undefined>;
    put(task: ScheduledTask): Promise<void>;
    delete(id: string): Promise<void>;
    /** Called when another tab changed the tasks. */
    subscribe?(fn: () => void): () => void;
}
/** Tasks in localStorage under `key` (one JSON list); other tabs' changes arrive through the `storage` event. */
declare function localSchedules(key: string): ScheduleStore;
/** Tasks in memory (tests, or an app that keeps them itself). */
declare function memorySchedules(initial?: ScheduledTask[]): ScheduleStore;
/** A local "YYYY-MM-DD HH:mm" / "YYYY-MM-DDTHH:mm[:ss]" (or an ISO time with a zone) → ms; NaN when it is not one. */
declare function parseLocalTime(s: string): number;
/** "2026-11-28 09:00" in local time. */
declare function formatLocalTime(ms: number): string;
interface Cron {
    min: Set<number>;
    hour: Set<number>;
    dom: Set<number>;
    mon: Set<number>;
    dow: Set<number>;
    domAny: boolean;
    dowAny: boolean;
}
/** Parses a five-field cron expression; throws a readable error. */
declare function parseCron(expr: string): Cron;
/** Checks a schedule; returns a readable problem, or undefined when it is fine. `minMinutes` is the shortest repeat allowed. */
declare function checkSchedule(s: Schedule, minMinutes?: number): string | undefined;
/** The first run of `s` after `after` (ms); null when there is none (a one-off already past). `from` is when an "every" schedule last ran or was set. */
declare function nextRun(s: Schedule, after: number, from?: number): number | null;
/** The schedule in words: "Every 30 min", "Daily 09:00", "Mon–Fri 09:00", "Once 2026-11-28 09:00", "cron 0 9 * * 1". */
declare function describeSchedule(s: Schedule, locale?: "en" | "zh"): string;
interface ScheduleLimits {
    /** Shortest repeat, in minutes (default 5): a task that runs every minute would spend the user's money fast. */
    minMinutes?: number;
    /** Most tasks at once (default 20). */
    maxTasks?: number;
}
/** Builds a task from a schedule and fields, checking them; throws a readable error. */
declare function makeTask(fields: {
    name: string;
    prompt: string;
    schedule: Schedule;
    enabled?: boolean;
    by: "agent" | "user";
}, limits?: ScheduleLimits, now?: number): ScheduledTask;
/** Applies a change to a task, checking it; throws a readable error. */
declare function changeTask(task: ScheduledTask, patch: {
    name?: string;
    prompt?: string;
    schedule?: Schedule;
    enabled?: boolean;
}, limits?: ScheduleLimits, now?: number): ScheduledTask;
/**
 * The agent's tools over the tasks: `schedule_list`, `schedule_add`,
 * `schedule_update`, `schedule_remove`. None asks first — the user set the
 * agent free to manage them, and sees them in the Scheduled panel.
 * `onChange` runs after each change (the chat redraws its panel).
 */
declare function scheduleTools(store: ScheduleStore, opts?: ScheduleLimits & {
    onChange?: () => void;
    now?: () => number;
}): Tool[];
interface SchedulerOptions {
    store: ScheduleStore;
    /** Runs one task; resolves how it went. The scheduler runs one task at a time. */
    run: (task: ScheduledTask) => Promise<{
        status: ScheduleRunStatus;
        note?: string;
        cost?: number;
    }>;
    /** Whether a task may start now (the chat: nothing running, no question open). */
    idle: () => boolean;
    /** Names the per-task locks, so tabs of the same app agree (e.g. the app's project). */
    lockPrefix: string;
    /** How often to look, ms (default 20 s; also on focus and when told). */
    interval?: number;
    now?: () => number;
    /** After a task changed (ran, or was claimed). */
    onChange?: () => void;
}
/** Fires due tasks while `idle()`: one at a time, each in one tab only. */
declare class Scheduler {
    private readonly opts;
    private timer;
    private busy;
    private unsub;
    /** Ids of tasks this tab is running now. */
    readonly running: Set<string>;
    constructor(opts: SchedulerOptions);
    start(): void;
    stop(): void;
    private poke;
    /** Looks for a due task and runs it when idle. Resolves once that run is over. */
    tick(): Promise<void>;
    /** Runs a task now (the user's "Run now"), whatever its time; false when it is already running somewhere. */
    runNow(id: string): Promise<boolean>;
    private fire;
}

export { type RunResult as $, type AgentUI as A, type FormValues as B, type ContentPart as C, DEFAULT_COMPACTION as D, type InputKind as E, type FileRecord as F, type ModelInfo as G, type ModelPrice as H, type Inflate as I, type JSONSchema as J, type ModelSlotInfo as K, type LazySkill as L, type ModelProvider as M, type OverflowCause as N, type OpenAIProviderOptions as O, type PlatformTools as P, type Permissions as Q, type RunAppsClientLike as R, type Skill as S, type Tool as T, type Usage as U, type PromptContent as V, Workspace as W, ProviderError as X, type RunEnd as Y, type ZipEntry as Z, type RunEndReason as _, type ToolDefinition as a, type Schedule as a0, type ScheduleLimits as a1, type ScheduleRunStatus as a2, type ScheduleStore as a3, type ScheduledTask as a4, Scheduler as a5, type SchedulerOptions as a6, type SelectOption as a7, type SessionData as a8, type SessionStore as a9, localSchedules as aA, makeTask as aB, memoryFS as aC, memorySchedules as aD, modelAccepts as aE, nextRun as aF, normalizeForFuzzyMatch as aG, normalizePath as aH, openAIProvider as aI, parseCron as aJ, parseLocalTime as aK, planCut as aL, readZipEntry as aM, runappsProvider as aN, scheduleTools as aO, serializeConversation as aP, slotsOf as aQ, splitForSummary as aR, sseData as aS, summaryMessage as aT, summaryOf as aU, titleOf as aV, toProvider as aW, type FileDialog as aX, type SessionSummary as aa, type SkillSource as ab, type TextEdit as ac, type ToolCallHookEvent as ad, type ToolConfirm as ae, type ToolContext as af, type ToolDisplay as ag, type ToolStatus as ah, UNTITLED as ai, type WorkspaceChange as aj, type WorkspaceRead as ak, type WorkspaceStore as al, type WorkspaceStoreFactory as am, applyEdits as an, buildZip as ao, catalogueEntry as ap, changeTask as aq, checkSchedule as ar, decodeText as as, defaultSlotOf as at, describeSchedule as au, formatLocalTime as av, guessType as aw, isContextOverflow as ax, isSlot as ay, listZip as az, type ToolResultValue as b, type ChatMessage as c, type ChatToolCall as d, type ChatCompletionParams as e, type ChatCompletionChunk as f, type AgentFS as g, type AgentOptions as h, Agent as i, type WorkspaceOptions as j, type AgentEventMap as k, type AgentEventName as l, type AgentUsage as m, type ChatAgent as n, type ChatCompletion as o, type ChatTool as p, type CompactionChoice as q, type CompactionSettings as r, type ContextOverflow as s, ContextOverflowError as t, type CutPlan as u, DEFAULT_SKILLS_DIR as v, DEFAULT_SLOT as w, DEFAULT_USER_SKILLS_DIR as x, type FileStat as y, type FormField as z };
