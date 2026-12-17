import { n as ChatAgent, A as AgentUI, $ as RunResult, h as AgentOptions, M as ModelProvider, R as RunAppsClientLike, W as Workspace, a1 as ScheduleLimits, a3 as ScheduleStore, g as AgentFS } from './schedule-B6kuTWpc.js';
export { z as FormField, B as FormValues } from './schedule-B6kuTWpc.js';

/**
 * A file dialog the chat uses instead of the browser's own chooser and
 * downloads: on RunApps, the platform's dialog (the user's files or this
 * device). Set by `renderChat({ fileDialog })`; otherwise the page's
 * `puter.ui.openFiles` / `saveFile` when the RunApps shim is loaded.
 */
interface FileDialog {
    /** Files to open; [] when cancelled. */
    openFiles(opts: {
        accept?: string;
        multiple?: boolean;
    }): Promise<File[]>;
    /** Save a file (the dialog may download it); resolves null when cancelled. */
    saveFile(blob: Blob, name: string): Promise<unknown>;
}

interface SelectOption {
    value: string;
    label: string;
    /** Dimmer text at the right of the option (limits, a hint). */
    note?: string;
}
interface SelectBox {
    readonly el: HTMLElement;
    value: string;
    disabled: boolean;
    setOptions(options: SelectOption[]): void;
    readonly options: readonly SelectOption[];
    /** Closes the list if it is open (and lets go of the document listener it holds while open). */
    close(): void;
}
/**
 * `host` is the element the list is positioned in (the chat's root: the
 * list may leave the menu the box sits in, never the chat). It needs a
 * position (relative is fine) and the chat's tokens: the chat's root, or
 * any element with the class `ra-ui`.
 */
declare function selectBox(host: HTMLElement, opts?: {
    options?: SelectOption[];
    value?: string;
    filterAt?: number;
    placeholder?: string;
    filterLabel?: string;
}): SelectBox;

/** The colour tokens, as `--ra-<name>` custom properties on `.ra-chat`. */
declare const CHAT_COLOR_TOKENS: readonly ["bg", "panel", "subtle", "muted", "fg", "fg-muted", "border", "accent", "accent-fg", "accent-subtle", "accent-muted", "user-bg", "link", "ok", "red", "red-subtle", "warn-fg", "warn-bg", "warn-border", "shadow", "shadow-md"];
/** Tokens that are the same in light and dark: fonts. */
declare const CHAT_SHARED_TOKENS: readonly ["font", "mono"];
type ChatColorToken = (typeof CHAT_COLOR_TOKENS)[number];
type ChatToken = ChatColorToken | (typeof CHAT_SHARED_TOKENS)[number];
/** Token values by name (`accent`) or full property (`--ra-accent`). */
type ChatVars = Partial<Record<ChatToken | `--ra-${ChatToken}`, string>>;
/** A palette: its light and dark values (tokens it leaves out keep the default palette's). */
interface ChatPalette {
    light: Partial<Record<ChatColorToken, string>>;
    dark: Partial<Record<ChatColorToken, string>>;
}
/** The built-in palettes; `claude` is the default and defines every token. */
declare const CHAT_PALETTES: Record<"claude" | "violet" | "slate" | "forest", ChatPalette>;

