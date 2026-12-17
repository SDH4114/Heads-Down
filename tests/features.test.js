// Pure modules behind the v0.5 features: path entries, schedule, pause challenge, statistics,
// and the policy rules that tie them together.
const test = require("node:test");
const assert = require("node:assert/strict");
const matcher = require("../src/matcher.js");
const schedule = require("../src/schedule.js");
const challenge = require("../src/challenge.js");
const stats = require("../src/stats.js");
const policy = require("../src/policy.js");
const storage = require("../src/storage.js");

const MIN = 60 * 1000;
// Local times, so the tests hold in any time zone. 2026-12-14 is a Monday.
const local = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

// --- Path entries ---

test("entries keep a path; the allowlist keeps only the domain", () => {
  assert.equal(matcher.normalizeEntry("https://www.YouTube.com/Shorts/?x=1#a"), "youtube.com/shorts");
  assert.equal(matcher.normalizeEntry("youtube.com/"), "youtube.com");
  assert.equal(matcher.normalizeEntry("youtube.com/shorts", false), "youtube.com");
  assert.equal(matcher.normalizeEntry("bad domain/x"), "");
  assert.deepEqual(matcher.cleanList(["youtube.com/shorts", "YouTube.com/shorts/", "youtube.com"]), ["youtube.com/shorts", "youtube.com"]);
  assert.deepEqual(matcher.salvageList(["x.com/a", "nope"], false), ["x.com"]);
});

test("a path entry blocks that path and below it, on every subdomain, any case", () => {
  const rules = { active: true, mode: "blocklist", blocklist: ["youtube.com/shorts"] };
  for (const url of ["https://youtube.com/shorts", "https://m.youtube.com/shorts/abc?x=1", "https://youtube.com/Shorts/"]) {
    assert.equal(matcher.isBlocked(url, rules), true, url);
  }
  for (const url of ["https://youtube.com/", "https://youtube.com/shortsx", "https://youtube.com/watch?v=shorts", "https://notyoutube.com/shorts"]) {
    assert.equal(matcher.isBlocked(url, rules), false, url);
  }
  const idn = matcher.normalizeEntry("пример.рф/Путь");
  assert.equal(matcher.isBlocked("https://пример.рф/путь/1", { active: true, mode: "blocklist", blocklist: [idn] }), true);
});

// --- Schedule ---

const weekdays9to17 = { enabled: true, windows: [{ days: [1, 2, 3, 4, 5], start: 540, end: 1020 }] };

test("schedule blocks inside its ranges only, on its days", () => {
  assert.equal(schedule.activeUntil(weekdays9to17, local(14, 10)), local(14, 17));
  assert.equal(schedule.activeUntil(weekdays9to17, local(14, 8, 59)), null);
  assert.equal(schedule.activeUntil(weekdays9to17, local(14, 17)), null, "the end is exclusive");
  assert.equal(schedule.activeUntil(weekdays9to17, local(19, 10)), null, "Saturday");
  assert.equal(schedule.activeUntil({ ...weekdays9to17, enabled: false }, local(14, 10)), null);
});

test("schedule ranges can cross midnight and touching ranges merge", () => {
  const night = { enabled: true, windows: [{ days: [0], start: 22 * 60, end: 2 * 60 }] }; // Sunday 22:00 to Monday 2:00
  assert.equal(schedule.activeUntil(night, local(14, 1)), local(14, 2), "Monday 1:00 is still Sunday's range");
  assert.equal(schedule.activeUntil(night, local(14, 23)), null, "Monday night is not in the schedule");
  const split = { enabled: true, windows: [{ days: [1], start: 540, end: 720 }, { days: [1], start: 720, end: 1020 }] };
  assert.equal(schedule.activeUntil(split, local(14, 10)), local(14, 17));
});

test("schedule boundary: the end while active, else the next start", () => {
  assert.equal(schedule.nextBoundary(weekdays9to17, local(14, 10)), local(14, 17));
  assert.equal(schedule.nextBoundary(weekdays9to17, local(14, 18)), local(15, 9));
  assert.equal(schedule.nextBoundary(weekdays9to17, local(18, 18)), local(21, 9), "Friday evening -> Monday");
  assert.equal(schedule.nextBoundary({ enabled: true, windows: [] }, local(14, 10)), null);
});

test("schedule validation: strict for input, lenient for stored data", () => {
  assert.deepEqual(schedule.validateSchedule({ enabled: true, windows: [{ days: [5, 1, 1], start: 0, end: 60 }] }), {
    enabled: true,
    windows: [{ days: [1, 5], start: 0, end: 60 }],
  });
  for (const bad of [{ days: [], start: 0, end: 60 }, { days: [1], start: 60, end: 60 }, { days: [1], start: NaN, end: 60 }, { days: [9], start: 0, end: 1 }]) {
    assert.throws(() => schedule.validateSchedule({ windows: [bad] }), (e) => e.code === "errScheduleWindow");
  }
  assert.deepEqual(schedule.salvageSchedule({ enabled: true, windows: [{ days: [] }, { days: [2], start: 1, end: 2 }] }).windows.length, 1);
  assert.deepEqual(schedule.salvageSchedule("junk"), { enabled: false, windows: [] });
  assert.equal(schedule.toTime(540), "09:00");
  assert.equal(schedule.fromTime("9:05"), 545);
  assert.ok(Number.isNaN(schedule.fromTime("25:00")));
});

