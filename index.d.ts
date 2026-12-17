import { P as PlatformTools, T as Tool, W as Workspace, a as ToolDefinition, b as ToolResultValue, C as ContentPart, A as AgentUI, J as JSONSchema, S as Skill, c as ChatMessage, d as ChatToolCall, U as Usage, e as ChatCompletionParams, f as ChatCompletionChunk, Z as ZipEntry, I as Inflate, g as AgentFS, M as ModelProvider, R as RunAppsClientLike, h as AgentOptions, i as Agent, j as WorkspaceOptions } from './schedule-B6kuTWpc.js';
export { k as AgentEventMap, l as AgentEventName, m as AgentUsage, n as ChatAgent, o as ChatCompletion, p as ChatTool, q as CompactionChoice, r as CompactionSettings, s as ContextOverflow, t as ContextOverflowError, u as CutPlan, D as DEFAULT_COMPACTION, v as DEFAULT_SKILLS_DIR, w as DEFAULT_SLOT, x as DEFAULT_USER_SKILLS_DIR, F as FileRecord, y as FileStat, z as FormField, B as FormValues, E as InputKind, L as LazySkill, G as ModelInfo, H as ModelPrice, K as ModelSlotInfo, O as OpenAIProviderOptions, N as OverflowCause, Q as Permissions, V as PromptContent, X as ProviderError, Y as RunEnd, _ as RunEndReason, $ as RunResult, a0 as Schedule, a1 as ScheduleLimits, a2 as ScheduleRunStatus, a3 as ScheduleStore, a4 as ScheduledTask, a5 as Scheduler, a6 as SchedulerOptions, a7 as SelectOption, a8 as SessionData, a9 as SessionStore, aa as SessionSummary, ab as SkillSource, ac as TextEdit, ad as ToolCallHookEvent, ae as ToolConfirm, af as ToolContext, ag as ToolDisplay, ah as ToolStatus, ai as UNTITLED, aj as WorkspaceChange, ak as WorkspaceRead, al as WorkspaceStore, am as WorkspaceStoreFactory, an as applyEdits, ao as buildZip, ap as catalogueEntry, aq as changeTask, ar as checkSchedule, as as decodeText, at as defaultSlotOf, au as describeSchedule, av as formatLocalTime, aw as guessType, ax as isContextOverflow, ay as isSlot, az as listZip, aA as localSchedules, aB as makeTask, aC as memoryFS, aD as memorySchedules, aE as modelAccepts, aF as nextRun, aG as normalizeForFuzzyMatch, aH as normalizePath, aI as openAIProvider, aJ as parseCron, aK as parseLocalTime, aL as planCut, aM as readZipEntry, aN as runappsProvider, aO as scheduleTools, aP as serializeConversation, aQ as slotsOf, aR as splitForSummary, aS as sseData, aT as summaryMessage, aU as summaryOf, aV as titleOf, aW as toProvider } from './schedule-B6kuTWpc.js';

/** The platform tools `webTools` offers. */
declare const WEB_TOOL_NAMES: readonly ["web_search", "web_fetch"];
/**
 * The tools as the agent holds them. `onCost` gets what each call charged
 * (USD, the creator's fee included); a call that fails throws, and costs
 * nothing.
 */
declare function webTools(platform: PlatformTools, opts?: {
    signal?: AbortSignal;
    onCost?: (usd: number) => void;
}): Promise<Tool[]>;

interface PromptTemplate {
    name: string;
    description: string;
    argumentHint?: string;
    path: string;
}
/** Bash-style argument splitting: quotes group words, "" is an empty argument. */
declare function parseCommandArgs(argsString: string): string[];
/**
 * `$1`…`$N`, `$@` / `$ARGUMENTS` (all), `${N:-default}`, `${@:-default}`,
 * `${@:N}` and `${@:N:L}` (slices). Values are not substituted again.
 */
declare function substituteArgs(content: string, args: string[]): string;
/** The templates under /prompts (name = file name without .md). */
declare function listTemplates(ws: Workspace): Promise<PromptTemplate[]>;
/**
 * Expands a prompt that starts with `/`: `/skill:name args` → the skill's
 * instructions (as pi words them) plus the arguments; `/name args` → the
 * template's body with its placeholders filled. Anything else is
 * returned unchanged.
 */