interface ChatOptions extends Omit<AgentOptions, "workspace"> {
    /**
     * Where the model calls go (required unless `agent` is given): a
     * ModelProvider — `openAIProvider({ baseURL, apiKey })`, `runappsProvider(client)`
     * or one of your own.
     */
    provider?: ModelProvider | RunAppsClientLike;
    /** A RunApps SDK client: the same as `provider: runappsProvider(client)`. */
    client?: RunAppsClientLike;
    /**
     * One workspace shared by every session, or a function making one per
     * session from the session's id — `(id) => openWorkspace(client, { id, skills })`
     * gives each conversation its own directory (files, skills, memory).
     */
    workspace?: Workspace | null | ((sessionId: string) => Workspace | Promise<Workspace>);
    /** An agent the host made itself; its own `ui` answers questions, and the session menu is off. */
    agent?: ChatAgent;
    /**
     * Which session to open: `true` (default) continues the one this app
     * last had open in this browser (a new chat when there is none), a
     * string names one, `false` always starts a new one. An `id` in the
     * agent options wins over all of these.
     */
    resume?: boolean | string;
    /** Header title (default `appName`, else "Assistant"); `false` hides the header. */
    title?: string | false;
    placeholder?: string;
    /** Shown while the transcript is empty: text, HTML element, or nothing. */
    /**
     * What an empty conversation shows: a line of text, your own element
     * (any HTML), `{ icon, title, text, align }` for an icon (SVG markup or
     * an element), a heading and a line under it, or `null` for nothing.
     */
    emptyState?: string | HTMLElement | null | {
        icon?: string | HTMLElement;
        title?: string;
        text?: string;
        align?: "center" | "start";
    };
    /** Starter prompts offered in the empty state; a click puts one in the composer (an object: its `label` on the button, its `prompt` in the composer). */
    suggestions?: Array<string | {
        label: string;
        prompt: string;
    }>;
    /**
     * The conversation list and *New chat* (default: on when the chat makes
     * its agents and has a workspace). Off — or with your own `agent` — the
     * chat keeps one conversation and the header has a *Clear* button that
     * starts it over instead (`chat.clear()`).
     */
    sessions?: boolean;
    /** The Skills button in the header: the skills, uploading a zip, removing one (default: on when the agent has a workspace). */
    skillsMenu?: boolean;
    /**
     * The settings gear in the header (default: on when the chat owns its
     * agent): model, max turns, max output, tool permissions. What the user
     * picks is kept per app in localStorage and applied to every session
     * over the host's options.
     */
    settings?: boolean;
    /** Dialog language (default: the document's). */
    locale?: "zh" | "en";
    /** `"auto"` (default) follows the system; `"light"` / `"dark"` force one. */
    theme?: "auto" | "light" | "dark";
    /**
     * Colours: a built-in palette by name — `"claude"` (default: ivory and
     * warm charcoal, coral accent), `"violet"`, `"slate"` (neutral, blue
     * accent), `"forest"` — or a palette of your own (`{ light, dark }`
     * token values; tokens left out keep the default's).
     */
    palette?: keyof typeof CHAT_PALETTES | ChatPalette;
    /**
     * Token overrides on top of the palette, by name (`accent`, `font`) or
     * property (`--ra-accent`); `{ light, dark }` sets them per scheme.
     * A host stylesheet can do the same: `.ra-chat { --ra-accent: … }`.
     */
    vars?: ChatVars | {
        light?: ChatVars;
        dark?: ChatVars;
    };
    /** Extra class names on the chat's root, for host CSS. */
    className?: string;
    /**
     * Debug mode: a Debug button in the header opens what the agent did —
     * the call chain (runs, turns, tool calls with arguments and results),
     * the requests sent to the model with their responses, the event log,
     * the context (system prompt, messages, limits) and the tools. Off by
     * default; `setDebug()` switches it while mounted.
     */
    debug?: boolean;
    /** Show the context ring in the header; a click opens the context use and the spending (default on). */
    showUsage?: boolean;
    /**
     * Files attached to a message (paperclip, drag and drop, paste; default
     * on): each is saved in the session's directory under `uploadsDir` and
     * named in the message, so the agent reads it with `read_file`; an
     * image is also sent to the model as a picture. Without a workspace,
     * text files go inline. `false` turns the feature off.
     */
    attachments?: boolean;
    /**
     * The dialog for picking files (attach, upload, skill zips) and saving
     * them (downloads from the Files panel, the transcript). Default: the
     * RunApps platform's dialog when the page has it (`puter.ui.openFiles` /
     * `saveFile`, from the shim), which offers the user's files and this
     * device; else the browser's own chooser and downloads. An app that
     * loads the shim on first use passes its own; `false` keeps the
     * browser's.
     */
    fileDialog?: FileDialog | false;
    /** Where attached files are saved in the directory (default `/uploads`). */
    uploadsDir?: string;
    /**
     * The globe in the composer's toolbar that turns the platform's web
     * tools on and off (`webTools`; the user's choice is kept per app).
     * Shown by default when the provider has them (the RunApps client,
     * SDK 0.19+) and the host did not pass `webTools` as a function of its
     * own; `false` hides it, `true` shows it anyway.
     */
    webSearch?: boolean;
    /**
     * Scheduled tasks (default off): a *Scheduled* button in the header lists
     * them (add, edit, pause, run now, delete, open a task's conversation),
     * and the agent gets tools to list, add, change and remove them. A task
     * is a prompt run at set times — once, every N minutes, daily at a time
     * (on chosen weekdays), or by cron — in a conversation of its own. They
     * run only while the app is open, each when it is due and the chat is
     * idle (nothing running, no question open, the user not typing); one
     * missed while the page was closed runs once on the next visit. Kept per
     * app in localStorage unless `store` is given. `minMinutes` (default 5)
     * is the shortest repeat, `maxTasks` (default 20) the most tasks;
     * `tools: false` leaves the agent without the tools (the user manages
     * them alone).
     */
    schedule?: boolean | (ScheduleLimits & {
        store?: ScheduleStore;
        tools?: boolean;
    });
    /**
     * Called when a link in the conversation (a reply, its thinking, a tool
     * card) is clicked, before the chat's own handling: return `true` when you
     * handled it (open your own viewer for your app's links), anything else to
     * let the chat open it.
     */
    onLink?: (href: string, text: string) => boolean | void;
    /** A tool card's file path becomes a link that calls this. */
    onOpenFile?: (path: string) => void;
    /**
     * The user's say over tool permissions (default on): an "Always allow
     * (this app)" answer on each permission question, which lets every tool
     * run without asking from then on, and the "Tool permissions" choice in
     * the settings panel, where it is turned off again. The choice is kept per app; the app's `permissions`
     * ("ask" by default, "auto" to start in auto) is what a user who never
     * chose gets. `false` for an app that decides when to ask itself (its own
     * settings, its tools' `confirm`); hidden as well when `permissions` is a
     * function or the chat was given its own `agent`.
     */
    permissionsSetting?: boolean;
    /**
     * Your app's own state to put back on a rewind (an editor's text, a form):
     * `take()` runs as each message is sent and its value is kept with the
     * conversation (it must survive structured cloning, and needs a
     * workspace); rewinding to a message offers `label` as a checkbox and
     * calls `restore(value)` with what `take()` returned then.
     */
    rewindState?: {
        label: string;
        take(): unknown | Promise<unknown>;
        restore(value: unknown): void | Promise<void>;
    };
    /** The Files button and panel (default: on with a workspace). `false` for a host with its own file view (file links then go to `onOpenFile`). */
    files?: boolean;
    /**
     * Suggest the user's next message: a built-in tool the model calls with
     * its final reply when an obvious next request follows (it ends the run,
     * so it costs no further call); the suggestion shows greyed in the empty
     * input and Tab takes it. Off by default.
     */
    nextPrompt?: boolean;
    /** Opens your own tool settings: offered when the connected tools alone leave no room for a request. */
    toolSettings?: () => void;
    /** Buttons of your own for the header, placed before the settings gear. */
    headerActions?: HTMLElement[];
    /**
     * Tabs of your own in the gear's panel, after the chat's own ("Model"):
     * each holds toggles or choices the chat draws (applied with the panel's
     * Apply, put back by its Reset when they have a `default`) or elements of
     * yours placed as they are. The chat only shows them; you keep and use
     * their values.
     */
    settingsTabs?: SettingsTab[];
    /** Buttons of your own at the header's far end, after the settings gear (a close or collapse button). */
    headerEnd?: HTMLElement[];
    /** A panel of your own right above the composer (a plan, a status); you show, hide and update it. */
    composerTop?: HTMLElement;
    /**
     * Buttons of your own in the composer's toolbar, after the attach button
     * ("Analyse the backtest", "Explain the selection"). An element is placed as
     * it is and keeps your styles; a `ComposerAction` is drawn like the chat's
     * own buttons and changed later with `updateComposerAction(id, …)`.
     */
    composerActions?: Array<HTMLElement | ComposerAction>;
    /** Called with each session's agent as the chat opens it (the first one, a new chat, a resumed one). */
    onSession?: (agent: ChatAgent) => void;
    /**
     * Steering and queueing while a run is going (default on). `false`: the
     * composer offers only Stop then, Enter sends nothing and what is typed
     * stays in the box — for an agent that takes one message at a time.
     */
    queue?: boolean;
    /**
     * The actions under a message, each on unless `false`: `rewind` (a user
     * message: back to it, its text in the composer), `retry` ("Answer again"
     * under a reply) and `delete` (remove the turn, which needs the agent's `remove`).
     */
    replyActions?: {
        rewind?: boolean;
        retry?: boolean;
        delete?: boolean;
    };
    /** Elements of your own at the start of the header, before the title (a button that opens the host's list of conversations). */
    headerStart?: HTMLElement[];
    /** The header's Clear button of a one-chat chat (default on); `false` when the host clears or deletes conversations itself. */
    clearButton?: boolean;
    /** The built-in slash commands to keep, by name ("help", "compact", "model", "context", "export", …). Default: all that apply. */
    commands?: string[];
    /**
     * Uploads an attached image and returns its address: the message then
     * carries that address instead of the image's bytes as a data URL (small
     * messages; the host's server reads the image from where it was put).
     * A rejection drops the image and tells the user why.
     */
    uploadImage?: (file: File) => Promise<string>;
}
/** A setting of the host's in the gear's panel. */
type SettingsField = {
    id: string;
    label: string;
    /** A line under the label. */
    hint?: string;
} & ({
    type: "toggle";
    value: () => boolean;
    onChange: (v: boolean) => void;
    default?: boolean;
} | {
    type: "select";
    options: Array<{
        value: string;
        label: string;
        note?: string;
    }>;
    value: () => string;
    onChange: (v: string) => void;
    default?: string;
});
/** A tab of the host's in the gear's panel. */
interface SettingsTab {
    label: string;
    fields: Array<SettingsField | HTMLElement>;
}
/** A button of the host's in the composer's toolbar. */
interface ComposerAction {
    /** Names it for `updateComposerAction`. */
    id?: string;
    label: string;
    /** An SVG (or any HTML) drawn before the label. */
    icon?: string;
    /** The tooltip (default: the label). */
    title?: string;
    /** Only the icon, the label as tooltip (needs an icon). */
    iconOnly?: boolean;
    hidden?: boolean;
    disabled?: boolean;
    onClick: () => void;
}
interface ChatHandle {
    /** The current session's agent (set once `ready` resolves when the workspace is made per session). */
    readonly agent: ChatAgent;
    /** Resolves once the first session is open and drawn. */
    readonly ready: Promise<void>;
    readonly element: HTMLElement;
    /** The inline dialogs; a host tool may use them too. */
    readonly ui: AgentUI;
    /** Sends a message as if typed (queued when the agent is busy). */
    prompt(text: string): Promise<RunResult>;
    setInput(text: string): void;
    /** Puts `text` into the composer at the cursor (spaced from what is around it), keeping what was typed. */
    insertText(text: string): void;
    /** Starts a fresh conversation (a new agent with the same options). */
    newSession(): Promise<ChatAgent>;
    /** Continues a saved session of the workspace. */
    resume(id: string): Promise<ChatAgent>;
    /** Deletes a saved session (and the directory made for it); the current one is replaced by a new chat. */
    deleteSession(id: string): Promise<void>;
    /**
     * Puts something of your app into the next message, shown as a chip in
     * the composer like an attached file: what the user picked on your page,
     * the selected text of a document, a record. `label` is what the chip and
     * the sent message show; `text` is what the model reads with the message.
     * An item with the same `id` replaces the one before. Returns a function
     * that takes it out again (it also goes when the message is sent, or by
     * its ×).
     */
    addContext(item: {
        id?: string;
        label: string;
        text: string;
        title?: string;
        icon?: string;
    }): () => void;
    /** Starts the open conversation over (same id): stops it and drops its messages, queue and usage. Files stay. */
    clear(): Promise<void>;
    /** Re-reads the workspace's skills and templates for `/` completion (after installing a skill). */
    refresh(): Promise<void>;
    /** Shows or hides the Debug button and panel. */
    setDebug(on: boolean): void;
    /** Changes a `composerActions` button by its id: label, icon, title, hidden, disabled, onClick. */
    updateComposerAction(id: string, patch: Partial<Omit<ComposerAction, "id">>): void;
    /** Changes the header's title while mounted (a conversation the host names once it knows what it is about). */
    setTitle(title: string): void;
    /** Changes the look while mounted: light/dark, palette, token overrides (each left out stays). */
    setAppearance(opts: {
        theme?: "auto" | "light" | "dark";
        palette?: keyof typeof CHAT_PALETTES | ChatPalette;
        vars?: ChatVars | {
            light?: ChatVars;
            dark?: ChatVars;
        };
    }): void;
    /** Removes the chat; an agent the chat made is stopped (a host's `agent` is left running). */
    unmount(): void;
}
/**
 * Gives a page's own `<select>` the chat's dropdown: the select stays (hidden) and in step — its
 * `value` and `change` work as before — and a selectBox shows in its place. `host` positions the
 * list (a positioned element with the class `ra-ui`, or the chat's root).
 */
