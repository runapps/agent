// Scheduled tasks: a prompt the agent runs on its own at set times — once,
// every N minutes, daily at a time (on chosen weekdays), or by a cron
// expression — kept per app, added and changed by the agent (its tools) or
// the user (the chat's Scheduled panel). They run in the page: while the
// app is open, a task that is due waits until the chat is idle and then
// runs; one that came due while the page was closed runs once when it is
// next opened. One tab runs a task (a Web Lock per task), the others see
// its next time move.

import { defineTool } from "./tool.js";
import type { Tool } from "./types.js";

/** When a task runs. Times are the user's local time. */
export type Schedule =
  /** Once, at `at` (local "YYYY-MM-DDTHH:mm", or an ISO time with a zone). */
  | { type: "once"; at: string }
  /** Every `minutes` minutes, the first `minutes` after it is set. */
  | { type: "every"; minutes: number }
  /** Daily at `time` ("HH:mm"), only on `days` (0 = Sunday … 6 = Saturday) when given. */
  | { type: "daily"; time: string; days?: number[] }
  /** A five-field cron expression (minute hour day-of-month month day-of-week), local time. */
  | { type: "cron"; cron: string };

export type ScheduleRunStatus = "ok" | "error" | "stopped";

export interface ScheduledTask {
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
  last?: { at: number; status: ScheduleRunStatus; note?: string; cost?: number };
  /** The conversation its runs go to (the chat's choice; one per task). */
  session?: string;
}

/** Where tasks are kept. `localSchedules` (the default) keeps them in localStorage. */
export interface ScheduleStore {
  list(): Promise<ScheduledTask[]>;
  get(id: string): Promise<ScheduledTask | undefined>;
  put(task: ScheduledTask): Promise<void>;
  delete(id: string): Promise<void>;
  /** Called when another tab changed the tasks. */
  subscribe?(fn: () => void): () => void;
}

/** Tasks in localStorage under `key` (one JSON list); other tabs' changes arrive through the `storage` event. */
export function localSchedules(key: string): ScheduleStore {
  const read = (): ScheduledTask[] => {
    try { const v = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
  };
  const write = (list: ScheduledTask[]) => {
    try { if (list.length) localStorage.setItem(key, JSON.stringify(list)); else localStorage.removeItem(key); } catch { /* private mode */ }
  };
  // Every write re-reads under one lock, so two tabs saving at once do not drop each other's change.
  const change = (fn: (list: ScheduledTask[]) => ScheduledTask[]) => lock(`${key}:write`, async () => { write(fn(read())); });
  return {
    list: async () => read(),
    get: async (id) => read().find((t) => t.id === id),
    put: (task) => change((list) => { const i = list.findIndex((t) => t.id === task.id); if (i >= 0) list[i] = task; else list.push(task); return list; }),
    delete: (id) => change((list) => list.filter((t) => t.id !== id)),
    subscribe(fn) {
      if (typeof window === "undefined") return () => {};
      const on = (e: StorageEvent) => { if (e.key === key) fn(); };
      window.addEventListener("storage", on);
      return () => window.removeEventListener("storage", on);
    },
  };
}

/** Tasks in memory (tests, or an app that keeps them itself). */
export function memorySchedules(initial: ScheduledTask[] = []): ScheduleStore {
  const map = new Map(initial.map((t) => [t.id, structuredClone(t)]));
  return {
    list: async () => [...map.values()].map((t) => structuredClone(t)),
    get: async (id) => { const t = map.get(id); return t && structuredClone(t); },
    put: async (task) => { map.set(task.id, structuredClone(task)); },
    delete: async (id) => { map.delete(id); },
  };
}

type Locks = { request(name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown>): Promise<unknown> };
const locks = (): Locks | undefined => (typeof navigator !== "undefined" ? (navigator as { locks?: Locks }).locks : undefined);
function lock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const l = locks();
  return l ? (l.request(name, {}, fn) as Promise<T>) : fn();
}
/** Runs `fn` holding `name` when no other tab holds it; false (fn not run) when one does. */
async function tryLock(name: string, fn: () => Promise<void>): Promise<boolean> {
  const l = locks();
  if (!l) { await fn(); return true; }
  let got = false;
  await l.request(name, { ifAvailable: true }, async (held) => { if (!held) return; got = true; await fn(); });
  return got;
}

/* ------------------------------------------------------------------ */
/* Times                                                               */
/* ------------------------------------------------------------------ */

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** A local "YYYY-MM-DD HH:mm" / "YYYY-MM-DDTHH:mm[:ss]" (or an ISO time with a zone) → ms; NaN when it is not one. */
export function parseLocalTime(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s.trim());
  if (m) return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)).getTime();
  return /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? Date.parse(s) : NaN;
}

