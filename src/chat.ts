// `renderChat(target, opts)`: the element becomes a chat with an agent —
// transcript (Markdown replies, thinking, tool cards, compaction notes),
// composer (Enter sends, steer / follow-up while running, slash
// commands for skills and templates), questions the agent asks rendered
// inline, a session menu when there is a workspace. Plain DOM, no
// framework, styles injected once; the host gives the element a height.
//
// Look and behaviour follow the harness app's chat (React/Chakra, purple
// palette): a right-aligned user bubble, replies full width with their work folded,
// collapsible tool cards with an icon, duration and status, a fixed-
// height composer that never resizes while typing, and a virtual
// transcript (`VirtualList`) that keeps only the rows near the viewport
// in the DOM, so a long history costs nothing to open.

import type { ContextOverflow, OverflowCause } from "./provider.js";
import { STATE_MARK } from "./context.js";
import { escapeHTML } from "./markdown.js";
import { VirtualList, type VRow } from "./vlist.js";
import { chooseFiles, downloadBlob, h, I, modal, modalConfirm, renderMD, setFileDialog, type FileDialog } from "./dom.js";
import { selectBox, SELECT_CSS, type SelectBox } from "./select.js";
import { Scheduler, scheduleTools, localSchedules, makeTask, changeTask, describeSchedule, formatLocalTime, nextRun, checkSchedule, parseLocalTime, type Schedule, type ScheduledTask, type ScheduleStore, type ScheduleLimits } from "./schedule.js";
import { DEFAULT_COMPACTION, resolveSettings } from "./compaction.js";
import { filesPanel, freePath } from "./files-panel.js";
import { debugPanel } from "./debug-panel.js";
import { CHAT_PALETTES, tokenCSS, tokenProp, type ChatPalette, type ChatVars } from "./chat-theme.js";
// The core comes in through its entry, so a CommonJS build of the UI requires the core package instead of bundling a copy.
import { Agent, toProvider, titleOf, UNTITLED, summaryOf, listTemplates, extractPdfText, formatPdfText, isPdf, modelAccepts, isSlot, catalogueEntry, slotsOf, defaultSlotOf, type ModelSlotInfo } from "./index.js";
import type { AgentUsage, ChatAgent, FormField, FormValues, ModelProvider, ModelInfo, RunAppsClientLike, ChatMessage, ContentPart, Workspace, AgentOptions, AgentUI, RunEnd, RunResult, SelectOption, SessionSummary, Skill, Tool, ToolStatus, ToolDisplay } from "./index.js";