declare function expandSlash(ws: Workspace | null, text: string): Promise<string>;

/**
 * Declares a tool. Checks the name and fills in an empty-object schema
 * when the tool takes no arguments. The JSON Schema in `parameters`
 * should close objects with `additionalProperties: false` and list
 * `required` fields: the model's arguments are checked against it before
 * `execute` runs, and a mismatch is reported back to the model.
 */
declare function defineTool<A = Record<string, unknown>>(def: ToolDefinition<A>): Tool<A>;
interface NormalizedResult {
    /** What the model gets as the tool message content. */
    content: string | ContentPart[];
    /** The text form (for events and the loop guard). */
    text: string;
    details?: unknown;
    truncated: boolean;
}
/** Turns whatever `execute` returned into the tool message. */
declare function normalizeResult(value: ToolResultValue, maxChars?: number): NormalizedResult;

/** `AgentUI` on plain `<dialog>` elements; outside a document it refuses everything. */
declare function domUI(): AgentUI;
/** An `AgentUI` with no user: every question is declined. */
declare function nullUI(): AgentUI;
/** The `ask_user` tool: up to four questions, each with options or free text, asked together in one form when the UI has forms. */
declare function askUserTool(): Tool;

/** The parts of pdf.js used here. */
interface PdfLib {
    getDocument(src: {
        data: Uint8Array;
        isEvalSupported?: boolean;
    }): {
        promise: Promise<PdfDocument>;
        destroy?(): Promise<void> | void;
    };
    GlobalWorkerOptions: {
        workerSrc?: string;
        workerPort?: unknown;
    };
}
interface PdfDocument {
    numPages: number;
    getPage(n: number): Promise<{
        getTextContent(): Promise<{
            items: Array<{
                str?: string;
                hasEOL?: boolean;
            }>;
        }>;
        cleanup?(): void;
    }>;
    destroy?(): Promise<void> | void;
}
/**
 * Where pdf.js comes from: `url` / `workerUrl` (an app that hosts its own
 * copy, or pins another version), or `load` returning the library itself
 * (a bundler import, or a stub in tests).
 */
declare function configurePdf(c: {
    url?: string;
    workerUrl?: string;
    load?: () => Promise<PdfLib>;
}): void;
/** Whether a file is a PDF: by name, type, or its `%PDF` signature. */
declare function isPdf(path: string, contentType?: string, data?: string | Uint8Array): boolean;
/** The text of each page (up to `maxPages`, default 500). */
declare function extractPdfText(bytes: Uint8Array, opts?: {
    maxPages?: number;
}): Promise<{
    pages: string[];
    numPages: number;
}>;
/** The pages as one text, each under a `--- page N ---` line; a PDF with no text layer says so. */
declare function formatPdfText(path: string, r: {
    pages: string[];
    numPages: number;
}): string;

/** An overwrite refused because the model read only lines 1..coveredTo of the file (write_file shows it the rest). */
declare class PartialReadError extends Error {
    readonly path: string;
    readonly coveredTo: number;
    constructor(message: string, path: string, coveredTo: number);
}
interface FileGuard {
    /** Whether it checks anything (`readBeforeWrite`). */
    readonly enabled: boolean;
    /**
     * The model read `path`: lines `start`..`end` of `total` (all of it when
     * left out). `text`, when it is the file's content as read, saves reading
     * it again to fingerprint it. Resolves whether any of those lines had
     * not been read before at this version (undefined when the guard is off).
     */
    saw(path: string, opts?: {
        start?: number;
        end?: number;
        total?: number;
        text?: string;
    }): Promise<boolean | undefined>;
    /** The model wrote the whole file itself: it knows all of it. */
    wrote(path: string): Promise<void>;
    /** `to` is now a copy of `from` (copied or moved): what was read of `from` counts as read of `to`. */
    copied(from: string, to: string): Promise<void>;
    /** The model changed part of the file (an edit): what it had read stays read, at the new version. */
    edited(path: string): Promise<void>;
    /**
     * Throws, with a message for the model, when `verb` must not happen:
     * overwrite/edit of a file it has not read (or, for overwrite, read only
     * in part), or any of them on a file changed since it read it. A file
     * that does not exist passes; so does deleting one it never read.
     */
    check(path: string, verb: "overwrite" | "edit" | "delete"): Promise<void>;
    /** How much of the file as it is now the model has read: all of it, part of it, or none (never, or before it changed). */
    known(path: string): Promise<"all" | "part" | "none">;
    forget(path: string): void;
    /** Forget every file but these (after compaction or a rewind: the ones whose contents the model still has). */
    retain(paths: Iterable<string>): void;
    /** Forget everything. */
    clear(): void;
}
declare function fileGuard(ws: Workspace, opts?: {
    enabled?: boolean;
}): FileGuard;