/** "2026-11-28 09:00" in local time. */
export function formatLocalTime(ms: number): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface Cron { min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }
const CRON_NAMES: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Parses a five-field cron expression; throws a readable error. */
export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs five fields (minute hour day month weekday), got "${expr}"`);
  const field = (s: string, lo: number, hi: number, what: string): Set<number> => {
    const out = new Set<number>();
    for (const part of s.toLowerCase().split(",")) {
      const [range, stepS] = part.split("/");
      const step = stepS === undefined ? 1 : Number(stepS);
      if (!Number.isInteger(step) || step < 1) throw new Error(`cron ${what}: bad step in "${part}"`);
      const num = (x: string) => { const n = CRON_NAMES[x] ?? Number(x); if (!Number.isInteger(n)) throw new Error(`cron ${what}: "${x}" is not a number`); return n; };
      let a: number, b: number;
      if (range === "*") { a = lo; b = hi; }
      else if (range!.includes("-")) { const [x, y] = range!.split("-"); a = num(x!); b = num(y!); }
      else { a = num(range!); b = stepS === undefined ? a : hi; }
      if (what === "weekday") { if (a === 7) a = 0; if (b === 7 && a !== 0) b = 6, out.add(0); }
      if (a < lo || b > hi || a > b) throw new Error(`cron ${what}: "${part}" is outside ${lo}-${hi}`);
      for (let n = a; n <= b; n += step) out.add(n);
    }
    return out;
  };
  return { min: field(f[0]!, 0, 59, "minute"), hour: field(f[1]!, 0, 23, "hour"), dom: field(f[2]!, 1, 31, "day"), mon: field(f[3]!, 1, 12, "month"), dow: field(f[4]!, 0, 7, "weekday"), domAny: f[2] === "*", dowAny: f[4] === "*" };
}

function cronNext(c: Cron, after: number): number | null {
  const start = new Date(after);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const hours = [...c.hour].sort((a, b) => a - b), mins = [...c.min].sort((a, b) => a - b);
  for (let day = 0; day < 366 * 5; day++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + day);
    if (!c.mon.has(d.getMonth() + 1)) continue;
    // Standard cron: with both day fields restricted, either may match.
    const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(d.getDay());
    if (!(c.domAny && c.dowAny ? true : c.domAny ? dowOk : c.dowAny ? domOk : domOk || dowOk)) continue;
    for (const h of hours) for (const m of mins) {
      const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
      if (t >= start.getTime()) return t;
    }
  }
  return null;
}

/** Checks a schedule; returns a readable problem, or undefined when it is fine. `minMinutes` is the shortest repeat allowed. */
export function checkSchedule(s: Schedule, minMinutes = 1): string | undefined {
  switch (s?.type) {
    case "once": return Number.isFinite(parseLocalTime(s.at)) ? undefined : `"at" must be a local time like 2026-11-28 09:00, got "${s.at}"`;
    case "every": return Number.isFinite(s.minutes) && s.minutes >= minMinutes ? undefined : `"minutes" must be at least ${minMinutes}`;
    case "daily":
      if (!HHMM.test(s.time ?? "")) return `"time" must be HH:mm, got "${s.time}"`;
      if (s.days && (!s.days.length || s.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) return `"days" must be weekday numbers 0 (Sunday) to 6`;
      return undefined;
    case "cron": {
      try { const c = parseCron(s.cron); if (cronNext(c, Date.now()) === null) return "this cron never runs"; } catch (err) { return (err as Error).message; }
      // Every minute is allowed only when the app allows it.
      if (minMinutes > 1) { const c = parseCron(s.cron); const a = cronNext(c, Date.now())!, b = cronNext(c, a); if (b !== null && b - a < minMinutes * 60_000) return `runs more often than every ${minMinutes} minutes`; }
      return undefined;
    }
    default: return `"type" must be once, every, daily or cron`;
  }
}

/** The first run of `s` after `after` (ms); null when there is none (a one-off already past). `from` is when an "every" schedule last ran or was set. */
export function nextRun(s: Schedule, after: number, from = after): number | null {
  switch (s.type) {
    case "once": { const t = parseLocalTime(s.at); return Number.isFinite(t) && t > after ? t : null; }
    case "every": {
      const p = s.minutes * 60_000;
      let t = from + p;
      if (t <= after) t = after + p;
      return t;
    }
    case "daily": {
      const m = HHMM.exec(s.time);
      if (!m) return null;
      const base = new Date(after);
      for (let day = 0; day < 8; day++) {
        const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + day, +m[1]!, +m[2]!);
        if (d.getTime() > after && (!s.days?.length || s.days.includes(d.getDay()))) return d.getTime();
      }
      return null;
    }
    case "cron": try { return cronNext(parseCron(s.cron), after); } catch { return null; }
  }
}

const DAY_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], DAY_ZH = ["日", "一", "二", "三", "四", "五", "六"];
/** The schedule in words: "Every 30 min", "Daily 09:00", "Mon–Fri 09:00", "Once 2026-11-28 09:00", "cron 0 9 * * 1". */
export function describeSchedule(s: Schedule, locale: "en" | "zh" = "en"): string {
  const zh = locale === "zh";
  switch (s.type) {
    case "once": { const t = parseLocalTime(s.at); return (zh ? "一次 · " : "Once · ") + (Number.isFinite(t) ? formatLocalTime(t) : s.at); }
    case "every": {
      const m = s.minutes;
      const v = m % 1440 === 0 ? (zh ? `${m / 1440} 天` : `${m / 1440} d`) : m % 60 === 0 ? (zh ? `${m / 60} 小时` : `${m / 60} h`) : (zh ? `${m} 分钟` : `${m} min`);
      return zh ? `每 ${v}` : `Every ${v}`;
    }
    case "daily": {
      const days = [...new Set(s.days ?? [])].sort((a, b) => a - b);
      if (!days.length || days.length === 7) return (zh ? "每天 " : "Daily ") + s.time;
      if (days.join() === "1,2,3,4,5") return (zh ? "工作日 " : "Weekdays ") + s.time;
      if (days.join() === "0,6") return (zh ? "周末 " : "Weekends ") + s.time;
      return (zh ? "每周" + days.map((d) => DAY_ZH[d]).join("、") + " " : days.map((d) => DAY_EN[d]).join(", ") + " ") + s.time;
    }
    case "cron": return `cron ${s.cron}`;
  }
}

/* ------------------------------------------------------------------ */
/* The agent's tools                                                   */
/* ------------------------------------------------------------------ */

export interface ScheduleLimits {
  /** Shortest repeat, in minutes (default 5): a task that runs every minute would spend the user's money fast. */
  minMinutes?: number;
  /** Most tasks at once (default 20). */
  maxTasks?: number;
}

const newTaskId = () => `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Builds a task from a schedule and fields, checking them; throws a readable error. */
export function makeTask(fields: { name: string; prompt: string; schedule: Schedule; enabled?: boolean; by: "agent" | "user" }, limits: ScheduleLimits = {}, now = Date.now()): ScheduledTask {
  const name = fields.name?.trim(), prompt = fields.prompt?.trim();
  if (!name) throw new Error("a task needs a name");
  if (!prompt) throw new Error("a task needs a prompt");
  const problem = checkSchedule(fields.schedule, limits.minMinutes ?? 5);
  if (problem) throw new Error(problem);
  const enabled = fields.enabled ?? true;
  const next = enabled ? nextRun(fields.schedule, now) : null;
  if (enabled && next === null) throw new Error("that time has already passed");
  return { id: newTaskId(), name, prompt, schedule: fields.schedule, enabled, next, by: fields.by, created: now, updated: now, runs: 0 };
}