export interface ChatOptions extends Omit<AgentOptions, "workspace"> {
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
  emptyState?: string | HTMLElement | null | { icon?: string | HTMLElement; title?: string; text?: string; align?: "center" | "start" };
  /** Starter prompts offered in the empty state; a click puts one in the composer (an object: its `label` on the button, its `prompt` in the composer). */
  suggestions?: Array<string | { label: string; prompt: string }>;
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
  vars?: ChatVars | { light?: ChatVars; dark?: ChatVars };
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
  schedule?: boolean | (ScheduleLimits & { store?: ScheduleStore; tools?: boolean });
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
  rewindState?: { label: string; take(): unknown | Promise<unknown>; restore(value: unknown): void | Promise<void> };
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
  replyActions?: { rewind?: boolean; retry?: boolean; delete?: boolean };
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
export type SettingsField = {
  id: string;
  label: string;
  /** A line under the label. */
  hint?: string;
} & (
  | { type: "toggle"; value: () => boolean; onChange: (v: boolean) => void; default?: boolean }
  | { type: "select"; options: Array<{ value: string; label: string; note?: string }>; value: () => string; onChange: (v: string) => void; default?: string }
);

/** A tab of the host's in the gear's panel. */
export interface SettingsTab {
  label: string;
  fields: Array<SettingsField | HTMLElement>;
}

/** A button of the host's in the composer's toolbar. */
export interface ComposerAction {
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

export interface ChatHandle {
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
  addContext(item: { id?: string; label: string; text: string; title?: string; icon?: string }): () => void;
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
  setAppearance(opts: { theme?: "auto" | "light" | "dark"; palette?: keyof typeof CHAT_PALETTES | ChatPalette; vars?: ChatVars | { light?: ChatVars; dark?: ChatVars } }): void;
  /** Removes the chat; an agent the chat made is stopped (a host's `agent` is left running). */
  unmount(): void;
}

/* ------------------------------------------------------------------ */
/* Text                                                                */
/* ------------------------------------------------------------------ */

const STRINGS = {
  en: {
    assistant: "Assistant", placeholder: "Ask the agent to do something…  type / for commands", placeholderBusy: "↵ to steer the current task, {mod}↵ to queue for later",
    send: "Send", stop: "Stop", steer: "Steer", followUp: "Follow-up", steerTip: "Insert into the current task", followUpTip: "Queue after the current task",
    usageLine: "{cost} · {tokens} tokens · {calls} calls", uCost: "Cost", uIn: "Input", uOut: "Output", uCalls: "Calls", uOf: "{used} of {window} tokens", compactNow: "Compact now", emptyResult: "(empty)",
    queued: "Queued messages", queuedN: "{n} message queued", queuedNs: "{n} messages queued", queueNext: "Next:", sendNow: "Send now (insert into the current task)", editQueued: "Edit", expand: "Show all", collapse: "Collapse", clear: "Clear queue", thinking: "Thinking…", thought: "Thought process",
    enter: "to send", newline: "new line", hintIdle: "↵ {enter} · ⇧↵ {newline}", hintNext: "Tab to use the suggestion · ↵ {enter}", hintBusy: "↵ steer · {mod}↵ follow-up · ⇧↵ {newline}", empty: "Start a conversation", history: "Chats", newChat: "New chat", clearChat: "Clear", confirmClear: "Clear this conversation? Its messages are removed; the files stay.", noSessions: "No other conversations yet", notSaved: "not saved yet",
    compacted: "Context compacted", trimmed: "Earlier conversation trimmed to fit the context", allow: "Allow", decline: "Decline", cancel: "Cancel", submit: "Submit", ok: "OK",
    other: "Other…", typeAnswer: "Type your answer", prev: "Back", next: "Next", skip: "Skip", swOn: "Yes", swOff: "No", args: "Arguments", result: "Result", error: "Error", declined: "declined", blocked: "blocked", skipped: "skipped",
    open: "Open in editor", stopped: "Stopped.", maxTurns: "Paused at the turn limit ({n})", retry: "Retry", messages: "messages",
    ovAttachments: "The attachments on this message are too large for the model.", ovMessage: "This message is too long for the model.", ovHistory: "This conversation has grown too long for the model.", ovTools: "The connected tools take up too much of the model's context.", ovModel: "This request does not fit the current model.",
    ovDropFiles: "Resend without attachments", ovEdit: "Edit the message", ovCompact: "Compact and continue", ovNew: "Continue in a new chat", ovToolSettings: "Tool settings", ovUseModel: "Retry with {name}", ovNoText: "The message had only attachments: type what you want to ask.", ovNoSummary: "Could not summarise the conversation; the new chat starts without it.", skill: "Skill", template: "Template",
    delete: "Delete", deleteAll: "Delete all", confirmDelete: "Delete this conversation and its files?", confirmDeleteAll: "Delete every conversation, this one included, and their files?", untitled: "New conversation",
    attach: "Attach files", drop: "Drop files to attach", tooLarge: "is too large (max 20 MB)", remove: "Remove",
    toolsRunning: "Running", toolsDone: "Ran {n} tool calls", toolsDone1: "Ran 1 tool call", toolsFailed: "{n} failed",
    actRead: "read {n} file(s)", actList: "listed {n} folder(s)", actSearch: "searched {n} time(s)", actWrite: "wrote {n} file(s)", actEdit: "edited {n} file(s)", actDelete: "deleted {n} file(s)", actRun: "ran {n} snippet(s)", actAsk: "asked you {n} time(s)", actOther: "used {name}", actWeb: "searched the web {n} time(s)", actBrowse: "read {n} web page(s)", ingWeb: "Searching the web", ingBrowse: "Reading",
    web: "Web", webOn: "Web search: on", webOff: "Web search: off", webHint: "When on, the AI can search the web and read pages for facts and recent news; each search and each page read is billed", permAlways: "Always allow (this app)", sched: "Scheduled", schedNew: "New task", schedNone: "No scheduled tasks yet. Ask the AI (\"every weekday at 9, summarise the news\") or add one.", schedHint: "Tasks run only while this app is open, and wait until the chat is idle. A run missed while it was closed happens once when you next open it.", schedName: "Name", schedPrompt: "What to do", schedWhen: "When", schedOnce: "Once", schedEvery: "Every", schedDaily: "Daily / weekly", schedCron: "Cron", schedMin: "minutes", schedHour: "hours", schedDay: "days", schedCronHint: "minute hour day month weekday, e.g. 0 9 * * 1-5", schedNext: "Next {time}", schedNoNext: "Will not run again", schedPaused: "Paused", schedRunning: "Running", schedLast: "Last {time} · {status}", schedOk: "done", schedErr: "failed", schedStopped: "stopped", schedRunNow: "Run now", schedPause: "Pause", schedResume: "Resume", schedEdit: "Edit", schedOpen: "Open its conversation", schedDel: "Delete task", schedDelMsg: "Delete \"{name}\"? Its conversation stays.", schedSave: "Save", schedBusy: "Another scheduled task is running; try again when it ends.", schedByAI: "by AI", schedRunHead: "⏰ Scheduled task \"{name}\" · {time}\n(Running unattended: the user may not be watching.)", schedStarted: "Scheduled task \"{name}\" started", schedFailed: "Scheduled task \"{name}\" failed: {error}", schedNamePh: "e.g. Morning news digest", schedPromptPh: "What the AI should do each time. Write it to stand alone: the run does not see this conversation.", schedDayNames: "Sun,Mon,Tue,Wed,Thu,Fri,Sat", tSchedList: "Scheduled tasks", tSchedAdd: "Schedule \"{name}\"", tSchedUpdate: "Change scheduled task", tSchedRemove: "Remove scheduled task", permAutoNote: "Auto-run is on: the AI will no longer ask before deleting, overwriting or publishing. Turn it off in Settings → Tool permissions.",
    runCode: "Run code", ingRead: "Reading", ingList: "Listing", ingSearch: "Searching", ingWrite: "Writing", ingEdit: "Editing", ingDelete: "Deleting", ingRun: "Running code", ingAsk: "Asking you", ingOther: "Running", current: "Current", jumpEnd: "Jump to the latest",
    sTabModel: "Model", sTabContext: "Context", sCompact: "When the context is nearly full", sCompactSummary: "Summarise older turns (one extra model call)", sCompactTrim: "Only trim: drop old tool results, then the oldest turns", sCompactAt: "Start when fewer tokens than this are left", sKeepRecent: "Keep this many of the newest tokens word for word", sDefaultN: "Default ({n})", sCompactNote: "{model}: starts with {at} tokens left and keeps about {keep} word for word (capped at 20% / 40% of its {window} window)", sCompactNoteTrim: "{model}: trims with fewer than {at} tokens left (capped at 20% of its {window} window)", autoTrim: "Auto-trim", debug: "Debug", dCalls: "Calls", dRequests: "Requests", dEvents: "Events", dContext: "Context", dTools: "Tools", dClear: "Clear the record", dFilter: "Filter by type",
    dNoCalls: "No tool calls yet.", dNoRequests: "No model requests yet. Each call to the model is listed here with what was sent and what came back.", dNoEvents: "No events yet.",
    dSystem: "System prompt", dMessages: "Messages sent to the model", dPayload: "Request", dResponse: "Response", dRun: "Run", dTurn: "Turn {n}", sent: "sent", justNow: "Just now", minutesAgo: "{n} min ago", hoursAgo: "{n} h ago", context: "context", copy: "Copy", copied: "Copied", rewind: "Rewind to here", rewindTitle: "Rewind to this message", regen: "Answer again", regenTitle: "Answer this question again", regenMsg: "This answer and what follows are dropped and the question is sent again.", delTurn: "Delete", delTurnTitle: "Delete this question and its answer?", delTurnMsg: "They are removed from the conversation; files stay as they are.", replyCost: "Cost: {cost}", replyUsage: "{in} in · {out} out · {calls} calls", replyCache: "cache hit {p}%", replyCached: " ({n} from cache)",
    older: "Load earlier messages", olderBusy: "Wait for the reply to finish, then load earlier messages.",
    rewindMsg: "The conversation after it is dropped and the message goes back into the composer.", rewindFiles: "Also restore the directory's files to that moment", rewindGone: "This message is no longer in the conversation.", rewindSnapshot: "{n} files ({size}) as they were at {time}", rewindPartial: "Files over 2 MB were not in the snapshot and stay as they are.", rewindGoneFile: "{path} is no longer in the directory.",
    running: "running", waitingAnswer: "waiting for your answer", finished: "finished", bgLimit: "{n} conversations are already running in the background; stop one before switching away from this one.",
    settings: "Settings", sVision: "sees pictures", sVisionYes: "sees pictures", sVisionNo: "text only", noVision: "{model} cannot see pictures: they are saved as files, but the model will not see what is in them.", sEffort: "Thinking", sEffortDefault: "Model default", sEffortNone: "this model does not expose a thinking level", sModel: "Model", sDefault: "Platform default", sMaxTurns: "Max turns per run", sMaxTokens: "Max output per reply", sPrice: "Price", sPriceLine: "input {in} · output {out} per M tokens", sPerCall: "{amount} per call", sAuto: "Model's maximum", sCustomN: "Set a number", filter: "Filter…", sPerms: "Tool permissions", sAsk: "Ask before destructive tools", sAutoPerm: "Allow everything", sCustom: "Decided by the app",
    apply: "Apply", reset: "Reset to the app's defaults", applied: "Settings applied", continueRun: "Continue", maxTurnsHint: "Raise the limit in Settings, or continue from here.",
    files: "Files", downloadZip: "Download as zip", zipping: "Zipping", wrap: "Word wrap", preview: "Preview Markdown", edit: "Edit", tooBig: "Too large to edit here; download it.", conflict: "The file changed since you opened it. Overwrite it?", readOnly: "Read-only", autoSaved: "Unsaved edits saved", upload: "Upload", newFile: "New file", refresh: "Refresh", close: "Close", save: "Save", download: "Download", confirmDeleteFile: "Delete {path}?", newFilePath: "Path of the new file",
    noPreview: "No preview for this file; download it.", changedByAgent: "changed by the agent", noFiles: "The directory is empty.", discard: "Discard unsaved changes?", saved: "Saved",
    skills: "Skills", uploadZip: "Upload zip", noSkills: "No skills yet. Upload a zip: SKILL.md at its root, or one folder per skill.", useSkill: "Use it: puts /skill:name in the composer", skillFolder: "folder", manualOnly: "manual only",
    skillsInstalled: "Installed: {names}", skillRemoved: "Removed {name}", notZip: "not a zip file",
    confirmDeleteZip: "Delete {zip}? All of its skills go: {names}. No conversation will have them any more.", confirmDeleteSkill: "Delete the skill {name} ({path})? No conversation will have it any more.",
    skillsHint: "Built-in skills come with the app and cannot be removed. Your skills — zips you upload and skills the agent writes — are kept in {user} and shared by every conversation. {dir} is generated from both when the agent loads, read-only. Drop a zip here to install it.",
    skillsHintNoUser: "These skills come with the app. {dir} is generated from them when the agent loads, read-only.",
    waiting: "Thinking", compactingNow: "Compacting the context", builtinSkill: "built-in",
    today: "Today", yesterday: "Yesterday",
    worked: "Worked for {t}", workedNoTime: "Work", sec: "{s}s", minSec: "{m}m {s}s", hourMin: "{h}h {m}m",
    command: "Command", user: "User", compacting: "Compacting the context…", nothingToCompact: "Nothing to compact yet", busyCmd: "Wait for the current task to finish, or stop it, first", nothingToExport: "Nothing to export yet", nothingToContinue: "Nothing to continue",
    unknownModel: "No model named \"{name}\"", modelSet: "Model: {name}", effortSet: "Thinking: {name}", effortLevels: "Thinking levels of {model}: {levels}", unknownEffort: "\"{name}\" is not a thinking level of {model} ({levels})", debugOff: "Debug mode is off",
    cmdsTitle: "Commands", cmdsMore: "Templates (/name) and skills (/skill:name) are listed as you type.", autoCompact: "Auto-compaction", autoCompactAt: "when less than {n} tokens are left", autoCompactFull: "when the context is full", directory: "Directory", messagesLabel: "Messages",
    cmdArgs: { compact: "[focus]", model: "[name]", effort: "[level]" },
    cmd: { help: "Show these commands", new: "Start a new conversation", resume: "Open a saved conversation", compact: "Summarise older turns now; add what the summary must keep", continue: "Continue the last run", model: "Switch model; no name opens the settings", effort: "Set the thinking level", context: "Context use, model and spending", export: "Download the conversation as Markdown", files: "Open the file manager", settings: "Open the settings", debug: "Show or hide the debug panel" },
  },
  zh: {
    assistant: "助手", placeholder: "让 agent 做点什么…  输入 / 查看命令", placeholderBusy: "↵ 插入当前任务，{mod}↵ 排队到之后",
    send: "发送", stop: "停止", steer: "插入", followUp: "排队", steerTip: "插入到当前任务，下一步就会看到", followUpTip: "排到当前任务结束之后",
    usageLine: "{cost} · {tokens} tokens · {calls} 次调用", uCost: "花费", uIn: "输入", uOut: "输出", uCalls: "调用", uOf: "{used} / {window} tokens", compactNow: "立即压缩", emptyResult: "（空）",
    queued: "排队中的消息", queuedN: "{n} 条消息排队中", queuedNs: "{n} 条消息排队中", queueNext: "下一条：", sendNow: "立即发送（插入当前任务）", editQueued: "编辑", expand: "展开", collapse: "收起", clear: "清空队列", thinking: "思考中…", thought: "思考过程",
    enter: "发送", newline: "换行", hintIdle: "↵ {enter} · ⇧↵ {newline}", hintNext: "Tab 使用建议 · ↵ {enter}", hintBusy: "↵ 插入 · {mod}↵ 排队 · ⇧↵ {newline}", empty: "开始对话", history: "会话", newChat: "新对话", clearChat: "清除", confirmClear: "清除这次对话？消息会被删除，文件保留。", noSessions: "还没有其它对话", notSaved: "尚未保存",
    compacted: "上下文已压缩", trimmed: "较早的对话已裁剪以适应上下文", allow: "允许", decline: "拒绝", cancel: "取消", submit: "提交", ok: "确定",
    other: "其他…", typeAnswer: "请输入", prev: "上一题", next: "下一题", skip: "跳过", swOn: "是", swOff: "否", args: "参数", result: "结果", error: "错误", declined: "已拒绝", blocked: "已拦截", skipped: "已跳过",
    open: "在编辑器中打开", stopped: "已停止。", maxTurns: "已达最大轮数 {n}，暂停", retry: "重试", messages: "条消息",
    ovAttachments: "这条消息的附件太大，超出了模型能处理的长度。", ovMessage: "这条消息太长，超出了模型能处理的长度。", ovHistory: "这段对话太长，模型放不下了。", ovTools: "已连接的工具太多，占满了模型的上下文。", ovModel: "当前模型放不下这次请求。",
    ovDropFiles: "去掉附件后重发", ovEdit: "修改这条消息", ovCompact: "压缩后继续", ovNew: "开新对话继续", ovToolSettings: "打开工具设置", ovUseModel: "换用 {name} 重试", ovNoText: "这条消息只有附件，请输入想问的内容。", ovNoSummary: "这段对话没能生成摘要，新对话不会带上之前的内容。", skill: "Skill", template: "模板",
    delete: "删除", deleteAll: "全部删除", confirmDelete: "删除这个对话和它的文件？", confirmDeleteAll: "删除所有对话（包括当前这个）和它们的文件？", untitled: "新对话",
    attach: "添加附件", drop: "松开即可添加附件", tooLarge: "太大了（最大 20 MB）", remove: "移除",
    toolsRunning: "正在执行", toolsDone: "执行了 {n} 个工具调用", toolsDone1: "执行了 1 个工具调用", toolsFailed: "{n} 个失败",
    actRead: "读取了 {n} 个文件", actList: "查看了 {n} 个目录", actSearch: "搜索了 {n} 次", actWrite: "写入了 {n} 个文件", actEdit: "修改了 {n} 个文件", actDelete: "删除了 {n} 个文件", actRun: "运行了 {n} 段代码", actAsk: "询问了你 {n} 次", actOther: "调用了 {name}", actWeb: "联网搜索了 {n} 次", actBrowse: "阅读了 {n} 个网页", ingWeb: "正在联网搜索", ingBrowse: "正在阅读",
    web: "联网", webOn: "联网搜索：已开启", webOff: "联网搜索：已关闭", webHint: "开启后 AI 可以搜索和阅读网页，查资料和最新信息；每次搜索、每读一个网页按次计费", permAlways: "以后都允许（本应用）", sched: "定时任务", schedNew: "新建", schedNone: "还没有定时任务。可以直接让 AI 安排（比如「每个工作日早上 9 点整理新闻」），或点新建。", schedHint: "定时任务只在本应用页面打开时运行，并等对话空闲时才开始；页面关闭期间错过的，下次打开时补跑一次。", schedName: "名称", schedPrompt: "要做什么", schedWhen: "时间", schedOnce: "一次", schedEvery: "每隔", schedDaily: "每天 / 每周", schedCron: "Cron", schedMin: "分钟", schedHour: "小时", schedDay: "天", schedCronHint: "分 时 日 月 周，如 0 9 * * 1-5", schedNext: "下次 {time}", schedNoNext: "不会再运行", schedPaused: "已暂停", schedRunning: "运行中", schedLast: "上次 {time} · {status}", schedOk: "完成", schedErr: "失败", schedStopped: "已停止", schedRunNow: "立即运行", schedPause: "暂停", schedResume: "恢复", schedEdit: "编辑", schedOpen: "打开它的对话", schedDel: "删除任务", schedDelMsg: "删除「{name}」？它的对话会保留。", schedSave: "保存", schedBusy: "另一个定时任务正在运行，结束后再试。", schedByAI: "AI 创建", schedRunHead: "⏰ 定时任务「{name}」 · {time}\n（无人值守运行：用户可能不在旁边。）", schedStarted: "定时任务「{name}」开始运行", schedFailed: "定时任务「{name}」失败：{error}", schedNamePh: "如：早间新闻摘要", schedPromptPh: "每次运行时 AI 要做的事。写完整：运行时看不到这段对话。", schedDayNames: "日,一,二,三,四,五,六", tSchedList: "查看定时任务", tSchedAdd: "安排定时任务「{name}」", tSchedUpdate: "修改定时任务", tSchedRemove: "删除定时任务", permAutoNote: "已开启自动执行：删除、覆盖、发布等操作也不再询问。可在设置 → 工具权限里关闭。",
    runCode: "运行代码", ingRead: "正在读取", ingList: "正在查看", ingSearch: "正在搜索", ingWrite: "正在写入", ingEdit: "正在修改", ingDelete: "正在删除", ingRun: "正在运行代码", ingAsk: "正在询问你", ingOther: "正在执行", current: "当前", jumpEnd: "回到最新",
    sTabModel: "模型", sTabContext: "上下文", sCompact: "上下文快满时", sCompactSummary: "把较早的对话写成摘要（多一次模型调用）", sCompactTrim: "只裁剪：先删旧的工具结果，再删最早的对话", sCompactAt: "剩余少于多少 tokens 时开始", sKeepRecent: "原样保留最近多少 tokens", sDefaultN: "默认（{n}）", sCompactNote: "{model}：剩余 {at} tokens 时开始，原样保留约 {keep} tokens（最多为上下文 {window} 的 20% / 40%）", sCompactNoteTrim: "{model}：剩余少于 {at} tokens 时裁剪（最多为上下文 {window} 的 20%）", autoTrim: "自动裁剪", debug: "调试", dCalls: "调用", dRequests: "请求", dEvents: "事件", dContext: "上下文", dTools: "工具", dClear: "清空记录", dFilter: "按类型过滤",
    dNoCalls: "还没有工具调用。", dNoRequests: "还没有模型请求。每次调用模型都会记在这里，包括发了什么、收到什么。", dNoEvents: "还没有事件。",
    dSystem: "系统提示词", dMessages: "发给模型的消息", dPayload: "请求内容", dResponse: "响应", dRun: "运行", dTurn: "第 {n} 轮", sent: "已发送", justNow: "刚刚", minutesAgo: "{n} 分钟前", hoursAgo: "{n} 小时前", context: "上下文", copy: "复制", copied: "已复制", rewind: "回退到这里", rewindTitle: "回退到这条消息", regen: "重新回答", regenTitle: "重新回答这个问题", regenMsg: "这个回答及之后的对话会被删除，问题重新发送。", delTurn: "删除", delTurnTitle: "删除这一轮问答？", delTurnMsg: "这条提问和它的回答会从对话中删除，文件不受影响。", replyCost: "费用：{cost}", replyUsage: "输入 {in} · 输出 {out} · {calls} 次调用", replyCache: "缓存命中 {p}%", replyCached: "（其中缓存 {n}）",
    older: "加载更早的消息", olderBusy: "等这次回复结束后再加载更早的消息。",
    rewindMsg: "它之后的对话会被删除，消息内容放回输入框。", rewindFiles: "同时把目录里的文件恢复到那一刻", rewindGone: "这条消息已不在对话里（可能已被压缩）。", rewindSnapshot: "{time} 时的 {n} 个文件（{size}）", rewindPartial: "超过 2 MB 的文件没进快照，会保持原样。", rewindGoneFile: "{path} 已不在目录里。",
    running: "运行中", waitingAnswer: "等待你回答", finished: "已完成", bgLimit: "后台已有 {n} 个会话在运行，先停掉一个再切换。",
    settings: "设置", sVision: "可看图", sVisionYes: "可看图", sVisionNo: "仅文字", noVision: "{model} 不能看图：图片已保存为文件，但模型看不到图里的内容。", sEffort: "思考强度", sEffortDefault: "模型默认", sEffortNone: "这个模型没有思考强度可调", sModel: "模型", sDefault: "平台默认", sMaxTurns: "每次运行最大轮数", sMaxTokens: "单次回复最大输出", sPrice: "单价", sPriceLine: "每百万 tokens 输入 {in} · 输出 {out}", sPerCall: "每次调用 {amount}", sAuto: "模型上限", sCustomN: "自定义", filter: "搜索…", sPerms: "工具权限", sAsk: "破坏性操作先询问", sAutoPerm: "全部自动允许", sCustom: "由应用决定",
    apply: "应用", reset: "恢复应用默认", applied: "设置已应用", continueRun: "继续", maxTurnsHint: "可在设置里调高上限，或点继续从这里接着跑",
    files: "文件", downloadZip: "打包下载 (zip)", zipping: "正在打包", wrap: "自动换行", preview: "预览 Markdown", edit: "编辑", tooBig: "文件太大，无法在这里编辑，可以下载。", conflict: "文件在你打开后被改过，要覆盖吗？", readOnly: "只读", autoSaved: "未保存的修改已自动保存", upload: "上传", newFile: "新建文件", refresh: "刷新", close: "关闭", save: "保存", download: "下载", confirmDeleteFile: "删除 {path}？", newFilePath: "新文件的路径",
    noPreview: "这个文件无法预览，可以下载。", changedByAgent: "agent 改过", noFiles: "目录是空的。", discard: "放弃未保存的修改？", saved: "已保存",
    skills: "技能", uploadZip: "上传 zip", noSkills: "还没有技能。上传一个 zip：根目录有 SKILL.md，或每个技能一个文件夹。", useSkill: "使用：在输入框填入 /skill:名称", skillFolder: "文件夹", manualOnly: "仅手动",
    skillsInstalled: "已安装：{names}", skillRemoved: "已删除 {name}", notZip: "不是 zip 文件",
    confirmDeleteZip: "删除 {zip}？里面的技能会一起删除：{names}。所有对话都不能再用。", confirmDeleteSkill: "删除技能 {name}（{path}）？所有对话都不能再用。",
    skillsHint: "应用自带的技能不能删除。你上传的 zip 和智能体写的技能保存在 {user}，所有对话共用。{dir} 是加载时由这两部分生成的只读目录。把 zip 拖到这里也能安装。",
    skillsHintNoUser: "这些技能是应用自带的。{dir} 是加载时由它们生成的只读目录。",
    waiting: "思考中", compactingNow: "正在压缩上下文", builtinSkill: "应用自带",
    today: "今天", yesterday: "昨天",
    worked: "已工作 {t}", workedNoTime: "工作过程", sec: "{s}秒", minSec: "{m}分{s}秒", hourMin: "{h}小时{m}分",
    command: "命令", user: "用户", compacting: "正在压缩上下文…", nothingToCompact: "暂时没有可压缩的内容", busyCmd: "请等当前任务结束（或先停止）", nothingToExport: "还没有可导出的内容", nothingToContinue: "没有可继续的内容",
    unknownModel: "没有名为“{name}”的模型", modelSet: "模型：{name}", effortSet: "思考强度：{name}", effortLevels: "{model} 的思考强度：{levels}", unknownEffort: "“{name}”不是 {model} 的思考强度（{levels}）", debugOff: "调试模式未开启",
    cmdsTitle: "命令", cmdsMore: "模板（/名称）和 Skill（/skill:名称）在输入时列出。", autoCompact: "自动压缩", autoCompactAt: "剩余不足 {n} tokens 时", autoCompactFull: "上下文用满时", directory: "目录", messagesLabel: "消息",
    cmdArgs: { compact: "[重点]", model: "[名称]", effort: "[档位]" },
    cmd: { help: "显示这些命令", new: "开始新对话", resume: "打开保存的对话", compact: "立即压缩较早的对话，可附上要保留的重点", continue: "继续上一次运行", model: "切换模型，不带名称则打开设置", effort: "设置思考强度", context: "上下文占用、模型和花费", export: "把对话下载为 Markdown", files: "打开文件管理", settings: "打开设置", debug: "显示或隐藏调试面板" },
  },
};
type Strings = typeof STRINGS.en;

function pickLocale(opt?: "zh" | "en"): "zh" | "en" {
  if (opt) return opt;
  const lang = (typeof document !== "undefined" && document.documentElement.lang) || (typeof navigator !== "undefined" ? navigator.language : "") || "";
  return /^zh/i.test(lang) ? "zh" : "en";
}

/* ------------------------------------------------------------------ */
/* Styles — every colour and font is a --ra-* variable (chat-theme.ts)  */
/* ------------------------------------------------------------------ */

const STYLE_ID = "runapps-agent-chat-style";
const CSS = tokenCSS() + `
.ra-chat{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;background:var(--ra-bg);color:var(--ra-fg);font:14px/1.5 var(--ra-font);position:relative;overflow:hidden;-webkit-font-smoothing:antialiased}
.ra-chat *,.ra-chat *::before,.ra-chat *::after{box-sizing:border-box}
/* The chat's own controls start bare; what the host puts in (.ra-host: header actions, the empty state, composerTop, a tool's own content) keeps the host's styles. */
.ra-chat button:where(:not(.ra-host,.ra-host *)){font:inherit;color:inherit;background:none;border:0;cursor:pointer;padding:0;margin:0;line-height:inherit}
/* Debug mode: a dashed frame around the chat shows where on the page it is mounted. */
.ra-chat button:disabled{opacity:.5;cursor:default}
.ra-chat textarea:where(:not(.ra-host *)),.ra-chat input[type=text]:where(:not(.ra-host *)){font:inherit;color:inherit;background:transparent;border:0;outline:0;width:100%;margin:0}
.ra-chat svg{flex-shrink:0}
.ra-col{max-width:820px;margin:0 auto;padding:0 20px;width:100%}
.ra-chat .ra-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:6px;font-size:12px;font-weight:500;border:1px solid var(--ra-border);background:var(--ra-bg);white-space:nowrap}
.ra-chat .ra-btn:hover{background:var(--ra-muted)}
.ra-chat .ra-btn.xs{height:24px;padding:0 8px;font-size:12px}
.ra-chat .ra-btn.ghost{border-color:transparent;background:transparent}
.ra-chat .ra-btn.ghost:hover{background:var(--ra-muted)}
.ra-chat .ra-btn.subtle{border-color:transparent;background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-chat .ra-btn.subtle:hover{background:var(--ra-accent-muted)}
.ra-chat .ra-btn.solid{border-color:var(--ra-accent);background:var(--ra-accent);color:#fff}
.ra-chat .ra-btn.solid:hover{filter:brightness(1.08)}
.ra-chat .ra-btn.red{border-color:#dc2626;background:#dc2626;color:#fff}
.ra-chat .ra-btn.red:hover{filter:brightness(1.08)}
.ra-chat .ra-btn.red-subtle{border-color:transparent;background:var(--ra-red-subtle);color:var(--ra-red)}
.ra-head{display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid var(--ra-border);flex-shrink:0;min-height:44px}
.ra-head .ra-title{font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-badge{display:inline-flex;align-items:center;font-size:11px;font-weight:500;color:var(--ra-fg-muted);border:1px solid var(--ra-border);border-radius:4px;padding:0 6px;line-height:18px;white-space:nowrap}
.ra-badge.p{background:var(--ra-accent-subtle);color:var(--ra-accent-fg);border-color:transparent}
.ra-head .ra-sp{flex:1}
.ra-menu{position:absolute;right:12px;top:42px;z-index:6;width:min(360px,calc(100% - 24px));max-height:60%;overflow:auto;background:var(--ra-panel);border:1px solid var(--ra-border);border-radius:8px;box-shadow:var(--ra-shadow-md);padding:4px}
.ra-menu .ra-mi{display:flex;align-items:center;gap:6px;border-radius:6px}
.ra-menu .ra-mi:hover{background:var(--ra-muted)}
.ra-menu .ra-mi.ra-cur{background:var(--ra-muted);box-shadow:inset 3px 0 0 var(--ra-accent)}
.ra-menu .ra-mi .ra-now{flex:none;display:inline-block;font-size:10.5px;font-weight:600;line-height:16px;padding:0 6px;border-radius:999px;background:var(--ra-accent-subtle);color:var(--ra-accent-fg);vertical-align:1px}
.ra-menu .ra-sep{border-top:1px solid var(--ra-border);margin:4px 6px}
.ra-menu .ra-mi>button:first-child>span.ra-mt{display:flex;align-items:center;gap:6px;min-width:0;overflow:visible}
.ra-menu .ra-mi .ra-mtt{min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ra-menu .ra-mi .ra-mt .ra-spin{flex:none}
.ra-menu .ra-mi>button:first-child{flex:1;min-width:0;text-align:left;padding:6px 8px;font-size:13px}
.ra-menu .ra-mi>button:first-child>span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-menu .ra-mi small{display:block;color:var(--ra-fg-muted);font-size:11px}
.ra-menu .ra-mi .ra-x{width:24px;height:24px;margin-right:4px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;color:var(--ra-fg-muted);opacity:0}
.ra-menu .ra-mi:hover .ra-x{opacity:1}
.ra-menu .ra-x:hover{background:var(--ra-red-subtle);color:var(--ra-red)}
.ra-menu .ra-none{padding:8px 10px;color:var(--ra-fg-muted);font-size:13px}
.ra-head .ra-cnt{font-size:11px;font-weight:600;line-height:16px;min-width:16px;height:16px;padding:0 5px;border-radius:999px;background:var(--ra-muted);color:var(--ra-fg-muted);text-align:center;box-sizing:border-box;margin-left:-1px}
.ra-skm .ra-skh{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 8px;font-size:13px;font-weight:600}
.ra-skm .ra-skh .ra-btn{gap:4px}
.ra-skm .ra-skb{flex:none;font-size:10.5px;font-weight:500;line-height:16px;padding:0 6px;border-radius:999px;background:var(--ra-muted);color:var(--ra-fg-muted)}
.ra-skm .ra-mi:hover .ra-skb{background:var(--ra-panel)}
.ra-skm .ra-mi .ra-ia{margin-right:0}
.ra-skm .ra-mi .ra-ia:hover{background:var(--ra-panel);color:var(--ra-fg)}
.ra-skm .ra-mi small{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal;line-height:1.45;margin-top:1px}
.ra-skm .ra-skf{padding:8px 8px 4px;margin-top:4px;border-top:1px solid var(--ra-border);font-size:11.5px;color:var(--ra-fg-muted);line-height:1.5}
.ra-skm.drop{outline:2px dashed var(--ra-accent);outline-offset:-4px}
.ra-schm .ra-skb.on{background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-schm .ra-mi.ra-off .ra-mtt{color:var(--ra-fg-muted)}
.ra-schm .ra-mi small.ra-bad{color:var(--ra-red)}
.ra-schm .ra-mi small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;-webkit-line-clamp:none}
.ra-schf{display:flex;flex-direction:column;gap:10px;padding:6px 8px 6px}
.ra-schf .ra-schh{font-size:13px;font-weight:600}
.ra-schf .ra-fld{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--ra-fg-muted)}
.ra-chat .ra-schf input:not([type=checkbox]),.ra-chat .ra-schf textarea{font:inherit;font-size:13px;color:var(--ra-fg);background:var(--ra-bg);border:1px solid var(--ra-border);border-radius:8px;padding:6px 10px;min-height:34px;box-sizing:border-box;outline:0;width:100%;margin:0}
.ra-chat .ra-schf textarea{min-height:88px;resize:vertical;line-height:1.5}
.ra-chat .ra-schf input:focus,.ra-chat .ra-schf textarea:focus{border-color:var(--ra-accent);box-shadow:0 0 0 3px var(--ra-accent-subtle)}
.ra-schf .ra-row{display:flex;gap:8px;align-items:center}
.ra-schf .ra-row>*{flex:1;min-width:0}
.ra-schf .ra-row.ra-col2{flex-direction:column;align-items:stretch}
.ra-schf .ra-days{display:flex;gap:4px}
.ra-chat .ra-schf .ra-days button{flex:1;height:28px;border-radius:6px;border:1px solid var(--ra-border);font-size:12px;color:var(--ra-fg-muted)}
.ra-chat .ra-schf .ra-days button.on{background:var(--ra-accent-subtle);border-color:transparent;color:var(--ra-accent-fg);font-weight:600}
.ra-schf .ra-note{font-size:11.5px;color:var(--ra-fg-muted)}
.ra-schf .ra-note.err{color:var(--ra-red)}
.ra-schf .ra-btns{display:flex;justify-content:flex-end;gap:6px}
.ra-set{padding:10px 12px;display:flex;flex-direction:column;gap:10px;width:min(360px,calc(100% - 24px))}
/* The settings panel takes the chat's height under the header (a host may add fields of its own). */
.ra-chat .ra-set{max-height:calc(100% - 72px)}
.ra-set .ra-fld{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--ra-fg-muted)}
.ra-set input[type=number]{font:inherit;font-size:13px;color:var(--ra-fg);background:var(--ra-bg);border:1px solid var(--ra-border);border-radius:8px;padding:6px 12px;min-height:34px;box-sizing:border-box;outline:0;width:100%;margin:0}
.ra-set input:focus{border-color:var(--ra-accent);box-shadow:0 0 0 3px var(--ra-accent-subtle)}
.ra-set .ra-row{display:flex;gap:8px;align-items:center;padding:0}
.ra-set .ra-row>*{flex:1;min-width:0}
.ra-set .ra-lim{font-size:11px;color:var(--ra-fg-muted);margin-top:-4px}
.ra-set .ra-btns{justify-content:space-between}
.ra-set .ra-pane{display:flex;flex-direction:column;gap:10px}
.ra-set .ra-pane[hidden]{display:none}
.ra-set .ra-tabs{display:flex;gap:2px;border-bottom:1px solid var(--ra-border);margin:-2px -4px 0}
.ra-set .ra-tab{padding:4px 10px 7px;font-size:13px;color:var(--ra-fg-muted);border-bottom:2px solid transparent;margin-bottom:-1px}
.ra-set .ra-tab:hover{color:var(--ra-fg)}
.ra-set .ra-tab.on{color:var(--ra-fg);border-bottom-color:var(--ra-accent);font-weight:500}
.ra-set .ra-tgl{display:flex;gap:8px;align-items:flex-start;font-size:13px;color:var(--ra-fg);cursor:pointer}
.ra-set .ra-tgl input{margin:3px 0 0}
.ra-set .ra-tgl small,.ra-set .ra-fld small{display:block;font-size:11.5px;color:var(--ra-fg-muted);margin-top:1px}
.ra-card .ra-btn{margin-top:8px}
.ra-menu .ra-mi .ra-spin{margin-right:6px}
.ra-chat .ra-btn.ra-bg{position:relative}
.ra-chat .ra-btn.ra-bg::after{content:"";position:absolute;top:4px;right:4px;width:7px;height:7px;border-radius:50%;background:var(--ra-accent)}
.ra-menu .ra-mf{border-top:1px solid var(--ra-border);margin-top:4px;padding-top:4px;display:flex;justify-content:flex-end}
.ra-main{flex:1;min-height:0;display:flex;position:relative;overflow:hidden}
.ra-chat{container-type:inline-size}
.ra-chatcol{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;position:relative}
/* An overlay: the tint is laid over the page colour, so a palette whose subtle is translucent (a host's fill colour) still hides the chat behind. */
.ra-fp{position:absolute;top:0;right:0;bottom:0;width:380px;max-width:100%;z-index:4;border-left:1px solid var(--ra-border);background:linear-gradient(var(--ra-subtle),var(--ra-subtle)) var(--ra-bg);display:flex;flex-direction:column;box-shadow:-8px 0 24px rgba(0,0,0,.08)}
.ra-chat.ra-files-open .ra-ed{right:380px}
@container (max-width:760px){.ra-fp{left:0;width:auto;border-left:0;box-shadow:none}.ra-chat.ra-files-open .ra-ed{right:0}.ra-chat.ra-editing .ra-fp{display:none}}
@container (max-width:560px){.ra-head .ra-btn span{display:none}.ra-head .ra-btn{padding:0 7px}.ra-head{padding:8px 10px}.ra-badge{display:none}.ra-col{padding:0 12px}}
@container (min-width:761px){.ra-dp{width:460px}}
/* Selected (its panel is open) reads differently from hover, so a button just clicked shut does not look still on. */
.ra-chat .ra-btn.on,.ra-chat .ra-btn.on:hover{background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-chat button:focus{outline:none}
.ra-chat button:focus-visible{outline:2px solid var(--ra-accent-muted);outline-offset:1px}
.ra-dtabs{display:flex;gap:2px;min-width:0;overflow-x:auto}
.ra-chat .ra-dtab{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:6px;font-size:12.5px;color:var(--ra-fg-muted);white-space:nowrap}
.ra-chat .ra-dtab:hover{background:var(--ra-muted);color:var(--ra-fg)}
.ra-chat .ra-dtab.on{background:var(--ra-muted);color:var(--ra-fg);font-weight:600}
.ra-dcount{font-size:10.5px;font-weight:600;line-height:15px;padding:0 5px;border-radius:999px;background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-dbody{flex:1;min-height:0;overflow:auto;padding:8px 10px 14px;display:flex;flex-direction:column;gap:4px;font-size:13px}
.ra-dfold{border:1px solid var(--ra-border);border-radius:6px;background:var(--ra-bg)}
.ra-dfold>summary{display:flex;align-items:center;gap:6px;padding:5px 8px;cursor:pointer;list-style:none;min-width:0}
.ra-dfold>summary::-webkit-details-marker{display:none}
.ra-dfold>summary:hover{background:var(--ra-muted)}
.ra-dfold>summary .ra-chev{display:inline-flex;color:var(--ra-fg-muted);transition:transform .15s;flex:none}
.ra-dfold[open]>summary .ra-chev{transform:rotate(90deg)}
.ra-dfold>summary>.ra-dmuted:last-child{margin-left:auto;flex:none}
.ra-dfb{border-top:1px solid var(--ra-border);padding:6px 8px 8px;display:flex;flex-direction:column;gap:4px}
.ra-dpre{margin:0;max-height:220px;overflow:auto;background:var(--ra-muted);border-radius:4px;padding:6px 8px;font:11.5px/1.5 var(--ra-mono);white-space:pre-wrap;word-break:break-word}
.ra-dpre.tall{max-height:380px}
.ra-dlabel{font-size:11.5px;color:var(--ra-fg-muted);margin-top:4px}
.ra-dmuted{color:var(--ra-fg-muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ra-dmono{font:600 12.5px var(--ra-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ra-dst{display:inline-flex;flex:none;font-size:12px}
.ra-dst.ok{color:var(--ra-ok)}.ra-dst.fail{color:var(--ra-red)}
.ra-drun{display:flex;flex-direction:column;gap:4px;padding:6px 0 10px;border-bottom:1px dashed var(--ra-border)}
.ra-drh{font-size:11.5px;font-weight:600;color:var(--ra-fg-muted);text-transform:uppercase;letter-spacing:.04em}
.ra-dturn{display:flex;align-items:center;gap:2px;min-width:0;padding:2px 0 0 2px}
.ra-dbadge{flex:none;font-size:10.5px;font-weight:600;line-height:16px;padding:0 6px;border-radius:4px;background:var(--ra-muted);color:var(--ra-fg-muted)}
.ra-dbadge.ok{background:color-mix(in srgb,var(--ra-ok) 15%,transparent);color:var(--ra-ok)}
.ra-dbadge.fail{background:var(--ra-red-subtle);color:var(--ra-red)}
.ra-dbar{display:flex;gap:6px;align-items:center;margin-bottom:4px}
.ra-dbar .ra-field{flex:1;border:1px solid var(--ra-border);border-radius:6px;padding:4px 8px;background:var(--ra-bg);font-size:12.5px}
.ra-dkv{display:grid;grid-template-columns:76px 1fr;gap:3px 8px;align-items:baseline}
.ra-dkv .ra-dmono{font-weight:500;white-space:normal;word-break:break-all}
.ra-ddesc{font-size:12.5px;color:var(--ra-fg);white-space:pre-wrap}
.ra-fph{display:flex;align-items:center;gap:2px;height:40px;padding:0 8px 0 12px;border-bottom:1px solid var(--ra-border);flex-shrink:0}
.ra-fph .ra-fpt{font-size:12px;font-weight:600;color:var(--ra-fg-muted);text-transform:uppercase;letter-spacing:.04em}
.ra-fph .ra-sp{flex:1}
.ra-chat .ra-ib{width:26px;height:26px;border-radius:4px;display:inline-flex;align-items:center;justify-content:center;color:var(--ra-fg-muted)}
.ra-chat .ra-ib:hover{background:var(--ra-muted);color:var(--ra-fg)}
.ra-tree{flex:1;min-height:0;overflow:auto;padding:4px}
.ra-fr{display:flex;align-items:center;gap:6px;padding:3px 6px;border-radius:4px;cursor:pointer;font-size:13px;min-height:26px}
.ra-fr:hover{background:var(--ra-panel)}
.ra-fr.ra-cur{background:var(--ra-accent-subtle)}
.ra-fr .ra-frc{width:12px;display:inline-flex;color:var(--ra-fg-muted);flex-shrink:0}
.ra-fr .ra-fri{display:inline-flex;color:var(--ra-fg-muted);flex-shrink:0}
.ra-fr .ra-frn{min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-dot{width:6px;height:6px;border-radius:50%;background:#f97316;flex-shrink:0}
.ra-fr .ra-fra{display:none;gap:0;flex-shrink:0}
.ra-fr.ra-ro .ra-frn{color:var(--ra-fg-muted)}
.ra-fr .ra-frl{display:inline-flex;flex-shrink:0;color:var(--ra-fg-muted);opacity:.7;padding:0 4px}
.ra-edh .ra-edro{display:inline-flex;align-items:center;gap:4px;flex-shrink:0;font-size:11px;color:var(--ra-fg-muted);background:var(--ra-muted);border-radius:999px;padding:1px 8px;margin-right:4px}
.ra-fr:hover .ra-fra{display:inline-flex}
.ra-fr .ra-fra .ra-ib{width:22px;height:22px}
.ra-fpe{padding:8px 10px;font-size:12px;color:var(--ra-fg-muted)}
.ra-ed{position:absolute;inset:0;z-index:3;display:flex;flex-direction:column;background:var(--ra-bg)}
.ra-edh{display:flex;align-items:center;gap:6px;height:40px;padding:0 8px 0 16px;border-bottom:1px solid var(--ra-border);flex-shrink:0;background:var(--ra-subtle)}
.ra-edh .ra-edp{flex:1;min-width:0;font:12px var(--ra-mono);color:var(--ra-fg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-edh .ra-eda{display:inline-flex;align-items:center;gap:2px}
.ra-edb{flex:1;min-height:0;display:flex;flex-direction:column}
.ra-edta{flex:1;min-height:0;resize:none;padding:14px 20px;font:13.5px/1.6 var(--ra-mono);tab-size:2;white-space:pre;overflow:auto}
.ra-edta.ra-wrap{white-space:pre-wrap;word-break:break-word}
.ra-edmd{flex:1;min-height:0;overflow:auto;padding:16px 24px;max-width:860px}
.ra-chat .ra-ib.on{background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-edpv{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:12px}
.ra-edpv img{max-width:100%;max-height:100%;border-radius:4px}
.ra-edpv:has(.ra-edpdf){padding:0}
.ra-edpdf{width:100%;height:100%;border:0;background:var(--ra-bg)}
.ra-fpdrop{position:absolute;inset:0;z-index:5;display:none;align-items:center;justify-content:center;background:color-mix(in srgb,var(--ra-accent) 8%,transparent);border:2px dashed var(--ra-accent);color:var(--ra-accent-fg);font-weight:600;pointer-events:none}
.ra-fp[data-drop="1"] .ra-fpdrop{display:flex}
.ra-md .ra-path{display:inline-flex;align-items:center;gap:3px;cursor:pointer;color:var(--ra-link);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--ra-link) 45%,transparent);text-underline-offset:3px}
.ra-md .ra-path:hover{text-decoration-color:var(--ra-link)}
.ra-md .ra-path:hover{background:var(--ra-accent-muted)}
.ra-tool .ra-tacts{display:flex;gap:10px}
.ra-log{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.ra-jumpwrap{position:relative;height:0;flex-shrink:0;z-index:2}
.ra-chat .ra-jump{position:absolute;left:50%;bottom:10px;width:30px;height:30px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;
  background:color-mix(in srgb,var(--ra-panel) 82%,transparent);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);border:1px solid var(--ra-border);color:var(--ra-fg-muted);box-shadow:var(--ra-shadow);
  opacity:0;transform:translate(-50%,6px);pointer-events:none;transition:opacity .18s,transform .18s,color .15s,border-color .15s}
.ra-chat .ra-jump.show{opacity:.7;transform:translate(-50%,0);pointer-events:auto}
.ra-chat .ra-jump:hover,.ra-chat .ra-jump:focus-visible{opacity:1;color:var(--ra-fg);border-color:var(--ra-accent-muted)}
.ra-log .ra-col{padding-top:6px;padding-bottom:6px}
.ra-row{padding:10px 0}
.ra-empty{padding:48px 0 24px;text-align:center;color:var(--ra-fg-muted)}
.ra-empty.start{text-align:left;padding:56px 8px 24px}
.ra-empty-icon{color:var(--ra-accent-fg);display:inline-flex;margin-bottom:14px}
.ra-empty-icon svg{width:44px;height:44px}
.ra-empty-title{margin:0 0 10px;font-size:20px;font-weight:600;color:var(--ra-fg);line-height:1.4}
.ra-empty-text{margin:0;font-size:14px;line-height:1.7}
.ra-empty.start .ra-sugs{justify-content:flex-start}
.ra-sugs{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:16px}
.ra-sugs button{border:1px solid var(--ra-border);border-radius:999px;padding:5px 12px;font-size:13px;color:var(--ra-fg)}
.ra-sugs button:hover{background:var(--ra-muted)}
.ra-user{display:flex;justify-content:flex-end}
.ra-user .ra-bubble{max-width:85%;background:var(--ra-user-bg);border-radius:16px;padding:8px 14px;white-space:pre-wrap;word-break:break-word;font-size:14px}
.ra-user img{display:block;max-width:240px;border-radius:4px;margin-top:6px}
.ra-user{flex-direction:column;align-items:flex-end}
.ra-uf{display:flex;align-items:center;gap:2px;font-size:12px;color:var(--ra-fg-muted);margin-top:4px;height:22px;padding-right:2px;opacity:0;transition:opacity .15s}
.ra-user:hover .ra-uf,.ra-uf:focus-within{opacity:1}
.ra-af{display:flex;align-items:center;gap:2px;font-size:12px;color:var(--ra-fg-muted);margin-top:2px;height:22px;opacity:0;transition:opacity .15s}
.ra-af .ra-ib{width:22px;height:22px}
.ra-af .ra-cost{margin-left:auto;font-variant-numeric:tabular-nums;cursor:default}
.ra-asst:hover .ra-af,.ra-af:focus-within{opacity:1}
.ra-uf .ra-ut{display:inline-flex;align-items:center;gap:5px;margin-right:4px}
.ra-uf .ra-ut::after{content:"·";margin-left:4px}
.ra-uf .ra-ib{width:22px;height:22px}
.ra-modal label.ra-ck{display:flex;align-items:center;gap:8px;font-size:14px;cursor:pointer}
.ra-modal label.ra-ck input{margin:0}
.ra-modal .ra-dn{font-size:12px;color:var(--ra-fg-muted);margin:-4px 0 0 24px}
.ra-asst{min-width:0}
.ra-body{min-width:0;display:flex;flex-direction:column;gap:8px}
.ra-pending{font-size:13px;padding:2px 0;color:var(--ra-fg-muted)}
.ra-pending .ra-lpv{font-size:12px;line-height:1.55;color:var(--ra-fg-muted);max-height:4.65em;overflow:hidden;display:flex;flex-direction:column;justify-content:flex-end;margin-top:3px;padding-left:10px;border-left:2px solid var(--ra-border);-webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 1.6em);mask-image:linear-gradient(to bottom,transparent 0,#000 1.6em)}
.ra-pending .ra-lpv.head{justify-content:flex-start;-webkit-mask-image:linear-gradient(to top,transparent 0,#000 1.6em);mask-image:linear-gradient(to top,transparent 0,#000 1.6em)}
.ra-pending .ra-lpv>div{white-space:pre-wrap;word-break:break-word;flex-shrink:0}
.ra-pending .ra-lpv.code>div{font:11.5px/1.55 var(--ra-mono)}
.ra-pending>span{background:linear-gradient(90deg,var(--ra-fg-muted) 0%,var(--ra-fg-muted) 35%,var(--ra-fg) 50%,var(--ra-fg-muted) 65%,var(--ra-fg-muted) 100%);background-size:250% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;animation:ra-shimmer 1.8s linear infinite}
@keyframes ra-shimmer{from{background-position:100% 0}to{background-position:0 0}}
@media (prefers-reduced-motion:reduce){.ra-pending>span{animation:none;color:var(--ra-fg-muted);background:none}}
.ra-time{text-align:center;font-size:12px;color:var(--ra-fg-muted);padding:14px 0 2px}
.ra-olderrow{display:flex;justify-content:center;padding:6px 0 2px}
.ra-chat .ra-older{font-size:12px;color:var(--ra-fg-muted)}
.ra-work{border-bottom:1px solid var(--ra-border);padding-bottom:6px;margin-bottom:4px}
.ra-work>summary{display:inline-flex;align-items:center;gap:4px;font-size:13px;color:var(--ra-fg-muted);cursor:pointer;list-style:none;user-select:none;padding:2px 0}
.ra-work>summary::-webkit-details-marker{display:none}
.ra-work>summary:hover{color:var(--ra-fg)}
.ra-work>summary .ra-chev{display:inline-flex;transition:transform .15s}
.ra-work[open]>summary .ra-chev{transform:rotate(90deg)}
.ra-work .ra-wb{display:flex;flex-direction:column;gap:8px;margin:8px 0 4px}
.ra-md{font-size:14px;line-height:1.65;word-break:break-word;overflow-wrap:anywhere}
.ra-md>:first-child{margin-top:0}.ra-md>:last-child{margin-bottom:0}
.ra-md p{margin:.5em 0}.ra-md h1,.ra-md h2,.ra-md h3,.ra-md h4{margin:1em 0 .4em;line-height:1.3;font-weight:650}.ra-md h1{font-size:1.35em}.ra-md h2{font-size:1.2em}.ra-md h3{font-size:1.05em}
.ra-md strong{font-weight:650}
.ra-md ul,.ra-md ol{margin:.4em 0;padding-left:1.4em}.ra-md li{margin:.15em 0}
.ra-md code{font:.88em/1.5 var(--ra-mono);background:var(--ra-muted);padding:.1em .35em;border-radius:4px}
.ra-md .ra-cb{margin:.7em 0;border:1px solid var(--ra-border);border-radius:6px;overflow:hidden}
.ra-md .ra-cbh{display:flex;align-items:center;justify-content:space-between;padding:4px 10px;border-bottom:1px solid var(--ra-border);background:var(--ra-muted);color:var(--ra-fg-muted);font:12px var(--ra-mono)}
.ra-md .ra-cbh button{display:inline-flex;padding:3px;border-radius:4px;color:inherit}
.ra-md .ra-cbh button:hover{background:var(--ra-panel)}
.ra-md pre{margin:0;padding:10px 12px;overflow:auto;font:12.5px/1.55 var(--ra-mono)}
.ra-md pre code{background:none;padding:0;font:inherit}
.ra-md blockquote{margin:.6em 0;padding:.2em .9em;border-left:3px solid var(--ra-accent);color:var(--ra-fg-muted)}
.ra-md .ra-tw{margin:.7em 0;overflow:auto;border:1px solid var(--ra-border);border-radius:6px}
.ra-md table{border-collapse:collapse;width:100%;font-size:.95em}
.ra-md th,.ra-md td{padding:6px 10px;border-bottom:1px solid var(--ra-border);text-align:left}.ra-md thead{background:var(--ra-muted)}.ra-md th{font-weight:600}.ra-md tr:last-child td{border-bottom:0}
.ra-md hr{border:0;border-top:1px solid var(--ra-border);margin:1em 0}
.ra-md a{color:var(--ra-link);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--ra-link) 45%,transparent);text-underline-offset:3px}
.ra-md a:hover{text-decoration-color:var(--ra-link)}
.ra-md img{max-width:100%;border-radius:4px}
.ra-cursor>:last-child::after{content:"";display:inline-block;width:7px;height:14px;background:var(--ra-fg-muted);margin-left:2px;vertical-align:-2px;animation:ra-blink 1s steps(2) infinite;border-radius:1px}
@keyframes ra-blink{50%{opacity:0}}
.ra-think summary{cursor:pointer;color:var(--ra-fg-muted);font-size:12px;list-style:none;display:inline-flex;align-items:center;gap:6px;user-select:none;padding:2px 0}
.ra-think summary::-webkit-details-marker{display:none}
.ra-think summary .ra-chev{transition:transform .15s}
.ra-think[open] summary .ra-chev{transform:rotate(90deg)}
.ra-think .ra-think-body{font-size:12px;color:var(--ra-fg-muted);white-space:pre-wrap;border-left:2px solid var(--ra-border);padding-left:12px;margin:4px 0 0 4px;max-height:280px;overflow:auto}
.ra-tg>summary{display:inline-flex;align-items:center;gap:6px;max-width:100%;font-size:13px;color:var(--ra-fg-muted);cursor:pointer;list-style:none;user-select:none;padding:2px 0}
.ra-tg>summary::-webkit-details-marker{display:none}
.ra-tg>summary:hover{color:var(--ra-fg)}
.ra-tg>summary .ra-tgt{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-tg>summary .ra-tgt code{font:12px var(--ra-mono);background:none;padding:0;color:inherit}
.ra-tg>summary .ra-tgf{color:var(--ra-red);flex-shrink:0}
.ra-tg>summary .ra-chev{display:inline-flex;transition:transform .15s;flex-shrink:0}
.ra-tg[open]>summary .ra-chev{transform:rotate(90deg)}
.ra-tg .ra-tgb{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.ra-tool{border:1px solid var(--ra-border);border-radius:6px;overflow:hidden;font-size:14px}
.ra-tool.fail{border-color:var(--ra-red)}
.ra-tnest{display:flex;flex-direction:column;gap:4px;margin:6px 0}
.ra-tool>summary{display:flex;align-items:center;gap:8px;padding:7px 10px;cursor:pointer;list-style:none;user-select:none}
.ra-tool>summary::-webkit-details-marker{display:none}
.ra-tool>summary:hover{background:var(--ra-muted)}
.ra-tool>summary .ra-chev{color:var(--ra-fg-muted);transition:transform .15s}
.ra-tool[open]>summary .ra-chev{transform:rotate(90deg)}
.ra-tool .ra-ticon{width:20px;height:20px;border-radius:4px;background:var(--ra-accent-subtle);color:var(--ra-accent-fg);display:inline-flex;align-items:center;justify-content:center}
.ra-tool .ra-ticon[data-tone="warning"]{background:var(--ra-warn-bg);color:var(--ra-warn-fg)}
.ra-tool .ra-ticon[data-tone="danger"]{background:var(--ra-red-subtle);color:var(--ra-red)}
.ra-tool.fail .ra-ticon{background:var(--ra-red-subtle);color:var(--ra-red)}
.ra-tool .ra-tname{font-weight:600;white-space:nowrap}
.ra-tool .ra-tname.own{font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ra-tool>summary:has(.ra-tx){flex-wrap:wrap}
.ra-tool .ra-tx{flex-basis:100%;min-width:0;padding-left:26px;cursor:default}
.ra-tool .ra-tout{font-variant-numeric:tabular-nums}
.ra-tool .ra-tsum{flex:1;min-width:0;color:var(--ra-fg-muted);font:13px var(--ra-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-tool .ra-tend{display:inline-flex;align-items:center;gap:6px;margin-left:auto;font-size:12px;color:var(--ra-fg-muted);white-space:nowrap}
.ra-tool .ra-tend .ok{color:var(--ra-ok);display:inline-flex}.ra-tool .ra-tend .fail{color:var(--ra-red);display:inline-flex}
.ra-spin{width:12px;height:12px;border:2px solid var(--ra-border);border-top-color:var(--ra-accent);border-radius:50%;animation:ra-spin .8s linear infinite;flex-shrink:0}
@keyframes ra-spin{to{transform:rotate(360deg)}}
.ra-tool .ra-tbody{border-top:1px solid var(--ra-border);padding:4px 10px 10px;display:flex;flex-direction:column;gap:8px}
.ra-tool .ra-tlabel{font-size:12px;color:var(--ra-fg-muted);margin:4px 0}
.ra-tool pre{margin:0;background:var(--ra-muted);border-radius:4px;padding:8px;max-height:280px;overflow:auto;font:12px/1.5 var(--ra-mono);white-space:pre-wrap;word-break:break-word}
.ra-tool .ra-tupd{font-size:12px;color:var(--ra-fg-muted);padding:0 10px 8px;white-space:pre-wrap}
.ra-tool .ra-open{font-size:12px;color:var(--ra-accent-fg);align-self:flex-start;text-decoration:underline;text-underline-offset:2px}
.ra-card{border:1px solid var(--ra-border);background:var(--ra-muted);border-radius:6px;padding:12px}
.ra-card .ra-ct{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;margin-bottom:6px}
.ra-card .ra-ct.only{margin-bottom:0;font-weight:500;color:var(--ra-fg-muted)}
.ra-card .ra-md{font-size:13px}
.ra-err{border:1px solid var(--ra-red);background:var(--ra-red-subtle);border-radius:6px;padding:8px;font-size:14px;color:var(--ra-red);white-space:pre-wrap;word-break:break-word}
.ra-err .ra-btn{margin-top:6px}
.ra-chat .ra-over{border-color:var(--ra-warn-border);background:var(--ra-warn-bg);color:var(--ra-warn-fg)}
.ra-over .ra-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.ra-chat .ra-over .ra-btn{margin:0;border-color:var(--ra-warn-border);background:transparent;color:inherit}
.ra-chat .ra-over .ra-btn:hover{background:var(--ra-warn-border)}
.ra-ask{flex-shrink:0;max-height:45%;overflow-y:auto}
.ra-ask .ra-col{display:flex;flex-direction:column;gap:8px;padding-top:8px;padding-bottom:8px}
.ra-q{border:1px solid var(--ra-accent-muted);border-radius:8px;padding:12px;background:var(--ra-subtle);display:flex;flex-direction:column;gap:10px}
.ra-q .ra-qt{font-weight:600;font-size:14px}
.ra-q .ra-qm{font-size:14px;white-space:pre-wrap}
.ra-q .ra-opts{display:flex;flex-direction:column;gap:4px}
.ra-q .ra-opt{display:flex;gap:8px;align-items:flex-start;border:1px solid var(--ra-border);border-radius:6px;padding:6px 12px;text-align:left;width:100%;background:var(--ra-bg);font-size:14px;min-height:32px}
.ra-q .ra-opt:hover{background:var(--ra-muted)}
.ra-q .ra-opt input[type=radio],.ra-q .ra-opt input[type=checkbox]{margin:4px 0 0}
/* Checkboxes and radios are drawn here, in the palette's colours, not by the browser: a native one takes its look from the page's color-scheme and the system's accent, which need not be the chat's (a dark system under a light host drew unchecked boxes as dark squares). */
.ra-chat input:is([type=radio],[type=checkbox]):not(.ra-x){appearance:none;-webkit-appearance:none;box-sizing:border-box;width:15px;height:15px;min-width:15px;padding:0;flex:none;display:inline-grid;place-content:center;vertical-align:-2px;background:var(--ra-bg);border:1px solid color-mix(in srgb,var(--ra-fg-muted) 55%,transparent);border-radius:4px;cursor:pointer;transition:background-color .12s,border-color .12s}
.ra-chat input[type=radio]:not(.ra-x){border-radius:50%}
.ra-chat input:is([type=radio],[type=checkbox]):not(.ra-x):hover{border-color:var(--ra-accent)}
.ra-chat input:is([type=radio],[type=checkbox]):not(.ra-x):checked{background:var(--ra-accent);border-color:var(--ra-accent)}
.ra-chat input[type=checkbox]:not(.ra-x):checked::before{content:"";width:9px;height:9px;background:#fff;clip-path:polygon(13% 50%,2% 62%,38% 96%,98% 24%,86% 13%,37% 70%)}
.ra-chat input[type=radio]:not(.ra-x):checked::before{content:"";width:6px;height:6px;border-radius:50%;background:#fff}
.ra-chat input:is([type=radio],[type=checkbox]):not(.ra-x):disabled{opacity:.5;cursor:default}
/* A host's form styles (antd's .ant-form input[type=radio]:focus) put a square focus shadow on our radios and checkboxes: none here (more specific than theirs on purpose). Keyboard focus shows on the option's row for a radio, as a ring for a checkbox. */
.ra-chat input:is([type=radio],[type=checkbox]):focus:not(.ra-x){box-shadow:none;outline:0}
.ra-chat input[type=checkbox]:focus-visible:not(.ra-x){outline:2px solid var(--ra-accent);outline-offset:1px}
.ra-opt:has(input:focus-visible){border-color:var(--ra-accent)}
.ra-q .ra-opt>div,.ra-q .ra-opt>span{flex:1;min-width:0}
.ra-q .ra-opt small{display:block;color:var(--ra-fg-muted);font-size:12px}
.ra-q .ra-field{border:1px solid var(--ra-border);border-radius:6px;padding:6px 10px;background:var(--ra-bg);width:100%;font-size:14px}
.ra-q .ra-field:focus{border-color:var(--ra-accent)}
.ra-q .ra-field.bad{border-color:var(--ra-red)}
.ra-q .ra-form{display:flex;flex-direction:column;gap:8px;margin:2px 0 4px}
.ra-q .ra-ff{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--ra-fg-muted)}
.ra-q textarea.ra-field{min-height:96px;max-height:200px;resize:vertical}
.ra-q .ra-qtabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;margin-top:-2px}
.ra-q .ra-qtabs::-webkit-scrollbar{display:none}
.ra-q .ra-qtab{flex:none;display:inline-flex;align-items:center;gap:4px;max-width:11em;height:24px;padding:0 9px;border-radius:12px;border:1px solid var(--ra-border);background:var(--ra-bg);font-size:12px;color:var(--ra-fg-muted)}
.ra-q .ra-qtab>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ra-q .ra-qtab:hover{background:var(--ra-muted)}
.ra-q .ra-qtab.done{color:var(--ra-fg)}
.ra-q .ra-qtab.done::before{content:"\\2713";color:var(--ra-accent);font-weight:600}
.ra-q .ra-qtab.cur{border-color:var(--ra-accent);color:var(--ra-fg)}
.ra-q .ra-qpane{display:flex;flex-direction:column;gap:8px}
.ra-q .ra-qq{font-size:14px;white-space:pre-wrap}
.ra-q .ra-opt.on{border-color:var(--ra-accent)}
.ra-q .ra-opts.bad .ra-opt{border-color:var(--ra-red)}
.ra-q .ra-switch{display:inline-flex;align-items:center;gap:8px;font-size:14px;color:var(--ra-fg);cursor:pointer;align-self:flex-start}
.ra-chat input.ra-sw{appearance:none;-webkit-appearance:none;box-sizing:border-box;position:relative;flex:none;width:34px;height:20px;margin:0;padding:0;border:0;border-radius:10px;background:color-mix(in srgb,var(--ra-fg-muted) 45%,transparent);cursor:pointer;transition:background-color .15s}
.ra-chat input.ra-sw::before{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s}
.ra-chat input.ra-sw:checked{background:var(--ra-accent)}
.ra-chat input.ra-sw:checked::before{transform:translateX(14px)}
.ra-chat input.ra-sw:focus{outline:0;box-shadow:none}
.ra-chat input.ra-sw:focus-visible{outline:2px solid var(--ra-accent);outline-offset:2px}
.ra-q .ra-ff .ra-switch{margin-top:2px}
.ra-q input.ra-field:is([type=date],[type=datetime-local]){min-height:32px}
.ra-chat[data-scheme=dark] .ra-q input.ra-field:is([type=date],[type=datetime-local]){color-scheme:dark}
.ra-chat[data-scheme=light] .ra-q input.ra-field:is([type=date],[type=datetime-local]){color-scheme:light}
.ra-btns{display:flex;justify-content:flex-end;gap:8px}
.ra-cbody{margin:2px 0 10px;max-height:min(60vh,560px);overflow:auto;min-width:0}
.ra-status{font-size:14px;color:var(--ra-fg-muted);padding:4px 0}
.ra-comp{flex-shrink:0;padding:8px 0 14px}
.ra-alert{font-size:14px;color:var(--ra-red);margin-bottom:8px;white-space:pre-wrap}
.ra-queue{background:var(--ra-muted);border-radius:12px;margin:0 6px 8px;font-size:13px;overflow:hidden}
.ra-queue .ra-qr{display:flex;align-items:center;gap:8px;padding:8px 8px 8px 14px;min-height:36px;box-sizing:border-box}
.ra-queue .ra-qr+.ra-qr{border-top:1px solid color-mix(in srgb,var(--ra-border) 70%,transparent)}
.ra-queue .ra-qn{flex:none;color:var(--ra-fg);font-weight:500}
.ra-queue .ra-qt{flex:1;min-width:0;color:var(--ra-fg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-queue .ra-qt b{font-weight:500;color:var(--ra-fg-muted);margin-right:4px}
.ra-queue .ra-qk{flex:none;font-size:10.5px;line-height:16px;padding:0 6px;border-radius:999px;background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-queue .ra-qa{flex:none;display:inline-flex;gap:2px}
.ra-queue .ra-qa button,.ra-queue .ra-qtog{width:28px;height:28px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;color:var(--ra-fg-muted)}
.ra-queue .ra-qa button:hover,.ra-queue .ra-qtog:hover{background:var(--ra-panel);color:var(--ra-fg)}
.ra-queue .ra-qhd{cursor:pointer}
.ra-queue .ra-qtog svg{transition:transform .15s}
.ra-queue.open .ra-qtog svg{transform:rotate(180deg)}
.ra-queue .ra-qlist .ra-qr{padding-left:14px}
.ra-box{position:relative;border:1px solid var(--ra-border);border-radius:12px;padding:8px 10px 6px;background:var(--ra-panel);box-shadow:var(--ra-shadow)}
.ra-box:focus-within{border-color:color-mix(in srgb,var(--ra-fg) 28%,transparent)}
.ra-box textarea{resize:none;height:calc(3em + 8px);overflow-y:auto;padding:2px 4px;line-height:1.5;display:block}
/* A host's generic focus rule (textarea:focus-visible{outline…}) must not draw a square inside the rounded box: the box shows focus. */
.ra-chat .ra-box textarea:focus,.ra-chat .ra-box textarea:focus-visible{outline:none;box-shadow:none;background:transparent}
.ra-chat[data-asking="1"] .ra-box textarea,.ra-chat[data-short="1"] .ra-box textarea{height:1.6em}
.ra-chat[data-short="1"] .ra-bar .ra-hint{display:none}
.ra-chat[data-asking="1"] .ra-ask{max-height:70%}
.ra-timgs{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.ra-timgs img{max-width:100%;max-height:180px;border-radius:6px;border:1px solid var(--ra-border);display:block}
.ra-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;min-height:32px}
.ra-bar .ra-hint{font-size:12px;color:var(--ra-fg-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;letter-spacing:.01em}
.ra-kbd{display:inline-block;font:11px/1.4 var(--ra-mono);border:1px solid var(--ra-border);border-bottom-width:2px;border-radius:4px;padding:0 4px;background:var(--ra-muted);color:var(--ra-fg)}
/* The action area keeps the send/stop button's height while it is hidden, so the composer does not grow when one appears. */
.ra-bar .ra-acts{display:flex;gap:6px;align-items:center;min-height:30px}
/* Send: a quiet ↵ in the toolbar, there only while something can be sent. */
.ra-chat .ra-send{width:30px;height:30px;border-radius:8px;color:var(--ra-fg);display:inline-flex;align-items:center;justify-content:center}
.ra-chat .ra-send:hover{background:var(--ra-muted)}
.ra-chat .ra-stop{width:30px;height:30px;border-radius:8px;color:var(--ra-fg);display:inline-flex;align-items:center;justify-content:center}
.ra-chat .ra-stop:hover{background:var(--ra-muted)}
.ra-cmds{position:absolute;left:0;right:0;bottom:calc(100% + 6px);z-index:5;background:var(--ra-panel);border:1px solid var(--ra-border);border-radius:6px;box-shadow:var(--ra-shadow-md);padding:4px;max-height:260px;overflow:auto}
.ra-cmds button{display:flex;gap:8px;align-items:center;width:100%;text-align:left;padding:6px 8px;border-radius:4px;font-size:13px}
.ra-cmds button:hover,.ra-cmds button.ra-cur{background:var(--ra-muted)}
.ra-cmds .ra-cn{font:600 14px var(--ra-mono)}
.ra-cmds .ra-ca{font:12px var(--ra-mono);color:var(--ra-fg-muted);margin-left:-4px}
.ra-cmds .ra-cd{font-size:12px;color:var(--ra-fg-muted);flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-chat .ra-attach{width:28px;height:28px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;color:var(--ra-fg-muted);margin-right:4px}
.ra-chat .ra-attach:hover{background:var(--ra-muted);color:var(--ra-fg)}
.ra-bar .ra-left{display:flex;align-items:center;min-width:0}
.ra-bar .ra-left>.ra-host{flex:none;margin-right:6px}
.ra-chat .ra-cbtn{flex:none;height:28px;border-radius:6px;display:inline-flex;align-items:center;gap:5px;padding:0 8px;margin-right:6px;font-size:12px;color:var(--ra-fg-muted);white-space:nowrap}
.ra-chat .ra-cbtn.icon{width:28px;padding:0;justify-content:center}
.ra-chat .ra-cbtn:hover:not(:disabled){background:var(--ra-muted);color:var(--ra-fg)}
.ra-chat .ra-cbtn svg{width:15px;height:15px}
.ra-chat .ra-cbtn.ra-web.on{background:var(--ra-accent-subtle);color:var(--ra-accent-fg)}
.ra-files{display:flex;flex-wrap:wrap;gap:6px;padding:0 0 6px}
.ra-chip{display:inline-flex;align-items:center;gap:10px;max-width:min(100%,340px);height:44px;border:1px solid var(--ra-border);border-radius:12px;padding:0 12px 0 10px;font-size:14px;background:var(--ra-panel);white-space:nowrap}
.ra-chip img{width:30px;height:30px;object-fit:cover;border-radius:6px;flex:none}
.ra-chip .ra-ext{flex:none;font:600 11px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;letter-spacing:.02em;color:var(--ra-fg-muted);border:1px solid var(--ra-border);border-radius:7px;padding:5px 6px;text-transform:uppercase;min-width:34px;text-align:center}
.ra-chip .ra-cn{display:inline-flex;min-width:0;flex:0 1 auto;color:var(--ra-fg)}
.ra-chip .ra-cn .st{min-width:0;overflow:hidden;text-overflow:ellipsis}
.ra-chip .ra-cn .ex{flex:none}
.ra-chip small{flex:none;color:var(--ra-fg-muted);font-size:13px}
.ra-chip button{flex:none;width:20px;height:20px;border-radius:6px;color:var(--ra-fg-muted);display:inline-flex;align-items:center;justify-content:center}
.ra-chip button:hover{background:var(--ra-muted);color:var(--ra-fg)}
.ra-user .ra-files{justify-content:flex-end;padding:0;margin-top:8px}
.ra-chip-link{cursor:pointer}
.ra-ctx{height:36px;gap:8px;padding:0 8px 0 10px;font-size:13px}
.ra-ctxi{display:inline-flex;color:var(--ra-accent-fg);flex:none}
.ra-chip-link:hover{border-color:color-mix(in srgb,var(--ra-fg) 25%,transparent);background:var(--ra-subtle)}
.ra-drop{position:absolute;inset:0;z-index:8;display:none;align-items:center;justify-content:center;background:color-mix(in srgb,var(--ra-accent) 8%,transparent);border:2px dashed var(--ra-accent);border-radius:8px;color:var(--ra-accent-fg);font-weight:600;pointer-events:none}
.ra-chat[data-drop="1"] .ra-drop{display:flex}
/* How full the context is: a ring in the header; its panel has the numbers and the spending. */
.ra-head .ra-usebtn{padding:0 8px}
.ra-ring{width:18px;height:18px;display:block}
.ra-ring circle{fill:none;stroke-width:4}
.ra-use{padding:14px 16px 12px;width:min(320px,calc(100% - 24px))}
.ra-use .ra-uh{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.ra-use .ra-uh span{font-size:13px;font-weight:600}
.ra-use .ra-uh b{font-size:22px;font-weight:600;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ra-use .ra-ubar{height:6px;border-radius:999px;background:var(--ra-muted);overflow:hidden;margin:8px 0 6px}
.ra-use .ra-ubar i{display:block;height:100%;border-radius:inherit;background:var(--ra-accent);transition:width .3s}
.ra-use.mid .ra-ubar i{background:var(--ra-warn-fg)}
.ra-use.hi .ra-ubar i{background:var(--ra-red)}
.ra-use .ra-usub{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--ra-fg-muted);font-variant-numeric:tabular-nums}
.ra-use .ra-usub span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ra-use .ra-ugrid{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin:14px 0 4px;padding-top:12px;border-top:1px solid var(--ra-border)}
.ra-use .ra-ugrid div{display:flex;flex-direction:column;gap:2px;min-width:0}
.ra-use .ra-ugrid small{font-size:11px;color:var(--ra-fg-muted)}
.ra-use .ra-ugrid b{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ra-use .ra-unote{font-size:11.5px;color:var(--ra-fg-muted);line-height:1.5;margin-top:10px}
.ra-use .ra-mf{margin-top:10px;padding-top:8px}
.ra-ring .tr{stroke:var(--ra-border)}
.ra-ring .pr{stroke:var(--ra-accent);stroke-linecap:round;transition:stroke-dashoffset .3s}
.ra-ring.mid .pr{stroke:var(--ra-warn-fg)}
.ra-ring.hi .pr{stroke:var(--ra-red)}
.ra-warn{display:inline-flex;align-items:center;gap:8px;max-width:100%;padding:5px 6px 5px 10px;border:1px solid var(--ra-warn-border);background:var(--ra-warn-bg);color:var(--ra-warn-fg);border-radius:8px;font-size:12.5px;font-weight:500;line-height:1.4}
.ra-warn>span{min-width:0}
.ra-chat .ra-warn .ra-btn{height:22px;padding:0 8px;font-size:12px;border-color:var(--ra-warn-border);background:transparent;color:inherit}
.ra-chat .ra-warn .ra-btn:hover{background:var(--ra-warn-border)}
.ra-modal{position:absolute;inset:0;z-index:9;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.4);padding:16px}
.ra-modal .ra-dlg{width:min(420px,100%);background:var(--ra-panel);border:1px solid var(--ra-border);border-radius:10px;box-shadow:var(--ra-shadow-md);padding:16px;display:flex;flex-direction:column;gap:10px}
.ra-modal .ra-dt{font-size:15px;font-weight:600}
.ra-modal .ra-dm{font-size:14px;color:var(--ra-fg-muted);white-space:pre-wrap}
.ra-modal .ra-btns{margin-top:4px}
.ra-toasts{position:absolute;top:10px;left:50%;transform:translateX(-50%);z-index:7;display:flex;flex-direction:column;gap:6px;pointer-events:none;max-width:calc(100% - 32px)}
.ra-toast{background:#18181b;color:#fff;font-size:13px;padding:8px 14px;border-radius:8px;box-shadow:var(--ra-shadow-md);white-space:pre-wrap;word-break:break-word}
.ra-toast.warning{background:#d97706}.ra-toast.error{background:#dc2626}
` + SELECT_CSS;

/**
 * Gives a page's own `<select>` the chat's dropdown: the select stays (hidden) and in step — its
 * `value` and `change` work as before — and a selectBox shows in its place. `host` positions the
 * list (a positioned element with the class `ra-ui`, or the chat's root).
 */
export function enhanceSelect(select: HTMLSelectElement, host: HTMLElement, opts: { filterAt?: number; filterLabel?: string } = {}): SelectBox & { destroy(): void } {
  injectStyles();
  const read = () => Array.from(select.options).map((o) => ({ value: o.value, label: o.textContent ?? o.value }));
  const box = selectBox(host, { options: read(), value: select.value, ...opts });
  const display = select.style.display;
  select.style.display = "none";
  select.after(box.el);
  box.el.addEventListener("change", () => {
    if (select.value === box.value) return;
    select.value = box.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  // Code that sets the select (or its options) is followed.
  const watcher = new MutationObserver(() => { box.setOptions(read()); box.value = select.value; });
  watcher.observe(select, { childList: true, subtree: true, characterData: true });
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  if (desc?.set && desc.get) {
    Object.defineProperty(select, "value", { configurable: true, get() { return desc.get!.call(this); }, set(v: string) { desc.set!.call(this, v); box.value = desc.get!.call(this); } });
  }
  return Object.assign(box, {
    /** Puts the select back as it was: the dropdown goes, nothing watches the select any more. */
    destroy() {
      box.close();
      watcher.disconnect();
      delete (select as { value?: unknown }).value;   // the prototype's accessor again
      select.style.display = display;
      box.el.remove();
    },
  });
}

function injectStyles(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const s = document.createElement("style");
  s.id = STYLE_ID;
  s.textContent = CSS;
  // First in <head>, so a host stylesheet's rules of equal weight come later and win.
  document.head.prepend(s);
}

/* ------------------------------------------------------------------ */
/* DOM helpers and icons (lucide outlines, inline)                     */
/* ------------------------------------------------------------------ */

const TOOL_ICON: Record<string, () => string> = {
  read_file: I.fileText, write_file: I.filePlus, edit_file: I.filePen, delete_file: I.fileX, list_files: I.folderOpen,
  search_files: I.search, run_js: I.braces, ask_user: I.message, web_search: I.search, web_fetch: I.globe,
};

/** Text of a message's content; images are listed as `<img>` elements by the caller. */
function textOfContent(content: string | ContentPart[] | null | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text").map((p) => p.text).join("\n");
}

function imagesOf(content: string | ContentPart[] | null | undefined): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((p) => (p.type === "image_url" ? [p.image_url.url] : []));
}

/** One-line summary of a call's arguments: the path, the pattern, the question, else the first value. */
function summarizeArgs(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return typeof args === "string" ? args.slice(0, 80) : "";
  const a = args as Record<string, unknown>;
  const path = typeof a.path === "string" ? a.path : undefined;
  if (name === "search_files") return `${String(a.pattern ?? "")}${path ? ` in ${path}` : ""}`;
  if (name === "run_js") return String(a.code ?? "").split("\n").find((l) => l.trim() && !l.trim().startsWith("//"))?.trim().slice(0, 80) ?? "";
  if (name === "ask_user") { const q = a.questions; return Array.isArray(q) && q[0] && typeof q[0] === "object" ? String((q[0] as { question?: string }).question ?? "") : ""; }
  if (path) return path;
  const first = Object.values(a)[0];
  return first === undefined ? "" : (typeof first === "string" ? first : JSON.stringify(first)).slice(0, 80);
}

type ToolKind = "Read" | "List" | "Search" | "Write" | "Edit" | "Delete" | "Run" | "Ask" | "Web" | "Browse" | "Other";
const TOOL_KIND: Record<string, ToolKind> = {
  read_file: "Read", list_files: "List", search_files: "Search", write_file: "Write", edit_file: "Edit", delete_file: "Delete", run_js: "Run", ask_user: "Ask", web_search: "Web", web_fetch: "Browse",
};
const pathArg = (args: unknown): string | undefined => (args && typeof args === "object" && typeof (args as { path?: unknown }).path === "string" ? (args as { path: string }).path : undefined);

/** The status a saved tool result stands for, as the live card showed it. */
function statusOfResult(text: string): ToolStatus {
  if (text.startsWith("Skipped")) return "skipped";
  if (text.startsWith("The user declined")) return "declined";
  if (text.includes("Do not retry it another way")) return "blocked";
  if (/^Error|^Tool call "[^"]*" was not executed/.test(text)) return "error";
  return "ok";
}

/** An amount of money in `currency` (the model's price currency; USD when unknown). */
function fmtCost(amount: number, currency?: string): string {
  const sym = currencySymbol(currency);
  if (amount === 0) return `${sym}0`;
  if (amount < 0.001) return `${sym}${amount.toFixed(5)}`;
  if (amount < 0.1) return `${sym}${amount.toFixed(4)}`;
  return `${sym}${amount.toFixed(3)}`;
}
function currencySymbol(currency?: string): string {
  const c = (currency || "USD").toUpperCase();
  return c === "USD" ? "$" : c === "CNY" || c === "JPY" ? "¥" : c === "EUR" ? "€" : c === "GBP" ? "£" : `${c} `;
}
/** A unit price: up to four significant digits, no trailing zeros. */
function fmtPrice(amount: number, currency?: string): string {
  return `${currencySymbol(currency)}${Number(amount.toPrecision(4))}`;
}
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function relTime(ts: number, t: Strings): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return t.justNow;
  if (s < 3600) return t.minutesAgo.replace("{n}", String(Math.floor(s / 60)));
  if (s < 86400) return t.hoursAgo.replace("{n}", String(Math.floor(s / 3600)));
  return clockTime(ts);
}
/** "18:00" today, "10/31 18:00" earlier this year, else with the year. */
function clockTime(ts: number): string {
  const d = new Date(ts), now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}
const tsOf = (m: ChatMessage | undefined): number | undefined => (m as (ChatMessage & { ts?: number }) | undefined)?.ts;

/** The directory's work files at one moment (what rewinding restores): skills and mounts are left out, big files too. */
interface Checkpoint {
  at: number;
  files: Array<{ path: string; contentType?: string; data: string | Uint8Array }>;
  partial: boolean;
  /** Files that existed but were too big for the snapshot: a restore leaves them alone. */
  skipped?: string[];
}
const CKPT_FILE_MAX = 2 * 1024 * 1024;
const CKPT_TOTAL_MAX = 32 * 1024 * 1024;
/** Snapshots kept per directory (the newest user messages); older ones are deleted. */
const CKPT_KEEP = 30;
const ckptKey = (ts: number) => `ckpt:${ts}`;
const CKPT_INDEX = "ckpt:index";
async function takeCheckpoint(ws: Workspace, ts: number): Promise<void> {
  const files: Checkpoint["files"] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const f of await ws.list("/")) {
    if (ws.isSkillPath(f.path) || ws.mountOf(f.path)) continue;
    if (f.size > CKPT_FILE_MAX || total + f.size > CKPT_TOTAL_MAX) { skipped.push(f.path); continue; }
    const r = await ws.read(f.path);
    files.push({ path: f.path, contentType: r.contentType, data: r.data });
    total += f.size;
  }
  await ws.putData(ckptKey(ts), { at: ts, files, partial: skipped.length > 0, skipped } satisfies Checkpoint);
  const index = [...((await ws.getData<number[]>(CKPT_INDEX)) ?? []).filter((t) => t !== ts), ts].sort((a, b) => a - b);
  for (const old of index.splice(0, Math.max(0, index.length - CKPT_KEEP))) await ws.deleteData(ckptKey(old));
  await ws.putData(CKPT_INDEX, index);
}
/** Drops the snapshots of messages sent after `ts` (they were rewound away). */
async function dropCheckpointsAfter(ws: Workspace, ts: number): Promise<void> {
  const index = (await ws.getData<number[]>(CKPT_INDEX)) ?? [];
  for (const t of index.filter((t) => t > ts)) await ws.deleteData(ckptKey(t));
  await ws.putData(CKPT_INDEX, index.filter((t) => t <= ts));
}
/** The app's own state at a message (renderChat `rewindState`), kept per directory like the file snapshots. */
interface HostState { at: number; value: unknown }
const hostKey = (ts: number) => `hoststate:${ts}`;
const HOST_INDEX = "hoststate:index";
async function takeHostState(ws: Workspace, ts: number, value: unknown): Promise<void> {
  await ws.putData(hostKey(ts), { at: ts, value } satisfies HostState);
  const index = [...((await ws.getData<number[]>(HOST_INDEX)) ?? []).filter((t) => t !== ts), ts].sort((a, b) => a - b);
  for (const old of index.splice(0, Math.max(0, index.length - CKPT_KEEP))) await ws.deleteData(hostKey(old));
  await ws.putData(HOST_INDEX, index);
}
async function dropHostStatesAfter(ws: Workspace, ts: number): Promise<void> {
  const index = (await ws.getData<number[]>(HOST_INDEX)) ?? [];
  for (const t of index.filter((t) => t > ts)) await ws.deleteData(hostKey(t));
  await ws.putData(HOST_INDEX, index.filter((t) => t <= ts));
}
async function restoreCheckpoint(ws: Workspace, c: Checkpoint): Promise<void> {
  const keep = new Set([...c.files.map((f) => f.path), ...(c.skipped ?? [])]);
  for (const f of await ws.list("/")) {
    if (ws.isSkillPath(f.path) || ws.mountOf(f.path) || keep.has(f.path)) continue;
    // Snapshots from before `skipped` was recorded: a big file may not have been in it; leave it.
    if (!c.skipped && c.partial && f.size > CKPT_FILE_MAX) continue;
    await ws.delete(f.path);
  }
  for (const f of c.files) await ws.write(f.path, f.data, f.contentType);
}

const MAX_ATTACHMENT = 20 * 1024 * 1024;
const MAX_IMAGE_PART = 8 * 1024 * 1024;
/** A video sent inline (as a data URL) at most this big. */
const MAX_VIDEO_PART = 25 * 1024 * 1024;
const MAX_INLINE_TEXT = 64 * 1024;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|sh|bash|zsh|sql|ini|cfg|conf|log|env|svg|tex|rst)$/i;
const ATTACH_MARK = "[attachments]";
/** A text part of a message that came from the host (`addContext`): its first line names it, the rest is what the model reads. */
const CONTEXT_MARK = "[context] ";
/**
 * A user message's text parts. A message kept as one string (a host that
 * saves conversations as text joins the parts with newlines) is split back
 * where the chat's own parts begin: context items, the attachment list,
 * inlined files.
 */