// --- Pause challenge ---

test("the pause gives ten words and passes on the phrase or after the wait", () => {
  const now = 1_000_000;
  const c = challenge.create("en", now);
  assert.equal(c.phrase.split(" ").length, 10);
  assert.ok(c.phrase.split(" ").every((w) => challenge.LISTS.en.includes(w)));
  assert.ok(challenge.create("ru_RU", now).phrase.split(" ").every((w) => challenge.LISTS.ru.includes(w)));
  assert.equal(challenge.passes(c, { id: c.id, text: "  " + c.phrase.toUpperCase().replace(/ /g, "   ") }, now), true);
  assert.equal(challenge.passes(c, { id: c.id, text: "nope" }, now), false);
  assert.equal(challenge.passes(c, { id: c.id, text: "" }, now + challenge.WAIT_MS), true, "the wait is over");
  assert.equal(challenge.passes(c, { id: "other", text: c.phrase }, now), false);
  assert.equal(challenge.passes(c, { id: c.id, text: c.phrase }, c.expiresAt), false, "expired");
  assert.equal(challenge.passes(null, { id: c.id, text: c.phrase }, now), false);
  assert.equal(challenge.phraseMatches("шёпот мёд", "шепот мед"), true);
});

// --- Statistics ---

const RUN = { workMin: 25, shortMin: 5, longMin: 20, cycles: 4, useMainRules: false, blocklist: ["x.com"] };

test("blocked visits are counted per day and per site", () => {
  let s = stats.EMPTY;
  s = stats.recordBlock(s, "youtube.com", local(14, 10));
  s = stats.recordBlock(s, "youtube.com", local(14, 11));
  s = stats.recordBlock(s, "x.com", local(15, 9));
  const sum = stats.summary(s, local(15, 12));
  assert.equal(sum.today.blocked, 1);
  assert.equal(sum.weekTotals.blocked, 3);
  assert.deepEqual(sum.topSites, [{ host: "youtube.com", count: 2 }, { host: "x.com", count: 1 }]);
});

test("finished work sessions are credited once, on the day they end", () => {
  const run = { ...RUN, startedAt: local(14, 23, 30) };
  let s = stats.creditRun(stats.EMPTY, run, local(14, 23, 50));
  assert.equal(stats.summary(s, local(14, 23, 50)).today.sessions, 0, "first session not finished yet");
  s = stats.creditRun(s, run, local(15, 0, 30)); // 23:55 work end, then 0:25
  const again = stats.creditRun(s, run, local(15, 0, 30));
  assert.equal(again, s, "nothing new: the same object, so nothing is written");
  const sum = stats.summary(s, local(15, 0, 30));
  assert.equal(sum.today.sessions, 1);
  assert.equal(sum.week[5].sessions, 1, "the 23:55 session counts for the 14th");
  assert.equal(sum.weekTotals.focusMin, 50);
});

test("stopping mid-work credits the whole minutes worked", () => {
  const run = { ...RUN, startedAt: local(14, 9) };
  const s = stats.creditStop(stats.EMPTY, run, local(14, 9, 40)); // one session (25), then 10 min of the next
  const today = stats.summary(s, local(14, 10)).today;
  assert.equal(today.sessions, 1);
  assert.equal(today.focusMin, 35);
});

test("a run started long ago is cheap and keeps only recent days", () => {
  const run = { ...RUN, startedAt: 0 };
  const started = Date.now();
  const s = stats.creditRun(stats.EMPTY, run, local(14, 12));
  assert.ok(Date.now() - started < 1000);
  assert.ok(Object.keys(s.days).length <= stats.KEEP_DAYS + 1);
  assert.ok(s.credited.count > 800000);
});

test("streak counts days with focus up to today, or up to yesterday early in the day", () => {
  let s = stats.EMPTY;
  for (const d of [12, 13, 14]) s = stats.creditStop(s, { ...RUN, startedAt: local(d, 9) }, local(d, 9, 30));
  assert.equal(stats.summary(s, local(14, 20)).streak, 3);
  assert.equal(stats.summary(s, local(15, 8)).streak, 3, "today has no focus yet");
  assert.equal(stats.summary(s, local(16, 8)).streak, 0);
});

test("stored statistics are repaired, not trusted", () => {
  const s = stats.sanitizeStats({ days: { "2026-12-14": { blocked: -1, sessions: 2, sites: { "a.com": 3, "b.com": "x" } }, junk: {} }, credited: "x" });
  assert.deepEqual(s, { days: { "2026-12-14": { blocked: 0, sessions: 2, focusMin: 0, sites: { "a.com": 3 } } }, credited: { startedAt: null, count: 0 } });
});

// --- Policy ---

const base = (extra = {}) => storage.sanitize({ blocklist: ["youtube.com"], ...extra }, local(14, 10)).state;