/** Applies a change to a task, checking it; throws a readable error. */
export function changeTask(task: ScheduledTask, patch: { name?: string; prompt?: string; schedule?: Schedule; enabled?: boolean }, limits: ScheduleLimits = {}, now = Date.now()): ScheduledTask {
  const out = { ...task, updated: now };
  if (patch.name !== undefined) { if (!patch.name.trim()) throw new Error("a task needs a name"); out.name = patch.name.trim(); }
  if (patch.prompt !== undefined) { if (!patch.prompt.trim()) throw new Error("a task needs a prompt"); out.prompt = patch.prompt.trim(); }
  if (patch.schedule) { const problem = checkSchedule(patch.schedule, limits.minMinutes ?? 5); if (problem) throw new Error(problem); out.schedule = patch.schedule; }
  if (patch.enabled !== undefined) out.enabled = patch.enabled;
  if (patch.schedule || patch.enabled !== undefined) {
    out.next = out.enabled ? nextRun(out.schedule, now) : null;
    if (out.enabled && out.next === null) throw new Error("that time has already passed");
  }
  return out;
}

/** The schedule argument as the model sends it: one flat object, read by `type`. */
const SCHEDULE_SCHEMA = {
  type: "object",
  description: "When it runs, in the user's local time. type \"once\": at (\"YYYY-MM-DD HH:mm\") or in_minutes (from now). type \"every\": minutes. type \"daily\": time (\"HH:mm\") and optional days (0 = Sunday … 6 = Saturday; [1,2,3,4,5] for weekdays). type \"cron\": cron (five fields, local time).",
  properties: {
    type: { type: "string", enum: ["once", "every", "daily", "cron"] },
    at: { type: "string" },
    in_minutes: { type: "number" },
    minutes: { type: "number" },
    time: { type: "string" },
    days: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
    cron: { type: "string" },
  },
  required: ["type"],
  additionalProperties: false,
} as const;