function textPartsOf(content: string | ContentPart[] | null | undefined): string[] {
  if (Array.isArray(content)) return content.filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text").map((p) => p.text);
  if (typeof content !== "string") return [];
  if (!content.includes(CONTEXT_MARK) && !content.includes(ATTACH_MARK) && !content.includes("<file name=")) return [content];
  const parts: string[] = [];
  let cur: string[] = [], inFile = false;
  for (const line of content.split("\n")) {
    if (!inFile && (line.startsWith(CONTEXT_MARK) || line.startsWith(ATTACH_MARK) || line.startsWith("<file name=")) && cur.length) { parts.push(cur.join("\n")); cur = []; }
    cur.push(line);
    // An inlined file's own lines never start a part.
    if (!inFile && line.startsWith("<file name=")) inFile = !line.endsWith("</file>");
    else if (inFile && line === "</file>") inFile = false;
  }
  if (cur.length) parts.push(cur.join("\n"));
  return parts;
}
/** One line of the attachment list: `- <path or name> (<type>, <size>)[ — note]`; the name may hold parentheses. */
function parseAttachLine(line: string): { ref: string; type: string; size: string } | null {
  const m = /^- (.+) \(([^()]*)\)(?: — .*)?$/.exec(line);
  if (!m) return null;
  const [type = "", size = ""] = m[2]!.split(/,\s*/);
  return { ref: m[1]!, type, size };
}
/** What the user typed for a message: the slash command as written, not its expansion. */
const typedOf = (m: ChatMessage | undefined): string | undefined => (m as { typed?: string } | undefined)?.typed;
/** Added to the agent's instructions when it has a directory: how to hand a file to the user. */
const linksHint = (uploads: string) => `When you create or change a file for the user, name its absolute path in backticks (for example \`/index.html\`); in the chat that path becomes a link that opens the file. Files the user attaches arrive under ${uploads}.`;
const attachHint = (uploads: string) => `Files the user attaches arrive under ${uploads}.`;
const filesHint = (uploads: string) => `The user can browse, edit and download every file of the directory from the chat's Files panel. When you create or change a file for the user, name its absolute path in backticks (for example \`${uploads}/report.csv\`); in the chat that path becomes a link that opens the file, with a download button. Files the user attaches arrive under ${uploads}.`;

/** A file the user attached: read once, saved to the directory (or inlined) when the message is sent. */
interface Attachment { file: File; name: string; bytes: Uint8Array; text: string | null; image: boolean; preview: string | null; chip: HTMLElement; /** Already in the directory at this path (re-attached by a rewind): reused, not copied. */ path?: string }