interface FileToolsOptions {
    /**
     * Refuse to overwrite or edit an existing file the model has not read in
     * this conversation (or, to overwrite it, read only in part), or that
     * changed since it last read it — by the user, the host or another
     * process — and tell it to read the file again (default true). A new
     * file can always be written.
     */
    readBeforeWrite?: boolean;
    /** The agent's guard (made here when not given). */
    guard?: FileGuard;
}
declare function fileTools(ws: Workspace, opts?: FileToolsOptions): Tool[];

interface MCPOptions {
    /** Sent as `Authorization: Bearer <token>`. */
    token?: string;
    /** More request headers. */
    headers?: Record<string, string>;
    /**
     * Prefix of the tool names the model sees (`<prefix>__<tool>`). Default:
     * the server's name. Names are cut to the 64 characters a tool name may have.
     */
    prefix?: string;
    /**
     * When the user is asked before a call (under permissions "ask"):
     * `"always"` (the default), `"unless-read-only"` (tools the server marks
     * `readOnlyHint` run without asking) or `"never"`.
     */
    confirm?: "always" | "unless-read-only" | "never";
    /** What the server is called in tool descriptions and confirmations (default: the name it gives itself). */
    name?: string;
    /** Pass pictures a tool returns on to the model (default false: they are named, not sent). */
    images?: boolean;
    /** Longest a request may take, in ms (default 60 000). */
    timeoutMs?: number;
    /** Most tools taken from the server (default 64). */
    maxTools?: number;
    /** Longest tool result kept in the conversation, in characters (default 120 000). */
    maxResultChars?: number;
    /** Your own fetch (a proxy, tests). */
    fetch?: typeof fetch;
    /** The client name the server is told (default "runapps-agent"). */
    clientName?: string;
    signal?: AbortSignal;
}
/** One tool as the server described it. */
interface MCPToolInfo {
    name: string;
    title?: string;
    description?: string;
    inputSchema: JSONSchema;
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}
interface MCPConnection {
    /** The server's tools, ready for `createAgent({ tools })`. */
    readonly tools: Tool[];
    /** What the server said about each tool. */
    readonly serverTools: readonly MCPToolInfo[];
    /** The server's name and version, as it gave them. */
    readonly server: {
        name: string;
        version?: string;
        title?: string;
    };
    /** Instructions the server gave for using it, if any (worth adding to the agent's instructions). */
    readonly instructions?: string;
    /** Read the tool list again (after the server says it changed). */
    refresh(signal?: AbortSignal): Promise<Tool[]>;
    /** Ends the session on the server; the tools stop working. */
    close(): Promise<void>;
}
/** An MCP server's error, or a failed request to it. Never carries the token or the response's headers. */
declare class MCPError extends Error {
    readonly status?: number | undefined;
    readonly code?: number | undefined;
    constructor(message: string, status?: number | undefined, code?: number | undefined);
}
/**
 * Connects to an MCP server (Streamable HTTP) and returns its tools.
 *
 * ```js
 * const github = await connectMCP("https://mcp.example.com/mcp", { token });
 * const agent = createAgent(provider, { tools: github.tools });
 * // later
 * await github.close();
 * ```
 */