type ScheduleArg = { type: Schedule["type"]; at?: string; in_minutes?: number; minutes?: number; time?: string; days?: number[]; cron?: string };
function toSchedule(a: ScheduleArg, now: number): Schedule {
  switch (a.type) {
    case "once": return { type: "once", at: a.at ?? (a.in_minutes !== undefined ? formatLocalTime(now + Math.max(1, Math.round(a.in_minutes)) * 60_000) : "") };
    case "every": return { type: "every", minutes: Math.round(a.minutes ?? 0) };
    case "daily": return { type: "daily", time: a.time ?? "", ...(a.days?.length ? { days: a.days } : {}) };
    case "cron": return { type: "cron", cron: a.cron ?? "" };
  }
}

/** What the model reads about a task. */
export function taskLine(t: ScheduledTask, now = Date.now()): Record<string, unknown> {
  return {
    id: t.id, name: t.name, prompt: t.prompt, schedule: describeSchedule(t.schedule), enabled: t.enabled,
    next: t.next ? formatLocalTime(t.next) : null, runs: t.runs,
    ...(t.last ? { last_run: `${formatLocalTime(t.last.at)} ${t.last.status}${t.last.note ? ": " + t.last.note : ""}` } : {}),
    ...(t.next && t.next < now ? { overdue: true } : {}),
  };
}

/**
 * The agent's tools over the tasks: `schedule_list`, `schedule_add`,
 * `schedule_update`, `schedule_remove`. None asks first — the user set the
 * agent free to manage them, and sees them in the Scheduled panel.
 * `onChange` runs after each change (the chat redraws its panel).
 */
export function scheduleTools(store: ScheduleStore, opts: ScheduleLimits & { onChange?: () => void; now?: () => number } = {}): Tool[] {
  const now = opts.now ?? Date.now;
  const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return "local"; } })();
  const changed = () => { try { opts.onChange?.(); } catch { /* the host's */ } };
  const header = () => `Now: ${formatLocalTime(now())} (${tz}).`;
  return [
    defineTool({
      name: "schedule_list",
      description: "Lists the scheduled tasks: prompts this app's agent runs on its own at set times (while the app is open).",
      readOnly: true,
      display: { label: () => "Scheduled tasks" },
      execute: async () => {
        const list = await store.list();
        return `${header()}\n${list.length ? JSON.stringify(list.map((t) => taskLine(t, now())), null, 1) : "No scheduled tasks."}`;
      },
    }) as Tool,
    defineTool<{ name: string; prompt: string; schedule: ScheduleArg; enabled?: boolean }>({
      name: "schedule_add",
      description: `Adds a scheduled task: at the set times the agent is given \`prompt\` in a conversation of the task's own and works on it unattended (the user may not be watching; questions wait for them). Runs only while the app is open in a browser; a run missed while it was closed happens once when it is next opened. Repeats at most every ${opts.minMinutes ?? 5} minutes. Write the prompt so it stands alone: the run does not see this conversation.`,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Short name the user sees, e.g. \"Morning news digest\"." },
          prompt: { type: "string", description: "The instruction for each run, complete on its own." },
          schedule: SCHEDULE_SCHEMA,
          enabled: { type: "boolean", description: "Default true." },
        },
        required: ["name", "prompt", "schedule"],
        additionalProperties: false,
      },
      display: { label: (a) => `Schedule “${a.name ?? ""}”` },
      execute: async (a) => {
        const list = await store.list();
        if (list.length >= (opts.maxTasks ?? 20)) throw new Error(`there are already ${list.length} tasks, the most allowed; remove one first`);
        const task = makeTask({ name: a.name, prompt: a.prompt, schedule: toSchedule(a.schedule, now()), enabled: a.enabled, by: "agent" }, opts, now());
        await store.put(task);
        changed();
        return `${header()}\nAdded: ${JSON.stringify(taskLine(task, now()))}`;
      },
    }) as Tool,
    defineTool<{ id: string; name?: string; prompt?: string; schedule?: ScheduleArg; enabled?: boolean }>({
      name: "schedule_update",
      description: "Changes a scheduled task (by id, from schedule_list): its name, prompt, schedule, or enabled (false pauses it).",
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, name: { type: "string" }, prompt: { type: "string" }, schedule: SCHEDULE_SCHEMA, enabled: { type: "boolean" } },
        required: ["id"],
        additionalProperties: false,
      },
      display: { label: (a) => `Update scheduled task ${a.id ?? ""}` },
      execute: async (a) => {
        const task = await store.get(a.id);
        if (!task) throw new Error(`no task with id ${a.id}; schedule_list shows them`);
        const next = changeTask(task, { name: a.name, prompt: a.prompt, schedule: a.schedule ? toSchedule(a.schedule, now()) : undefined, enabled: a.enabled }, opts, now());
        await store.put(next);
        changed();
        return `${header()}\nUpdated: ${JSON.stringify(taskLine(next, now()))}`;
      },
    }) as Tool,
    defineTool<{ id: string }>({
      name: "schedule_remove",
      description: "Removes a scheduled task (by id). Its conversation stays.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
      display: { label: (a) => `Remove scheduled task ${a.id ?? ""}` },
      execute: async (a) => {
        const task = await store.get(a.id);
        if (!task) throw new Error(`no task with id ${a.id}`);
        await store.delete(a.id);
        changed();
        return `Removed “${task.name}”.`;
      },
    }) as Tool,
  ];
}

