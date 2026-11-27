// Scheduled tasks: times, the agent's tools, and the scheduler (one run at a time, only when idle, catch-up once).
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextRun, checkSchedule, describeSchedule, parseCron, parseLocalTime, formatLocalTime, scheduleTools, memorySchedules, makeTask, Scheduler } from "../dist/index.js";

const at = (s) => parseLocalTime(s);

test("schedule — next run for once, every, daily (with days) and cron", () => {
  const now = at("2026-11-28 10:30"); // a Saturday
  assert.equal(nextRun({ type: "once", at: "2026-11-28 11:00" }, now), at("2026-11-28 11:00"));
  assert.equal(nextRun({ type: "once", at: "2026-11-28 10:00" }, now), null, "a one-off in the past");
  assert.equal(nextRun({ type: "every", minutes: 30 }, now), at("2026-11-28 11:00"));
  assert.equal(nextRun({ type: "every", minutes: 30 }, now, at("2026-11-28 10:20")), at("2026-11-28 10:50"), "from its last run");
  assert.equal(nextRun({ type: "every", minutes: 30 }, now, at("2026-11-27 09:00")), at("2026-11-28 11:00"), "long overdue: once from now, not a burst");
  assert.equal(nextRun({ type: "daily", time: "09:00" }, now), at("2026-11-29 09:00"));
  assert.equal(nextRun({ type: "daily", time: "11:15" }, now), at("2026-11-28 11:15"));
  assert.equal(nextRun({ type: "daily", time: "09:00", days: [1, 2, 3, 4, 5] }, now), at("2026-11-30 09:00"), "weekdays: Monday");
  assert.equal(nextRun({ type: "cron", cron: "0 9 * * 1-5" }, now), at("2026-11-30 09:00"));
  assert.equal(nextRun({ type: "cron", cron: "*/15 * * * *" }, now), at("2026-11-28 10:45"));
  assert.equal(nextRun({ type: "cron", cron: "0 8 1 * *" }, now), at("2026-12-01 08:00"));
  assert.equal(nextRun({ type: "cron", cron: "30 10 * * sun" }, now), at("2026-11-29 10:30"));
  assert.equal(formatLocalTime(at("2026-01-02 03:04")), "2026-01-02 03:04");
});

test("schedule — checks and words", () => {
  assert.match(checkSchedule({ type: "every", minutes: 1 }, 5), /at least 5/);
  assert.equal(checkSchedule({ type: "every", minutes: 5 }, 5), undefined);
  assert.match(checkSchedule({ type: "cron", cron: "* * * * *" }, 5), /more often/);
  assert.match(checkSchedule({ type: "cron", cron: "0 9 * *" }), /five fields/);
  assert.match(checkSchedule({ type: "daily", time: "25:00" }), /HH:mm/);
  assert.match(checkSchedule({ type: "once", at: "tomorrow" }), /local time/);
  assert.throws(() => parseCron("61 * * * *"), /outside/);
  assert.equal(describeSchedule({ type: "daily", time: "09:00", days: [1, 2, 3, 4, 5] }, "zh"), "工作日 09:00");
  assert.equal(describeSchedule({ type: "every", minutes: 120 }, "zh"), "每 2 小时");
  assert.equal(describeSchedule({ type: "daily", time: "08:00", days: [1, 3] }), "Mon, Wed 08:00");
});

test("schedule — the agent's tools add, list, update and remove; limits hold", async () => {
  let now = at("2026-11-28 10:30"), changes = 0;
  const store = memorySchedules();
  const tools = Object.fromEntries(scheduleTools(store, { now: () => now, maxTasks: 2, onChange: () => changes++ }).map((t) => [t.name, t]));
  const out = await tools.schedule_add.execute({ name: "Digest", prompt: "Summarise the news", schedule: { type: "daily", time: "09:00", days: [1, 2, 3, 4, 5] } });
  assert.match(out, /Now: 2026-11-28 10:30/);
  assert.match(out, /"next":"2026-11-30 09:00"/);
  await tools.schedule_add.execute({ name: "Soon", prompt: "Ping", schedule: { type: "once", in_minutes: 10 } });
  const [digest, soon] = await store.list();
  assert.equal(soon.next, at("2026-11-28 10:40"));
  assert.equal(digest.by, "agent");
  await assert.rejects(() => tools.schedule_add.execute({ name: "Third", prompt: "x", schedule: { type: "every", minutes: 60 } }), /most allowed/);
  await assert.rejects(() => tools.schedule_update.execute({ id: digest.id, schedule: { type: "every", minutes: 1 } }), /at least 5/);
  await tools.schedule_update.execute({ id: digest.id, enabled: false });
  assert.equal((await store.get(digest.id)).next, null, "paused: no next run");
  await tools.schedule_update.execute({ id: digest.id, enabled: true, schedule: { type: "every", minutes: 60 } });
  assert.equal((await store.get(digest.id)).next, at("2026-11-28 11:30"));
  assert.match(await tools.schedule_list.execute({}), /"name": "Digest"/);
  await tools.schedule_remove.execute({ id: soon.id });
  assert.equal((await store.list()).length, 1);
  assert.equal(changes, 5);
});

test("scheduler — runs a due task only when idle, once, and moves its next time; a missed one-off runs once and stops", async () => {
  let now = at("2026-11-28 10:30"), idle = false;
  const store = memorySchedules();
  const every = makeTask({ name: "e", prompt: "p", schedule: { type: "every", minutes: 30 }, by: "user" }, {}, now);
  const once = makeTask({ name: "o", prompt: "q", schedule: { type: "once", at: "2026-11-28 10:40" }, by: "user" }, {}, now);
  await store.put(every); await store.put(once);
  const ran = [];
  const s = new Scheduler({ store, lockPrefix: "t", now: () => now, idle: () => idle, run: async (t) => { ran.push(t.name); return { status: "ok", cost: 0.01 }; } });
  await s.tick();
  assert.deepEqual(ran, [], "nothing due yet");
  now = at("2026-11-28 14:00"); // the page was closed for hours: both are overdue
  await s.tick();
  assert.deepEqual(ran, [], "not while busy");
  idle = true;
  await s.tick(); await s.tick(); await s.tick();
  assert.deepEqual(ran, ["o", "e"], "each once, the earliest first");
  const o = await store.get(once.id), e = await store.get(every.id);
  assert.equal(o.enabled, false); assert.equal(o.next, null); assert.equal(o.runs, 1); assert.equal(o.last.status, "ok");
  assert.equal(e.next, at("2026-11-28 14:30"), "next from now, no burst of missed runs");
  // Run now ignores the time, and a failing run is recorded as an error.
  const s2 = new Scheduler({ store, lockPrefix: "t", now: () => now, idle: () => true, run: async () => { throw new Error("boom"); } });
  assert.equal(await s2.runNow(every.id), true);
  const e2 = await store.get(every.id);
  assert.equal(e2.runs, 2); assert.equal(e2.last.status, "error"); assert.equal(e2.last.note, "boom");
});