declare function connectMCP(url: string | URL, opts?: MCPOptions): Promise<MCPConnection>;

/**
 * Isolation is best effort: the code runs in a Worker of the page's origin with network and storage
 * globals removed. Code that can be trusted with nothing should run in a sandboxed iframe of its own.
 */
interface SandboxOptions {
    /** Kill the run after this long (default 10 s, max 60 s). */
    timeoutMs?: number;
    /** Leave fetch/WebSocket available inside the sandbox (default false). */
    network?: boolean;
    /** Longest console output kept (default 20 000 chars). */
    maxLogChars?: number;
    /** Most tool calls one run may make (default 50). */
    maxToolCalls?: number;
    /** Longest code accepted (default 20 000 chars). */
    maxCodeChars?: number;
}
/** What `runInSandbox` needs to give the code its `tools`. */
interface SandboxToolBridge {
    names: string[];
    /** Resolves with the tool's text; rejects with what the model would be told when it did not succeed. */
    call(name: string, args: unknown, signal: AbortSignal): Promise<string>;
    max?: number;
}
interface SandboxResult {
    ok: boolean;
    /** The value the code returned, JSON-serialised. */
    result?: string;
    logs: string;
    error?: string;
    durationMs: number;
}
/** Runs `code` once in a fresh sandbox; `bridge` gives it its `tools`. */
declare function runInSandbox(code: string, input: unknown, opts?: SandboxOptions & {
    signal?: AbortSignal;
    bridge?: SandboxToolBridge;
}): Promise<SandboxResult>;
/** The `run_js` tool. */
declare function sandboxTool(opts?: SandboxOptions): Tool;

interface ParsedSkill {
    skill: Skill;
    /** The instructions after the frontmatter. */
    body: string;
    warnings: string[];
}
/**
 * Parses a SKILL.md. `path` is where it sits in the workspace; the folder
 * name is the fallback for a missing `name`. Returns null when the file
 * has no usable description (such a skill is not loaded).
 */
declare function parseSkill(text: string, path: string): ParsedSkill | null;
/**
 * The YAML subset frontmatter uses: `key: value` lines, quoted or plain
 * scalars, one level of nesting under `metadata:` (flattened to
 * `metadata.key`), `>`/`|` block scalars for long descriptions.
 */
declare function parseFrontmatter(text: string): Record<string, string>;

interface CollectedCompletion {
    message: ChatMessage & {
        role: "assistant";
        tool_calls?: ChatToolCall[];
    };
    finishReason: string;
    usage?: Usage;
    reasoning: string;
}
interface CollectOptions {
    signal?: AbortSignal;
    onText?: (delta: string, text: string) => void;
    onReasoning?: (delta: string, text: string) => void;
    /** A tool call's arguments as they stream in (`index` orders the calls of the reply). */
    onToolCall?: (call: {
        index: number;
        id: string;
        name: string;
        arguments: string;
    }, delta: string) => void;
    /** Hard cap on streamed characters (default 800 000). */
    maxChars?: number;
}
type StreamFn = (params: ChatCompletionParams, init?: {
    signal?: AbortSignal;
}) => AsyncIterable<ChatCompletionChunk>;
declare function collectCompletion(stream: StreamFn, params: ChatCompletionParams, opts?: CollectOptions): Promise<CollectedCompletion>;

interface SystemPromptInput {
    appName?: string;
    instructions?: string;
    tools: Tool[];
    workspaceDescription?: string;
    skills: Skill[];
    hasSandbox: boolean;
    hasAskUser: boolean;
    /** The workspace has write_file/edit_file (memory notes can be kept). */
    canWrite: boolean;
    /** The project instructions file (`/AGENTS.md`), when present. */
    agentsMd?: string;
    agentsPath?: string;
    /** The memory notes (`/memory/notes.md`), when present. */
    memory?: string;
    /** Where memory notes are kept; none: the model is not told to keep any. */
    memoryPath?: string;
    droppedTurns: number;
    now?: Date;
}
declare function buildSystemPrompt(input: SystemPromptInput): string;
/**
 * Starts the part `messageContext` adds to a user message (the host's state when it was sent).
 * The model reads it; the chat does not show it, and it is never a session title.
 */