test("always-blocked sites are blocked with focus off and in allowlist mode", () => {
  const now = local(14, 10);
  const s = base({ alwaysList: ["reddit.com", "youtube.com/shorts"], mode: "allowlist", allowlist: ["reddit.com"] });
  assert.equal(policy.blockReason(s, "https://reddit.com/", now), "always");
  assert.equal(policy.blockReason(s, "https://youtube.com/shorts/1", now), "always");
  assert.equal(policy.blockReason(s, "https://youtube.com/", now), null, "focus is off");
});

test("the schedule blocks with the main rules; the reason with the later end wins", () => {
  const s = base({ schedule: weekdays9to17 });
  assert.equal(policy.blockReason(s, "https://youtube.com/", local(14, 10)), "schedule");
  assert.equal(policy.blockReason(s, "https://youtube.com/", local(14, 18)), null);
  assert.equal(policy.blockReason({ ...s, timerEnd: local(14, 11) }, "https://youtube.com/", local(14, 10)), "schedule");
  assert.equal(policy.blockReason({ ...s, timerEnd: local(14, 18) }, "https://youtube.com/", local(14, 10)), "timer");
  assert.equal(policy.blockReason({ ...s, enabled: true }, "https://youtube.com/", local(14, 10)), "focus");
  assert.equal(policy.publicState(s, local(14, 10)).scheduleEnd, local(14, 17));
});

test("what counts as tightening for the new settings", () => {
  const s = base({ alwaysList: ["a.com"], schedule: weekdays9to17 });
  const tight = (changes) => policy.isTightening(changes, s);
  assert.equal(tight({ alwaysList: ["a.com", "b.com"] }), true);
  assert.equal(tight({ alwaysList: [] }), false);
  assert.equal(tight({ blockNote: "hi" }), true);
  assert.equal(tight({ schedule: { enabled: true, windows: [...weekdays9to17.windows, { days: [6], start: 0, end: 60 }] } }), true);
  assert.equal(tight({ schedule: { ...weekdays9to17, enabled: false } }), false);
  assert.equal(tight({ schedule: { enabled: true, windows: [{ days: [1], start: 540, end: 1020 }] } }), false);
  assert.equal(policy.isTightening({ schedule: weekdays9to17 }, base()), true, "a first schedule only adds blocking");
});

test("patch validation for the new settings", () => {
  const clean = policy.validatePatch({ allowlist: ["docs.example.com/x"], alwaysList: ["x.com/a/"], blockNote: "  go  " });
  assert.deepEqual(clean, { allowlist: ["docs.example.com"], alwaysList: ["x.com/a"], blockNote: "go" });
  assert.throws(() => policy.validatePatch({ blockNote: "x".repeat(281) }), (e) => e.code === "errNoteLong");
  assert.throws(() => policy.validatePatch({ schedule: { windows: [{ days: [1], start: 5, end: 5 }] } }), (e) => e.code === "errScheduleWindow");
  assert.deepEqual(policy.changedOnly({ schedule: { enabled: false, windows: [] } }, base()), {}, "objects compare by value");
});

test("v1 data loads into schema 2 with the new keys at their defaults", () => {
  const { state, changed } = storage.sanitize({ schemaVersion: 1, enabled: true, blocklist: ["a.com"] }, local(14, 10));
  assert.equal(changed, true);
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.alwaysList, []);
  assert.deepEqual(state.schedule, { enabled: false, windows: [] });
  assert.equal(state.blockNote, "");
  assert.equal(state.challengeLock, false);
  assert.equal(state.enabled, true);
});

// Chromium rejects a regexFilter over its 2 KB memory limit (measured: a path of 80 characters
// passes, 90 fails) and more than 1000 regex rules; one bad rule fails the whole update.
test("path entries are limited in length and number per list", () => {
  assert.equal(matcher.normalizeEntry("x.com/" + "a".repeat(63)), "x.com/" + "a".repeat(63));
  assert.equal(matcher.normalizeEntry("x.com/" + "a".repeat(64)), "");
  assert.throws(() => policy.validatePatch({ blocklist: ["x.com/" + "a".repeat(64)] }), (e) => e.code === "errPathLong");
  const many = Array.from({ length: 301 }, (_, i) => `x.com/p${i}`);
  assert.throws(() => policy.validatePatch({ alwaysList: many }), (e) => e.code === "errTooManyPaths");
  assert.equal(policy.validatePatch({ alwaysList: many.slice(0, 300) }).alwaysList.length, 300);
  assert.equal(matcher.salvageList([...many, "y.com"]).length, 301, "stored data keeps 300 paths and every domain");
});

test("language setting validation, tightening and sanitization", () => {
  assert.equal(policy.isTightening({ language: "az" }, base()), true);
  assert.deepEqual(policy.validatePatch({ language: "zh_CN" }), { language: "zh_CN" });
  assert.throws(() => policy.validatePatch({ language: "xx" }), (e) => e.code === "errUnknownLanguage");
  assert.equal(storage.sanitize({ language: "ja" }, local(14, 10)).state.language, "ja");
  assert.equal(storage.sanitize({ language: "unknown" }, local(14, 10)).state.language, "auto");
});