/** Text when the type or extension says so, or when the first 8 KB hold no NUL byte and decode as UTF-8. */
function decodeText(file: File, bytes: Uint8Array): string | null {
  const typed = /^text\//.test(file.type) || /json|xml|javascript|yaml|csv|svg/.test(file.type) || TEXT_EXT.test(file.name);
  if (!typed) { const head = bytes.subarray(0, 8192); for (const b of head) if (b === 0) return null; }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

function safeName(name: string): string {
  const base = name.replace(/^.*[\\/]/, "").replace(/[\u0000-\u001f]/g, "").trim() || "file";
  return base.length > 120 ? base.slice(-120) : base;
}

/* ------------------------------------------------------------------ */
/* Inline dialogs                                                      */
/* ------------------------------------------------------------------ */

interface Pending { card: HTMLElement; cancel: () => void }

/** `AgentUI` whose questions are cards above the composer and whose notices are toasts in the chat. */
function inlineUI(askArea: HTMLElement, toasts: HTMLElement, t: Strings, onChange: () => void): AgentUI & { cancelAll(all?: boolean): void; park(): HTMLElement[]; restore(cards: HTMLElement[]): void } {
  const pending = new Set<Pending>();
  const open = <T,>(build: (card: HTMLElement, done: (v: T) => void) => void, cancelValue: T, signal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolve) => {
      if (signal?.aborted) { resolve(cancelValue); return; }
      const card = h("section", "ra-q");
      let entry: Pending;
      // A stopped run takes its question away as if dismissed.
      const onAbort = () => entry.cancel();
      const done = (v: T) => { signal?.removeEventListener("abort", onAbort); pending.delete(entry); card.remove(); onChange(); resolve(v); };
      entry = { card, cancel: () => done(cancelValue) };
      signal?.addEventListener("abort", onAbort, { once: true });
      card.addEventListener("keydown", (e) => { if (e.key === "Escape" && !(e as KeyboardEvent).isComposing) { e.preventDefault(); e.stopPropagation(); entry.cancel(); } });
      build(card, done);
      pending.add(entry);
      askArea.append(card);
      onChange();
      const focus = card.querySelector<HTMLElement>("input,textarea,button.solid,button");
      queueMicrotask(() => focus?.focus());
    });
  const head = (card: HTMLElement, title: string, message?: string) => {
    if (title) card.append(h("div", "ra-qt", title));
    if (message) card.append(h("div", "ra-qm", message));
  };
  const btn = (label: string, cls: string, onClick: () => void) => { const b = h("button", "ra-btn xs " + cls, label); b.type = "button"; b.addEventListener("click", onClick); return b; };

  /**
   * The input of a field that is not a choice: a text, number, date or date-and-time box, a text area
   * (`textarea`, Enter makes a new line) or a switch (`boolean`). `raw` is what it holds now (a switch's
   * state, a box's text); `boxValue` turns that into the answer.
   */
  const boxFor = (f: FormField, initial: string | boolean, onChange: () => void): { el: HTMLElement; focus: HTMLElement; raw: () => string | boolean } => {
    if (f.type === "boolean") {
      const label = h("label", "ra-switch");
      // ra-x: not the chat's checkbox look; this one is a switch.
      const input = h("input", "ra-x ra-sw"); input.type = "checkbox"; input.setAttribute("role", "switch"); input.name = f.name;
      input.checked = initial === true;
      const state = h("span", "", input.checked ? t.swOn : t.swOff);
      input.addEventListener("change", () => { state.textContent = input.checked ? t.swOn : t.swOff; onChange(); });
      label.append(input, state);
      return { el: label, focus: input, raw: () => input.checked };
    }
    const area = f.type === "textarea";
    const input = area ? h("textarea", "ra-field") : h("input", "ra-field");
    if (input instanceof HTMLInputElement) {
      input.type = f.type === "number" ? "number" : f.type === "date" ? "date" : f.type === "datetime" ? "datetime-local" : "text";
      if (f.type === "number") input.step = "any";
    }
    input.name = f.name;
    if (f.placeholder) input.placeholder = f.placeholder;
    input.value = typeof initial === "string" ? initial : "";
    input.addEventListener("input", () => { input.classList.remove("bad"); onChange(); });
    return { el: input, focus: input, raw: () => input.value };
  };
  /** A box's answer: undefined when empty, NaN for a number that does not parse, a switch's true or false. */
  const boxValue = (f: FormField, raw: string | boolean): string | number | boolean | undefined => {
    if (typeof raw === "boolean") return raw;
    const text = f.type === "textarea" ? raw.replace(/\s+$/, "") : raw.trim();
    if (!text) return undefined;
    return f.type === "number" ? Number(text) : text;
  };
  /** A field's starting value for its box: a switch's on or off, a box's text. */
  const startOf = (f: FormField): string | boolean => (f.type === "boolean" ? f.initial === true || f.initial === "true" : f.initial !== undefined && typeof f.initial !== "boolean" ? String(f.initial) : "");

  /**
   * A form with a choice in it, asked one question at a time: tabs on top (done ones ticked, any can be
   * gone back to), a single choice answered by a click moves on, and the last question's button sends
   * every answer together. Keys: 1–9 pick, Enter goes on, ←/→ change question, Escape skips the lot.
   */
  const stepForm = (card: HTMLElement, fields: FormField[], okLabel: string | undefined, done: (v: FormValues | null) => void) => {
    const OTHER = "__other__";
    const n = fields.length;
    const isChoice = (f: FormField) => !!f.options?.length;
    // A choice must be answered unless it says otherwise; a box only when it says so (as in the plain form).
    const required = (f: FormField) => (isChoice(f) ? f.required !== false : !!f.required);
    const state = fields.map((f) => ({ picked: [] as string[], other: "", raw: startOf(f) }));
    /** A question's answer now; undefined when it has none. */
    const valueOf = (i: number): string | number | boolean | string[] | undefined => {
      const f = fields[i]!, s = state[i]!;
      if (isChoice(f)) {
        const vals = s.picked.map((v) => (v === OTHER ? s.other.trim() : v)).filter(Boolean);
        return vals.length ? (f.multi ? vals : vals[0]) : undefined;
      }
      return boxValue(f, s.raw);
    };
    const valid = (i: number) => {
      const v = valueOf(i);
      if (typeof v === "number" && !Number.isFinite(v)) return false;
      // "Other" picked with nothing typed is not an answer.
      if (state[i]!.picked.includes(OTHER) && !state[i]!.other.trim()) return false;
      return v !== undefined || !required(fields[i]!);
    };
    let cur = 0;
    const tabs = h("div", "ra-qtabs");
    const tabEls = fields.map((f, i) => {
      const b = h("button", "ra-qtab"); b.type = "button";
      const label = f.label ?? f.name;
      b.append(h("span", "", label)); b.title = label;
      b.addEventListener("click", () => go(i));
      tabs.append(b);
      return b;
    });
    const pane = h("div", "ra-qpane");
    const row = h("div", "ra-btns");
    const prevBtn = btn(t.prev, "ghost", () => go(cur - 1));
    const nextBtn = btn(t.next, "solid", () => next());
    row.append(btn(t.skip, "ghost", () => done(null)), prevBtn, nextBtn);
    if (n > 1) card.append(tabs);
    card.append(pane, row);

    const sync = () => {
      tabEls.forEach((b, i) => { b.classList.toggle("cur", i === cur); b.classList.toggle("done", valueOf(i) !== undefined && valid(i)); });
      prevBtn.style.display = cur > 0 ? "" : "none";
      nextBtn.textContent = cur === n - 1 ? okLabel ?? t.submit : t.next;
      pane.querySelectorAll(".bad").forEach((e) => e.classList.remove("bad"));
    };
    const flag = () => {
      const s = state[cur]!;
      const target = s.picked.includes(OTHER) ? pane.querySelector<HTMLElement>("input.ra-field") : pane.querySelector<HTMLElement>(".ra-opts,.ra-field");
      target?.classList.add("bad");
      if (target instanceof HTMLInputElement) target.focus();
    };
    const go = (i: number) => {
      if (i < 0 || i >= n || i === cur) return;
      cur = i;
      render();
      tabEls[i]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    };
    const next = () => {
      if (!valid(cur)) { flag(); return; }
      if (cur < n - 1) { go(cur + 1); return; }
      const first = fields.findIndex((_, k) => !valid(k));
      if (first >= 0) { go(first); flag(); return; }
      const out: FormValues = {};
      fields.forEach((f, k) => { const v = valueOf(k); if (v !== undefined) out[f.name] = v; });
      done(out);
    };
    const optionText = (o: SelectOption) => { const text = h("div"); text.append(h("span", "", o.label ?? o.value)); if (o.description) text.append(h("small", "", o.description)); return text; };

    const render = () => {
      pane.replaceChildren();
      const f = fields[cur]!, s = state[cur]!;
      pane.append(h("div", "ra-qq", (f.label ?? f.name) + (required(f) && !isChoice(f) && f.type !== "boolean" ? " *" : "")));
      let focus: HTMLElement | null = null;
      if (isChoice(f) && !f.multi && !f.allowOther) {
        // A single choice: a click answers and moves on.
        const list = h("div", "ra-opts");
        for (const o of f.options!) {
          const b = h("button", "ra-opt"); b.type = "button";
          if (s.picked[0] === o.value) { b.classList.add("on"); focus = b; }
          b.append(optionText(o));
          b.addEventListener("click", () => { s.picked = [o.value]; sync(); next(); });
          list.append(b);
        }
        pane.append(list);
        focus ??= list.querySelector("button");
      } else if (isChoice(f)) {
        const list = h("div", "ra-opts");
        const name = "ra_" + Math.random().toString(36).slice(2, 8);
        const inputs: HTMLInputElement[] = [];
        const read = () => { s.picked = inputs.filter((x) => x.checked).map((x) => x.value); sync(); };
        const all: SelectOption[] = f.allowOther ? [...f.options!, { value: OTHER, label: t.other }] : f.options!;
        for (const o of all) {
          const label = h("label", "ra-opt");
          const input = h("input"); input.type = f.multi ? "checkbox" : "radio"; input.name = name; input.value = o.value;
          input.checked = s.picked.includes(o.value);
          input.addEventListener("change", read);
          inputs.push(input);
          label.append(input, optionText(o));
          list.append(label);
        }
        pane.append(list);
        if (f.allowOther) {
          const other = h("input", "ra-field"); other.type = "text"; other.placeholder = t.typeAnswer; other.value = s.other;
          other.addEventListener("focus", () => { const o = inputs.find((x) => x.value === OTHER); if (o && !o.checked) { o.checked = true; read(); } });
          other.addEventListener("input", () => { s.other = other.value; sync(); });
          pane.append(other);
        }
        focus = inputs.find((x) => x.checked) ?? inputs[0] ?? null;
      } else {
        const box: ReturnType<typeof boxFor> = boxFor(f, s.raw, () => { s.raw = box.raw(); sync(); });
        pane.append(box.el);
        focus = box.focus;
      }
      sync();
      if (card.isConnected) queueMicrotask(() => focus?.focus());
    };

    card.addEventListener("keydown", (ev) => {
      const e = ev as KeyboardEvent;
      if (e.isComposing) return;
      const target = e.target as HTMLElement;
      // In a text area Enter is a new line and Cmd/Ctrl+Enter goes on; elsewhere Enter goes on (on a button it is that button's click).
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); next(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (target instanceof HTMLTextAreaElement) return;
      if (e.key === "Enter") { if (!(target instanceof HTMLButtonElement)) { e.preventDefault(); next(); } return; }
      // In a text box every key is the box's; on a radio or checkbox the arrows are its own (they move the pick).
      const onInput = target instanceof HTMLInputElement;
      if (onInput && target.type !== "radio" && target.type !== "checkbox") return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") { if (!onInput) { e.preventDefault(); go(cur + (e.key === "ArrowLeft" ? -1 : 1)); } return; }
      if (/^[1-9]$/.test(e.key)) {
        const opt = pane.querySelectorAll<HTMLElement>(".ra-opt")[Number(e.key) - 1];
        if (opt) { e.preventDefault(); opt.click(); }
      }
    });
    render();
  };

  return {
    confirm: (title, message, opts = {}) => open<boolean>((card, done) => {
      head(card, title, message);
      // The tool's own content (a diff to pick changes in), between the question and its buttons.
      if (opts.body) { try { const b = opts.body(); b.classList.add("ra-cbody"); card.append(b); } catch (err) { console.warn("agent: confirm body failed", err); } }
      const row = h("div", "ra-btns");
      row.append(btn(opts.cancel ?? t.decline, "ghost", () => done(false)));
      const always = opts.always;
      if (always) row.append(btn(always.label, "subtle", () => { try { always.onChoose(); } catch (err) { console.warn("agent: always.onChoose failed", err); } done(true); }));
      row.append(btn(opts.ok ?? t.allow, opts.danger ? "red" : "solid", () => done(true)));
      card.append(row);
    }, false, opts.signal),

    select: (title, options: SelectOption[], opts = {}) => open<string[] | null>((card, done) => {
      head(card, title, opts.message);
      const list = h("div", "ra-opts");
      if (!opts.multi && !opts.allowOther) {
        // Single choice: a click answers.
        for (const o of options) {
          const b = h("button", "ra-opt"); b.type = "button";
          const text = h("div"); text.append(h("span", "", o.label ?? o.value));
          if (o.description) text.append(h("small", "", o.description));
          b.append(text);
          b.addEventListener("click", () => done([o.value]));
          list.append(b);
        }
        card.append(list, (() => { const r = h("div", "ra-btns"); r.append(btn(t.cancel, "ghost", () => done(null))); return r; })());
        return;
      }
      const name = "ra_" + Math.random().toString(36).slice(2, 8);
      const inputs: HTMLInputElement[] = [];
      const add = (o: SelectOption) => {
        const label = h("label", "ra-opt");
        const input = h("input"); input.type = opts.multi ? "checkbox" : "radio"; input.name = name; input.value = o.value;
        inputs.push(input);
        const text = h("div"); text.append(h("span", "", o.label ?? o.value));
        if (o.description) text.append(h("small", "", o.description));
        label.append(input, text);
        list.append(label);
      };
      options.forEach(add);
      let other: HTMLInputElement | null = null;
      if (opts.allowOther) {
        add({ value: "__other__", label: t.other });
        other = h("input", "ra-field"); other.type = "text"; other.placeholder = t.typeAnswer;
        other.addEventListener("focus", () => { const o = inputs.find((i) => i.value === "__other__"); if (o) o.checked = true; });
        list.append(other);
      }
      card.append(list);
      const row = h("div", "ra-btns");
      const pickedNow = () => inputs.filter((i) => i.checked).map((i) => (i.value === "__other__" ? (other?.value.trim() ?? "") : i.value)).filter(Boolean);
      // How many may be picked (several choices only): OK waits until the count fits.
      const min = opts.multi ? opts.min ?? 1 : 1, max = opts.multi ? opts.max : undefined;
      const fits = (n: number) => n >= min && (max === undefined || n <= max);
      const okBtn = btn(t.ok, "solid", () => { const picked = pickedNow(); if (fits(picked.length)) done(picked); });
      if (opts.multi && (opts.min !== undefined || opts.max !== undefined)) {
        const sync = () => { okBtn.disabled = !fits(pickedNow().length); };
        list.addEventListener("change", sync); list.addEventListener("input", sync);
        sync();
      }
      row.append(btn(t.cancel, "ghost", () => done(null)), okBtn);
      card.append(row);
    }, null, opts.signal),

    form: (title, fields: FormField[], opts = {}) => open<FormValues | null>((card, done) => {
      head(card, title, opts.message);
      // With a choice in it: one question at a time.
      if (fields.some((f) => f.options?.length)) { stepForm(card, fields, opts.ok, done); return; }
      const box = h("div", "ra-form");
      const inputs = fields.map((f) => {
        // A switch's label is beside it, a box's above it.
        const label = h(f.type === "boolean" ? "div" : "label", "ra-ff");
        label.append(h("span", "", (f.label ?? f.name) + (f.required && f.type !== "boolean" ? " *" : "")));
        const field = boxFor(f, startOf(f), () => undefined);
        label.append(field.el);
        box.append(label);
        return { f, field };
      });
      const submit = () => {
        const out: FormValues = {};
        for (const { f, field } of inputs) {
          const v = boxValue(f, field.raw());
          const bad = (v === undefined && !!f.required) || (typeof v === "number" && !Number.isFinite(v));
          field.focus.classList.toggle("bad", bad);
          if (bad) { field.focus.focus(); return; }
          if (v !== undefined) out[f.name] = v;
        }
        done(out);
      };
      box.addEventListener("keydown", (ev) => {
        const e = ev as KeyboardEvent;
        if (e.key !== "Enter" || e.isComposing) return;
        // In a text area Enter is a new line; Cmd/Ctrl+Enter sends.
        if (e.target instanceof HTMLTextAreaElement && !e.metaKey && !e.ctrlKey) return;
        e.preventDefault(); submit();
      });
      card.append(box);
      const row = h("div", "ra-btns");
      row.append(btn(t.cancel, "ghost", () => done(null)), btn(opts.ok ?? t.submit, "solid", submit));
      card.append(row);
    }, null, opts.signal),

    input: (title, opts = {}) => open<string | null>((card, done) => {
      head(card, title, opts.message);
      const field = opts.multiline ? h("textarea", "ra-field") : h("input", "ra-field");
      if (!opts.multiline) (field as HTMLInputElement).type = "text";
      if (opts.placeholder) field.placeholder = opts.placeholder;
      if (opts.initial) field.value = opts.initial;
      field.addEventListener("keydown", (ev) => {
        const e = ev as KeyboardEvent;
        if (e.key === "Enter" && !e.isComposing && (!opts.multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); done(field.value); }
      });
      card.append(field);
      const row = h("div", "ra-btns");
      row.append(btn(t.cancel, "ghost", () => done(null)), btn(t.submit, "solid", () => done(field.value)));
      card.append(row);
    }, null, opts.signal),

    notify(message, level = "info") {
      const el = h("div", "ra-toast " + level, message);
      toasts.append(el);
      setTimeout(() => el.remove(), level === "error" ? 8000 : 4000);
    },

    /** Declines the questions on screen (`all`: the parked ones of other sessions too). */
    cancelAll(all = false) {
      for (const p of [...pending]) if (all || p.card.isConnected) p.cancel();
    },
    /** Takes the cards on screen out of the DOM, still pending, for the session being left. */
    park() {
      const out: HTMLElement[] = [];
      for (const p of pending) if (p.card.isConnected) { p.card.remove(); out.push(p.card); }
      onChange();
      return out;
    },
    restore(cards) {
      for (const c of cards) askArea.append(c);
      if (cards.length) onChange();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Transcript rows                                                     */
/* ------------------------------------------------------------------ */

type Command = { name: string; description: string; kind: string; /** Built-in: runs on Enter when it takes no argument. */ args?: string; builtin?: boolean };

/** Tools whose `path` is a file of the directory; any other tool says so with `display.file`. */
const FILE_CARD_TOOLS = new Set(["read_file", "write_file", "edit_file"]);
const isFile = async (ws: Workspace, path: string): Promise<boolean> => {
  try { return (await ws.exists(path)) && !(await ws.isFolder(path)); } catch { return false; }
};

interface ToolCard { el: HTMLDetailsElement; name: string; args: unknown; end: HTMLElement; body: HTMLElement; update: HTMLElement | null; result: HTMLElement | null; nested?: HTMLElement }

/** A reply: its body holds thinking, text and tool cards, filled live or from saved messages; once done, all but the answer folds into "Worked for …". */
interface AsstRow extends VRow {
  body: HTMLElement;
  text: HTMLElement | null;
  think: HTMLDetailsElement | null;
  thinkBody: HTMLElement | null;
  md: string;
  reasoning: string;
  /** "Thinking" shown while the model has not answered yet (removed by the first thinking, text or tool call). */
  pending?: HTMLElement | null;
  /** The Markdown last drawn and whether it was drawn final, so repeated flushes do no work. */
  drawn?: string;
  drawnFinal?: boolean;
}

const LAST_KEY = (project: string) => `__runapps_agent_chat:${project}:last`;
function readLast(project: string): string | null {
  try { return localStorage.getItem(LAST_KEY(project)); } catch { return null; }
}
function writeLast(project: string, id: string | null): void {
  try { if (id) localStorage.setItem(LAST_KEY(project), id); else localStorage.removeItem(LAST_KEY(project)); } catch { /* private mode */ }
}

export function renderChat(target: HTMLElement, opts: ChatOptions): ChatHandle {
  if (typeof document === "undefined") throw new Error("renderChat needs a document");
  if (!opts.agent && !opts.provider && !opts.client) throw new Error("renderChat needs a provider (or a RunApps client, or an agent)");
  injectStyles();
  const lang = pickLocale(opts.locale);
  const t = STRINGS[lang];
  const { toolSettings, client: clientOpt, provider: providerOpt, agent: givenAgent, workspace: wsOpt, resume: resumeOpt, palette: paletteOpt, vars: varsOpt, className, debug: debugOpt, settings: _settingsOpt, skillsMenu, title, placeholder, emptyState, suggestions, sessions, locale: _l, theme, showUsage, attachments: attachOpt, fileDialog: fileDialogOpt, uploadsDir: uploadsOpt, onOpenFile, onLink, onSession, files: filesOpt, headerActions, headerEnd, settingsTabs, composerTop, composerActions, permissionsSetting, rewindState, nextPrompt, webSearch: webSearchOpt, schedule: scheduleOpt, queue: queueOpt, replyActions, clearButton, commands: commandsOpt, uploadImage, headerStart, ...agentOpts } = opts;
  // Steering and queueing while a run is going (off: the composer only offers Stop then, and what is typed stays in it).
  const canQueue = queueOpt !== false;
  const uploadsDir = "/" + (uploadsOpt ?? "/uploads").replace(/^\/+|\/+$/g, "");
  setFileDialog(fileDialogOpt);
  const provider: ModelProvider | null = providerOpt ? toProvider(providerOpt) : clientOpt ? toProvider(clientOpt) : givenAgent?.provider ?? null;
  const project = provider?.name ?? agentOpts.appName ?? "app";

  // Shell.
  const root = h("div", "ra-chat");
  if (className) root.classList.add(...className.split(/\s+/).filter(Boolean));
  // Appearance: data-theme is what was asked (auto/light/dark), data-scheme what applies; the palette and
  // overrides are applied for the scheme in effect (a custom palette inline, since it has no CSS of its own).
  let themeNow = theme ?? "auto";
  let paletteNow: keyof typeof CHAT_PALETTES | ChatPalette = paletteOpt ?? "claude";
  let varsNow = varsOpt;
  const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
  let inlineProps: string[] = [];
  const applyAppearance = () => {
    const scheme = themeNow === "auto" ? (media?.matches ? "dark" : "light") : themeNow;
    root.dataset.theme = themeNow;
    root.dataset.scheme = scheme;
    if (typeof paletteNow === "string") root.dataset.palette = paletteNow; else delete root.dataset.palette;
    for (const prop of inlineProps) root.style.removeProperty(prop);
    inlineProps = [];
    const set = (vals: Record<string, string | undefined> | undefined) => {
      for (const [k, v] of Object.entries(vals ?? {})) if (v !== undefined) { const prop = tokenProp(k); root.style.setProperty(prop, v); inlineProps.push(prop); }
    };
    if (typeof paletteNow !== "string") set(paletteNow[scheme]);
    const v = varsNow as { light?: ChatVars; dark?: ChatVars } | ChatVars | undefined;
    if (v && ("light" in v || "dark" in v)) set((v as { light?: ChatVars; dark?: ChatVars })[scheme] as Record<string, string | undefined>);
    else set(v as Record<string, string | undefined>);
  };
  applyAppearance();
  const onScheme = () => { if (themeNow === "auto") applyAppearance(); };
  media?.addEventListener?.("change", onScheme);
  const head = h("div", "ra-head");
  const titleEl = h("div", "ra-title", title === false ? "" : title || agentOpts.appName || t.assistant);
  const modelEl = h("span", "ra-badge");
  const debugBtn = h("button", "ra-btn ghost"); debugBtn.type = "button"; debugBtn.innerHTML = I.bug() + `<span>${escapeHTML(t.debug)}</span>`;
  const filesBtn = h("button", "ra-btn ghost"); filesBtn.type = "button"; filesBtn.innerHTML = I.folder() + `<span>${escapeHTML(t.files)}</span>`;
  const skillsBtn = h("button", "ra-btn ghost"); skillsBtn.type = "button"; skillsBtn.innerHTML = I.puzzle() + `<span>${escapeHTML(t.skills)}</span>`;
  /** A number beside a header button's label (also on narrow screens, where the label hides); 0: no number. */
  const countBadge = (btn: HTMLElement, label: string) => {
    const b = h("b", "ra-cnt"); b.style.display = "none";
    btn.append(b);
    return (n: number) => { b.textContent = String(n); b.style.display = n ? "" : "none"; btn.title = n ? `${label} · ${n}` : label; };
  };
  const setSkillCount = countBadge(skillsBtn, t.skills);
  const schedBtn = h("button", "ra-btn ghost"); schedBtn.type = "button"; schedBtn.innerHTML = I.clock() + `<span>${escapeHTML(t.sched)}</span>`;
  const setSchedCount = countBadge(schedBtn, t.sched);
  const histBtn = h("button", "ra-btn ghost"); histBtn.type = "button"; histBtn.innerHTML = I.hist() + `<span>${escapeHTML(t.history)}</span>`;
  // How many conversations there are (none shown while the open one is the only one).
  const setHistCount = countBadge(histBtn, t.history);
  const newBtn = h("button", "ra-btn ghost"); newBtn.type = "button"; newBtn.innerHTML = I.plus() + `<span>${escapeHTML(t.newChat)}</span>`;
  // Without a conversation list: one conversation, which this starts over.
  const clearBtn = h("button", "ra-btn ghost"); clearBtn.type = "button"; clearBtn.innerHTML = I.eraser() + `<span>${escapeHTML(t.clearChat)}</span>`; clearBtn.style.display = "none";
  // One conversation, no list of them (sessions: false, or the host's own agent): Clear stands in for New chat, and shows only when there is something to clear.
  let oneChat = false;
  const syncClear = () => { clearBtn.style.display = clearButton !== false && oneChat && agent?.messages.length ? "" : "none"; };
  // How full the context is, as a ring; a click opens the numbers and the spending.
  const useBtn = h("button", "ra-btn ghost ra-usebtn"); useBtn.type = "button"; useBtn.style.display = "none";
  const setBtn = h("button", "ra-btn ghost"); setBtn.type = "button"; setBtn.innerHTML = I.gear(); setBtn.title = t.settings; setBtn.setAttribute("aria-label", t.settings);
  // In a narrow chat the labels fold away and only the icons show: each button keeps its name.
  for (const [btn, label] of [[debugBtn, t.debug], [filesBtn, t.files], [skillsBtn, t.skills], [schedBtn, t.sched], [histBtn, t.history], [newBtn, t.newChat], [clearBtn, t.clearChat]] as const) { btn.setAttribute("aria-label", label); if (!btn.title) btn.title = label; }
  for (const el of [...(headerStart ?? []), ...(headerActions ?? []), ...(headerEnd ?? []), ...(composerTop ? [composerTop] : []), ...(emptyState instanceof HTMLElement ? [emptyState] : [])]) el.classList.add("ra-host");
  head.append(...(headerStart ?? []), titleEl, modelEl, h("span", "ra-sp"), useBtn, debugBtn, filesBtn, skillsBtn, schedBtn, histBtn, newBtn, clearBtn, ...(headerActions ?? []), setBtn, ...(headerEnd ?? []));
  if (title === false) head.style.display = "none";
  const log = h("div", "ra-log");
  const inner = h("div", "ra-col");
  log.append(inner);
  const askArea = h("div", "ra-ask");
  const askCol = h("div", "ra-col");
  askArea.append(askCol);
  const statusEl = h("div", "ra-status"); statusEl.style.display = "none";
  const comp = h("div", "ra-comp");
  const compCol = h("div", "ra-col");
  const alertEl = h("div", "ra-alert"); alertEl.style.display = "none"; alertEl.setAttribute("role", "alert");
  const queueEl = h("div", "ra-queue"); queueEl.style.display = "none";
  const box = h("div", "ra-box");
  const cmds = h("div", "ra-cmds"); cmds.style.display = "none";
  const ta = h("textarea"); ta.rows = 2; ta.setAttribute("aria-label", "Message");
  const files = h("div", "ra-files"); files.style.display = "none";
  const bar = h("div", "ra-bar");
  const left = h("div", "ra-left");
  const attachBtn = h("button", "ra-attach"); attachBtn.type = "button"; attachBtn.innerHTML = I.clip(); attachBtn.title = t.attach; attachBtn.setAttribute("aria-label", t.attach);
  const fileInput = h("input"); fileInput.type = "file"; fileInput.multiple = true; fileInput.style.display = "none";
  if (attachOpt === false) attachBtn.style.display = "none";
  const hint = h("span", "ra-hint");
  // ⌘ on a Mac, Ctrl elsewhere (the symbols read like the app's own placeholder: "↵ to send, ⌘↵ to queue").
  // Chrome's userAgentData says "macOS", navigator.platform says "MacIntel": match either, any case.
  const isMac = typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(`${(navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? ""} ${navigator.platform ?? ""}`);
  const MOD = isMac ? "⌘" : "Ctrl+";
  const fill = (x: string) => x.replace("{mod}", MOD).replace("{enter}", t.enter).replace("{newline}", t.newline);
  hint.textContent = fill(t.hintIdle);
  const acts = h("div", "ra-acts");
  const sendBtn = h("button", "ra-send"); sendBtn.type = "button"; sendBtn.innerHTML = I.corner(18); sendBtn.title = t.send; sendBtn.setAttribute("aria-label", t.send);
  const steerBtn = h("button", "ra-btn xs subtle"); steerBtn.type = "button"; steerBtn.innerHTML = I.corner() + escapeHTML(t.steer); steerBtn.title = t.steerTip;
  const fuBtn = h("button", "ra-btn xs subtle", t.followUp); fuBtn.type = "button"; fuBtn.title = t.followUpTip;
  // While it works, the send button's place holds a stop square.
  const stopBtn = h("button", "ra-stop"); stopBtn.type = "button"; stopBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor"/></svg>'; stopBtn.title = t.stop; stopBtn.setAttribute("aria-label", t.stop);
  acts.append(steerBtn, fuBtn, stopBtn, sendBtn);
  // The host's toolbar buttons: an element as it is, a ComposerAction drawn as ours.
  const actionBtns = new Map<string, { btn: HTMLButtonElement; a: ComposerAction }>();
  const drawAction = (btn: HTMLButtonElement, a: ComposerAction) => {
    const icon = a.icon && a.iconOnly ? a.icon : a.icon ? a.icon + `<span>${escapeHTML(a.label)}</span>` : `<span>${escapeHTML(a.label)}</span>`;
    btn.innerHTML = icon;
    btn.classList.toggle("icon", !!(a.icon && a.iconOnly));
    btn.title = a.title ?? a.label;
    btn.setAttribute("aria-label", a.label);
    btn.style.display = a.hidden ? "none" : "";
    btn.disabled = !!a.disabled;
  };
  const hostActions = (composerActions ?? []).map((x) => {
    if (x instanceof HTMLElement) { x.classList.add("ra-host"); return x; }
    const a = { ...x };
    const btn = h("button", "ra-cbtn"); btn.type = "button";
    btn.addEventListener("click", () => a.onClick());
    drawAction(btn, a);
    if (a.id) actionBtns.set(a.id, { btn, a });
    return btn;
  });
  // 联网: the platform's web tools for this app's chats, the choice kept per app.
  const WEB_KEY = `__runapps_agent_chat:${project}:web`;
  const webShown = !!provider?.platformTools && (webSearchOpt ?? typeof agentOpts.webTools !== "function");
  let webOn = (() => { try { const v = localStorage.getItem(WEB_KEY); if (v !== null) return v === "1"; } catch { /* private mode */ } return agentOpts.webTools === true; })();
  const webBtn = h("button", "ra-cbtn ra-web"); webBtn.type = "button";
  const drawWeb = () => {
    const label = webOn ? t.webOn : t.webOff;
    webBtn.innerHTML = I.globe(15) + (webOn ? `<span>${escapeHTML(t.web)}</span>` : "");
    webBtn.classList.toggle("on", webOn);
    webBtn.classList.toggle("icon", !webOn);
    webBtn.setAttribute("aria-pressed", String(webOn));
    webBtn.setAttribute("aria-label", label);
    webBtn.title = `${label}\n${t.webHint}`;
  };
  drawWeb();
  if (!webShown) webBtn.style.display = "none";
  const applyWeb = (a: ChatAgent) => { if (webShown) a.configure({ webTools: webOn }); };
  webBtn.addEventListener("click", () => {
    webOn = !webOn;
    try { localStorage.setItem(WEB_KEY, webOn ? "1" : "0"); } catch { /* private mode */ }
    drawWeb();
    for (const a of live.values()) applyWeb(a);
  });
  // 自动执行: every tool runs without asking, turned on from a permission question or the settings; kept per app (the app's `permissions` until the user chooses).
  const PERM_KEY = `__runapps_agent_chat:${project}:perm`;
  const permOwn = !givenAgent && typeof agentOpts.permissions !== "function";
  const permShown = permOwn && permissionsSetting !== false;
  let permChoice: "ask" | "auto" | null = (() => { if (!permShown) return null; try { const v = localStorage.getItem(PERM_KEY); if (v === "ask" || v === "auto") return v; } catch { /* private mode */ } return null; })();
  const permAuto = () => (permChoice ?? agentOpts.permissions ?? "ask") === "auto";
  /** Sets the user's choice (null: back to the app's) on every open session, kept per app. */
  const setPerm = (p: "ask" | "auto" | null, quiet = false) => {
    const was = permAuto();
    permChoice = p;
    if (permShown) { try { if (p) localStorage.setItem(PERM_KEY, p); else localStorage.removeItem(PERM_KEY); } catch { /* private mode */ } }
    for (const a of live.values()) a.configure({ permissions: p ?? agentOpts.permissions ?? "ask" });
    if (!quiet && !was && permAuto()) ui.notify(t.permAutoNote);
  };
  left.append(attachBtn, webBtn, ...hostActions, hint);
  bar.append(left, acts);
  box.append(cmds, files, ta, bar, fileInput);
  const drop = h("div", "ra-drop", t.drop);
  compCol.append(alertEl, queueEl, ...(composerTop ? [composerTop] : []), box);
  comp.append(compCol);
  const toasts = h("div", "ra-toasts");
  const statusCol = h("div", "ra-col"); statusCol.append(statusEl);
  const main = h("div", "ra-main");
  const chatCol = h("div", "ra-chatcol");
  // Back to the end: shown while the transcript is scrolled away from it.
  const jumpWrap = h("div", "ra-jumpwrap");
  const jumpBtn = h("button", "ra-jump"); jumpBtn.type = "button"; jumpBtn.innerHTML = I.arrowDown(); jumpBtn.title = t.jumpEnd; jumpBtn.setAttribute("aria-label", t.jumpEnd); jumpBtn.tabIndex = -1;
  jumpWrap.append(jumpBtn);
  chatCol.append(log, jumpWrap, askArea, statusCol, comp);
  main.append(chatCol);
  root.append(head, main, toasts, drop);
  target.replaceChildren(root);

  // State.
  let agent: ChatAgent;
  const list = new VirtualList(log, inner, {
    estimate: 96, overscan: 400, rowClass: "ra-row",
    onFollow: (following) => {
      const show = !following && log.scrollHeight - log.clientHeight > 40;
      jumpBtn.classList.toggle("show", show);
      jumpBtn.tabIndex = show ? 0 : -1;
    },
  });
  jumpBtn.addEventListener("click", () => list.scrollToBottom());
  // Opening or closing something in the transcript (tool calls, a card, the thinking) keeps the clicked line where it is.
  log.addEventListener("click", (e) => {
    const sum = (e.target as HTMLElement).closest("summary");
    if (sum && log.contains(sum)) list.pin(sum);
  }, true);
  let active: AsstRow | null = null;
  let renderTimer: number | null = null;
  const cards = new Map<string, ToolCard>();
  /** The call behind each tool card element, for the group line that sums them up. */
  const cardCall = new WeakMap<Element, { name: string; args: unknown }>();
  /** Calls of the drawn history still waiting for a result (a resumed run): tool_end fills them in before their row is built. */
  const histCalls = new Map<string, { result?: string; status?: ToolStatus }>();
  let commands: Command[] = [];
  let cmdIndex = 0;
  let cmdFrame: number | null = null;
  let unsub: Array<() => void> = [];
  /** Run once when the chat is unmounted. */
  const unmountHooks: Array<() => void> = [];
  let menu: HTMLElement | null = null;
  let mounted = true;

  // A short chat (a phone held sideways, a small panel) keeps the transcript readable: the composer is compact.
  const rootSize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { root.dataset.short = root.clientHeight && root.clientHeight < 420 ? "1" : ""; });
  rootSize?.observe(root);
  // While a question waits, the composer folds to one line so the question has the room (short screens).
  // An answered question sends the view back to the latest output (where the reply to it appears).
  let asked = 0;
  const ui = inlineUI(askCol, toasts, t, () => {
    const n = askCol.childElementCount;
    root.dataset.asking = n ? "1" : "";
    if (n < asked) list.scrollToBottom(); else list.schedule();
    asked = n;
  });
  const MAX_BACKGROUND = 3;
  /** Sessions the chat made that are still running after the user switched away (and the current one). */
  const live = new Map<string, ChatAgent>();
  const bgSubs = new Map<string, Array<() => void>>();
  const parked = new Map<string, HTMLElement[]>();
  /** Background sessions whose question waits for the user to come back. */
  const waiting = new Set<string>();
  const waiters = new Map<string, Array<(shown: boolean) => void>>();
  /** Resolves true once session `id` is on screen; false when its run stops (or the session goes away) first. */
  const whenCurrent = (id: string, signal?: AbortSignal) => new Promise<boolean>((res) => {
    if (agent?.id === id) { res(true); return; }
    if (signal?.aborted) { res(false); return; }
    waiting.add(id);
    const w = waiters.get(id) ?? [];
    const settle = (shown: boolean) => { signal?.removeEventListener("abort", onAbort); res(shown); };
    const onAbort = () => { const list = waiters.get(id); if (list) { const k = list.indexOf(settle); if (k >= 0) list.splice(k, 1); if (!list.length) { waiters.delete(id); waiting.delete(id); } } settle(false); markBackground(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    w.push(settle);
    waiters.set(id, w);
    markBackground();
  });
  const wake = (id: string, shown = true) => { const w = waiters.get(id); waiters.delete(id); waiting.delete(id); w?.forEach((f) => f(shown)); };
  /** The chat's dialogs for one session: a question from a session that is not on screen waits until it is (or its run stops). */
  const uiFor = (id: string): AgentUI => ({
    // A permission question gets "Always allow (this app)", which turns auto-run on (a tool's own `always` keeps its place).
    confirm: async (title, message, o) => ((await whenCurrent(id, o?.signal)) ? ui.confirm(title, message, o?.permission && permShown && !o.always ? { ...o, always: { label: t.permAlways, onChoose: () => setPerm("auto") } } : o) : false),
    select: async (title, options, o) => ((await whenCurrent(id, o?.signal)) ? ui.select(title, options, o) : null),
    input: async (title, o) => ((await whenCurrent(id, o?.signal)) ? ui.input(title, o) : null),
    form: async (title, fields, o) => ((await whenCurrent(id, o?.signal)) && ui.form ? ui.form(title, fields, o) : null),
    notify: (m, l) => ui.notify(m, l),
  });
  /** Whether rewinding may restore files: only a directory of the session's own, kept in IndexedDB (not a folder on disk, not shared). */
  const restorable = (a: ChatAgent) => !!a.workspace && typeof wsOpt === "function" && !a.workspace.root;
  const background = () => [...live.values()].filter((a) => a !== agent && (a.busy || (a.queued?.length ?? 0) > 0 || waiting.has(a.id)));
  const titleOfAgent = (a: ChatAgent) => { const text = a.title ?? titleOf({ v: 2, id: a.id, messages: a.messages, usage: a.usage, droppedTurns: 0, savedAt: 0 }); return text === UNTITLED ? t.untitled : text.length > 40 ? text.slice(0, 37) + "…" : text; };
  const markBackground = () => histBtn.classList.toggle("ra-bg", background().length > 0);
  /** The Chats count: the conversations, open one included, shown once there is another (redrawn after a run, a switch, a delete). */
  let histTimer: ReturnType<typeof setTimeout> | null = null;
  const refreshHistCount = () => {
    if (histTimer) clearTimeout(histTimer);
    histTimer = setTimeout(async () => {
      histTimer = null;
      const ws = agent?.workspace;
      if (!ws || givenAgent) { setHistCount(0); return; }
      try {
        const all = await ws.sessions.list();
        // Every conversation, the open one included; nothing while the open one is the only one.
        const others = all.filter((x) => x.id !== agent.id).length;
        if (agent?.workspace === ws) setHistCount(others ? others + 1 : 0);
      } catch { /* leave it */ }
    }, 50);
  };
  /** The work files as they are when a message is sent, so a rewind to it can put them back. */
  const checkpoint = async (a: ChatAgent, msg: ChatMessage) => {
    const ts = tsOf(msg);
    if (!a.workspace || !ts) return;
    // The app's own state (rewindState), kept beside the conversation.
    if (rewindState) {
      try { await takeHostState(a.workspace, ts, await rewindState.take()); } catch (err) { console.warn("agent: rewindState.take failed", err); }
    }
    if (!restorable(a)) return;
    try { await takeCheckpoint(a.workspace, ts); } catch (err) { console.warn("agent: checkpoint failed", err); }
  };
  /** Keeps an eye on a session running in the background: a notice when it ends, dropped once idle. */
  const watchBackground = (a: ChatAgent) => {
    if (bgSubs.has(a.id)) return;
    const subs: Array<() => void> = [];
    subs.push(a.on("run_end", () => {
      if (agent === a) return;
      ui.notify(`${titleOfAgent(a)} · ${t.finished}`);
      // `busy` flips after the run's promise settles, a tick after this event.
      setTimeout(() => { if (!mounted) return; if (agent !== a && !a.busy && !a.queued?.length && !waiting.has(a.id)) { live.delete(a.id); unwatchBackground(a); release(a); } markBackground(); }, 50);
    }));
    subs.push(a.on("run_start", (ev: { message: ChatMessage | null }) => { markBackground(); if (ev.message) void checkpoint(a, ev.message); }));
    bgSubs.set(a.id, subs);
    markBackground();
  };
  const unwatchBackground = (a: ChatAgent) => { bgSubs.get(a.id)?.forEach((u) => u()); bgSubs.delete(a.id); };
  // The header buttons of the two side panels show which one is open, however it was opened or closed.
  const panel = filesPanel({ t, root, editorHost: chatCol, notify: (m, l) => ui.notify(m, l), onChange: () => void refreshCommands(), onShow: (v) => filesBtn.classList.toggle("on", v) });
  main.append(panel.el);
  const dpanel = debugPanel({ t, root, onShow: (v) => debugBtn.classList.toggle("on", v) });
  main.append(dpanel.el);
  let debugOn = !!debugOpt;
  const applyDebug = () => {
    debugBtn.style.display = debugOn ? "" : "none";
    root.dataset.debug = debugOn ? "1" : "";
    // Sessions are recorded only while debug mode is on (a trace holds on to its agent).
    if (debugOn) { for (const a of live.values()) if (a !== agent) dpanel.setAgent(a); if (agent) dpanel.setAgent(agent); }
    else { dpanel.close(); for (const a of live.values()) dpanel.forget(a); }
  };
  applyDebug();
  filesBtn.addEventListener("click", () => { if (dpanel.visible) { dpanel.close(); applyDebug(); } void panel.toggle(); });
  debugBtn.addEventListener("click", async () => {
    if (panel.visible) await panel.close();
    if (panel.visible) return;  // closing was declined (unsaved edits)
    dpanel.toggle();
    applyDebug();
  });
  /** Opens a path: the host's editor when it has one, else the files panel. */
  const openPath = (path: string) => { if (onOpenFile) onOpenFile(path); else void panel.open(path); };
  const openIfExists = async (path: string) => {
    const ws = agent?.workspace;
    if (ws && !(await ws.exists(path))) { ui.notify(`${t.rewindGoneFile.replace("{path}", path)}`, "warning"); return; }
    openPath(path);
  };
  const emptyEl = h("div", "ra-empty");
  const emptyRow: VRow = { render: () => emptyEl };

  const showEmpty = () => {
    if (emptyState === null) return;
    emptyEl.replaceChildren();
    emptyEl.classList.toggle("start", typeof emptyState === "object" && !(emptyState instanceof HTMLElement) && emptyState?.align === "start");
    if (emptyState instanceof HTMLElement) emptyEl.append(emptyState);
    else if (emptyState && typeof emptyState === "object") {
      if (emptyState.icon) {
        const icon = h("div", "ra-empty-icon");
        if (typeof emptyState.icon === "string") icon.innerHTML = emptyState.icon; else icon.append(emptyState.icon);
        emptyEl.append(icon);
      }
      if (emptyState.title) emptyEl.append(h("h3", "ra-empty-title", emptyState.title));
      if (emptyState.text) emptyEl.append(h("p", "ra-empty-text", emptyState.text));
    } else emptyEl.append(h("div", "", typeof emptyState === "string" ? emptyState : t.empty));
    if (suggestions?.length) {
      const row = h("div", "ra-sugs");
      for (const s of suggestions) { const label = typeof s === "string" ? s : s.label, prompt = typeof s === "string" ? s : s.prompt; const b = h("button", "", label); b.type = "button"; if (prompt !== label) b.title = prompt; b.addEventListener("click", () => { ta.value = prompt; ta.focus(); renderCmds(); }); row.append(b); }
      emptyEl.append(row);
    }
    if (!list.rows.includes(emptyRow)) list.push(emptyRow);
  };
  const hideEmpty = () => list.remove(emptyRow);

  /* --- rows --- */
  const addRow = (row: VRow) => { hideEmpty(); list.push(row); };

  /** An attachment card: the file type as a small badge (or the picture), the name ellipsised in the middle so the extension stays, the size. */
  const chipEl = (name: string, size: string, preview: string | null): HTMLElement => {
    const chip = h("span", "ra-chip");
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 6 ? name.slice(dot) : "";
    if (preview) { const img = h("img"); img.src = preview; img.alt = ""; chip.append(img); }
    else chip.append(h("span", "ra-ext", (ext.slice(1) || "file").slice(0, 4)));
    const n = h("span", "ra-cn"); n.title = name;
    n.append(h("span", "st", ext ? name.slice(0, dot) : name));
    if (ext) n.append(h("span", "ex", ext));
    chip.append(n);
    if (size) chip.append(h("small", "", size.replace(/\s+(?=[KMG]?B$)/, "")));
    return chip;
  };
  const contextChip = (label: string, title?: string, icon?: string): HTMLElement => {
    const chip = h("span", "ra-chip ra-ctx");
    const ico = h("span", "ra-ctxi"); ico.innerHTML = icon ?? I.pointer(15);
    const n = h("span", "ra-cn"); n.title = title ?? label; n.append(h("span", "st", label));
    chip.append(ico, n);
    return chip;
  };
  /** The context parts of a message: its label (first line) and what the model read. */
  const contextsOf = (content: string | ContentPart[]): Array<{ label: string; text: string }> =>
    textPartsOf(content).flatMap((p) => (p.startsWith(CONTEXT_MARK) ? [{ label: p.slice(CONTEXT_MARK.length).split("\n")[0]!, text: p.includes("\n") ? p.slice(p.indexOf("\n") + 1) : "" }] : []));
  interface UserRow extends VRow { msg?: ChatMessage; text: string; update(): void }
  const userEl = (content: string | ContentPart[], row: UserRow): HTMLElement => {
    const el = h("div", "ra-user");
    const b = h("div", "ra-bubble");
    // The attachment list (a text part of its own) is shown as chips, not as text.
    const parts = textPartsOf(content);
    const text = row.text;
    b.textContent = text.length > 4000 ? text.slice(0, 4000) + "…" : text;
    const attached = parts.find((p) => p.startsWith(ATTACH_MARK));
    if (attached) {
      const chips = h("div", "ra-files");
      for (const line of attached.split("\n").slice(1)) {
        const a = parseAttachLine(line);
        if (!a) continue;
        const chip = chipEl(a.ref.replace(/^.*\//, ""), a.size, null);
        // A file saved in the directory: click to find it in the files panel.
        if (a.ref.startsWith("/")) { const path = a.ref; chip.classList.add("ra-chip-link"); chip.title = `${t.open} ${path}`; chip.setAttribute("role", "button"); chip.tabIndex = 0; chip.addEventListener("click", () => void openIfExists(path)); chip.addEventListener("keydown", (e) => { if (e.key === "Enter") void openIfExists(path); }); }
        chips.append(chip);
      }
      if (chips.childElementCount) b.append(chips);
    }
    const ctx = contextsOf(content);
    if (ctx.length) { const chips = h("div", "ra-files"); for (const c of ctx) chips.append(contextChip(c.label)); b.append(chips); }
    for (const url of imagesOf(content)) { const img = h("img"); img.src = url; img.alt = ""; b.append(img); }
    // Footer, shown on hover: sent + when, copy, rewind.
    const foot = h("div", "ra-uf");
    const time = h("span", "ra-ut");
    const copy = h("button", "ra-ib"); copy.type = "button"; copy.innerHTML = I.copy(13); copy.title = t.copy; copy.setAttribute("aria-label", t.copy);
    copy.addEventListener("click", () => { void navigator.clipboard?.writeText(row.text).then(() => ui.notify(t.copied)); });
    const back = h("button", "ra-ib"); back.type = "button"; back.innerHTML = I.undo(); back.title = t.rewind; back.setAttribute("aria-label", t.rewind);
    back.addEventListener("click", () => void rewindTo(row));
    foot.append(time, copy, ...(replyActions?.rewind === false ? [] : [back]));
    el.addEventListener("mouseenter", () => row.update());
    row.update = () => {
      const ts = tsOf(row.msg);
      time.innerHTML = I.checks() + `<span>${escapeHTML(ts ? relTime(ts, t) : t.sent)}</span>`;
      back.disabled = !row.msg;
    };
    row.update();
    el.append(b, foot);
    return el;
  };
  const userRow = (content: string | ContentPart[], msg?: ChatMessage): UserRow => {
    const parts = textPartsOf(content);
    // Expanded slash commands show what was typed; the expansion is for the model.
    const own = parts.filter((p) => !p.startsWith(ATTACH_MARK) && !p.startsWith(CONTEXT_MARK) && !p.startsWith(STATE_MARK) && !p.startsWith("<file name="));
    const typed = typedOf(msg);
    const row: UserRow = { msg, text: typed ?? own.join("\n"), update: () => undefined, render: () => userEl(content, row) };
    return row;
  };
  /** The row drawn for a message this chat sent, until the agent's run_start hands over the message object. */
  let awaitingRow: UserRow | null = null;
  const addUser = (content: string | ContentPart[], msg?: ChatMessage) => { stampBefore(tsOf(msg) ?? Date.now()); const row = userRow(content, msg); addRow(row); list.scrollToBottom(); return row; };

  /** A dialog for rewinding: drop what follows the message, optionally put the files back as they were. */
  /** Asks before rewinding; the file option shows only when there is a snapshot to restore (and says what it holds). */
  const rewindDialog = async (ckpt: Checkpoint | undefined, host: HostState | undefined, texts: { title: string; message: string; ok: string } = { title: t.rewindTitle, message: t.rewindMsg, ok: t.rewind }): Promise<{ files: boolean; host: boolean } | null> => {
    const ck = h("input"); ck.type = "checkbox"; ck.checked = !!ckpt;
    const hostCk = h("input"); hostCk.type = "checkbox"; hostCk.checked = true;
    const body: HTMLElement[] = [];
    if (host && rewindState) { const lab = h("label", "ra-ck"); lab.append(hostCk, h("span", "", rewindState.label)); body.push(lab); }
    if (ckpt) {
      const lab = h("label", "ra-ck"); lab.append(ck, h("span", "", t.rewindFiles));
      const size = ckpt.files.reduce((n, f) => n + (typeof f.data === "string" ? new TextEncoder().encode(f.data).length : f.data.byteLength), 0);
      body.push(lab, h("div", "ra-dn", t.rewindSnapshot.replace("{n}", String(ckpt.files.length)).replace("{size}", fmtSize(size)).replace("{time}", clockTime(ckpt.at)) + (ckpt.partial ? ` ${t.rewindPartial}` : "")));
    }
    const ok = await modal(root, { title: texts.title, message: texts.message, body, ok: texts.ok, cancel: t.cancel, focus: "ok" });
    return ok ? { files: !!ckpt && ck.checked, host: !!host && hostCk.checked } : null;
  };
  const rewindTo = (row: UserRow) => (row.msg ? rewindToMessage(row.msg, row.text) : Promise.resolve());
  /** Rewinds to a user message: its text and attachments go back into the composer; `resend` sends it again at once (Answer again). */
  const rewindToMessage = async (msg: ChatMessage, text: string, resend = false) => {
    if (!agent) return;
    const a = agent;
    const row = { msg, text };
    const index = a.messages.indexOf(row.msg);
    if (index < 0) { ui.notify(t.rewindGone, "warning"); return; }
    const ws = a.workspace;
    const ts = tsOf(row.msg);
    const ckpt = ws && ts && restorable(a) ? await ws.getData<Checkpoint>(ckptKey(ts)) : undefined;
    const hostState = ws && ts && rewindState ? await ws.getData<HostState>(hostKey(ts)) : undefined;
    const choice = await rewindDialog(ckpt, hostState, resend ? { title: t.regenTitle, message: t.regenMsg, ok: t.regen } : undefined);
    if (!choice || agent !== a) return;
    let rewound = false;
    try {
      if (a.busy) { ui.cancelAll(); await a.abort(); }
      await a.rewind(index);
      rewound = true;
      if (choice.files && ws && ckpt) {
        try { await restoreCheckpoint(ws, ckpt); } catch (err) { ui.notify((err as Error).message, "error"); }
      }
      if (choice.host && hostState && rewindState) {
        try { await rewindState.restore(hostState.value); } catch (err) { ui.notify((err as Error).message, "error"); }
      }
      if (ws && ts) { void dropCheckpointsAfter(ws, ts).catch(() => undefined); void dropHostStatesAfter(ws, ts).catch(() => undefined); }
    } catch (err) {
      ui.notify((err as Error).message, "error");
    } finally {
      // Whatever happened, the transcript shows what the agent has.
      if (agent === a) { renderHistory(a.messages); showUsage_(a); void panel.refresh(); void refreshCommands(); }
    }
    if (!rewound || agent !== a) return;
    ta.value = row.text; ta.focus(); renderCmds();
    await reattach(row.msg);
    if (resend) await send("prompt");
  };

  /* --- a reply's footer, shown on hover: copy, answer again, delete; what the reply cost --- */
  /** A message the user wrote (not a compaction summary or the agent's own note). */
  const isUserTurn = (m: ChatMessage) => m.role === "user" && !(typeof m.content === "string" && (summaryOf(m) !== null || m.content.startsWith("[environment]")));
  /** The question-and-answer a reply belongs to: from its user message up to the next one. */
  const turnOf = (a: ChatAgent, last: ChatMessage): { start: number; end: number } | null => {
    const msgs = a.messages, i = msgs.indexOf(last);
    if (i < 0) return null;
    let start = i; while (start >= 0 && !isUserTurn(msgs[start]!)) start--;
    let end = i + 1; while (end < msgs.length && !isUserTurn(msgs[end]!)) end++;
    return start < 0 ? null : { start, end };
  };
  const replyFoot = (last: ChatMessage): HTMLElement => {
    const foot = h("div", "ra-af");
    const btn = (icon: string, label: string, onClick: () => void) => { const b = h("button", "ra-ib"); b.type = "button"; b.innerHTML = icon; b.title = label; b.setAttribute("aria-label", label); b.addEventListener("click", onClick); return b; };
    const copy = btn(I.copy(13), t.copy, () => {
      const a = agent, turn = a && turnOf(a, last);
      // The answer: the reply's last text (what came before it is the work behind it).
      const texts = turn ? a!.messages.slice(turn.start + 1, turn.end).filter((m) => m.role === "assistant").map((m) => textOfContent(m.content).trim()).filter(Boolean) : [textOfContent(last.content).trim()];
      void navigator.clipboard?.writeText(texts.at(-1) ?? "").then(() => ui.notify(t.copied));
    });
    const again = btn(I.refresh(13), t.regen, () => {
      const a = agent, turn = a && turnOf(a, last);
      if (!a || !turn) { ui.notify(t.rewindGone, "warning"); return; }
      const user = a.messages[turn.start]!;
      void rewindToMessage(user, userRow(user.content as string | ContentPart[], user).text, true);
    });
    const del = btn(I.trash(13), t.delTurn, () => void (async () => {
      const a = agent;
      if (!a || !turnOf(a, last)) { ui.notify(t.rewindGone, "warning"); return; }
      if (!(await modalConfirm(root, t.delTurnTitle, t.delTurnMsg, { danger: true, ok: t.delTurn, cancel: t.cancel }))) return;
      const turn = agent === a ? turnOf(a, last) : null;
      if (!turn) return;
      try { if (a.busy) { ui.cancelAll(); await a.abort(); } await a.remove?.(turn.start, turn.end); } catch (err) { ui.notify((err as Error).message, "error"); }
    })());
    foot.append(copy, ...(replyActions?.retry === false ? [] : [again]), ...(replyActions?.delete === false ? [] : [del]));
    const u = (last as ChatMessage & { runUsage?: AgentUsage }).runUsage;
    if (u && u.calls) {
      // The share of the input read from the provider's prompt cache, on the line itself: it is most of what decides the cost.
      const cached = u.cached_tokens ?? 0;
      const hit = cached > 0 && u.prompt_tokens > 0 ? " · " + t.replyCache.replace("{p}", String(Math.round((cached / u.prompt_tokens) * 100))) : "";
      const show = (currency?: string) => { cost.textContent = t.replyCost.replace("{cost}", fmtCost(u.total_cost, currency)) + hit; };
      const cost = h("span", "ra-cost");
      show(costCurrency);
      // In the model's currency: asked of its catalogue entry when not known yet.
      const a = agent;
      if (costCurrency === undefined && a) void a.modelInfo().then((info) => { if (info?.price?.currency) show(info.price.currency); }).catch(() => undefined);
      cost.title = t.replyUsage.replace("{in}", fmtTokens(u.prompt_tokens) + (cached > 0 ? t.replyCached.replace("{n}", fmtTokens(cached)) : "")).replace("{out}", fmtTokens(u.completion_tokens)).replace("{calls}", String(u.calls));
      foot.append(cost);
    }
    return foot;
  };
  /** Puts a rewound message's context and attachments back into the composer: files from the directory, or from what the message carried inline. */
  const reattach = async (msg: ChatMessage) => {
    if (typeof msg.content !== "string" && !Array.isArray(msg.content)) return;
    // A message kept as one string: its parts, split back.
    const parts: ContentPart[] = Array.isArray(msg.content) ? msg.content : textPartsOf(msg.content).map((text) => ({ type: "text", text }));
    for (const c of contextsOf(parts).reverse()) addContext({ label: c.label, text: c.text });
    const block = parts.find((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text" && p.text.startsWith(ATTACH_MARK));
    if (!block) return;
    const ws = agent?.workspace;
    const inline = new Map<string, string>();
    for (const p of parts) if (p.type === "text") { const m = /^<file name="([^"]*)">\n([\s\S]*)\n<\/file>$/.exec(p.text); if (m) inline.set(m[1]!, m[2]!); }
    // The pictures the message carried: inline, or at an address (a host that uploads them: `uploadImage`).
    const images = imagesOf(parts);
    const files: File[] = [], paths: Array<string | undefined> = [], missing: string[] = [];
    for (const line of block.text.split("\n").slice(1)) {
      const a = parseAttachLine(line);
      if (!a) continue;
      const { ref, type } = a;
      const name = ref.replace(/^.*\//, "");
      if (ref.startsWith("/") && ws) {
        try { const r = await ws.read(ref); files.push(new File([r.data as BlobPart], name, { type: r.contentType || type })); paths.push(ref); } catch { missing.push(ref); }
      } else if (inline.has(name)) { files.push(new File([inline.get(name)!], name, { type })); paths.push(undefined); }
      else if (/^image\//.test(type) && images.length) { const blob = await (await fetch(images.shift()!)).blob(); files.push(new File([blob], name, { type })); paths.push(undefined); }
      else missing.push(name);
    }
    if (files.length) await addFiles(files, paths);
    if (missing.length) ui.notify(t.rewindGoneFile.replace("{path}", missing.join(", ")), "warning");
  };

  const asstRow = (): AsstRow => {
    const el = h("div", "ra-asst");
    const body = h("div", "ra-body");
    el.append(body);
    return { render: () => el, el, body, text: null, think: null, thinkBody: null, md: "", reasoning: "" };
  };

  const fmtDuration = (ms: number): string => {
    const s = Math.max(1, Math.round(ms / 1000));
    if (s < 60) return t.sec.replace("{s}", String(s));
    if (s < 3600) return t.minSec.replace("{m}", String(Math.floor(s / 60))).replace("{s}", String(s % 60));
    return t.hourMin.replace("{h}", String(Math.floor(s / 3600))).replace("{m}", String(Math.floor((s % 3600) / 60)));
  };
  /**
   * A finished reply: everything before its answer (thinking, tool calls, text written along the way)
   * folds into one "Worked for 6m 38s" line, the answer stays below it. A reply that is only an answer
   * has nothing to fold; one that ended without an answer (stopped, turn limit) folds whole.
   * A reply that stopped to ask the user something (an agent whose run ends on a question and goes on
   * with the answer) ends on that question's call, still waiting: it stays out with the text before it,
   * which is what the user is being asked about.
   */
  const foldReply = (body: HTMLElement, ms?: number) => {
    if (body.querySelector(":scope>.ra-work")) return;
    const kids = Array.from(body.children);
    let end = kids.length;
    while (end > 0 && kids[end - 1]!.classList.contains("ra-tg") && kids[end - 1]!.querySelector(".ra-tgb>.ra-tool>summary .ra-tend .ra-spin")) end--;
    const process = end > 0 && kids[end - 1]!.classList.contains("ra-md") ? kids.slice(0, end - 1) : kids.slice(0, end);
    if (!process.length) return;
    const d = h("details", "ra-work") as HTMLDetailsElement;
    const sum = h("summary");
    sum.append(h("span", "", ms !== undefined && ms > 0 ? t.worked.replace("{t}", fmtDuration(ms)) : t.workedNoTime));
    const chev = h("span", "ra-chev"); chev.innerHTML = I.chev(13); sum.append(chev);
    // Opening it keeps the line where it is; the steps open below.
    sum.addEventListener("click", () => list.pin(sum));
    const inner = h("div", "ra-wb");
    inner.append(...process);
    d.append(sum, inner);
    body.prepend(d);
  };
  /** When the reply being drawn began (the run, or the steer it follows): its "worked for" time counts from here. */
  let replyStart = 0;
  const closeActive = () => {
    if (!active) return;
    clearPending(active);
    // A reply that never got any output (stopped at once) leaves no empty row behind.
    if (!active.body.childElementCount) { list.remove(active); active = null; return; }
    flushActive(true);
    foldReply(active.body, replyStart ? Date.now() - replyStart : undefined);
    active = null;
    list.schedule();
  };

  const ensureActive = (): AsstRow => {
    if (!active) { active = asstRow(); addRow(active); }
    return active;
  };
  /** Shows "Thinking" at the end of the reply until the model's first output arrives. */
  /**
   * What the agent is doing right now, at the end of the reply: a shimmering label ("Thinking", "Running
   * code", …) and under it a few lines that scroll as they grow — the latest thinking, the code being run,
   * a tool's progress. Text the model writes replaces it (that is visible by itself).
   */
  const showPending = (label = t.waiting, preview?: { text: string; code?: boolean; head?: boolean }) => {
    const act = ensureActive();
    if (!act.pending) {
      act.pending = h("div", "ra-pending");
      act.pending.append(h("span", "", label));
    }
    const el = act.pending;
    (el.firstElementChild as HTMLElement).textContent = label;
    let pv = el.querySelector<HTMLElement>(".ra-lpv");
    const text = preview?.text.trim() ?? "";
    if (text) {
      if (!pv) { pv = h("div", "ra-lpv"); pv.append(h("div")); el.append(pv); }
      pv.className = "ra-lpv" + (preview!.code ? " code" : "") + (preview!.head ? " head" : "");
      // Only the end matters for a stream (the box shows its last lines); the start for code.
      (pv.firstElementChild as HTMLElement).textContent = preview!.head ? text.slice(0, 600) : text.slice(-600);
    } else pv?.remove();
    // Always the last thing in the reply.
    if (act.body.lastElementChild !== el) act.body.append(el);
    list.schedule();
  };
  /** The reply's last piece of content: the live status at the end does not count. */
  const lastContent = (body: HTMLElement): Element | null => {
    const last = body.lastElementChild;
    return last?.classList.contains("ra-pending") ? last.previousElementSibling : last;
  };
  /** Adds content to a reply, before the live status (which stays last). */
  const putContent = (body: HTMLElement, el: HTMLElement) => {
    const p = body.lastElementChild;
    if (p?.classList.contains("ra-pending")) body.insertBefore(el, p); else body.append(el);
  };
  /** The preview of a tool call: the code it runs, the text it writes, else its arguments in short. */
  const toolPreview = (name: string, args: unknown): { text: string; code?: boolean; head?: boolean } => {
    const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
    if (name === "run_js" && typeof a.code === "string") return { text: a.code, code: true, head: true };
    if (name === "write_file" && typeof a.content === "string") return { text: a.content, head: true };
    if (name === "edit_file" && Array.isArray(a.edits)) return { text: a.edits.map((e) => (e && typeof e === "object" ? String((e as { newText?: unknown }).newText ?? "") : "")).join("\n…\n"), head: true };
    if (name === "edit_file" && typeof a.newText === "string") return { text: a.newText, head: true };
    return { text: summarizeArgs(name, args), head: true };
  };
  const clearPending = (act: AsstRow | null = active) => { if (act?.pending) { act.pending.remove(); act.pending = null; } };

  /* --- time dividers: "Today 22:15" above a message that starts a conversation or follows a long pause --- */
  const GAP_MS = 15 * 60_000;
  let lastStamp = 0;
  const timeLabel = (ts: number): string => {
    const d = new Date(ts), now = new Date();
    const hm = d.toLocaleTimeString(lang === "zh" ? "zh-CN" : undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
    const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86_400_000);
    if (diff === 0) return `${t.today} ${hm}`;
    if (diff === 1) return `${t.yesterday} ${hm}`;
    const date = d.toLocaleDateString(lang === "zh" ? "zh-CN" : undefined, d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
    return `${date} ${hm}`;
  };
  /** A divider before a message sent at `ts`, when it opens the conversation or comes after a long pause. */
  const stampBefore = (ts: number | undefined) => {
    if (!ts) return;
    if (!lastStamp || ts - lastStamp >= GAP_MS) { const el = h("div", "ra-time", timeLabel(ts)); addRow({ render: () => el, el }); }
    lastStamp = ts;
  };

  const thinkEl = (reasoning: string, done: boolean): [HTMLDetailsElement, HTMLElement] => {
    const d = h("details", "ra-think") as HTMLDetailsElement;
    const s = h("summary");
    s.innerHTML = `<span class="ra-chev">${I.chev(13)}</span>${I.brain()}<span>${escapeHTML(done ? t.thought : t.thinking)}</span>`;
    const body = h("div", "ra-think-body", reasoning);
    d.append(s, body);
    return [d, body];
  };

  /** `code` spans naming a file of the directory become links that open it (checked against the directory, so prose paths stay plain). */
  const linkPaths = (el: HTMLElement) => {
    const ws = agent?.workspace;
    if (!ws) return;
    for (const code of Array.from(el.querySelectorAll("code"))) {
      if (code.closest("pre") || code.classList.contains("ra-path")) continue;
      const text = code.textContent?.trim() ?? "";
      if (!/^\/[^\s`'"<>]+$/.test(text) || text.length > 200) continue;
      void isFile(ws, text).then((ok) => { if (ok && !code.classList.contains("ra-path")) { code.classList.add("ra-path"); code.dataset.path = text; code.title = t.open; code.insertAdjacentHTML("beforeend", I.file(11)); } });
    }
  };
  const renderFinal = (el: HTMLElement, md: string) => { renderMD(el, md, false); linkPaths(el); };

  const flushActive = (final: boolean) => {
    if (renderTimer !== null) { clearTimeout(renderTimer); renderTimer = null; }
    if (!active) return;
    if (active.text && (active.drawn !== active.md || active.drawnFinal !== final)) {
      renderMD(active.text, active.md, !final);
      active.drawn = active.md; active.drawnFinal = final;
      if (final) linkPaths(active.text);
    }
    if (active.thinkBody) active.thinkBody.textContent = active.reasoning;
    if (active.think && final) { (active.think.querySelector("summary span:last-child") as HTMLElement).textContent = t.thought; active.think.style.display = ""; }
    // Thinking streams into the live preview; its own folded block shows once the thought is complete.
    else if (active.pending && active.reasoning && !active.text) showPending(t.thinking.replace(/…$/, ""), { text: active.reasoning });
    list.schedule();
  };
  const scheduleRender = () => { if (renderTimer === null) renderTimer = window.setTimeout(() => { renderTimer = null; flushActive(false); }, 100); };

  /** A tool's own display (ToolDefinition.display): any of its functions failing falls back to the default. */
  const displayOf = (name: string): ToolDisplay | undefined => agent?.tools?.find((x) => x.name === name)?.display;
  const tryDisplay = <T,>(fn: (() => T) | undefined): T | undefined => { if (!fn) return undefined; try { return fn(); } catch { return undefined; } };
  const labelOf = (name: string, args: unknown): string | undefined => { const d = displayOf(name); const l = tryDisplay(d?.label && (() => d.label!(args))); return typeof l === "string" && l.trim() ? l : undefined; };
  /** The app's own content on a card: replaced on every call of `render`. */
  const renderCustom = (card: ToolCard, call: { status: ToolStatus | "running"; result?: string; details?: unknown }) => {
    const d = displayOf(card.name);
    if (!d?.render) return;
    const el = tryDisplay(() => d.render!({ args: card.args, ...call }));
    const sum = card.el.querySelector("summary")!;
    sum.querySelector(".ra-tx")?.remove();
    if (!(el instanceof HTMLElement)) return;
    const box = h("div", "ra-tx ra-host");
    // Clicks on the app's content (a chip, a link) are its own: they do not fold the card.
    box.addEventListener("click", (e) => e.preventDefault());
    box.append(el);
    sum.append(box);
  };
  const makeCard = (name: string, args: unknown): ToolCard => {
    const el = h("details", "ra-tool") as HTMLDetailsElement;
    cardCall.set(el, { name, args });
    const sum = h("summary");
    const d = displayOf(name), label = labelOf(name, args);
    const icon = h("span", "ra-ticon"); icon.innerHTML = d?.icon ?? (TOOL_ICON[name] ?? I.wrench)();
    if (d?.tone) icon.dataset.tone = d.tone;
    const end = h("span", "ra-tend");
    end.innerHTML = '<span class="ra-spin"></span>';
    sum.innerHTML = `<span class="ra-chev">${I.chev()}</span>`;
    // The model's name for it means nothing to a reader; its first line of code is the summary beside it.
    const shown = label ?? (name === "run_js" ? t.runCode : undefined);
    const title = h("span", "ra-tname", shown ?? name); if (shown) { title.title = name; title.classList.add("own"); }
    sum.append(icon, title, h("span", "ra-tsum", label ? "" : summarizeArgs(name, args)), end);
    const tb = h("div", "ra-tbody");
    const argsPre = h("pre", "", name === "run_js" && args && typeof args === "object" && typeof (args as { code?: unknown }).code === "string" ? (args as { code: string }).code : typeof args === "string" ? args : JSON.stringify(args, null, 2));
    tb.append(h("div", "ra-tlabel", t.args), argsPre);
    el.append(sum, tb);
    const card: ToolCard = { el, name, args, end, body: tb, update: null, result: null };
    renderCustom(card, { status: "running" });
    return card;
  };

  /**
   * Consecutive tool calls of a reply share one collapsed line — "Running read_file /x" while one runs,
   * "Ran 3 tool calls" when done, failures counted — and their cards only show when it is opened.
   */
  const groupIn = (body: HTMLElement): HTMLElement => {
    const last = lastContent(body);
    if (last instanceof HTMLDetailsElement && last.classList.contains("ra-tg")) return last.querySelector<HTMLElement>(".ra-tgb")!;
    const g = h("details", "ra-tg") as HTMLDetailsElement;
    const sum = h("summary");
    const inner = h("div", "ra-tgb");
    g.append(sum, inner);
    putContent(body, g);
    return inner;
  };
  /** "读取了 3 个文件，修改了 1 个文件" — counted by kind, distinct paths for file tools, in the order they first ran. */
  const describeCalls = (calls: Array<{ name: string; args: unknown }>): string => {
    const order: string[] = [];
    const seen = new Map<string, Set<string> | number>();
    for (const c of calls) {
      // A tool with its own words: those, counted when the same.
      const own = labelOf(c.name, c.args);
      if (own !== undefined) { const key = `Own:${own}`; if (!seen.has(key)) { order.push(key); seen.set(key, 0); } seen.set(key, (seen.get(key) as number) + 1); continue; }
      const kind = TOOL_KIND[c.name] ?? "Other";
      const key = kind === "Other" ? `Other:${c.name}` : kind;
      if (!seen.has(key)) { order.push(key); seen.set(key, kind === "Read" || kind === "Write" || kind === "Edit" || kind === "Delete" ? new Set<string>() : 0); }
      const v = seen.get(key)!;
      if (v instanceof Set) v.add(pathArg(c.args) ?? String(v.size)); else seen.set(key, v + 1);
    }
    return order.map((key) => {
      const v = seen.get(key)!;
      const n = String(v instanceof Set ? v.size : v);
      if (key.startsWith("Own:")) return v === 1 ? key.slice(4) : `${key.slice(4)} ×${n}`;
      if (key.startsWith("Other:")) return t.actOther.replace("{name}", key.slice(6));
      return (t[`act${key}` as keyof Strings] as string).replace("{n}", n);
    }).join(lang === "zh" ? "，" : ", ");
  };
  /** "正在修改 第一章.md" — the call in progress, by kind, with its file name or argument summary. */
  const describeRunning = (c: { name: string; args: unknown }, el: HTMLElement): { verb: string; what: string; title?: string } => {
    const own = labelOf(c.name, c.args);
    if (own !== undefined) return { verb: own, what: "" };
    const kind = TOOL_KIND[c.name] ?? "Other";
    const path = pathArg(c.args);
    const verb = t[`ing${kind}` as keyof Strings] as string;
    if (kind === "Other") return { verb: `${verb} ${c.name}`, what: el.querySelector(".ra-tsum")?.textContent ?? "" };
    if (kind === "Ask") return { verb, what: "" };
    if (path && kind !== "Search") return { verb, what: path.slice(path.lastIndexOf("/") + 1) || path, title: path };
    return { verb, what: el.querySelector(".ra-tsum")?.textContent ?? "" };
  };
  const refreshGroup = (cardEl: HTMLElement) => {
    const g = cardEl.closest<HTMLDetailsElement>(".ra-tg");
    if (!g) return;
    const all = Array.from(g.querySelectorAll<HTMLElement>(".ra-tgb > .ra-tool"));
    const running = all.filter((c) => c.querySelector(".ra-tend .ra-spin"));
    const failed = all.filter((c) => c.classList.contains("fail")).length;
    const sum = g.querySelector("summary")!;
    sum.replaceChildren();
    if (running.length) {
      const el = running[running.length - 1]!;
      const r = describeRunning(cardCall.get(el) ?? { name: el.querySelector(".ra-tname")?.textContent ?? "", args: undefined }, el);
      sum.append(h("span", "ra-spin"));
      const txt = h("span", "ra-tgt"); txt.append(`${r.verb} `); if (r.what) txt.append(h("code", "", r.what));
      if (r.title) txt.title = r.title;
      sum.append(txt);
    } else {
      const calls = all.map((el) => cardCall.get(el)).filter((c): c is { name: string; args: unknown } => !!c);
      const label = calls.length ? describeCalls(calls) : (all.length === 1 ? t.toolsDone1 : t.toolsDone.replace("{n}", String(all.length)));
      const txt = h("span", "ra-tgt", label); txt.title = all.length === 1 ? t.toolsDone1 : t.toolsDone.replace("{n}", String(all.length));
      sum.append(txt);
    }
    if (failed) sum.append(h("span", "ra-tgf", t.toolsFailed.replace("{n}", String(failed))));
    const chev = h("span", "ra-chev"); chev.innerHTML = I.chev(12);
    sum.append(chev);
  };

  const addCard = (id: string, name: string, args: unknown, body: HTMLElement, parent?: ToolCard): ToolCard => {
    const card = makeCard(name, args);
    if (parent) {
      // A call made from inside another (run_js's tools.x()): under that call's code, its result after it.
      if (!parent.nested) { parent.nested = h("div", "ra-tnest"); parent.body.append(parent.nested); }
      parent.nested.append(card.el);
    } else groupIn(body).append(card.el);
    cards.set(id, card);
    refreshGroup(card.el);
    list.schedule();
    return card;
  };

  /** Pictures a tool returned, shown under its result (a screenshot, a chart). */
  const imagesOf = (content: unknown): string[] => Array.isArray(content) ? content.flatMap((p: ContentPart) => (p.type === "image_url" && /^(data:image\/|https?:|\/(?!\/))/.test(p.image_url.url) ? [p.image_url.url] : [])) : [];
  /** The file a finished call is about, when it really is one: open it and, unless the app handles files itself, download it. */
  const offerFile = async (card: ToolCard) => {
    const ws = agent?.workspace;
    const d = displayOf(card.name), a = card.args as { path?: unknown } | null;
    const path = d?.file ? tryDisplay(() => d.file!(card.args)) : FILE_CARD_TOOLS.has(card.name) && a && typeof a === "object" && typeof a.path === "string" ? a.path : null;
    if (!ws || !path || !(await isFile(ws, path))) return;
    const acts = h("div", "ra-tacts");
    const o = h("button", "ra-open", `${t.open} ${path}`); o.type = "button"; o.addEventListener("click", () => openPath(path));
    acts.append(o);
    if (!onOpenFile) { const dl = h("button", "ra-open", t.download); dl.type = "button"; dl.addEventListener("click", () => void panel.download(path)); acts.append(dl); }
    card.body.querySelector(":scope>pre")?.after(acts);
    list.schedule();
  };
  const finishCard = (card: ToolCard, status: ToolStatus, result: string, durationMs?: number, images: string[] = [], details?: unknown) => {
    const ok = status === "ok";
    const fail = status === "error" || status === "blocked";
    card.end.replaceChildren();
    const d = displayOf(card.name);
    const outcome = tryDisplay(d?.outcome && (() => d.outcome!({ args: card.args, status, result, details })));
    if (typeof outcome === "string" && outcome) card.end.append(h("span", "ra-tout", outcome));
    else if (durationMs !== undefined) card.end.append(h("span", "", `${Math.round(durationMs)}ms`));
    const mark = h("span", ok ? "ok" : fail ? "fail" : "");
    if (ok) mark.innerHTML = I.check();
    else if (status === "error") mark.innerHTML = I.xcircle();
    else if (status === "blocked") { mark.innerHTML = I.ban(); mark.title = t.blocked; }
    else mark.textContent = t[status as "declined" | "skipped"] ?? status;
    card.end.append(mark);
    card.el.classList.toggle("fail", fail);
    renderCustom(card, { status, result, details });
    card.update?.remove();
    // Asked when the card is opened: the file may be gone by then, and a folded card costs nothing.
    if (ok) { if (card.el.open) void offerFile(card); else card.el.addEventListener("toggle", () => void offerFile(card), { once: true }); }
    if (!card.result) {
      card.result = h("pre", "");
      card.body.append(h("div", "ra-tlabel", status === "error" ? t.error : t.result), card.result);
    }
    // Pictures are shown under the result; their "[image_url]" placeholders in the text would only repeat them.
    const text = images.length ? result.replace(/^\[image_url\]$/gm, "").trim() : result;
    card.result.textContent = text.length > 20_000 ? text.slice(0, 20_000) + "…" : text || t.emptyResult;
    if (images.length && !card.body.querySelector(".ra-timgs")) {
      const row = h("div", "ra-timgs");
      for (const src of images.slice(0, 4)) { const img = h("img"); img.src = src; img.alt = t.result; img.addEventListener("load", () => list.schedule()); row.append(img); }
      card.body.append(row);
    }
    refreshGroup(card.el);
    list.schedule();
  };

  const noteEl = (text: string, summary?: string, action?: { label: string; onClick: () => void }): HTMLElement => {
    const card = h("div", "ra-card");
    const head = h("div", "ra-ct" + (summary ? "" : " only"));
    head.innerHTML = I.layers() + `<span>${escapeHTML(text)}</span>`;
    card.append(head);
    if (summary) { const md = h("div", "ra-md"); renderMD(md, summary, false); card.append(md); }
    if (action) { const b = h("button", "ra-btn xs subtle", action.label); b.type = "button"; b.addEventListener("click", () => { b.disabled = true; action.onClick(); }); card.append(b); }
    return card;
  };
  const addNote = (text: string, summary?: string, action?: { label: string; onClick: () => void }) => { addRow({ render: () => noteEl(text, summary, action) }); list.schedule(); };
  /** A short notice sized to its text (a run that stopped at the turn limit); its button runs the action and removes the notice. */
  const addWarn = (text: string, action?: { label: string; onClick: () => void }, hint?: string) => {
    const row: VRow = {
      render: () => {
        const el = h("div", "ra-warn"); el.setAttribute("role", "status"); if (hint) el.title = hint;
        el.innerHTML = I.alert(14);
        el.append(h("span", "", text));
        if (action) { const b = h("button", "ra-btn xs", action.label); b.type = "button"; b.addEventListener("click", () => { list.remove(row); action.onClick(); }); el.append(b); }
        return el;
      },
    };
    addRow(row);
    list.schedule();
  };

  const addError = (message: string, retry?: () => void) => {
    const row: VRow = {
      render: () => {
        const card = h("div", "ra-err", message);
        if (retry) { const b = h("button", "ra-btn xs red-subtle", t.retry); b.type = "button"; b.addEventListener("click", () => { list.remove(row); retry(); }); card.append(b); }
        return card;
      },
    };
    addRow(row);
    list.schedule();
  };

  /** Rows for a saved transcript; each reply is built only when scrolled into view. */
  const renderHistory = (messages: ChatMessage[]) => {
    list.clear();
    lastStamp = 0;
    cards.clear();
    histCalls.clear();
    active = null;
    type HistCall = { id: string; name: string; args: unknown; result?: string; status?: ToolStatus; images?: string[] };
    type Item = { kind: "think"; text: string } | { kind: "text"; text: string } | { kind: "call"; call: HistCall };
    // One row per reply, as live: every turn between two user messages; text-less turns (thinking + tool calls) share a group.
    let last: { items: Item[]; calls: HistCall[]; start?: number; end?: number; msg?: ChatMessage } | null = null;
    let lastUserTs: number | undefined;
    // An agent that holds only the recent part of its conversation: the rest comes on demand.
    const src = agent;
    if (src?.hasOlder && src.loadOlder) {
      const b = h("button", "ra-btn ghost ra-older"); b.type = "button"; b.textContent = t.older;
      b.addEventListener("click", () => {
        if (src.busy) { ui.notify(t.olderBusy, "warning"); return; }
        b.disabled = true;
        void src.loadOlder!().catch((err) => { b.disabled = false; ui.notify((err as Error).message, "error"); });
      });
      const el = h("div", "ra-olderrow"); el.append(b);
      addRow({ render: () => el, el });
    }
    const flush = (atEnd = false) => {
      if (!last) return;
      const m = last; last = null;
      // A reply still being written (the session is running) is not folded yet.
      const fold = !(atEnd && agent?.busy);
      addRow({
        render: () => {
          const r = asstRow();
          for (const it of m.items) {
            if (it.kind === "think") {
              // Thinking during a chain of calls sits in the group, before the calls it led to.
              const [d] = thinkEl(it.text, true);
              const lastEl = r.body.lastElementChild;
              if (lastEl instanceof HTMLDetailsElement && lastEl.classList.contains("ra-tg")) lastEl.querySelector(".ra-tgb")!.append(d);
              else r.body.append(d);
            } else if (it.kind === "text") {
              const el = h("div", "ra-md"); renderFinal(el, it.text); r.body.append(el);
            } else {
              const c = it.call;
              const card = makeCard(c.name, c.args);
              groupIn(r.body).append(card.el);
              // A call still running (the session is mid-run) gets its card registered, so its tool_end lands.
              if (c.status) finishCard(card, c.status, c.result ?? "", undefined, c.images);
              else { if (c.id) cards.set(c.id, card); refreshGroup(card.el); }
            }
          }
          if (fold) foldReply(r.body, m.start !== undefined && m.end !== undefined ? m.end - m.start : undefined);
          if (fold && m.msg) r.el!.append(replyFoot(m.msg));
          return r.el!;
        },
      });
    };
    for (const m of messages) {
      if (m.role === "user") {
        flush();
        const s = typeof m.content === "string" ? summaryOf(m) : null;
        if (s !== null) { addNote(t.compacted, s); continue; }
        // The agent's own notes to the model (a loop warning) are not the user's messages.
        if (typeof m.content === "string" && m.content.startsWith("[environment]")) continue;
        lastUserTs = tsOf(m);
        stampBefore(lastUserTs);
        addRow(userRow(m.content as string | ContentPart[], m));
      } else if (m.role === "assistant") {
        const text = textOfContent(m.content);
        const rs = (m as { reasoning_content?: unknown }).reasoning_content; const reasoning = typeof rs === "string" ? rs : "";
        if (!last) last = { items: [], calls: [], start: lastUserTs };
        last.msg = m;
        last.end = tsOf(m) ?? last.end;
        if (last.end) lastStamp = last.end;
        if (reasoning) last.items.push({ kind: "think", text: reasoning });
        if (text) last.items.push({ kind: "text", text });
        for (const c of m.tool_calls ?? []) {
          if (hiddenTools.has(c.function.name)) continue;
          let args: unknown = c.function.arguments;
          try { args = JSON.parse(c.function.arguments); } catch { /* keep the string */ }
          const call: HistCall = { id: c.id ?? "", name: c.function.name, args };
          last.items.push({ kind: "call", call });
          last.calls.push(call);
          if (call.id) histCalls.set(call.id, call);
        }
      } else if (m.role === "tool") {
        const text = textOfContent(m.content);
        const call = last?.calls.find((c) => c.id === (m.tool_call_id ?? ""));
        if (call) { call.result = text; call.status = statusOfResult(text); call.images = imagesOf(m.content); histCalls.delete(call.id); }
      }
    }
    flush(true);
    if (!messages.length) showEmpty();
    syncClear();
    list.scrollToBottom();
  };

  /* --- composer --- */
  /* --- the next-message suggestion (nextPrompt) --- */
  /** Shown greyed in the empty input; Tab takes it. */
  let nextSuggestion: string | null = null;
  /** What the model suggested during the run in progress; shown when it ends. */
  let pendingNext: string | null = null;
  const clearNext = () => {
    pendingNext = null;
    if (nextSuggestion === null) return;
    nextSuggestion = null;
    setBusy(root.dataset.busy === "1");
  };
  const nextPromptTool: Tool<{ text: string }> = {
    name: "suggest_next_prompt",
    description:
      "Offer the user their likely next message: it appears greyed in their input box and Tab sends it there. Call it only in the same reply as your final answer, after writing the answer, and only when an obvious next request follows (after writing a strategy: \"Backtest it over the last year\"). Write it as the user would type it — in the user's language, one short sentence, a request to you, nothing you already did. When no next step is clear, do not call it.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "The suggested message, as the user would type it" } },
      required: ["text"],
      additionalProperties: false,
    },
    readOnly: true,
    endsRun: true,
    display: { hidden: true },
    execute: ({ text }) => {
      pendingNext = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || null;
      return "Shown to the user.";
    },
  };
  /** Every tool the chat's agents get: the host's, plus the built-in suggestion tool. */
  // Scheduled tasks: the store, and the agent's tools over it (their cards in the chat's language).
  const schedCfg = scheduleOpt ? (scheduleOpt === true ? {} : scheduleOpt) : null;
  const schedStore: ScheduleStore | null = schedCfg ? schedCfg.store ?? localSchedules(`__runapps_agent_chat:${project}:schedules`) : null;
  const schedLabels: Record<string, (a: { name?: string }) => string> = { schedule_list: () => t.tSchedList, schedule_add: (a) => t.tSchedAdd.replace("{name}", a.name ?? ""), schedule_update: () => t.tSchedUpdate, schedule_remove: () => t.tSchedRemove };
  const schedTools: Tool[] = schedStore && schedCfg!.tools !== false
    ? scheduleTools(schedStore, { ...schedCfg, onChange: () => refreshSched() }).map((x) => ({ ...x, display: { ...x.display, icon: I.clock(), label: schedLabels[x.name] } }))
    : [];
  const chatTools: Tool[] = [...(agentOpts.tools ?? []), ...(nextPrompt ? [nextPromptTool as Tool] : []), ...schedTools];
  // A host's agent brings its own tools: the ones it hides are read from it as well (when it is attached).
  const hiddenTools = new Set(chatTools.filter((x) => x.display?.hidden).map((x) => x.name));
  const hideToolsOf = (a: ChatAgent) => { for (const x of a.tools ?? []) if (x.display?.hidden) hiddenTools.add(x.name); };
  /** Send is there only while idle with something to send (text, a file, context); steer and follow-up only while busy with something to send. */
  const syncSend = () => {
    const busy = root.dataset.busy === "1", any = !!(ta.value.trim() || pendingFiles.length || pendingContext.length);
    sendBtn.style.display = !busy && any ? "" : "none";
    steerBtn.style.display = fuBtn.style.display = canQueue && busy && any ? "" : "none";
  };
  const setBusy = (busy: boolean) => {
    root.dataset.busy = busy ? "1" : "";
    ta.placeholder = busy && canQueue ? fill(t.placeholderBusy) : (nextSuggestion ?? placeholder ?? t.placeholder);
    hint.textContent = fill(busy && canQueue ? t.hintBusy : nextSuggestion ? t.hintNext : t.hintIdle);
    syncSend();
    stopBtn.style.display = busy ? "" : "none";
    renderQueue();
  };
  /** The queue above the composer: one message shows whole with its actions; several fold into "N queued · Next: …" (a click opens the list). */
  let queueOpen = false;
  const renderQueue = () => {
    const q = agent?.queued ?? [];
    queueEl.style.display = q.length ? "" : "none";
    queueEl.replaceChildren();
    if (!q.length) { queueOpen = false; return; }
    const a = agent;
    const textOf = (m: ChatMessage) => textOfContent(m.content as string | ContentPart[]).replace(/\s*\[attachments\][\s\S]*$/, "").replace(/(^|\n)\[context\] [\s\S]*$/, "").replace(/\s+/g, " ").trim();
    const btn = (icon: string, title: string, fn: () => void) => { const b = h("button"); b.type = "button"; b.innerHTML = icon; b.title = title; b.setAttribute("aria-label", title); b.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return b; };
    const actions = (item: (typeof q)[number]) => {
      const box = h("span", "ra-qa");
      // Send now: a queued follow-up becomes a steer, inserted at the next step of the running task.
      if (item.kind !== "steer") box.append(btn(I.enter(), t.sendNow, () => { if (a.dequeue?.(item.message)) a.steer?.(item.message.content as string | ContentPart[]); renderQueue(); }));
      box.append(btn(I.pen(), t.editQueued, () => {
        if (!a.dequeue?.(item.message)) return;
        ta.value = ta.value.trim() ? `${textOf(item.message)}\n${ta.value}` : textOf(item.message);
        ta.focus(); renderQueue();
      }));
      box.append(btn(I.x(14), t.remove, () => { a.dequeue?.(item.message); renderQueue(); }));
      return box;
    };
    const kindTag = (item: (typeof q)[number]) => (item.kind === "steer" ? h("span", "ra-qk", t.steer) : null);
    queueEl.classList.toggle("open", queueOpen && q.length > 1);
    if (q.length === 1) {
      const item = q[0]!;
      const row = h("div", "ra-qr");
      const tag = kindTag(item);
      row.append(h("span", "ra-qn", t.queuedN.replace("{n}", "1")));
      if (tag) row.append(tag);
      row.append(h("span", "ra-qt", textOf(item.message)), actions(item));
      queueEl.append(row);
      return;
    }
    const head = h("div", "ra-qr ra-qhd");
    const next = h("span", "ra-qt");
    if (!queueOpen) { next.append(h("b", "", t.queueNext)); next.append(textOf(q[0]!.message)); }
    const tog = h("span", "ra-qtog"); tog.innerHTML = I.chevDown(14); tog.title = queueOpen ? t.collapse : t.expand;
    head.append(h("span", "ra-qn", t.queuedNs.replace("{n}", String(q.length))), next, tog);
    head.addEventListener("click", () => { queueOpen = !queueOpen; renderQueue(); });
    queueEl.append(head);
    if (queueOpen) {
      for (const item of q) {
        const row = h("div", "ra-qr");
        const tag = kindTag(item);
        if (tag) row.append(tag);
        row.append(h("span", "ra-qt", textOf(item.message)), actions(item));
        queueEl.append(row);
      }
    }
  };
  const setAlert = (message?: string) => { alertEl.style.display = message ? "" : "none"; alertEl.textContent = message ?? ""; };

  const refreshCommands = async () => {
    const ws = agent?.workspace;
    if (!ws) { commands = []; setSkillCount(0); return; }
    try {
      const [skills, templates] = await Promise.all([ws.skills(), listTemplates(ws)]);
      if (agent?.workspace === ws) setSkillCount(skills.length);
      commands = [
        ...templates.map((p) => ({ name: p.name, description: p.description, kind: t.template })),
        ...skills.map((s) => ({ name: `skill:${s.name}`, description: s.description, kind: t.skill })),
      ];
    } catch { commands = []; setSkillCount(0); }
  };
  let cmdsDismissed = false;
  const currentSuggestions = (): Command[] => {
    const v = ta.value;
    if (cmdsDismissed || !v.startsWith("/") || /\s/.test(v)) return [];
    return [...builtinCommands(), ...commands].filter((c) => `/${c.name}`.startsWith(v)).slice(0, 40);
  };
  const renderCmds = () => {
    syncSend();
    const found = currentSuggestions();
    cmds.style.display = found.length ? "" : "none";
    cmds.replaceChildren();
    if (cmdIndex >= found.length) cmdIndex = 0;
    found.forEach((c, i) => {
      const b = h("button", i === cmdIndex ? "ra-cur" : ""); b.type = "button";
      b.append(h("span", "ra-cn", `/${c.name}`));
      if (c.args) b.append(h("span", "ra-ca", c.args));
      b.append(h("span", "ra-badge", c.kind), h("span", "ra-cd", c.description));
      b.addEventListener("mousedown", (e) => { e.preventDefault(); pickCommand(c); ta.focus(); });
      cmds.append(b);
      if (i === cmdIndex) b.scrollIntoView?.({ block: "nearest" });
    });
  };
  // Typing only touches the popover, once per frame; the transcript and the box never change size.
  const scheduleCmds = () => { if (cmdFrame === null) cmdFrame = requestAnimationFrame(() => { cmdFrame = null; renderCmds(); }); };

  /* --- attachments --- */
  const pendingFiles: Attachment[] = [];
  /** What the host put into the next message (addContext). */
  const pendingContext: Array<{ id: string; label: string; text: string; chip: HTMLElement }> = [];
  const renderFiles = () => { files.style.display = pendingFiles.length || pendingContext.length ? "" : "none"; syncSend(); };
  const removeContext = (id: string) => {
    const i = pendingContext.findIndex((c) => c.id === id);
    if (i < 0) return;
    pendingContext[i]!.chip.remove(); pendingContext.splice(i, 1); renderFiles();
  };
  const addContext = (item: { id?: string; label: string; text: string; title?: string; icon?: string }) => {
    const id = item.id ?? `ctx_${Math.random().toString(36).slice(2, 8)}`;
    removeContext(id);
    // One line: the sent message names the item by its first line.
    item = { ...item, label: item.label.replace(/\s+/g, " ").trim() || "context" };
    const chip = contextChip(item.label, item.title, item.icon);
    const x = h("button"); x.type = "button"; x.innerHTML = I.x(); x.title = t.remove; x.setAttribute("aria-label", t.remove);
    x.addEventListener("click", () => removeContext(id));
    chip.append(x);
    pendingContext.push({ id, label: item.label, text: item.text, chip });
    files.prepend(chip);
    renderFiles();
    return () => removeContext(id);
  };
  const removeFile = (a: Attachment) => { const i = pendingFiles.indexOf(a); if (i >= 0) pendingFiles.splice(i, 1); if (a.preview) URL.revokeObjectURL(a.preview); a.chip.remove(); renderFiles(); };
  // Files are read before they join the message: a send waits for the ones still being read (attach, then Enter at once).
  let reading: Promise<void> = Promise.resolve();
  const addFiles = (list: ArrayLike<File> | null | undefined, paths: Array<string | undefined> = []): Promise<void> => {
    // Copied now: the picker's list is emptied as soon as this returns.
    const files = list ? Array.from(list) : [];
    const run = reading.then(() => readFiles(files, paths));
    reading = run.catch(() => undefined);
    return run;
  };
  const readFiles = async (list: ArrayLike<File> | null | undefined, paths: Array<string | undefined>) => {
    if (attachOpt === false || !list?.length) return;
    for (const [i, file] of Array.from(list).entries()) {
      if (file.size > MAX_ATTACHMENT) { ui.notify(`${file.name} ${t.tooLarge}`, "warning"); continue; }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const image = /^image\/(png|jpe?g|gif|webp)$/.test(file.type);
      const text = image ? null : decodeText(file, bytes);
      const preview = image ? URL.createObjectURL(file) : null;
      const chip = chipEl(safeName(file.name), fmtSize(file.size), preview);
      const x = h("button"); x.type = "button"; x.innerHTML = I.x(); x.title = t.remove; x.setAttribute("aria-label", t.remove);
      chip.append(x);
      const a: Attachment = { file, name: safeName(file.name), bytes, text, image, preview, chip, path: paths[i] };
      x.addEventListener("click", () => removeFile(a));
      pendingFiles.push(a);
      files.append(chip);
    }
    renderFiles();
    ta.focus();
  };
  attachBtn.addEventListener("click", () => chooseFiles(fileInput, (picked) => void addFiles(picked)));
  fileInput.addEventListener("change", () => { void addFiles(fileInput.files); fileInput.value = ""; });
  ta.addEventListener("paste", (e) => {
    const items = Array.from(e.clipboardData?.files ?? []);
    // Office apps put a picture of the selection next to its text: the text is what was meant.
    if (!items.length || e.clipboardData?.getData("text/plain")) return;
    e.preventDefault();
    void addFiles(items);
  });
  let dragDepth = 0;
  root.addEventListener("dragenter", (e) => { if (attachOpt === false || !e.dataTransfer?.types.includes("Files")) return; e.preventDefault(); dragDepth++; root.dataset.drop = "1"; });
  root.addEventListener("dragover", (e) => { if (root.dataset.drop) { e.preventDefault(); e.dataTransfer!.dropEffect = "copy"; } });
  root.addEventListener("dragleave", () => { if (root.dataset.drop && --dragDepth <= 0) { dragDepth = 0; delete root.dataset.drop; } });
  root.addEventListener("drop", (e) => { if (!root.dataset.drop) return; e.preventDefault(); dragDepth = 0; delete root.dataset.drop; void addFiles(e.dataTransfer?.files); });

  /** The message to send: the text, the attachment list (saved to the directory, or inlined), and pictures for the model. */
  const buildContent = async (text: string, taken: Attachment[], target: ChatAgent): Promise<string | ContentPart[]> => {
    if (!taken.length) return text;
    // Saved as files only when the model has file tools to read them; otherwise they go into the message.
    const ws = agentOpts.fileTools === false ? null : target.workspace;
    const lines: string[] = [];
    const parts: ContentPart[] = [];
    // A model known not to see pictures gets none: they are kept as files, and the user is told.
    const blind = taken.some((a) => a.image) && (await target.accepts("image")) === false;
    // A video goes to a model that takes video (or may: the catalogue does not say), inline like a picture.
    const isVideo = (a: Attachment) => /^video\//.test(a.file.type) && a.file.size <= MAX_VIDEO_PART;
    const seesVideo = taken.some(isVideo) && (await target.accepts("video")) !== false;
    if (blind) ui.notify(t.noVision.replace("{model}", (isSlot(target.model) ? "" : target.model) || (await target.modelInfo())?.id || t.sDefault), "warning");
    for (const a of taken) {
      const type = a.file.type || (a.text !== null ? "text/plain" : "application/octet-stream");
      if (ws) {
        const path = a.path && (await ws.exists(a.path)) ? a.path : await freePath(ws, uploadsDir, a.name);
        if (path !== a.path) await ws.write(path, a.text ?? a.bytes, type);
        lines.push(`- ${path} (${type}, ${fmtSize(a.file.size)})`);
        void panel.refresh();
      } else if (isPdf(a.name, a.file.type, a.bytes)) {
        // No directory to save it in: its text goes in the message (pdf.js, loaded now).
        let text = "";
        try { text = formatPdfText(a.name, await extractPdfText(a.bytes)); } catch (err) { text = `Could not read the PDF: ${(err as Error).message}`; }
        if (text.length > MAX_INLINE_TEXT) text = text.slice(0, MAX_INLINE_TEXT) + "\n[… truncated]";
        lines.push(`- ${a.name} (${type}, ${fmtSize(a.file.size)}) — its text below`);
        parts.push({ type: "text", text: `<file name="${a.name}">\n${text}\n</file>` });
      } else if (a.text !== null && a.text.length <= MAX_INLINE_TEXT) {
        lines.push(`- ${a.name} (${type}, ${fmtSize(a.file.size)}) — contents below`);
        parts.push({ type: "text", text: `<file name="${a.name}">\n${a.text}\n</file>` });
      } else lines.push(`- ${a.name} (${type}, ${fmtSize(a.file.size)}) — ${a.image && !blind ? "the picture below" : isVideo(a) && seesVideo ? "the video below" : "not readable here"}`);
      if (isVideo(a) && seesVideo) {
        const b64 = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(a.file); });
        parts.push({ type: "video_url", video_url: { url: b64 } } as ContentPart);
      }
      if (a.image && !blind && a.file.size <= MAX_IMAGE_PART) {
        if (uploadImage) {
          // The host puts the picture where its server reads it: the message carries the address.
          try { parts.push({ type: "image_url", image_url: { url: await uploadImage(a.file) } }); }
          catch (err) { ui.notify(`${a.name}: ${(err as Error)?.message || String(err)}`, "error"); }
          continue;
        }
        const b64 = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsDataURL(a.file); });
        parts.push({ type: "image_url", image_url: { url: b64 } });
      }
    }
    const note = ws ? `${ATTACH_MARK} files the user attached, saved in the directory (read them with read_file):` : `${ATTACH_MARK} files the user attached:`;
    const content: ContentPart[] = [];
    if (text) content.push({ type: "text", text });
    content.push({ type: "text", text: `${note}\n${lines.join("\n")}` });
    content.push(...parts);
    return content;
  };

  let sending = false;
  const send = async (mode: "prompt" | "steer" | "followUp") => {
    await reading;
    const text = ta.value.trim();
    if ((!text && !pendingFiles.length && !pendingContext.length) || !agent || sending) return;
    clearNext();
    if (runBuiltin(text)) return;
    // Without a queue nothing is sent while a run (or a compaction) is going: the text waits in the composer.
    if (!canQueue && (agent.busy || compacting)) return;
    // While compacting, a message waits for it and then runs (Enter, Steer and Follow-up alike).
    if (compacting) mode = "followUp";
    const a = agent;
    // The files are taken now, so a second Enter while they are being written cannot send them again.
    const taken = pendingFiles.splice(0);
    for (const f of taken) f.chip.remove();
    const takenCtx = pendingContext.splice(0);
    for (const c of takenCtx) c.chip.remove();
    renderFiles();
    ta.value = ""; renderCmds(); setAlert();
    sending = true;
    let content: string | ContentPart[];
    try {
      content = await buildContent(text, taken, a);
      // The host's context goes right after the typed text, one part each.
      if (takenCtx.length) {
        const parts: ContentPart[] = typeof content === "string" ? (content ? [{ type: "text", text: content }] : []) : content;
        const at = parts.length && parts[0]!.type === "text" && !(parts[0] as { text: string }).text.startsWith(ATTACH_MARK) ? 1 : 0;
        parts.splice(at, 0, ...takenCtx.map((c): ContentPart => ({ type: "text", text: `${CONTEXT_MARK}${c.label}\n${c.text}` })));
        content = parts;
      }
    } catch (err) {
      // Nothing was sent: the text, the files and the context go back where they were.
      ta.value = text;
      pendingFiles.unshift(...taken);
      for (const f of taken.slice().reverse()) files.prepend(f.chip);
      pendingContext.unshift(...takenCtx);
      for (const c of takenCtx.slice().reverse()) files.prepend(c.chip);
      renderFiles();
      setAlert((err as Error).message);
      return;
    } finally {
      sending = false;
    }
    for (const f of taken) if (f.preview) URL.revokeObjectURL(f.preview);
    if (!a.busy) mode = "prompt";
    try {
      if (mode === "prompt") {
        // Drawn now; the agent's run_start hands this row its message.
        if (agent === a && !a.busy) awaitingRow = addUser(content);
        await a.prompt(content);
        return;
      }
      if (mode === "steer") a.steer?.(content);
      else void a.followUp?.(content).catch(() => undefined);
      renderQueue();
    } catch (err) { awaitingRow = null; setAlert((err as Error).message); }
  };

  ta.addEventListener("input", () => { cmdsDismissed = false; if (ta.value) clearNext(); syncSend(); scheduleCmds(); });
  ta.addEventListener("keydown", (e) => {
    // Confirming a word in an input method is not sending (Safari reports it with keyCode 229).
    if (e.isComposing || e.keyCode === 229) return;
    const found = currentSuggestions();
    if (found.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); cmdIndex = (cmdIndex + 1) % found.length; renderCmds(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); cmdIndex = (cmdIndex - 1 + found.length) % found.length; renderCmds(); return; }
      if (e.key === "Tab") { e.preventDefault(); ta.value = `/${found[cmdIndex]!.name} `; renderCmds(); return; }
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); pickCommand(found[cmdIndex]!); return; }
      if (e.key === "Escape") { cmdsDismissed = true; cmds.style.display = "none"; return; }
    }
    // The suggested next message: Tab puts it in the empty input, Esc drops it.
    if (nextSuggestion && !ta.value && e.key === "Tab" && !e.shiftKey) { e.preventDefault(); ta.value = nextSuggestion; clearNext(); syncSend(); return; }
    if (nextSuggestion && !ta.value && e.key === "Escape") { clearNext(); return; }
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    // ⌘↵ on a Mac, Ctrl+↵ elsewhere queues a follow-up while the agent runs. Both modifiers are accepted
    // everywhere (⊞↵ too, when Windows lets the browser see it — the OS binds Win+Enter to Narrator); Alt+↵ still works.
    const queueKey = e.metaKey || e.ctrlKey || e.altKey;
    void send(agent?.busy ? (queueKey ? "followUp" : "steer") : "prompt");
  });
  ta.addEventListener("blur", () => { cmds.style.display = "none"; });
  ta.addEventListener("focus", () => renderCmds());
  sendBtn.addEventListener("click", () => void send("prompt"));
  steerBtn.addEventListener("click", () => void send("steer"));
  fuBtn.addEventListener("click", () => void send("followUp"));
  stopBtn.addEventListener("click", () => { ui.cancelAll(); void agent?.abort(); });
  log.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    // The app's own links first (onLink).
    const link = onLink ? target.closest<HTMLAnchorElement>("a[href]") : null;
    if (link && onLink) {
      let handled = false;
      try { handled = onLink(link.getAttribute("href") ?? "", link.textContent ?? "") === true; } catch (err) { console.warn("agent: onLink failed", err); }
      if (handled) { e.preventDefault(); return; }
    }
    const pathEl = target.closest<HTMLElement>(".ra-path");
    if (pathEl?.dataset.path) { e.preventDefault(); openPath(pathEl.dataset.path); return; }
    const a = target.closest<HTMLAnchorElement>(".ra-md a[href]");
    if (a && agent?.workspace) {
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("/") && !href.startsWith("//")) { e.preventDefault(); const ws = agent.workspace; void ws.exists(href).then((ok) => { if (ok) openPath(href); else window.open(a.href, "_blank", "noopener"); }); return; }
    }
  });

  /* --- settings --- */
  type UserSettings = { model?: string; maxTurns?: number; maxTokens?: number; reasoningEffort?: string; summarize?: boolean; reserveTokens?: number; keepRecentTokens?: number };
  // The app's own compaction: what "default" means in the settings.
  const hostCompaction = { summarize: agentOpts.compaction !== false, ...(typeof agentOpts.compaction === "object" ? agentOpts.compaction : {}) };
  const SET_KEY = `__runapps_agent_chat:${project}:settings`;
  const readSettings = (): UserSettings => { try { return JSON.parse(localStorage.getItem(SET_KEY) || "{}") as UserSettings; } catch { return {}; } };
  const writeSettings = (v: UserSettings) => { try { if (Object.keys(v).length) localStorage.setItem(SET_KEY, JSON.stringify(v)); else localStorage.removeItem(SET_KEY); } catch { /* private mode */ } };
  let userSettings: UserSettings = givenAgent ? {} : readSettings();
  const hasSettings = opts.settings ?? !givenAgent;
  let settingsTab = 0;
  if (!hasSettings) setBtn.style.display = "none";
  type CatModel = ModelInfo;
  let modelsCache: CatModel[] | null = null;
  let slotsCache: ModelSlotInfo[] | null = null;
  /** The thinking levels a model offers (its input_schema's `reasoning_effort`, else the old `options.inputs`), or null when it has none. */
  const effortOf = (m: CatModel | undefined): { levels: string[]; def?: string } | null => {
    const p = m?.input_schema?.properties?.reasoning_effort;
    const f = p && typeof p === "object" ? p : m?.input_schema?.properties ? undefined : m?.options?.inputs?.reasoning_effort;
    if (!f) return null;
    const levels = (f.enum ?? []).filter((v): v is string => typeof v === "string");
    return levels.length ? { levels, def: typeof f.default === "string" ? f.default : undefined } : null;
  };
  /** Puts the user's settings on an agent (every open session gets the same ones). */
  const applyTo = (ag: ChatAgent, s: UserSettings, p: "ask" | "auto" | null) => {
    const hostEffort = (agentOpts.extra as { reasoning_effort?: unknown } | undefined)?.reasoning_effort;
    ag.configure({ model: s.model ?? agentOpts.model, maxTurns: s.maxTurns ?? agentOpts.maxTurns ?? 100, maxTokens: s.maxTokens ?? (typeof agentOpts.maxTokens === "number" ? agentOpts.maxTokens : "auto"), permissions: p ?? agentOpts.permissions ?? "ask", reasoningEffort: s.reasoningEffort ?? (typeof hostEffort === "string" ? hostEffort : null), compaction: { summarize: s.summarize ?? hostCompaction.summarize, reserveTokens: s.reserveTokens ?? hostCompaction.reserveTokens, keepRecentTokens: s.keepRecentTokens ?? hostCompaction.keepRecentTokens } });
    // A slot ("@assistant") is the platform's choice for this app, shown like the default: no badge.
    const named = isSlot(ag.model) ? "" : ag.model ?? "";
    modelEl.textContent = named; modelEl.style.display = named ? "" : "none";
  };
  const saveSettings = (next: UserSettings) => { userSettings = next; writeSettings(next); for (const ag of live.values()) applyTo(ag, next, permChoice); showUsage_(agent); };
  const loadModels = async (): Promise<CatModel[]> => {
    if (provider?.models) { try { modelsCache ??= (await provider.models()).filter((m) => !m.capability || m.capability === "text" || m.capability === "vision") as CatModel[]; } catch { /* no catalogue */ } }
    // The host's model may be a slot of the app ("@assistant"), and a host that names none runs on the app's
    // "assistant" slot when it declares one: the model the slot runs on now is what "default" means here.
    if (provider && (!agentOpts.model || isSlot(agentOpts.model))) slotsCache ??= await slotsOf(provider);
    return modelsCache ?? [];
  };
  /** What the host runs on: the model or slot it named, else the app's "assistant" slot when it declares one. Known once loadModels() has run. */
  const hostModel = (): string | undefined => agentOpts.model ?? defaultSlotOf(slotsCache ?? []);
  /** The model in force when the user has chosen none: the host's (a named model, or its slot's), else the provider's default. Known once loadModels() has run. */
  const baseModel = (): CatModel | undefined => catalogueEntry(modelsCache ?? [], slotsCache ?? [], hostModel());
  /** A model's name for the user: a slot reads as the model it runs on. */
  const shownModel = (model: string | undefined): string => (isSlot(model) ? baseModel()?.id ?? "" : model ?? "");
  // A model chosen earlier that the catalogue no longer lists (the host removed it) is forgotten: the default applies again.
  if (userSettings.model && provider?.models) {
    void loadModels().then((list) => {
      if (!list.length || !userSettings.model || list.some((m) => m.id === userSettings.model)) return;
      const { model: _gone, ...rest } = userSettings;
      saveSettings(rest);
    });
  }
  const kTok = (n?: number) => (typeof n === "number" ? (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)) : "?");
  /** The model's price as one line ("" when the catalogue gives none). */
  const priceOf = (m?: CatModel): string => {
    const p = m?.price;
    if (!p || (p.input === undefined && p.output === undefined)) return "";
    const line = t.sPriceLine.replace("{in}", fmtPrice(p.input ?? 0, p.currency)).replace("{out}", fmtPrice(p.output ?? 0, p.currency));
    return p.per_call ? `${line} · ${t.sPerCall.replace("{amount}", fmtPrice(p.per_call, p.currency))}` : line;
  };
  const openSettings = async () => {
    if (menu) { closeMenu(); return; }
    if (!agent) return;
    const a = agent;
    // This menu's own reference: another menu opened while the catalogue loads replaces it.
    const mine = h("div", "ra-menu ra-set");
    menu = mine;
    placeMenu(mine);
    const cur = a.settings;
    const sel = (options: Array<{ value: string; label: string; note?: string }>, value: string) => { const b = selectBox(root, { options, value, filterLabel: t.filter }); menuSelects.push(b); return b; };
    const modelSel = sel([{ value: "", label: t.sDefault }], "");
    const lim = h("div", "ra-lim");
    const effortSel = sel([], "");
    const effortNote = h("div", "ra-lim");
    const chosenModel = () => { const id = modelSel.value || baseModel()?.id; return modelsCache?.find((x) => x.id === id); };
    const showLim = () => {
      const m = chosenModel();
      const sees = modelAccepts(m, "image");
      const price = priceOf(m);
      lim.textContent = m ? `${t.context} ${kTok(m.max_input_tokens)} · ${t.sMaxTokens} ${kTok(m.max_tokens)}${sees === undefined ? "" : ` · ${sees ? t.sVisionYes : t.sVisionNo}`}${price ? ` · ${t.sPrice}: ${price}` : ""}` : "";
      // Thinking levels follow the model: the list is the catalogue's, the first entry its default.
      const eff = effortOf(m);
      const keep = effortSel.value;
      effortSel.setOptions([{ value: "", label: t.sEffortDefault, note: eff?.def }, ...(eff?.levels ?? []).map((l) => ({ value: l, label: l }))]);
      effortSel.disabled = !eff;
      effortSel.value = eff && eff.levels.includes(keep) ? keep : "";
      effortNote.textContent = eff ? "" : t.sEffortNone;
      effortNote.style.display = eff ? "none" : "";
    };
    modelSel.el.addEventListener("change", showLim);
    const modelOpts: Array<{ value: string; label: string; note?: string }> = [];
    if (provider?.models) {
      await loadModels();
      if (menu !== mine) return;
      const def = baseModel();
      // The platform default names the model it is; each model shows its context / output limits.
      modelOpts.push({ value: "", label: t.sDefault, note: def?.id });
      // A model that sees pictures says so next to its limits.
      // Each model: whether it sees pictures, its context / output limits and its price (input / output per M tokens).
      for (const m of modelsCache ?? []) {
        const p = m.price, price = p && (p.input !== undefined || p.output !== undefined) ? ` · ${fmtPrice(p.input ?? 0, p.currency)} / ${fmtPrice(p.output ?? 0, p.currency)}` : "";
        modelOpts.push({ value: m.id, label: m.id, note: `${modelAccepts(m, "image") ? `${t.sVision} · ` : ""}${kTok(m.max_input_tokens)} / ${kTok(m.max_tokens)}${price}` });
      }
    } else modelOpts.push({ value: "", label: t.sDefault });
    // The app's slot is the "default" entry, not a model of its own.
    const curModel = isSlot(cur.model) ? "" : cur.model ?? "";
    if (curModel && !modelOpts.some((o) => o.value === curModel)) modelOpts.push({ value: curModel, label: curModel });
    modelSel.setOptions(modelOpts);
    modelSel.value = curModel;
    showLim();
    if (cur.reasoningEffort && effortSel.options.some((o) => o.value === cur.reasoningEffort)) effortSel.value = cur.reasoningEffort;
    const turns = h("input"); turns.type = "number"; turns.min = "1"; turns.max = "1000"; turns.step = "1"; turns.value = String(cur.maxTurns);
    const tokMode = sel([{ value: "auto", label: t.sAuto }, { value: "n", label: t.sCustomN }], "auto");
    const tokN = h("input"); tokN.type = "number"; tokN.min = "256"; tokN.step = "256"; tokN.value = String(typeof cur.maxTokens === "number" ? cur.maxTokens : 8192);
    tokMode.value = typeof cur.maxTokens === "number" ? "n" : "auto"; tokN.style.display = tokMode.value === "n" ? "" : "none";
    tokMode.el.addEventListener("change", () => { tokN.style.display = tokMode.value === "n" ? "" : "none"; });
    const perm = sel([{ value: "ask", label: t.sAsk }, { value: "auto", label: t.sAutoPerm }, ...(cur.permissions === "custom" ? [{ value: "custom", label: t.sCustom }] : [])], cur.permissions);
    const field = (label: string, ...els: HTMLElement[]) => { const l = h("div", "ra-fld"); l.append(h("span", "", label), ...els); return l; };
    const tokRow = h("div", "ra-row"); tokRow.append(tokMode.el, tokN);
    const own = h("div", "ra-pane");
    own.append(field(t.sModel, modelSel.el), lim, field(t.sEffort, effortSel.el), effortNote, field(t.sMaxTurns, turns), field(t.sMaxTokens, tokRow));
    if (permissionsSetting !== false) own.append(field(t.sPerms, perm.el));
    // Context: how the conversation is kept within the model's window.
    const cc = cur.compaction;
    const sumSel = sel([{ value: "summary", label: t.sCompactSummary }, { value: "trim", label: t.sCompactTrim }], cc.summarize === false ? "trim" : "summary");
    const numPick = (value: number | undefined, def: number) => {
      const mode = sel([{ value: "auto", label: t.sDefaultN.replace("{n}", fmtTokens(def)) }, { value: "n", label: t.sCustomN }], value !== undefined && value !== def ? "n" : "auto");
      const input = h("input"); input.type = "number"; input.min = "1024"; input.step = "1024"; input.value = String(value ?? def);
      const row = h("div", "ra-row"); row.append(mode.el, input);
      const sync = () => { input.style.display = mode.value === "n" ? "" : "none"; };
      mode.el.addEventListener("change", sync); sync();
      /** The number chosen, or undefined for the default. */
      const read = (): number | undefined => { if (mode.value !== "n") return undefined; const v = parseInt(input.value, 10); return Number.isFinite(v) && v >= 1024 ? v : undefined; };
      return { row, read, mode, input };
    };
    const atPick = numPick(cc.reserveTokens, hostCompaction.reserveTokens ?? DEFAULT_COMPACTION.reserveTokens);
    const keepPick = numPick(cc.keepRecentTokens, hostCompaction.keepRecentTokens ?? DEFAULT_COMPACTION.keepRecentTokens);
    const keepField = field(t.sKeepRecent, keepPick.row);
    const compactNote = h("div", "ra-lim");
    const showCompact = () => {
      const summary = sumSel.value === "summary";
      keepField.style.display = summary ? "" : "none";
      // What the choice comes to with the model picked above: the thresholds are capped by its window.
      const m = chosenModel();
      const inCap = agentOpts.maxInputTokens;
      const known = typeof m?.max_input_tokens === "number" && m.max_input_tokens > 0 ? m.max_input_tokens : 128_000;
      const window = typeof inCap === "number" ? Math.min(inCap, known) : known;
      const r = resolveSettings(window, { reserveTokens: atPick.read() ?? hostCompaction.reserveTokens, keepRecentTokens: keepPick.read() ?? hostCompaction.keepRecentTokens });
      const name = m?.id ?? (modelSel.value || t.sDefault);
      compactNote.textContent = (summary ? t.sCompactNote.replace("{keep}", fmtTokens(r.keepRecentTokens)) : t.sCompactNoteTrim)
        .replace("{model}", name).replace("{at}", fmtTokens(r.reserveTokens)).replace("{window}", fmtTokens(window));
    };
    for (const el of [sumSel.el, modelSel.el, atPick.mode.el, keepPick.mode.el]) el.addEventListener("change", showCompact);
    for (const el of [atPick.input, keepPick.input]) el.addEventListener("input", showCompact);
    showCompact();
    const ctxPane = h("div", "ra-pane");
    ctxPane.append(field(t.sCompact, sumSel.el), field(t.sCompactAt, atPick.row), keepField, compactNote);
    // The host's own settings, each tab a pane: drawn here, read back on Apply.
    const hostReads: Array<() => void> = [];
    const hostPane = (tab: SettingsTab) => {
      const pane = h("div", "ra-pane");
      for (const f of tab.fields) {
        if (f instanceof HTMLElement) { f.classList.add("ra-host"); pane.append(f); continue; }
        if (f.type === "toggle") {
          const row = h("label", "ra-tgl");
          const box = h("input"); box.type = "checkbox"; box.checked = f.value();
          const text = h("span", "", f.label);
          if (f.hint) text.append(h("small", "", f.hint));
          row.append(box, text);
          pane.append(row);
          hostReads.push(() => { if (box.checked !== f.value()) f.onChange(box.checked); });
        } else {
          const b = sel(f.options, f.value());
          const fl = field(f.label, b.el);
          if (f.hint) fl.append(h("small", "", f.hint));
          pane.append(fl);
          hostReads.push(() => { if (b.value !== f.value()) f.onChange(b.value); });
        }
      }
      return pane;
    };
    const panes = [own, ctxPane, ...(settingsTabs ?? []).map(hostPane)];
    if (panes.length > 1) {
      // Tabs: the chat's own first, then the host's; the panel reopens on the tab last shown.
      const bar = h("div", "ra-tabs"); bar.setAttribute("role", "tablist");
      const tabs = [t.sTabModel, t.sTabContext, ...(settingsTabs ?? []).map((x) => x.label)].map((label, i) => {
        const b = h("button", "ra-tab", label); b.type = "button"; b.setAttribute("role", "tab");
        b.addEventListener("click", () => show(i));
        return b;
      });
      const show = (i: number) => {
        settingsTab = i;
        panes.forEach((p, j) => { p.hidden = j !== i; });
        tabs.forEach((b, j) => { b.classList.toggle("on", j === i); b.setAttribute("aria-selected", String(j === i)); });
      };
      bar.append(...tabs);
      menu.append(bar, ...panes);
      show(Math.min(settingsTab, panes.length - 1));
    } else menu.append(own);
    const btns = h("div", "ra-btns");
    const resetB = h("button", "ra-btn xs ghost", t.reset); resetB.type = "button";
    const applyB = h("button", "ra-btn xs solid", t.apply); applyB.type = "button";
    btns.append(resetB, applyB);
    menu.append(btns);
    resetB.addEventListener("click", () => {
      for (const f of (settingsTabs ?? []).flatMap((x) => x.fields)) {
        if (f instanceof HTMLElement || f.default === undefined) continue;
        if (f.type === "toggle") { if (f.value() !== f.default) f.onChange(f.default); } else if (f.value() !== f.default) f.onChange(f.default);
      }
      userSettings = {}; writeSettings({}); setPerm(null, true); for (const ag of live.values()) applyTo(ag, {}, null); closeMenu(); ui.notify(t.applied); showUsage_(agent); });
    applyB.addEventListener("click", () => {
      const next: UserSettings = {};
      if (modelSel.value) next.model = modelSel.value;
      // Saved only when it differs from the app's default, so a later change of that default still reaches this user.
      const n = parseInt(turns.value, 10); if (Number.isFinite(n) && n > 0 && Math.min(1000, n) !== (agentOpts.maxTurns ?? 100)) next.maxTurns = Math.min(1000, n);
      if (tokMode.value === "n") { const k = parseInt(tokN.value, 10); if (Number.isFinite(k) && k > 0) next.maxTokens = k; }
      if (effortSel.value && !effortSel.disabled) next.reasoningEffort = effortSel.value;
      if ((perm.value === "ask" || perm.value === "auto") && perm.value !== (permAuto() ? "auto" : "ask")) setPerm(perm.value);
      const summarize = sumSel.value === "summary";
      if (summarize !== hostCompaction.summarize) next.summarize = summarize;
      const at = atPick.read(); if (at !== undefined) next.reserveTokens = at;
      const keep = keepPick.read(); if (keep !== undefined) next.keepRecentTokens = keep;
      for (const read of hostReads) read();
      saveSettings(next);
      closeMenu(); ui.notify(t.applied);
    });
  };
  setBtn.addEventListener("click", () => void openSettings());

  /* --- sessions menu --- */
  // The settings menu's dropdowns: closed with it, so none keeps a document listener.
  const menuSelects: SelectBox[] = [];
  const closeMenu = () => { menu?.remove(); menu = null; for (const b of menuSelects.splice(0)) b.close(); };
  /** A header menu opens right under the header, however tall the host made it. */
  const placeMenu = (el: HTMLElement) => { root.append(el); el.style.top = `${head.offsetTop + head.offsetHeight + 4}px`; };
  const openMenu = async () => {
    if (menu) { closeMenu(); return; }
    if (!agent?.workspace) return;
    const ws = agent.workspace;
    const mine = h("div", "ra-menu");
    menu = mine;
    placeMenu(mine);
    let all: SessionSummary[] = [];
    try { all = await ws.sessions.list(); } catch { /* none */ }
    if (menu !== mine) return;
    // The conversations: the open one first, marked (also before it is saved), then the others, newest first.
    const cur = agent;
    const others = all.filter((x) => x.id !== cur.id);
    const saved = all.find((x) => x.id === cur.id);
    const sessionRow = (s: SessionSummary | null) => {
      const isCur = !s || s.id === cur.id;
      const row = h("div", "ra-mi" + (isCur ? " ra-cur" : ""));
      const b = h("button"); b.type = "button";
      const bg = s ? live.get(s.id) : undefined;
      const state = s && bg && bg !== cur ? (waiting.has(s.id) ? ` · ${t.waitingAnswer}` : bg.busy || bg.queued?.length ? ` · ${t.running}` : "") : "";
      // The title line: the title shortens, the "Current" tag (and a spinner for a running session) always shows.
      const name = h("span", "ra-mt");
      if (state && !waiting.has(s!.id)) name.append(h("span", "ra-spin"));
      name.append(h("span", "ra-mtt", (s ? s.title : titleOfAgent(cur)) || t.untitled));
      if (isCur) { name.append(h("span", "ra-now", t.current)); row.setAttribute("aria-current", "true"); }
      b.append(name, h("small", "", s ? `${s.messages} ${t.messages} · ${new Date(s.savedAt).toLocaleString()}${state}` : t.notSaved));
      b.addEventListener("click", () => { closeMenu(); if (s && !isCur) void resume(s.id).catch((err) => ui.notify((err as Error).message, "error")); });
      row.append(b);
      if (s) {
        const x = h("button", "ra-x"); x.type = "button"; x.innerHTML = I.trash(); x.title = t.delete; x.setAttribute("aria-label", t.delete);
        x.addEventListener("click", async (e) => {
          e.stopPropagation();
          closeMenu();
          if (await modalConfirm(root, t.delete, t.confirmDelete, { danger: true, ok: t.delete, cancel: t.cancel })) await deleteSession(s.id, false, s.workspace).catch((err) => ui.notify((err as Error).message, "error"));
        });
        row.append(x);
      }
      return row;
    };
    mine.append(sessionRow(saved ?? null));
    if (!others.length) mine.append(h("div", "ra-none", t.noSessions));
    else mine.append(h("div", "ra-sep"));
    for (const s of others) mine.append(sessionRow(s));
    if (others.length) {
      const foot = h("div", "ra-mf");
      const del = h("button", "ra-btn xs ghost"); del.type = "button"; del.innerHTML = I.trash() + escapeHTML(t.deleteAll);
      del.addEventListener("click", async () => {
        closeMenu();
        if (!(await modalConfirm(root, t.deleteAll, t.confirmDeleteAll, { danger: true, ok: t.deleteAll, cancel: t.cancel }))) return;
        try {
          for (const s of all) await deleteSession(s.id, true, s.workspace);
          await newSession();
        } catch (err) { ui.notify((err as Error).message, "error"); }
      });
      foot.append(del);
      mine.append(foot);
    }
  };
  histBtn.addEventListener("click", () => void openMenu());
  newBtn.addEventListener("click", () => { closeMenu(); void newSession().catch((err) => ui.notify((err as Error).message, "error")); });
  clearBtn.addEventListener("click", async () => {
    closeMenu();
    if (await modalConfirm(root, t.clearChat, t.confirmClear, { danger: true, ok: t.clearChat, cancel: t.cancel })) await clearConversation().catch((err) => ui.notify((err as Error).message, "error"));
  });
  document.addEventListener("click", onDocClick, true);
  function onDocClick(e: Event) { if ((e.target as Element | null)?.closest?.(".ra-selp")) return; if (menu && !menu.contains(e.target as Node) && !histBtn.contains(e.target as Node) && !setBtn.contains(e.target as Node) && !skillsBtn.contains(e.target as Node) && !schedBtn.contains(e.target as Node) && !useBtn.contains(e.target as Node)) closeMenu(); }

  /* --- skills menu --- */
  const skillInput = h("input"); skillInput.type = "file"; skillInput.accept = ".zip,application/zip"; skillInput.multiple = true; skillInput.style.display = "none";
  root.append(skillInput);
  const installZips = async (files: ArrayLike<File> | null | undefined) => {
    const ws = agent?.workspace;
    if (!ws || !files?.length) return;
    const names: string[] = [];
    for (const f of Array.from(files)) {
      if (!/\.zip$/i.test(f.name) && f.type !== "application/zip" && f.type !== "application/x-zip-compressed") { ui.notify(`${f.name}: ${t.notZip}`, "warning"); continue; }
      try { names.push(...(await ws.installSkill(f)).map((s) => s.name)); } catch (err) { ui.notify(`${f.name}: ${(err as Error).message}`, "error"); }
    }
    if (names.length) ui.notify(t.skillsInstalled.replace("{names}", names.join(", ")));
    await refreshCommands();
    if (menu?.classList.contains("ra-skm")) { closeMenu(); void openSkills(); }
  };
  skillInput.addEventListener("change", () => { void installZips(skillInput.files); skillInput.value = ""; });
  const openSkills = async () => {
    if (menu) { const was = menu.classList.contains("ra-skm"); closeMenu(); if (was) return; }
    const ws = agent?.workspace;
    if (!ws) return;
    const mine = h("div", "ra-menu ra-skm");
    menu = mine;
    placeMenu(mine);
    let skills: Skill[] = [];
    try { skills = await ws.skills(); } catch (err) { ui.notify((err as Error).message, "error"); }
    if (menu !== mine) return;
    const head = h("div", "ra-skh");
    const up = h("button", "ra-btn xs solid"); up.type = "button"; up.innerHTML = I.upload(13) + `<span>${escapeHTML(t.uploadZip)}</span>`;
    up.addEventListener("click", () => chooseFiles(skillInput, (picked) => void installZips(picked)));
    if (!ws.userSkillsDir) up.style.display = "none";
    head.append(h("span", "", skills.length ? `${t.skills} · ${skills.length}` : t.skills), up);
    mine.append(head);
    if (!skills.length) mine.append(h("div", "ra-none", t.noSkills));
    for (const s of skills) {
      const row = h("div", "ra-mi");
      const b = h("button"); b.type = "button"; b.title = t.useSkill;
      const name = h("span", "ra-mt");
      const isZip = !!s.from && /\.zip$/i.test(s.from);
      name.append(h("span", "ra-mtt", s.name), h("span", "ra-skb", s.builtin ? t.builtinSkill : isZip ? "zip" : t.skillFolder));
      if (s.disableModelInvocation) name.append(h("span", "ra-skb", t.manualOnly));
      b.append(name, h("small", "", s.description));
      // Using a skill: it goes into the composer as /skill:name.
      b.addEventListener("click", () => { closeMenu(); ta.value = `/skill:${s.name} `; ta.focus(); renderCmds(); });
      const act = (icon: string, title: string, fn: () => void, cls = "ra-x ra-ia") => { const x = h("button", cls); x.type = "button"; x.innerHTML = icon; x.title = title; x.setAttribute("aria-label", title); x.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return x; };
      // A folder of the user's opens where it can be edited; anything else opens read-only in the generated folder.
      const view = act(I.eye(), t.open, () => { closeMenu(); openPath(s.from && !isZip ? `${s.from}/SKILL.md` : s.path); });
      const dl = act(I.download(), t.download, () => { if (isZip) void panel.download(s.from!); else void panel.downloadFolder(s.from ?? s.dir); });
      const del = act(I.trash(), t.delete, async () => {
        closeMenu();
        // A zip of several skills goes as a whole: say which go with it.
        const packed = isZip ? skills.filter((x) => x.from === s.from).map((x) => x.name) : [s.name];
        const msg = packed.length > 1 ? t.confirmDeleteZip.replace("{zip}", s.from!.replace(/^.*\//, "")).replace("{names}", packed.join("、")) : t.confirmDeleteSkill.replace("{name}", s.name).replace("{path}", s.from ?? "");
        if (!(await modalConfirm(root, t.delete, msg, { danger: true, ok: t.delete, cancel: t.cancel }))) return;
        try { await ws.removeSkill(s.name); await refreshCommands(); ui.notify(t.skillRemoved.replace("{name}", packed.join(", "))); } catch (err) { ui.notify((err as Error).message, "error"); }
      }, "ra-x");
      if (s.builtin || !s.from?.startsWith((ws.userSkillsDir ?? "\u0000") + "/")) del.style.display = "none";
      row.append(b, view, dl, del);
      mine.append(row);
    }
    mine.append(h("div", "ra-skf", (ws.userSkillsDir ? t.skillsHint.replace("{user}", ws.userSkillsDir) : t.skillsHintNoUser).replace("{dir}", ws.skillsDir)));
    // A zip dropped on the menu installs like the upload button.
    // Without user skills (the app's only), a dropped zip is no install: the menu takes no drops.
    if (ws.userSkillsDir) mine.addEventListener("dragover", (e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); e.stopPropagation(); mine.classList.add("drop"); } });
    mine.addEventListener("dragleave", () => mine.classList.remove("drop"));
    if (ws.userSkillsDir) mine.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); mine.classList.remove("drop"); void installZips(e.dataTransfer?.files); });
  };
  skillsBtn.addEventListener("click", () => void openSkills());

  /* --- scheduled tasks --- */
  if (!schedStore) schedBtn.style.display = "none";
  const schedLimits: ScheduleLimits = { minMinutes: schedCfg?.minMinutes, maxTasks: schedCfg?.maxTasks };
  const dayNames = t.schedDayNames.split(",");
  const zhWords = /[\u4e00-\u9fff]/.test(t.sched);
  const fmtShort = (ms: number) => { const s = formatLocalTime(ms); return s.slice(0, 4) === String(new Date().getFullYear()) ? s.slice(5) : s; };
  /** Runs one task: in its own conversation (made on its first run), or the one conversation when the chat keeps only one. */
  const runScheduled = async (task: ScheduledTask): Promise<{ status: "ok" | "error" | "stopped"; note?: string; cost?: number }> => {
    await ready;
    const text = `${t.schedRunHead.replace("{name}", task.name).replace("{time}", formatLocalTime(Date.now()))}\n\n${task.prompt}`;
    let a: ChatAgent;
    if (givenAgent || oneChat) a = agent ?? givenAgent!;
    else {
      const sid = task.session ?? `sched_${task.id}`;
      if (!task.session) { const cur = await schedStore!.get(task.id); if (cur) await schedStore!.put({ ...cur, session: sid }); }
      a = agent?.id === sid ? agent : live.get(sid) ?? await makeAgent(sid);
      if (a !== agent) { await a.ready(); live.set(sid, a); watchBackground(a); }
    }
    // Its own conversation is named after it (the first message would be the run's header).
    if (!givenAgent && !oneChat) a.setTitle?.(`⏰ ${task.name}`);
    ui.notify(t.schedStarted.replace("{name}", task.name));
    const r = a === agent ? await promptFromHost(text) : await a.prompt(text);
    refreshHistCount();
    if (r.reason === "error" || r.reason === "max_turns") ui.notify(t.schedFailed.replace("{name}", task.name).replace("{error}", r.error?.message ?? r.reason), "warning");
    return { status: r.reason === "done" ? "ok" : r.reason === "aborted" ? "stopped" : "error", ...(r.error ? { note: r.error.message } : r.reason === "max_turns" ? { note: "turn limit" } : {}), ...(r.usage?.total_cost ? { cost: r.usage.total_cost } : {}) };
  };
  /** Idle: nothing running in any conversation, no question open, not switching, the user not typing. */
  const schedIdle = () => mounted && !switching && !!agent && asked === 0 && waiting.size === 0
    && ![...live.values()].some((a) => a.busy || (a.queued?.length ?? 0) > 0)
    && !(document.activeElement === ta && ta.value.trim());
  const scheduler = schedStore ? new Scheduler({ store: schedStore, run: runScheduled, idle: schedIdle, lockPrefix: `__runapps_agent_chat:${project}:schedules`, onChange: () => refreshSched() }) : null;
  if (scheduler) {
    // Each run that ends is a moment the chat may have become idle: look again.
    const again = () => setTimeout(() => void scheduler.tick(), 1500);
    let lastBusy = false;
    const poll = setInterval(() => { const b = !schedIdle(); if (lastBusy && !b) again(); lastBusy = b; }, 3000);
    unmountHooks.push(() => { clearInterval(poll); scheduler.stop(); });
  }
  let schedView: "list" | "form" = "list";
  const refreshSched = () => {
    if (!schedStore) return;
    void schedStore.list().then((all) => {
      setSchedCount(all.filter((x) => x.enabled).length);
      if (menu?.classList.contains("ra-schm") && schedView === "list") drawSchedList(menu);
    }).catch(() => undefined);
  };
  const openSched = () => {
    if (menu) { const was = menu.classList.contains("ra-schm"); closeMenu(); if (was) return; }
    if (!schedStore) return;
    const mine = h("div", "ra-menu ra-skm ra-schm");
    menu = mine;
    placeMenu(mine);
    void drawSchedList(mine);
  };
  const drawSchedList = async (mine: HTMLElement) => {
    schedView = "list";
    let all: ScheduledTask[] = [];
    try { all = await schedStore!.list(); } catch (err) { ui.notify((err as Error).message, "error"); }
    if (menu !== mine) return;
    all.sort((a, b) => (a.enabled === b.enabled ? (a.next ?? Infinity) - (b.next ?? Infinity) : a.enabled ? -1 : 1));
    mine.replaceChildren();
    const head = h("div", "ra-skh");
    const add = h("button", "ra-btn xs solid"); add.type = "button"; add.innerHTML = I.plus(13) + `<span>${escapeHTML(t.schedNew)}</span>`;
    add.addEventListener("click", () => drawSchedForm(mine, null));
    head.append(h("span", "", all.length ? `${t.sched} · ${all.length}` : t.sched), add);
    mine.append(head);
    if (!all.length) mine.append(h("div", "ra-none", t.schedNone));
    const statusWord = { ok: t.schedOk, error: t.schedErr, stopped: t.schedStopped } as const;
    for (const task of all) {
      const row = h("div", "ra-mi" + (task.enabled ? "" : " ra-off"));
      const b = h("button"); b.type = "button"; b.title = t.schedEdit;
      const name = h("span", "ra-mt");
      const running = scheduler?.running.has(task.id);
      if (running) name.append(h("span", "ra-spin"));
      name.append(h("span", "ra-mtt", task.name));
      if (running) name.append(h("span", "ra-skb on", t.schedRunning));
      else if (!task.enabled) name.append(h("span", "ra-skb", t.schedPaused));
      if (task.by === "agent") name.append(h("span", "ra-skb", t.schedByAI));
      const when = `${describeSchedule(task.schedule, zhWords ? "zh" : "en")} · ${task.enabled && task.next ? t.schedNext.replace("{time}", fmtShort(task.next)) : task.enabled ? t.schedNoNext : t.schedPaused}`;
      b.append(name, h("small", "", when));
      if (task.last) b.append(h("small", task.last.status === "ok" ? "" : "ra-bad", t.schedLast.replace("{time}", fmtShort(task.last.at)).replace("{status}", statusWord[task.last.status] + (task.last.note ? ` (${task.last.note})` : ""))));
      b.addEventListener("click", () => drawSchedForm(mine, task));
      const act = (icon: string, title: string, fn: () => void, cls = "ra-x ra-ia") => { const x = h("button", cls); x.type = "button"; x.innerHTML = icon; x.title = title; x.setAttribute("aria-label", title); x.addEventListener("click", (e) => { e.stopPropagation(); fn(); }); return x; };
      const runB = act(I.play(), t.schedRunNow, () => {
        void scheduler!.runNow(task.id).then((ok) => { if (!ok) ui.notify(t.schedBusy, "warning"); });
        setTimeout(refreshSched, 100);
      });
      const pauseB = act(task.enabled ? I.pause() : I.clock(13), task.enabled ? t.schedPause : t.schedResume, async () => {
        try { const cur = await schedStore!.get(task.id); if (cur) await schedStore!.put(changeTask(cur, { enabled: !cur.enabled }, schedLimits)); } catch (err) { ui.notify((err as Error).message, "error"); }
        refreshSched();
      });
      const openB = act(I.message(), t.schedOpen, () => { closeMenu(); if (task.session) void resume(task.session).catch((err) => ui.notify((err as Error).message, "error")); });
      if (!task.session || givenAgent || oneChat) openB.style.display = "none";
      const del = act(I.trash(), t.schedDel, async () => {
        closeMenu();
        if (!(await modalConfirm(root, t.schedDel, t.schedDelMsg.replace("{name}", task.name), { danger: true, ok: t.delete, cancel: t.cancel }))) return;
        try { await schedStore!.delete(task.id); } catch (err) { ui.notify((err as Error).message, "error"); }
        refreshSched();
      }, "ra-x");
      row.append(b, runB, pauseB, openB, del);
      mine.append(row);
    }
    mine.append(h("div", "ra-skf", t.schedHint));
  };
  /** The add / edit form, in the same menu. */
  const drawSchedForm = (mine: HTMLElement, task: ScheduledTask | null) => {
    schedView = "form";
    for (const b of menuSelects.splice(0)) b.close();
    mine.replaceChildren();
    const form = h("div", "ra-schf");
    const field = (label: string, ...els: HTMLElement[]) => { const l = h("div", "ra-fld"); l.append(h("span", "", label), ...els); return l; };
    const nameIn = h("input"); nameIn.type = "text"; nameIn.placeholder = t.schedNamePh; nameIn.value = task?.name ?? "";
    const promptIn = h("textarea"); promptIn.placeholder = t.schedPromptPh; promptIn.value = task?.prompt ?? "";
    const s0: Schedule = task?.schedule ?? { type: "daily", time: "09:00" };
    const typeSel = selectBox(root, { options: [{ value: "once", label: t.schedOnce }, { value: "every", label: t.schedEvery }, { value: "daily", label: t.schedDaily }, { value: "cron", label: t.schedCron }], value: s0.type });
    menuSelects.push(typeSel);
    // once
    const atIn = h("input"); atIn.type = "datetime-local";
    const at0 = s0.type === "once" ? parseLocalTime(s0.at) : Date.now() + 3600_000;
    atIn.value = formatLocalTime(Number.isFinite(at0) ? at0 : Date.now() + 3600_000).replace(" ", "T");
    // every
    const everyN = h("input"); everyN.type = "number"; everyN.min = "1"; everyN.step = "1";
    const m0 = s0.type === "every" ? s0.minutes : 60;
    const unit0 = m0 % 1440 === 0 ? "1440" : m0 % 60 === 0 ? "60" : "1";
    everyN.value = String(m0 / Number(unit0));
    const unitSel = selectBox(root, { options: [{ value: "1", label: t.schedMin }, { value: "60", label: t.schedHour }, { value: "1440", label: t.schedDay }], value: unit0 });
    menuSelects.push(unitSel);
    const everyRow = h("div", "ra-row"); everyRow.append(everyN, unitSel.el);
    // daily
    const timeIn = h("input"); timeIn.type = "time"; timeIn.value = s0.type === "daily" ? s0.time : "09:00";
    const days = new Set<number>(s0.type === "daily" && s0.days?.length ? s0.days : [0, 1, 2, 3, 4, 5, 6]);
    const dayRow = h("div", "ra-days");
    // Monday first.
    for (const d of [1, 2, 3, 4, 5, 6, 0]) {
      const db = h("button", days.has(d) ? "on" : "", dayNames[d]); db.type = "button";
      db.addEventListener("click", () => { if (days.has(d)) { if (days.size > 1) days.delete(d); } else days.add(d); db.classList.toggle("on", days.has(d)); preview(); });
      dayRow.append(db);
    }
    const dailyBox = h("div", "ra-row ra-col2"); dailyBox.append(timeIn, dayRow);
    // cron
    const cronIn = h("input"); cronIn.type = "text"; cronIn.placeholder = "0 9 * * 1-5"; cronIn.value = s0.type === "cron" ? s0.cron : "";
    const cronBox = h("div", "ra-fld"); cronBox.append(cronIn, h("span", "ra-note", t.schedCronHint));
    const whenBox = h("div", "ra-fld");
    const note = h("div", "ra-note");
    const build = (): Schedule => {
      switch (typeSel.value) {
        case "once": return { type: "once", at: atIn.value.replace("T", " ") };
        case "every": return { type: "every", minutes: Math.round(Number(everyN.value) * Number(unitSel.value)) };
        case "cron": return { type: "cron", cron: cronIn.value.trim() };
        default: return { type: "daily", time: timeIn.value, ...(days.size < 7 ? { days: [...days].sort((a, b) => a - b) } : {}) };
      }
    };
    const preview = () => {
      const sc = build();
      const problem = checkSchedule(sc, schedLimits.minMinutes ?? 5);
      const nx = problem ? null : nextRun(sc, Date.now());
      note.textContent = problem ?? (nx ? t.schedNext.replace("{time}", formatLocalTime(nx)) : t.schedNoNext);
      note.classList.toggle("err", !!problem || !nx);
      save.disabled = !!problem || !nx || !nameIn.value.trim() || !promptIn.value.trim();
    };
    const showType = () => {
      const v = typeSel.value;
      whenBox.replaceChildren(typeSel.el, ...(v === "once" ? [atIn] : v === "every" ? [everyRow] : v === "cron" ? [cronBox] : [dailyBox]));
      preview();
    };
    typeSel.el.addEventListener("change", showType);
    unitSel.el.addEventListener("change", preview);
    for (const el of [nameIn, promptIn, atIn, everyN, timeIn, cronIn]) el.addEventListener("input", preview);
    const btns = h("div", "ra-btns");
    const cancel = h("button", "ra-btn xs ghost", t.cancel); cancel.type = "button";
    const save = h("button", "ra-btn xs solid", t.schedSave); save.type = "button";
    cancel.addEventListener("click", () => { for (const b of menuSelects.splice(0)) b.close(); void drawSchedList(mine); });
    save.addEventListener("click", async () => {
      try {
        const fields = { name: nameIn.value, prompt: promptIn.value, schedule: build() };
        if (task) { const cur = await schedStore!.get(task.id); if (!cur) throw new Error("gone"); await schedStore!.put(changeTask(cur, { ...fields, enabled: true }, schedLimits)); }
        else {
          if ((await schedStore!.list()).length >= (schedLimits.maxTasks ?? 20)) throw new Error(`${schedLimits.maxTasks ?? 20} tasks at most`);
          await schedStore!.put(makeTask({ ...fields, by: "user" }, schedLimits));
        }
        for (const b of menuSelects.splice(0)) b.close();
        await drawSchedList(mine);
        refreshSched();
      } catch (err) { note.textContent = (err as Error).message; note.classList.add("err"); }
    });
    btns.append(cancel, save);
    form.append(h("div", "ra-schh", task ? t.schedEdit : t.schedNew), field(t.schedName, nameIn), field(t.schedPrompt, promptIn), field(t.schedWhen, whenBox), note, btns);
    mine.append(form);
    showType();
    queueMicrotask(() => (task ? promptIn : nameIn).focus());
  };
  schedBtn.addEventListener("click", () => openSched());
  refreshSched();

  /* --- built-in commands --- */
  type Builtin = { name: string; aliases?: string[]; args?: string; run: (arg: string) => void | Promise<void> };
  const fail = (err: unknown) => ui.notify((err as Error).message, "error");
  let compacting = false;
  /** The conversation as Markdown: what was said, and the tools each turn called. */
  const transcriptMarkdown = (a: ChatAgent): string => {
    const out = [`# ${titleOfAgent(a)}`, ""];
    for (const m of a.messages) {
      if (m.role === "tool" || m.role === "system") continue;
      const text = textOfContent(m.content as string | ContentPart[]).trim();
      const s = m.role === "user" && typeof m.content === "string" ? summaryOf(m) : null;
      if (s !== null) { out.push(`> **${t.compacted}**`, ">", ...s.split("\n").map((l) => `> ${l}`), ""); continue; }
      const calls = m.role === "assistant" ? (m.tool_calls ?? []).filter((c) => !hiddenTools.has(c.function.name)) : [];
      if (!text && !calls.length) continue;
      out.push(`## ${m.role === "user" ? t.user : t.assistant}`, "");
      if (text) out.push(text, "");
      for (const c of calls) {
        let args: unknown = c.function.arguments;
        try { args = JSON.parse(c.function.arguments); } catch { /* as sent */ }
        const what = summarizeArgs(c.function.name, args);
        out.push(`- \`${c.function.name}\`${what ? ` ${what}` : ""}`);
      }
      if (calls.length) out.push("");
    }
    return out.join("\n");
  };
  const useModel = (m: CatModel) => {
    const next = { ...userSettings };
    // The model that applies anyway (the provider's default, or the app's slot) is not saved: a later change of it still reaches this user.
    const host = hostModel();
    if ((!host && m.is_default) || (isSlot(host) && m.id === baseModel()?.id)) delete next.model; else next.model = m.id;
    // A thinking level the new model does not have would be refused.
    const eff = effortOf(m);
    if (next.reasoningEffort && !eff?.levels.includes(next.reasoningEffort)) delete next.reasoningEffort;
    saveSettings(next);
  };
  /** Summarises older turns now; true when a summary replaced them. */
  const compactNow = async (focus?: string): Promise<boolean> => {
    const a = agent;
    if (a.busy) { ui.notify(t.busyCmd, "warning"); return false; }
    compacting = true;
    try {
      // The compaction events show it running and draw the summary; Stop aborts it.
      const done = await a.compact(focus);
      if (!done) ui.notify(t.nothingToCompact);
      return done;
    } catch (err) {
      if (!/abort/i.test((err as Error).message ?? "") && (err as Error).name !== "AbortError") throw err;
      ui.notify(t.stopped);
      return false;
    } finally {
      compacting = false;
      // The agent lets go of the compaction a tick after it resolves (and then starts any message queued meanwhile).
      if (agent === a) { closeActive(); showUsage_(a); setTimeout(() => { if (agent === a && !a.busy) setBusy(false); }, 0); }
    }
  };
  /** The latest message the user wrote, and its words without what was attached. */
  const latestAsked = (a: ChatAgent) => {
    const list = a.messages;
    let index = list.length - 1;
    while (index >= 0 && !(list[index]!.role === "user" && summaryOf(list[index]!) === null)) index--;
    const msg = list[index];
    if (!msg) return null;
    const typed = (msg as { typed?: string }).typed ?? textOfContent(msg.content as string | ContentPart[]).replace(/\s*\[attachments\][\s\S]*$/, "").replace(/(^|\n)\[context\] [\s\S]*$/, "");
    const files = Array.isArray(msg.content) ? msg.content.length > 1 : /(^|\n)\[attachments\]/.test(String(msg.content ?? ""));
    return { index, msg, text: typed.trim(), files };
  };
  /** The smallest model that can take the request, else the largest that is larger than this one. */
  const roomierModel = async (a: ChatAgent, used: number, window: number): Promise<CatModel | undefined> => {
    const current = (isSlot(a.model) ? "" : a.model) || (await a.modelInfo())?.id;
    const asked = latestAsked(a)?.msg.content;
    const pictures = Array.isArray(asked) && asked.some((p) => p.type === "image_url");
    const larger = (await loadModels())
      .filter((m) => m.id !== current && (m.max_input_tokens ?? 0) > window && (!pictures || modelAccepts(m, "image") !== false))
      .sort((x, y) => x.max_input_tokens! - y.max_input_tokens!);
    return larger.find((m) => m.max_input_tokens! >= used * 1.2) ?? larger[larger.length - 1];
  };
  /** Rewinds past the latest message, to send it again or change it. */
  const takeBack = async (a: ChatAgent) => {
    const asked = latestAsked(a);
    if (!asked) return null;
    await a.rewind(asked.index);
    if (agent === a) { renderHistory(a.messages); showUsage_(a); }
    return asked;
  };
  const sendText = async (a: ChatAgent, text: string) => {
    if (agent === a && !a.busy) awaitingRow = addUser(text);
    await a.prompt(text);
  };
  /** Carries on in a new conversation that starts from a summary of this one; the latest message goes along. */
  const continueInNew = async (a: ChatAgent) => {
    const asked = latestAsked(a);
    compacting = true;
    let summary: string | null = null;
    try { summary = (await a.summarize?.(asked?.msg)) ?? null; } finally { compacting = false; closeActive(); }
    await new Promise((r) => setTimeout(r, 0));
    await (oneChat ? clearConversation() : newSession().then(() => undefined));
    const b = agent;
    if (summary) { await b.seed?.(summary); renderHistory(b.messages); showUsage_(b); }
    else if (a.messages.length > 1) ui.notify(t.ovNoSummary, "warning");
    setBusy(false);
    if (!asked) return;
    // What was attached may be what did not fit: it goes back into the composer, for the user to decide.
    if (asked.files) { await reattach(asked.msg); ta.value = asked.text; syncSend(); ta.focus(); }
    else if (asked.text) await sendText(b, asked.text);
  };
  /** A request that does not fit the model: says why in the chat's language and offers what solves it, one click each. */
  const addOverflow = async (a: ChatAgent, ov: ContextOverflow) => {
    const go = async () => { await new Promise((r) => setTimeout(r, 0)); await a.continue(); };
    const before = a.messages.slice(0, latestAsked(a)?.index ?? 0);
    // Turns not yet in a summary can still be compacted; a new chat helps only when there is something to leave behind.
    const older = before.some((m) => summaryOf(m) === null);
    const actions: Array<{ label: string; run: () => Promise<unknown> }> = [];
    const editMessage = { label: t.ovEdit, run: async () => { const asked = await takeBack(a); if (asked) { ta.value = asked.text; syncSend(); ta.focus(); } } };
    const compact = { label: t.ovCompact, run: async () => { await compactNow(); await go(); } };
    const fresh = { label: t.ovNew, run: () => continueInNew(a) };
    if (ov.cause === "attachments") actions.push({ label: t.ovDropFiles, run: async () => {
      const asked = await takeBack(a);
      if (!asked) return;
      if (asked.text) await sendText(a, asked.text); else { ui.notify(t.ovNoText, "warning"); ta.focus(); }
    } });
    else if (ov.cause === "message") actions.push(editMessage);
    else if (ov.cause === "tools") { if (toolSettings) actions.push({ label: t.ovToolSettings, run: async () => toolSettings() }); }
    else if (ov.cause === "history") { if (older) actions.push(compact); actions.push(fresh); }
    else { if (older) actions.push(compact); if (before.length) actions.push(fresh); actions.push(editMessage); }
    const roomier = await roomierModel(a, ov.used, ov.window).catch(() => undefined);
    if (roomier) actions.push({ label: t.ovUseModel.replace("{name}", roomier.id), run: async () => { useModel(roomier); await go(); } });
    if (agent !== a) return;
    const text = ({ attachments: t.ovAttachments, message: t.ovMessage, tools: t.ovTools, history: t.ovHistory, model: t.ovModel } as Record<OverflowCause, string>)[ov.cause as OverflowCause];
    const row: VRow = {
      render: () => {
        const card = h("div", "ra-err ra-over", text);
        card.setAttribute("role", "alert");
        const bar = h("div", "ra-acts");
        for (const act of actions) {
          const b = h("button", "ra-btn xs", act.label);
          b.type = "button";
          b.addEventListener("click", () => {
            if (a.busy) { ui.notify(t.busyCmd, "warning"); return; }
            list.remove(row);
            void act.run().catch((err) => { addError((err as Error).message); setBusy(false); });
          });
          bar.append(b);
        }
        if (actions.length) card.append(bar);
        return card;
      },
    };
    addRow(row);
    list.schedule();
  };
  const pickModel = (models: CatModel[], q: string): CatModel | undefined => {
    const l = q.toLowerCase();
    const exact = models.find((m) => m.id.toLowerCase() === l);
    if (exact) return exact;
    const part = models.filter((m) => m.id.toLowerCase().includes(l));
    return part.length === 1 ? part[0] : part.find((m) => m.id.toLowerCase().startsWith(l));
  };
  const builtins: Builtin[] = [
    { name: "help", run: () => {
      const lines = builtinCommands().map((c) => `- \`/${c.name}${c.args ? ` ${c.args}` : ""}\` — ${c.description}`);
      addNote(t.cmdsTitle, [...lines, "", t.cmdsMore].join("\n"));
    } },
    { name: "new", aliases: ["clear"], run: () => { closeMenu(); return oneChat ? clearConversation() : newSession().then(() => undefined); } },
    { name: "resume", run: () => openMenu() },
    { name: "compact", args: t.cmdArgs.compact, run: async (focus) => { await compactNow(focus); } },
    { name: "continue", run: async () => {
      if (agent.busy) { ui.notify(t.busyCmd, "warning"); return; }
      if (!agent.messages.length) { ui.notify(t.nothingToContinue); return; }
      await agent.continue();
    } },
    { name: "model", args: t.cmdArgs.model, run: async (q) => {
      if (!q) return openSettings();
      const m = pickModel(await loadModels(), q);
      if (!m) { ui.notify(t.unknownModel.replace("{name}", q), "warning"); return; }
      useModel(m);
      ui.notify(t.modelSet.replace("{name}", m.id));
    } },
    { name: "effort", args: t.cmdArgs.effort, run: async (q) => {
      const models = await loadModels();
      const id = shownModel(agent.model) || baseModel()?.id;
      const m = models.find((x) => x.id === id);
      const eff = effortOf(m);
      const name = m?.id ?? id ?? "?";
      if (!eff) { ui.notify(`${name}: ${t.sEffortNone}`, "warning"); return; }
      const levels = eff.levels.join(" / ");
      if (!q) { ui.notify(t.effortLevels.replace("{model}", name).replace("{levels}", levels)); return; }
      const next = { ...userSettings };
      if (/^(default|auto|默认)$/i.test(q)) delete next.reasoningEffort;
      else if (eff.levels.includes(q.toLowerCase())) next.reasoningEffort = q.toLowerCase();
      else { ui.notify(t.unknownEffort.replace("{name}", q).replace("{model}", name).replace("{levels}", levels), "warning"); return; }
      saveSettings(next);
      ui.notify(t.effortSet.replace("{name}", next.reasoningEffort ?? (eff.def ? `${t.sEffortDefault} · ${eff.def}` : t.sEffortDefault)));
    } },
    { name: "context", run: async () => {
      const a = agent;
      const [c, lim, info] = await Promise.all([a.context(), a.limits(), a.modelInfo()]);
      const price = priceOf(info);
      const pct = Math.round((c.used / c.window) * 100);
      const u = a.usage;
      const lines = [
        `- ${t.sModel}: ${(await loadModels(), shownModel(a.model)) || baseModel()?.id || t.sDefault}`,
        `- ${t.context}: ${pct < 1 && c.used ? "<1" : pct}% · ${fmtTokens(c.used)} / ${fmtTokens(c.window)} tokens · ${t.sMaxTokens} ${fmtTokens(lim.output)}`,
        price ? `- ${t.sPrice}: ${price}` : "",
        `- ${t.messagesLabel}: ${a.messages.length}`,
        u.calls ? `- ${fill(t.usageLine.replace("{cost}", fmtCost(u.total_cost, info?.price?.currency)).replace("{tokens}", fmtTokens(u.prompt_tokens + u.completion_tokens)).replace("{calls}", String(u.calls)))}` : "",
        `- ${compactLine(a, c.window)}`,
        a.workspace ? `- ${t.directory}: \`${a.workspace.id}\`` : "",
      ].filter(Boolean);
      addNote(t.context, lines.join("\n"));
    } },
    { name: "export", run: () => {
      if (!agent.messages.length) { ui.notify(t.nothingToExport); return; }
      const name = titleOfAgent(agent).replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "conversation";
      downloadBlob(`${name}.md`, transcriptMarkdown(agent), "text/markdown;charset=utf-8");
    } },
    { name: "files", run: () => (filesOpt === false ? undefined : filesBtn.click()) },
    { name: "settings", run: () => openSettings() },
    { name: "debug", run: () => { if (debugOn) debugBtn.click(); else ui.notify(t.debugOff); } },
  ];
  /** The built-ins this chat offers now (the files, settings and debug ones only where their button shows). */
  const builtinCommands = (): Command[] => builtins
    .filter((b) => (!commandsOpt || commandsOpt.includes(b.name)) && (b.name !== "files" || (!!agent?.workspace && filesOpt !== false)) && (b.name !== "settings" || hasSettings) && (b.name !== "debug" || debugOn) && (b.name !== "resume" || (!givenAgent && !!agent?.workspace && !oneChat)))
    .map((b) => ({ name: b.name, description: b.name === "new" && oneChat ? t.confirmClear.split(/[?？]/)[0]! : (t.cmd as Record<string, string>)[b.name] ?? "", kind: t.command, args: b.args, builtin: true }));
  /** `/name [arg]` naming a built-in: run it here (nothing goes to the model). */
  const runBuiltin = (text: string): boolean => {
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!m) return false;
    const key = m[1]!.toLowerCase();
    const b = builtins.find((x) => x.name === key || x.aliases?.includes(key));
    if (!b || !builtinCommands().some((c) => c.name === b.name)) return false;
    ta.value = ""; renderCmds();
    try { void Promise.resolve(b.run((m[2] ?? "").trim())).catch(fail); } catch (err) { fail(err); }
    return true;
  };
  /** A suggestion picked: a built-in runs at once when it needs no argument or its name is typed out; anything else is filled in for its arguments. */
  const pickCommand = (c: Command) => {
    if (c.builtin && (!c.args || ta.value.trim() === `/${c.name}`)) { ta.value = `/${c.name}`; void send("prompt"); return; }
    ta.value = `/${c.name} `; renderCmds();
  };

  /* --- wiring an agent --- */
  /** The currency the model's costs are in (its catalogue price), for the usage panel. */
  let costCurrency: string | undefined;
  /** The header's ring (how full the context is) and, while it is open, the usage panel. */
  const showUsage_ = (a: ChatAgent) => {
    if (showUsage === false || agent !== a) return;
    if (!a.messages.length) { useBtn.style.display = "none"; if (menu?.classList.contains("ra-use")) closeMenu(); return; }
    void Promise.all([a.context(), a.modelInfo()]).then(([c, info]) => {
      if (agent !== a) return;
      costCurrency = info?.price?.currency;
      const ratio = Math.min(1, c.used / c.window);
      const r = 8, len = 2 * Math.PI * r;
      useBtn.innerHTML = `<svg class="ra-ring${ratio >= 0.9 ? " hi" : ratio >= 0.7 ? " mid" : ""}" viewBox="0 0 20 20" aria-hidden="true"><circle class="tr" cx="10" cy="10" r="${r}"/><circle class="pr" cx="10" cy="10" r="${r}" stroke-dasharray="${len.toFixed(2)}" stroke-dashoffset="${(len * (1 - Math.max(ratio, 0.03))).toFixed(2)}" transform="rotate(-90 10 10)"/></svg>`;
      const label = `${cap(t.context)} ${pctOf(c.used, c.window)}`;
      useBtn.title = label; useBtn.setAttribute("aria-label", label);
      useBtn.style.display = "";
      if (menu?.classList.contains("ra-use")) fillUsage(menu, a, c);
    });
  };
  const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
  /** "Auto-compaction: when less than 16k tokens are left" (or Auto-trim), as the agent will do it now. */
  const compactLine = (a: ChatAgent, window: number) => { const c = a.compactionFor(window); return `${c.summarize ? t.autoCompact : t.autoTrim}: ${c.reserveTokens > 0 ? t.autoCompactAt.replace("{n}", fmtTokens(c.reserveTokens)) : t.autoCompactFull}`; };
  const pctOf = (used: number, window: number) => { const p = used / window; return used && p < 0.01 ? "<1%" : `${Math.round(Math.min(1, p) * 100)}%`; };
  /** The usage panel: how full the context is, what the conversation has cost, and Compact now. */
  const fillUsage = (panel: HTMLElement, a: ChatAgent, c: { used: number; window: number }) => {
    const ratio = Math.min(1, c.used / c.window), u = a.usage;
    panel.className = "ra-menu ra-use" + (ratio >= 0.9 ? " hi" : ratio >= 0.7 ? " mid" : "");
    const head = h("div", "ra-uh"); head.append(h("span", "", cap(t.context)), h("b", "", pctOf(c.used, c.window)));
    const bar = h("div", "ra-ubar"); const fillEl = h("i"); fillEl.style.width = `${Math.max(ratio, c.used ? 0.01 : 0) * 100}%`; bar.append(fillEl);
    const sub = h("div", "ra-usub"); sub.append(h("span", "", t.uOf.replace("{used}", fmtTokens(c.used)).replace("{window}", fmtTokens(c.window))), h("span", "", shownModel(a.model) || baseModel()?.id || ""));
    const grid = h("div", "ra-ugrid");
    for (const [k, v] of [[t.uCost, fmtCost(u.total_cost, costCurrency)], [t.uIn, fmtTokens(u.prompt_tokens)], [t.uOut, fmtTokens(u.completion_tokens)], [t.uCalls, String(u.calls)]] as const) {
      const cell = h("div"); cell.append(h("small", "", k), h("b", "", v)); grid.append(cell);
    }
    panel.replaceChildren(head, bar, sub, grid);
    panel.append(h("div", "ra-unote", compactLine(a, c.window)));
    const foot = h("div", "ra-mf");
    const compactBtn = h("button", "ra-btn xs ghost"); compactBtn.type = "button"; compactBtn.textContent = t.compactNow; compactBtn.disabled = a.busy || compacting;
    compactBtn.addEventListener("click", () => {
      closeMenu();
      void Promise.resolve(builtins.find((b) => b.name === "compact")!.run("")).catch((err) => ui.notify((err as Error).message, "error"));
    });
    foot.append(compactBtn);
    panel.append(foot);
  };
  const openUsage = async () => {
    if (menu?.classList.contains("ra-use")) { closeMenu(); return; }
    closeMenu();
    if (!agent) return;
    const a = agent;
    const mine = h("div", "ra-menu ra-use");
    menu = mine;
    placeMenu(mine);
    const c = await a.context();
    if (menu === mine && agent === a) fillUsage(mine, a, c);
  };
  useBtn.addEventListener("click", () => void openUsage());

  /** How a run ended when it did not finish — stopped, turn limit (with Continue), error (with Retry); also drawn for a reopened session until its next run. */
  const addEnd = (a: ChatAgent, end: RunEnd | null) => {
    if (!end) return;
    const go = () => { try { void a.continue().catch((e) => ui.notify((e as Error).message, "error")); } catch (e) { ui.notify((e as Error).message, "error"); } };
    if (end.overflow) void addOverflow(a, end.overflow);
    else if (end.reason === "error") addError(end.error ?? t.error, a.messages.length ? go : undefined);
    else if (end.reason === "max_turns") addWarn(t.maxTurns.replace("{n}", String(a.settings.maxTurns)), { label: t.continueRun, onClick: go }, t.maxTurnsHint);
    else addNote(t.stopped);
  };

  const attach = async (a: ChatAgent) => {
    for (const u of unsub) u();
    unsub = [];
    hideToolsOf(a);
    // Skills added or removed anywhere (the menu, the agent, another tab): the count and the / list follow.
    if (a.workspace) { const ws = a.workspace; unsub.push(ws.onChange((c) => { if (ws.isSkillPath(c.path)) void refreshCommands(); })); }
    if (agent && agent !== a) parked.set(agent.id, ui.park());
    if (agent !== a) clearNext();
    agent = a;
    live.set(a.id, a);
    applyWeb(a);
    unwatchBackground(a);
    ui.restore(parked.get(a.id) ?? []);
    parked.delete(a.id);
    wake(a.id);
    markBackground();
    cards.clear();
    active = null;
    awaitingRow = null;
    const named = isSlot(a.model) ? "" : a.model ?? "";
    modelEl.textContent = named;
    modelEl.style.display = named ? "" : "none";
    // A host's own agent has no sessions to switch between: the chat cannot make a new one.
    const hasSessions = !givenAgent && (sessions ?? !!a.workspace);
    histBtn.style.display = newBtn.style.display = hasSessions && a.workspace ? "" : "none";
    oneChat = !(hasSessions && a.workspace);
    syncClear();
    filesBtn.style.display = a.workspace && filesOpt !== false ? "" : "none";
    skillsBtn.style.display = a.workspace && skillsMenu !== false ? "" : "none";
    panel.setWorkspace(a.workspace);
    if (debugOn) dpanel.setAgent(a);
    list.clear();
    showEmpty();
    setBusy(a.busy);
    setAlert();
    if (!givenAgent) writeLast(project, a.id);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const on = (name: string, fn: (ev: any) => void) => unsub.push(a.on(name as never, fn as never));
    on("run_start", (ev: { message: ChatMessage | null }) => {
      syncClear();
      // A prompt sent from here was drawn then (awaitingRow); one from a queued follow-up or the host is drawn now; continue() has none.
      if (ev.message) {
        if (awaitingRow && !awaitingRow.msg) { awaitingRow.msg = ev.message; awaitingRow.update(); }
        else addUser(ev.message.content as string | ContentPart[], ev.message);
        void checkpoint(a, ev.message);
      }
      awaitingRow = null;
      active = null;
      replyStart = Date.now();
      setBusy(true);
      showPending();
    });
    on("turn_start", () => {
      flushActive(true);
      // A run's turns share one row (folded into "Worked for …" at the end); a turn starts its own text and thinking,
      // and consecutive text-less turns (thinking and tool calls) share one group, so a chain of calls reads as one step.
      if (active) { active.text = null; active.md = ""; active.drawn = undefined; active.drawnFinal = undefined; active.think = null; active.thinkBody = null; active.reasoning = ""; }
      // Waiting for the model again (after tool results, or after a steer): say so until it answers.
      showPending();
      queueMicrotask(renderQueue);
    });
    // Steering is drawn when it lands in the history (at a turn, or before the next prompt), once.
    on("steered", (ev: { messages: ChatMessage[] }) => {
      // The row in progress ends here: what the agent does after the steer is drawn below the user's message, not above it.
      closeActive();
      replyStart = Date.now();
      for (const m of ev.messages) addUser(m.content as string | ContentPart[], m);
      renderQueue();
    });
    on("queued", () => renderQueue());
    // The host rewound the agent itself: show what it has now.
    on("rewind", () => { if (agent === a) { renderHistory(a.messages); showUsage_(a); } });
    on("history", (ev: { reason: "older" | "newer" | "replace" }) => {
      if (agent !== a) return;
      const before = list.length, hadOlder = before > 0 && list.rows[0]?.el?.classList.contains("ra-olderrow") === true;
      const following = list.follow, top = log.scrollTop;
      renderHistory(a.messages);
      // The row that was first is now further down by what came in before it.
      if (ev.reason === "older") list.scrollToIndex(Math.max(0, list.length - (before - (hadOlder ? 1 : 0))));
      else if (ev.reason === "newer" && !following) { list.follow = false; log.scrollTop = top; list.layout(); }
      showUsage_(a);
    });
    on("text_delta", (ev: { text: string }) => {
      const act = ensureActive();
      clearPending(act);
      if (!act.text) { act.text = h("div", "ra-md"); putContent(act.body, act.text); }
      act.md = ev.text;
      scheduleRender();
    });
    on("reasoning_delta", (ev: { text: string }) => {
      const act = ensureActive();
      if (!act.pending && !act.text) showPending();
      if (!act.think) {
        [act.think, act.thinkBody] = thinkEl("", false);
        act.think.style.display = "none";
        // Inside the running group when the chain has started; otherwise before this turn's text.
        const last = lastContent(act.body);
        if (last instanceof HTMLDetailsElement && last.classList.contains("ra-tg") && !act.text) last.querySelector(".ra-tgb")!.append(act.think);
        else if (act.text) act.body.insertBefore(act.think, act.text);
        else putContent(act.body, act.think);
      }
      act.reasoning = ev.text;
      scheduleRender();
    });
    on("message_reset", () => { if (active) { active.md = ""; active.reasoning = ""; active.text?.remove(); active.text = null; active.think?.remove(); active.think = null; active.thinkBody = null; showPending(); } });
    on("message_end", () => { clearPending(); flushActive(true); lastStamp = Date.now(); });
    on("tool_start", (ev: { id: string; parentId?: string; name: string; args: unknown }) => {
      if (hiddenTools.has(ev.name)) return;
      flushActive(true);
      const card = addCard(ev.id, ev.name, ev.args, ensureActive().body, ev.parentId ? cards.get(ev.parentId) : undefined);
      // The folded group says which tool; the preview shows what it is doing.
      const r = describeRunning({ name: ev.name, args: ev.args }, card.el);
      // A file's name goes in the label; anything longer (code, a query) is the preview's.
      showPending(r.title ? `${r.verb} ${r.what}` : r.verb, toolPreview(ev.name, ev.args));
    });
    on("tool_update", (ev: { id: string; content: string }) => {
      const c = cards.get(ev.id); if (!c) return;
      if (!c.update) { c.update = h("div", "ra-tupd"); c.el.append(c.update); }
      c.update.textContent = ev.content;
      if (active?.pending) showPending((active.pending.firstElementChild as HTMLElement).textContent ?? t.waiting, { text: ev.content });
      list.schedule();
    });
    on("tool_end", (ev: { id: string; name: string; status: ToolStatus; result: string; durationMs: number; content?: unknown; details?: unknown }) => {
      const c = cards.get(ev.id);
      if (c) finishCard(c, ev.status, ev.result, ev.durationMs, imagesOf(ev.content), ev.details);
      else { const hc = histCalls.get(ev.id); if (hc) { hc.status = ev.status; hc.result = ev.result; histCalls.delete(ev.id); } }
      // tool_end carries no arguments: the card has them.
      const path = c?.args && typeof c.args === "object" ? (c.args as { path?: unknown }).path : undefined;
      if (ev.status === "ok" && typeof path === "string" && /^(write_file|edit_file|delete_file)$/.test(ev.name)) panel.changed(path);
      // The last call of the batch is done: the model is asked next.
      if (active?.pending && !active.body.querySelector(".ra-tend .ra-spin")) showPending();
    });
    // A summary being written: in a run the placeholder says so; compact() on its own also puts the chat in its busy state.
    let trimNoted: string | null = null;
    on("compaction_start", (ev: { runId?: string }) => {
      if (!ev.runId) { setBusy(true); replyStart = Date.now(); }
      showPending(t.compactingNow);
    });
    on("compaction", (ev: { runId?: string; summary: boolean; summaryText?: string }) => {
      // In a run the model is asked next ("Thinking" again); compact() on its own is done.
      if (ev.runId) { if (active?.pending) showPending(); } else closeActive();
      // Trimming may happen at every turn of a long run: one note per run says so.
      if (!ev.summary && ev.runId && trimNoted === ev.runId) return;
      if (!ev.summary) trimNoted = ev.runId ?? null;
      const first = a.messages[0];
      const s = ev.summaryText ?? (first && typeof first.content === "string" ? summaryOf(first) : null);
      addNote(ev.summary ? t.compacted : t.trimmed, ev.summary && s ? s : undefined);
    });
    on("run_end", (r: RunResult) => {
      // A finished run's suggestion goes into the input (setBusy below shows it); a stopped or failed one's is dropped.
      nextSuggestion = r.reason === "done" && !ta.value.trim() ? pendingNext : null;
      pendingNext = null;
      const row = active;
      closeActive();
      // The finished reply gets its footer: actions and what the run cost (on its last assistant message).
      const lastMsg = [...a.messages].reverse().find((m) => m.role === "assistant");
      if (row && row.body.childElementCount && lastMsg && !row.el!.querySelector(":scope>.ra-af")) { row.el!.append(replyFoot(lastMsg)); list.schedule(); }
      ui.cancelAll();
      addEnd(a, r.reason === "done" ? null : a.lastEnd ?? { reason: r.reason, error: r.error?.message, at: Date.now() });
      setBusy(false);
      showUsage_(a);
      void refreshCommands();
      void panel.refresh();
      refreshHistCount();
    });

    try { await a.ready(); } catch (err) { addError((err as Error).message); }
    if (agent !== a || !mounted) return;
    onSession?.(a);
    renderHistory(a.messages);
    if (!a.busy) addEnd(a, a.lastEnd);
    showUsage_(a);
    refreshHistCount();
    await refreshCommands();
  };

  const newId = () => `agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  /** An agent for session `id`; with a workspace factory, the session's own directory (opened under the same id). */
  const makeAgent = async (id?: string): Promise<Agent> => {
    const sid = id ?? newId();
    const workspace = typeof wsOpt === "function" ? await wsOpt(sid) : wsOpt ?? null;
    // The host's instructions may be a function (re-read every turn): the hint joins whatever it returns.
    const base = agentOpts.instructions;
    // Only about what the model can do: no file tools, nothing about files (attachments then go into the message); read-only, only where attachments land.
    const fileOpt = agentOpts.fileTools;
    const writes = fileOpt === undefined || fileOpt === true || (Array.isArray(fileOpt) && (fileOpt.includes("write_file") || fileOpt.includes("edit_file")));
    const hint = fileOpt === false ? "" : !writes ? attachHint(uploadsDir) : filesOpt === false ? linksHint(uploadsDir) : filesHint(uploadsDir);
    const instructions = !workspace || !hint ? base : typeof base === "function" ? () => [base(), hint].filter(Boolean).join("\n\n") : [base, hint].filter(Boolean).join("\n\n");
    const over: Partial<AgentOptions> = {};
    if (userSettings.model) over.model = userSettings.model;
    if (userSettings.maxTurns) over.maxTurns = userSettings.maxTurns;
    if (userSettings.maxTokens) over.maxTokens = userSettings.maxTokens;
    if (userSettings.reasoningEffort) over.extra = { ...(agentOpts.extra ?? {}), reasoning_effort: userSettings.reasoningEffort };
    if (permChoice) over.permissions = permChoice;
    return new Agent(provider!, { ...agentOpts, ...over, tools: chatTools, instructions, id: sid, workspace, ui: agentOpts.ui ?? uiFor(sid) });
  };

  /** Closes the workspace the chat opened for a session it no longer holds (it reopens on resume). */
  const release = (a: ChatAgent) => { dpanel.forget(a); if (typeof wsOpt === "function") a.workspace?.close(); };
  let switching: Promise<ChatAgent> | null = null;
  const switchTo = (id?: string): Promise<ChatAgent> => {
    if (givenAgent) return Promise.reject(new Error("newSession/resume need the chat to own its agent (pass a provider, not an agent)"));
    // One switch at a time: a double click on New chat makes one new session, not two.
    if (switching) return switching;
    const run = (async () => {
      if (id && id === agent?.id) return agent;
      const prev = agent;
      if (prev) {
        if (prev.busy || (prev.queued?.length ?? 0) > 0) {
          if (background().length >= MAX_BACKGROUND) { ui.notify(t.bgLimit.replace("{n}", String(background().length)), "warning"); return prev; }
          watchBackground(prev);  // keeps running; its questions wait for the user to come back
        } else { live.delete(prev.id); release(prev); }  // idle and saved: rebuilt from storage when resumed
      }
      const a = (id && live.get(id)) || await makeAgent(id);
      await attach(a);
      return a;
    })();
    switching = run;
    void run.finally(() => { if (switching === run) switching = null; }).catch(() => undefined);
    return run;
  };
  const newSession = () => switchTo();
  const clearConversation = async () => {
    await ready;
    const a = agent ?? givenAgent!;
    ui.cancelAll();
    await a.clear?.();
    if (agent === a || givenAgent === a) { renderHistory(a.messages); showUsage_(a); renderQueue(); setAlert(); }
  };
  const resume = (id: string) => switchTo(id);
  const deleteSession = async (id: string, keepOpen = false, space?: string) => {
    await ready;
    if (givenAgent) throw new Error("deleteSession needs the chat to own its agent (pass a provider, not an agent)");
    const ws = agent.workspace;
    if (!ws) return;
    if (id !== agent.id) {
      const bg = live.get(id);
      if (bg) {
        // Its questions are answered "no" first, so the abort does not wait on a dialog nobody will see.
        wake(id, false);
        parked.delete(id);
        await bg.abort();
        live.delete(id); unwatchBackground(bg); release(bg); markBackground();
      }
      await ws.sessions.delete(id, space);
      refreshHistCount();
      return;
    }
    // The open session: stop it, drop its directory (files, skills, the saved session) and start afresh.
    ui.cancelAll();
    await agent.abort();
    if (typeof wsOpt === "function") await ws.destroy(); else await ws.sessions.delete(id, ws.id);
    writeLast(project, null);
    if (!keepOpen) await newSession();
  };

  // Which session opens first: an explicit id, else the one last open here, else a new one.
  const firstId = agentOpts.id ?? (typeof resumeOpt === "string" ? resumeOpt : resumeOpt === false ? undefined : readLast(project) ?? undefined);
  const starting = givenAgent ? Promise.resolve(givenAgent) : makeAgent(firstId);
  const ready = starting.then((a) => attach(a));
  // Scheduled tasks start once the first conversation is open.
  if (scheduler) void ready.then(() => { if (mounted) scheduler.start(); }).catch(() => undefined);
  ready.catch((err) => {
    // No session could be opened (the workspace factory or the agent threw): say so instead of a dead chat.
    addError(`${(err as Error).message}`);
    setBusy(false);
  });

  // `prompt()` from the host: draw the message here, not from run_start.
  const promptFromHost = async (text: string) => {
    await ready;
    if (!agent.busy) awaitingRow = addUser(text);
    return agent.prompt(text);
  };
  return {
    get agent() { return agent ?? givenAgent!; },
    get ready() { return ready; },
    element: root,
    ui,
    prompt: promptFromHost,
    setInput(text) { ta.value = text; ta.focus(); renderCmds(); },
    insertText(text) {
      const at = document.activeElement === ta ? ta.selectionStart : ta.value.length, end = document.activeElement === ta ? ta.selectionEnd : at;
      const before = ta.value.slice(0, at), after = ta.value.slice(end);
      const piece = (before && !/\s$/.test(before) ? " " : "") + text + (after && /^\S/.test(after) ? " " : after ? "" : " ");
      ta.value = before + piece + after;
      ta.focus(); ta.setSelectionRange(before.length + piece.length, before.length + piece.length);
      renderCmds();
    },
    newSession,
    resume,
    deleteSession: (id) => deleteSession(id),
    clear: clearConversation,
    addContext,
    setDebug(on) { debugOn = on; applyDebug(); },
    setTitle(text) { titleEl.textContent = text; },
    updateComposerAction(id, patch) { const e = actionBtns.get(id); if (!e) return; Object.assign(e.a, patch); drawAction(e.btn, e.a); },
    setAppearance(o) {
      if (o.theme) themeNow = o.theme;
      if (o.palette) paletteNow = o.palette;
      if (o.vars !== undefined) varsNow = o.vars;
      applyAppearance();
    },
    refresh: refreshCommands,
    unmount() {
      if (!mounted) return;
      mounted = false;
      if (histTimer) clearTimeout(histTimer);
      for (const u of unsub) u();
      for (const u of unmountHooks.splice(0)) { try { u(); } catch { /* keep going */ } }
      ui.cancelAll(true);
      closeMenu();
      document.removeEventListener("click", onDocClick, true);
      media?.removeEventListener?.("change", onScheme);
      if (renderTimer !== null) clearTimeout(renderTimer);
      if (cmdFrame !== null) cancelAnimationFrame(cmdFrame);
      list.dispose();
      rootSize?.disconnect();
      panel.dispose();
      dpanel.dispose();
      for (const f of pendingFiles) if (f.preview) URL.revokeObjectURL(f.preview);
      for (const id of [...waiters.keys()]) wake(id, false);
      if (!givenAgent) for (const a of live.values()) { unwatchBackground(a); void a.abort().finally(() => release(a)); }
      // A host that keeps the handle does not keep the sessions, their messages or their dialogs.
      live.clear(); parked.clear(); waiters.clear(); pendingFiles.length = 0; pendingContext.length = 0;
      root.remove();
    },
  };
}