declare function enhanceSelect(select: HTMLSelectElement, host: HTMLElement, opts?: {
    filterAt?: number;
    filterLabel?: string;
}): SelectBox & {
    destroy(): void;
};
declare function renderChat(target: HTMLElement, opts: ChatOptions): ChatHandle;

interface VRow {
    /** Builds the row's element once; later calls return the same one. */
    render(): HTMLElement;
    /** Set by the list: the element once built. */
    el?: HTMLElement | null;
    /** Measured (or estimated) height, kept across detach. */
    height?: number;
}
interface VListOptions {
    /** Height assumed for a row not yet measured. */
    estimate?: number;
    /** Pixels rendered beyond the viewport on each side. */
    overscan?: number;
    /** Class of the wrapper around each row. */
    rowClass?: string;
    /** Within this distance of the bottom (after the user scrolls) the list follows new output again. Default 2. */
    followWithin?: number;
    /** Called when the list starts or stops following the bottom (a "jump to the end" button shows while it does not). */
    onFollow?: (following: boolean) => void;
}
declare class VirtualList {
    readonly scroller: HTMLElement;
    readonly inner: HTMLElement;
    readonly rows: VRow[];
    private _follow;
    private readonly onFollow?;
    /** Whether the list sticks to the bottom as rows grow (true until the user scrolls up). */
    get follow(): boolean;
    set follow(v: boolean);
    private readonly top;
    private readonly win;
    private readonly bottom;
    private readonly wrappers;
    private readonly ro;
    private readonly estimate;
    private readonly overscan;
    private readonly rowClass;
    private readonly followWithin;
    private offsets;
    private first;
    private last;
    private frame;
    private disposed;
    /** scrollTop the list itself last set; a scroll event landing there is not the user's. */
    private expectedTop;
    /** An element the user just clicked (a summary being opened): kept where it is on screen while rows resize. */
    private pinned;
    private lastTop;
    constructor(scroller: HTMLElement, inner: HTMLElement, opts?: VListOptions);
    private onScroll;
    private onWheel;
    private touchY;
    private onTouch;
    private setTop;
    get length(): number;
    push(row: VRow): void;
    /** Removes a row (its element is dropped from the DOM if shown). */
    remove(row: VRow): void;
    clear(): void;
    /**
     * Puts row `i` at the top of the view and stops following the bottom. The
     * rows above it are measured as they come into the window; the row stays
     * where it is while they are (the layout anchors on the row at the top).
     */
    scrollToIndex(i: number): void;
    /** Jumps to the end and follows new output. */
    scrollToBottom(): void;
    /**
     * Keeps `el` at its current place on screen while the rows around it
     * change size for a moment (a details element being opened): the list
     * stops following the bottom, so what opens grows downward instead of
     * the view snapping to the end. A scroll by the user ends the pin.
     */
    pin(el: Element, ms?: number): void;
    private applyPin;
    /** Something changed size or was added: lay out on the next frame. */
    schedule(): void;
    dispose(): void;
    private detach;
    private wrapper;
    private computeOffsets;
    /** First index whose bottom edge is past `y`. */
    private indexAt;
    layout(): void;
    private layoutRows;
}

declare function escapeHTML(s: string): string;
/** Inline markup within one block (text already raw; escapes here). */
declare function renderInline(text: string): string;
declare function renderMarkdown(src: string): string;

declare function directoryFS(handle: FileSystemDirectoryHandle, opts?: {
    description?: string;
    readonly?: boolean;
}): AgentFS;

export { CHAT_COLOR_TOKENS, CHAT_PALETTES, CHAT_SHARED_TOKENS, ChatAgent, type ChatColorToken, type ChatHandle, type ChatOptions, type ChatPalette, type ChatToken, type ChatVars, type ComposerAction, type FileDialog, type SelectBox, type SelectOption as SelectBoxOption, type SettingsField, type SettingsTab, type VListOptions, type VRow, VirtualList, directoryFS, enhanceSelect, escapeHTML, renderChat, renderInline, renderMarkdown, selectBox };