/* ------------------------------------------------------------------ */
/* The scheduler                                                       */
/* ------------------------------------------------------------------ */

export interface SchedulerOptions {
  store: ScheduleStore;
  /** Runs one task; resolves how it went. The scheduler runs one task at a time. */
  run: (task: ScheduledTask) => Promise<{ status: ScheduleRunStatus; note?: string; cost?: number }>;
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
export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private unsub: (() => void) | null = null;
  /** Ids of tasks this tab is running now. */
  readonly running = new Set<string>();
  constructor(private readonly opts: SchedulerOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.interval ?? 20_000);
    this.unsub = this.opts.store.subscribe?.(() => this.opts.onChange?.()) ?? null;
    if (typeof window !== "undefined") window.addEventListener("focus", this.poke);
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsub?.(); this.unsub = null;
    if (typeof window !== "undefined") window.removeEventListener("focus", this.poke);
  }

  private poke = () => void this.tick();

  /** Looks for a due task and runs it when idle. Resolves once that run is over. */
  async tick(): Promise<void> {
    if (this.busy || !this.opts.idle()) return;
    const now = (this.opts.now ?? Date.now)();
    const due = (await this.opts.store.list()).filter((t) => t.enabled && t.next !== null && t.next <= now).sort((a, b) => a.next! - b.next!);
    for (const t of due) {
      if (this.busy || !this.opts.idle()) return;
      if (await this.fire(t.id, false)) return;
    }
  }

  /** Runs a task now (the user's "Run now"), whatever its time; false when it is already running somewhere. */
  runNow(id: string): Promise<boolean> { return this.fire(id, true); }

  private async fire(id: string, force: boolean): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    let ran = false;
    try {
      await tryLock(`${this.opts.lockPrefix}:task:${id}`, async () => {
        const store = this.opts.store, clock = this.opts.now ?? Date.now;
        // Read again under the lock: another tab may have just run it.
        const task = await store.get(id);
        const now = clock();
        if (!task || (!force && (!task.enabled || task.next === null || task.next > now))) return;
        // Its next time moves first, so other tabs see it is taken (a crash mid-run then skips this one, not repeats it).
        const next = task.enabled ? nextRun(task.schedule, now, now) : task.next;
        await store.put({ ...task, next: task.schedule.type === "once" && !force ? null : next, ...(task.schedule.type === "once" && !force ? { enabled: false } : {}) });
        ran = true;
        this.running.add(id);
        this.opts.onChange?.();
        let out: { status: ScheduleRunStatus; note?: string; cost?: number };
        try { out = await this.opts.run(task); } catch (err) { out = { status: "error", note: (err as Error).message }; }
        this.running.delete(id);
        // The task may have been changed or removed while it ran: keep that, add the run.
        const after = await store.get(id);
        if (after) await store.put({ ...after, runs: after.runs + 1, last: { at: now, ...out } });
        this.opts.onChange?.();
      });
      return ran;
    } finally {
      this.busy = false;
    }
  }
}