declare const STATE_MARK = "[state] ";
/** The gateway's own estimate: a token per 3 bytes, 1600 per image. */
declare function estimateTokens(messages: ChatMessage[], system?: string): number;
interface FitResult {
    messages: ChatMessage[];
    droppedTurns: number;
    elidedResults: number;
}
/**
 * Groups the transcript into turns (each starting at a user message) and
 * trims it to `budget` tokens: first the tool results of turns older than
 * the last `keepTurns` are elided, then the oldest turns are dropped
 * whole. The last turn is never dropped.
 */
declare function fitBudget(messages: ChatMessage[], opts: {
    budget: number;
    keepTurns: number;
    system?: string;
    elideAbove?: number;
    keepResults?: number;
}): FitResult;
/** Splits at each user message that is not a tool result. */
declare function groupTurns(messages: ChatMessage[]): ChatMessage[][];

/** Problems found, as `path: message` lines; empty when the value fits. */
declare function validateSchema(schema: JSONSchema | undefined, value: unknown): string[];

interface Parsed {
    /** Every file, by path inside the zip. */
    entries: Map<string, ZipEntry>;
    /** Skill folders: name → prefix inside the zip ("" for a zip with SKILL.md at its root). */
    folders: Map<string, string>;
    bytes: Uint8Array;
    /** Decoded entries, by path inside the zip. */
    cache: Map<string, string | Uint8Array>;
}
/**
 * Where the skills are in a zip: SKILL.md at the root is one skill named
 * `base`; otherwise every folder with a SKILL.md (a leading `skills/` is
 * looked through) is a skill of that folder's name.
 */
declare function skillFoldersOf(paths: Iterable<string>, base: string): Map<string, string>;
/** One skill folder of a zip as a read-only file tree (paths relative to the folder). */
declare function skillZipFS(parsed: Parsed, prefix: string, mtime: number, inflate?: Inflate): AgentFS;
/** The part of `fs` under `base`, as its own read-only tree. */
declare function subFS(fs: AgentFS, base: string): AgentFS;

/**
 * An agent on a model provider: `createAgent(openAIProvider({ baseURL, apiKey }), { tools, workspace, … })`,
 * or on a RunApps SDK client directly (`createAgent(client, …)`).
 */
declare function createAgent(provider: ModelProvider | RunAppsClientLike, opts?: AgentOptions): Agent;
/**
 * A workspace for agents, in the app's own IndexedDB database
 * (`opts.project`, else the provider's `name`, e.g. the RunApps client's
 * project); resolves once its skills are ready. The provider is only
 * needed for `files:` skills sources; `null` is fine.
 */
declare function openWorkspace(provider: ModelProvider | RunAppsClientLike | null, opts?: WorkspaceOptions): Promise<Workspace>;

export { Agent, AgentFS, AgentOptions, AgentUI, ChatCompletionChunk, ChatCompletionParams, ChatMessage, ChatToolCall, type CollectedCompletion, ContentPart, type FileGuard, type FileToolsOptions, Inflate, JSONSchema, type MCPConnection, MCPError, type MCPOptions, type MCPToolInfo, ModelProvider, PartialReadError, type PdfLib, PlatformTools, type PromptTemplate, RunAppsClientLike, STATE_MARK, type SandboxOptions, type SandboxResult, type SandboxToolBridge, Skill, Tool, ToolDefinition, ToolResultValue, Usage, WEB_TOOL_NAMES, Workspace, WorkspaceOptions, ZipEntry, askUserTool, buildSystemPrompt, collectCompletion, configurePdf, connectMCP, createAgent, defineTool, domUI, estimateTokens, expandSlash, extractPdfText, fileGuard, fileTools, fitBudget, formatPdfText, groupTurns, isPdf, listTemplates, normalizeResult, nullUI, openWorkspace, parseCommandArgs, parseFrontmatter, parseSkill, runInSandbox, sandboxTool, skillFoldersOf, skillZipFS, subFS, substituteArgs, validateSchema, webTools };
