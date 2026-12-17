// Loads the real background scripts into a sandbox with a fake `browser` API,
// then drives them through messages, requests and tab events.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const SCRIPTS = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).background.scripts;
const BLOCKED = "moz-extension://test-id/ui/blocked.html";
// Arrays created inside the vm sandbox have a different prototype; copy them into this realm.
const plain = (x) => JSON.parse(JSON.stringify(x));
const EN = JSON.parse(fs.readFileSync(path.join(ROOT, "_locales", "en", "messages.json"), "utf8"));

function makeBrowser(initial = {}, tabs = []) {
  const store = { ...initial };
  const listeners = { changed: [], request: [], updated: [], message: [], command: [], installed: [] };
  const created = [];
  const updates = [];
  const notifications = [];
  const browser = {
    notifications: {
      create: async (opts) => {
        assert.match(opts.iconUrl, /\/icons\/icon-128\.png$/, "Chromium rejects notifications without iconUrl");
        notifications.push(opts.message);
      },
    },
    i18n: {
      getMessage: (key, subs = []) => {
        const entry = EN[key];
        return entry ? entry.message.replace(/\$(\d)/g, (_, i) => subs[i - 1] ?? "") : "";
      },
    },
    storage: {
      local: {
        get: async (keys) =>
          keys === null ? { ...store } : Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (patch) => {
          const changes = {};
          for (const [k, v] of Object.entries(patch)) {
            changes[k] = { oldValue: store[k], newValue: v };
            store[k] = v;
          }
          listeners.changed.forEach((fn) => fn(changes, "local"));
        },
      },
      onChanged: { addListener: (fn) => listeners.changed.push(fn) },
    },
    webRequest: { onBeforeRequest: { addListener: (fn, filter, extra) => listeners.request.push({ fn, filter, extra }) } },
    tabs: {
      query: async () => tabs,
      update: async (id, props) => updates.push({ id, url: props.url }),
      create: async (props) => created.push(props.url),
      onUpdated: { addListener: (fn) => listeners.updated.push(fn) },
    },
    runtime: {
      getURL: (p) => "moz-extension://test-id/" + p,
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      getManifest: () => ({ version: "9.9.9" }),
    },
    commands: { onCommand: { addListener: (fn) => listeners.command.push(fn) } },
  };
  return { browser, store, listeners, updates, notifications, created };
}

// Fake clock and timers: `advance(ms)` moves time forward and fires due timeouts,
// so pomodoro phases can be tested without waiting and without keeping Node alive.
function makeClock(start = Date.UTC(2026, 0, 1, 9)) {
  let now = start;
  let timers = [];
  let nextId = 1;
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  return {
    Date: FakeDate,
    setTimeout: (fn, ms) => (timers.push({ id: nextId, at: now + ms, fn }), nextId++),
    clearTimeout: (id) => (timers = timers.filter((t) => t.id !== id)),
    pending: () => timers.length,
    // Moves time without firing timers, like a stopped service worker whose timeouts are gone.
    jump: (ms) => (now += ms),
    delays: () => timers.map((t) => t.at - now),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
      }
      now = end;
    },
  };
}

async function boot(initial, tabs, clock = makeClock(), configure = () => {}) {
  const env = makeBrowser(initial, tabs);
  configure(env);
  const warnings = [];
  const errors = [];
  const ctx = vm.createContext({
    browser: env.browser,
    crypto,
    URL,
    TextEncoder,
    console: { ...console, warn: (...args) => warnings.push(args), error: (...args) => errors.push(args) },
    fetch: async (url) => {
      const m = String(url).match(/(_locales\/[^/]+\/messages\.json)$/);
      if (!m) return { ok: false };
      return { ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(ROOT, m[1]), "utf8")) };
    },
    Date: clock.Date,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  for (const file of SCRIPTS) vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), ctx, { filename: file });
  // The listener answers through sendResponse and returns true (works in Firefox and Chromium).
  const dispatch = (msg) =>
    new Promise((resolve) => assert.equal(env.listeners.message[0](msg, {}, resolve), true));
  const send = (type, payload = {}) => dispatch({ type, ...payload });
  await send("getState"); // waits for initial load
  await new Promise((r) => setImmediate(r)); // let the startup tab sweep finish
  const request = async (url) => {
    const res = await env.listeners.request[0].fn({ url, type: "main_frame" });
    return res && res.redirectUrl ? "blocked" : "allowed";
  };
  const advance = async (ms) => {
    clock.advance(ms);
    await new Promise((r) => setImmediate(r));
  };
  return { ...env, dispatch, send, request, clock, advance, warnings, errors, lock: ctx.FG.lock,
    sweep: () => vm.runInContext("sweepTabs()", ctx) };
}

const MIN = 60 * 1000;

test("listener is registered as blocking for main frames", async () => {
  const { listeners } = await boot();
  assert.deepEqual(plain(listeners.request[0].filter.types), ["main_frame"]);
  assert.deepEqual(plain(listeners.request[0].extra), ["blocking"]);
});

test("blocklist: off by default, blocks after enabling, redirect carries original url", async () => {
  const b = await boot();
  assert.equal((await b.send("update", { patch: { blocklist: ["YouTube.com", "https://www.tiktok.com/?x=1"] } })).ok, true);
  assert.deepEqual(plain(b.store.blocklist), ["youtube.com", "tiktok.com"]);
  assert.equal(await b.request("https://www.youtube.com/"), "allowed", "focus is off");

  await b.send("update", { patch: { enabled: true } });
  assert.equal(await b.request("https://m.youtube.com/watch?v=1"), "blocked");
  assert.equal(await b.request("https://example.com/"), "allowed");
  const res = await b.listeners.request[0].fn({ url: "https://tiktok.com/a" });
  assert.equal(res.redirectUrl, BLOCKED + "?url=" + encodeURIComponent("https://tiktok.com/a"));
});

test("allowlist: only listed sites open", async () => {
  const b = await boot({ enabled: true, mode: "allowlist", allowlist: ["example.org"] });
  assert.equal(await b.request("https://example.org/x"), "allowed");
  assert.equal(await b.request("https://youtube.com/"), "blocked");
});

test("invalid list entries are rejected, not dropped", async () => {
  const b = await boot();
  const res = await b.send("update", { patch: { blocklist: ["youtube.com", "not a domain"] } });
  assert.equal(res.ok, false);
  assert.match(res.error, /not a domain/);
  assert.deepEqual(plain(b.store.blocklist), []);
});

test("password: needed to loosen, not to tighten", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  assert.equal((await b.send("setPassword", { newPassword: "abc" })).ok, false, "too short");
  assert.equal((await b.send("setPassword", { newPassword: "secret" })).ok, true);
  assert.equal(b.store.passwordHash.length, 64);
  assert.ok(!JSON.stringify(b.store).includes("secret"), "plain password must not be stored");

  assert.equal((await b.send("update", { patch: { enabled: true } })).ok, true, "enable without password");
  assert.equal((await b.send("addSite", { url: "https://tiktok.com/x" })).ok, true, "block more without password");
  assert.deepEqual(plain(b.store.blocklist), ["youtube.com", "tiktok.com"]);

  for (const patch of [{ enabled: false }, { blocklist: [] }, { mode: "allowlist" }, { allowlist: ["a.com"] }]) {
    const res = await b.send("update", { patch });
    assert.equal(res.ok, false, JSON.stringify(patch));
    assert.equal(res.error, "Wrong password.");
  }
  assert.equal((await b.send("update", { patch: { enabled: false }, password: "nope" })).ok, false);
  assert.equal((await b.send("update", { patch: { enabled: false }, password: "secret" })).ok, true);

  assert.equal((await b.send("setPassword", { newPassword: "other1" })).ok, false, "change needs old password");
  assert.equal((await b.send("removePassword", { password: "secret" })).ok, true);
  assert.equal((await b.send("update", { patch: { blocklist: [] } })).ok, true);
});

test("options form resend with unchanged values does not need the password", async () => {
  const b = await boot({ blocklist: ["youtube.com"], allowlist: ["a.com"] });
  await b.send("setPassword", { newPassword: "secret" });
  const form = { mode: "blocklist", enabled: true, blocklist: ["youtube.com", "x.com"], allowlist: ["a.com"] };
  assert.equal((await b.send("update", { patch: form })).ok, true);
});

test("timer: blocks while running, locks loosening, survives restart, can only extend", async () => {
  const clock = makeClock();
  const b = await boot({ blocklist: ["youtube.com"] }, [], clock);
  assert.equal((await b.send("startTimer", { minutes: 0 })).ok, false);
  assert.equal((await b.send("startTimer", { minutes: 1.5 })).ok, false, "whole minutes only");
  const started = await b.send("startTimer", { minutes: 30 });
  assert.equal(started.ok, true);
  assert.equal(b.store.enabled, false, "timer must not touch the enabled flag");
  assert.equal(await b.request("https://youtube.com/"), "blocked");

  for (const [type, payload] of [
    ["update", { patch: { mode: "allowlist" } }],
    ["update", { patch: { blocklist: [] } }],
    ["setPassword", { newPassword: "secret" }],
  ]) {
    const res = await b.send(type, payload);
    assert.equal(res.ok, false, type);
    assert.match(res.error, /Timer is running/);
  }
  assert.equal((await b.send("addSite", { url: "https://tiktok.com" })).ok, true, "blocking more is allowed");
  assert.equal((await b.send("startTimer", { minutes: 10 })).ok, false, "cannot shorten");
  assert.equal((await b.send("startTimer", { minutes: 60 })).ok, true, "can extend");

  // Simulated restart: a new background instance reads the stored timerEnd.
  const restarted = await boot({ ...b.store }, [], clock);
  assert.equal(await restarted.request("https://youtube.com/"), "blocked");
  assert.ok((await restarted.send("getState")).state.timerEnd > clock.Date.now());
});

// Regression: sites stayed blocked after the timer ended, because starting it set enabled=true.
test("after the timer ends, sites open again if focus was off", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  await b.send("startTimer", { minutes: 1 });
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  await b.advance(MIN + 1);
  assert.equal((await b.send("getState")).state.timerEnd, null);
  assert.equal(await b.request("https://youtube.com/"), "allowed");
  assert.equal((await b.send("check", { url: "https://youtube.com/" })).state.reason, null);
});

test("after the timer ends, focus that was on stays on", async () => {
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] });
  await b.send("startTimer", { minutes: 1 });
  await b.advance(MIN + 1);
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  assert.equal((await b.send("check", { url: "https://youtube.com/" })).state.reason, "focus");
});

// Regression: the timer length was not remembered.
test("timer length is saved and returned", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  assert.equal((await b.send("getState")).state.timerMinutes, 50, "default");
  await b.send("startTimer", { minutes: 15 });
  assert.equal(b.store.timerMinutes, 15);
  const restarted = await boot({ ...b.store }, [], b.clock);
  assert.equal((await restarted.send("getState")).state.timerMinutes, 15);

  assert.equal((await restarted.send("saveTimerMinutes", { minutes: 40 })).ok, true, "saved without starting");
  assert.equal(restarted.store.timerMinutes, 40);
  assert.equal(restarted.store.timerEnd, b.store.timerEnd, "does not start or change a timer");
  assert.equal((await restarted.send("saveTimerMinutes", { minutes: 0 })).ok, false);
});

test("check reports why a url is blocked", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  const reason = async (url) => (await b.send("check", { url })).state.reason;
  assert.equal(await reason("https://youtube.com/"), null);
  await b.send("startTimer", { minutes: 5 });
  assert.equal(await reason("https://youtube.com/"), "timer");
  assert.equal(await reason("https://example.com/"), null);
  assert.equal((await b.send("check", {})).state.reason, null);
});

// Regression: with focus on, the block page said "until the timer ends", but the site stayed blocked.
test("focus on + timer reports focus, the reason that outlasts the timer", async () => {
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] });
  await b.send("startTimer", { minutes: 5 });
  assert.equal((await b.send("check", { url: "https://youtube.com/" })).state.reason, "focus");
});

test("lock timer refuses to start when it would block everything or nothing", async () => {
  const allow = await boot({ mode: "allowlist" });
  assert.match((await allow.send("startTimer", { minutes: 5 })).error, /block every website/);
  const block = await boot();
  assert.match((await block.send("startTimer", { minutes: 5 })).error, /block nothing/);
  // ...but an empty blocklist is fine to lock a running Pomodoro.
  await block.send("savePomodoro", { config: { ...POMO } });
  await block.send("startPomodoro");
  assert.equal((await block.send("startTimer", { minutes: 5 })).ok, true);
});

// Regression: two timer requests in flight both checked the old end; the shorter could win.
test("concurrent timer starts never shorten the lock", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  const [long, short] = await Promise.all([
    b.send("startTimer", { minutes: 60 }),
    b.send("startTimer", { minutes: 10 }),
  ]);
  assert.equal(long.ok, true);
  assert.equal(short.ok, false);
  assert.equal(b.store.timerEnd, b.clock.Date.now() + 60 * MIN);
});

// Regression: a loosening update awaiting its password check could commit inside a just-started lock.
test("a lock timer started during a password check wins", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  await b.send("setPassword", { newPassword: "secret" });
  const [loosen, timer] = await Promise.all([
    b.send("update", { patch: { blocklist: [] }, password: "secret" }),
    b.send("startTimer", { minutes: 5 }),
  ]);
  // Serialized: the update runs first and commits, then the timer refuses (nothing left to block).
  assert.equal(loosen.ok, true);
  assert.equal(timer.ok, false);
  const [timer2, loosen2] = await Promise.all([
    b.send("update", { patch: { blocklist: ["youtube.com"] } }),
    b.send("update", { patch: { blocklist: [] }, password: "secret" }),
  ]);
  assert.equal(timer2.ok, true);
  assert.equal(loosen2.ok, true);
});

test("addSite inside the queue extends the latest list", async () => {
  const b = await boot({ blocklist: ["a.com"] });
  await Promise.all([b.send("addSite", { url: "https://b.com/" }), b.send("addSite", { url: "https://c.com/" })]);
  assert.deepEqual(plain(b.store.blocklist).sort(), ["a.com", "b.com", "c.com"]);
});

test("storage.onChanged values are re-validated", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  b.listeners.changed[0]({ pomodoroRun: { newValue: { cycles: 0, startedAt: 1 } } }, "local");
  assert.equal(await b.request("https://example.com/"), "allowed", "corrupt run must not crash blocking");
  assert.equal((await b.send("getState")).state.pomodoroStatus, null);
});

test("corrupt stored data does not break blocking and is repaired on load", async () => {
  const b = await boot({
    mode: "weird",
    blocklist: ["youtube.com", "not a domain", 5],
    allowlist: "nope",
    pomodoroRun: { workMin: 25, startedAt: 0 }, // missing fields: would make phaseAt return NaN
    pomodoro: { workMin: -3 },
    timerMinutes: "x",
    passwordHash: "abcd", // salt missing: keeping the hash would lock the user out
  });
  assert.equal(await b.request("https://example.com/"), "allowed");
  const s = (await b.send("getState")).state;
  assert.equal(s.mode, "blocklist");
  assert.deepEqual(plain(s.blocklist), ["youtube.com"]);
  assert.deepEqual(plain(s.allowlist), []);
  assert.ok(["work", "break", "longBreak"].includes(s.pomodoroStatus.phase), "partial run filled with defaults");
  assert.ok(Number.isFinite(s.pomodoroStatus.phaseEnd));
  assert.equal(s.pomodoro.workMin, 25);
  assert.equal(s.timerMinutes, 50);
  assert.equal(s.hasPassword, false);
  assert.equal(b.store.schemaVersion, 2, "repaired state is written back");
});

test("v0.1 migration: focus left on by an old timer is turned off once", async () => {
  const clock = makeClock();
  const old = await boot({ enabled: true, blocklist: ["youtube.com"], timerEnd: clock.Date.now() - MIN }, [], clock);
  assert.equal(old.store.enabled, false);
  assert.equal(await old.request("https://youtube.com/"), "allowed");
  // Current-schema data is left alone.
  const current = await boot({ ...old.store, enabled: true, timerEnd: clock.Date.now() - MIN }, [], clock);
  assert.equal(current.store.enabled, true);
});

test("password iterations are stored and used for verification", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  await b.send("setPassword", { newPassword: "secret" });
  assert.equal(b.store.passwordIterations, 200000);
  // Simulate a hash made with different iterations by an older/newer version.
  const { hash, salt } = await require("../src/lock.js").hashPassword("other1", null, 1000);
  const r = await boot({ ...b.store, passwordHash: hash, passwordSalt: salt, passwordIterations: 1000 });
  assert.equal((await r.send("update", { patch: { blocklist: [] }, password: "other1" })).ok, true);
});

test("errors are localized messages, not keys", async () => {
  const b = await boot();
  const res = await b.send("savePomodoro", { config: { ...POMO, workMin: 0 } });
  assert.equal(res.error, "Work length must be a whole number from 1 to 180.");
});

test("expired timer no longer locks", async () => {
  const clock = makeClock();
  const b = await boot({ blocklist: ["youtube.com"], timerEnd: clock.Date.now() - 1000 }, [], clock);
  assert.equal((await b.send("getState")).state.timerEnd, null);
  assert.equal(await b.request("https://youtube.com/"), "allowed");
});

const POMO = { workMin: 25, shortMin: 5, longMin: 20, cycles: 4, useMainRules: false, blocklist: ["youtube.com"] };

test("pomodoro: blocks only during work, follows the schedule, notifies phases", async () => {
  const b = await boot();
  assert.equal((await b.send("savePomodoro", { config: POMO })).ok, true);
  assert.equal((await b.send("startPomodoro")).ok, true);
  assert.equal((await b.send("startPomodoro")).ok, false, "already running");

  const phase = async () => (await b.send("getState")).state.pomodoroStatus;
  assert.equal((await phase()).phase, "work");
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  assert.equal((await b.send("check", { url: "https://youtube.com/" })).state.reason, "pomodoro");
  assert.equal(await b.request("https://example.com/"), "allowed");

  await b.advance(25 * MIN);
  assert.equal((await phase()).phase, "break");
  assert.equal(await b.request("https://youtube.com/"), "allowed", "break opens sites");

  await b.advance(5 * MIN);
  assert.equal((await phase()).phase, "work");
  assert.equal((await phase()).cycle, 2);
  assert.equal(await b.request("https://youtube.com/"), "blocked");

  // Through work 4: 25+5+25+5+25 = 85 more minutes lands at the start of the long break.
  await b.advance(30 * MIN + 30 * MIN + 25 * MIN);
  const long = await phase();
  assert.equal(long.phase, "longBreak");
  assert.equal(long.cycle, 4);
  assert.equal(long.phaseEnd, b.clock.Date.now() + 20 * MIN);
  assert.equal(await b.request("https://youtube.com/"), "allowed");

  // +1s: phase-change notifications fire 250 ms after the boundary.
  await b.advance(20 * MIN + 1000);
  const next = await phase();
  assert.deepEqual([next.phase, next.cycle], ["work", 1], "a new round starts after the long break");

  assert.equal(b.notifications[0], "Work: 25 min. Distracting sites are blocked.");
  assert.ok(b.notifications.includes("Break: 5 min. Sites are open."));
  assert.ok(b.notifications.includes("Long break: 20 min. Well done."));
  assert.equal(b.notifications.length, 1 + 8, "start + one per phase change");
});

test("pomodoro: sweeps open tabs when work starts", async () => {
  const tabs = [{ id: 7, url: "https://youtube.com/watch" }];
  const b = await boot({}, tabs);
  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(b.updates.map((u) => u.id), [7]);
  // Advance in two steps so each async sweep sees its own phase (sweeps run 250 ms after a boundary).
  await b.advance(25 * MIN + 1000); // break: nothing to sweep
  assert.equal(b.updates.length, 1);
  await b.advance(5 * MIN); // work again
  assert.equal(b.updates.length, 2);
});

test("pomodoro: can use the main rules instead of its own list", async () => {
  const b = await boot({ mode: "allowlist", allowlist: ["example.org"] });
  await b.send("savePomodoro", { config: { ...POMO, useMainRules: true, blocklist: [] } });
  await b.send("startPomodoro");
  assert.equal(await b.request("https://youtube.com/"), "blocked", "main allowlist applied during work");
  assert.equal(await b.request("https://example.org/"), "allowed");
  assert.equal(await b.request("https://example.com/"), "blocked");
});

test("pomodoro: validation and start guard", async () => {
  const b = await boot();
  for (const bad of [{ workMin: 0 }, { shortMin: 61 }, { longMin: 2.5 }, { cycles: "x" }, { blocklist: ["bad domain"] }]) {
    assert.equal((await b.send("savePomodoro", { config: { ...POMO, ...bad } })).ok, false, JSON.stringify(bad));
  }
  await b.send("savePomodoro", { config: { ...POMO, blocklist: [] } });
  const res = await b.send("startPomodoro");
  assert.equal(res.ok, false, "custom rules with an empty list would block nothing");
  assert.match(res.error, /Add sites/);
  await b.send("savePomodoro", { config: { ...POMO, useMainRules: true } });
  assert.match((await b.send("startPomodoro")).error, /main blocklist is empty/);
  await b.send("update", { patch: { mode: "allowlist" } });
  assert.match((await b.send("startPomodoro")).error, /allowlist is empty/, "it would block every site");
  await b.send("savePomodoro", { config: { ...POMO, blocklist: [] } });
  assert.deepEqual(plain((await b.send("getState")).state.pomodoro), { ...POMO, blocklist: [] });
});

test("pomodoro: a running pomodoro uses its snapshot, not later edits", async () => {
  const b = await boot();
  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await b.send("savePomodoro", { config: { ...POMO, workMin: 50, blocklist: ["tiktok.com"] } });
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  assert.equal(await b.request("https://tiktok.com/"), "allowed");
  await b.advance(25 * MIN);
  assert.equal((await b.send("getState")).state.pomodoroStatus.phase, "break");
});

test("pomodoro: stopping needs the password and is refused during a lock timer", async () => {
  const b = await boot();
  await b.send("savePomodoro", { config: POMO });
  await b.send("setPassword", { newPassword: "secret" });
  await b.send("startPomodoro");
  assert.equal((await b.send("stopPomodoro", {})).error, "Wrong password.");
  await b.send("startTimer", { minutes: 5 });
  assert.match((await b.send("stopPomodoro", { password: "secret" })).error, /Timer is running/);
  await b.advance(5 * MIN + 1);
  assert.equal((await b.send("stopPomodoro", { password: "secret" })).ok, true);
  assert.equal((await b.send("getState")).state.pomodoroStatus, null);
  assert.equal(await b.request("https://youtube.com/"), "allowed");
  assert.equal(b.clock.pending(), 0, "phase timer is cleared on stop");
});

test("pomodoro: survives restart mid-run", async () => {
  const b = await boot();
  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await b.advance(27 * MIN); // inside the first break
  const restarted = await boot({ ...b.store }, [], b.clock);
  const st = (await restarted.send("getState")).state.pomodoroStatus;
  assert.deepEqual([st.phase, st.cycle], ["break", 1]);
  assert.equal(st.phaseEnd, b.clock.Date.now() + 3 * MIN);
  await restarted.advance(3 * MIN);
  assert.equal(await restarted.request("https://youtube.com/"), "blocked");
});

test("startup and enable sweep open tabs; tab url changes are caught", async () => {
  const tabs = [
    { id: 1, url: "https://youtube.com/watch" },
    { id: 2, url: "https://example.com/" },
    { id: 3, url: "about:addons" },
  ];
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] }, tabs);
  assert.deepEqual(b.updates.map((u) => u.id), [1], "startup sweep");

  b.listeners.updated[0](2, { url: "https://www.youtube.com/" }); // e.g. bfcache restore
  b.listeners.updated[0](2, { status: "complete" });
  b.listeners.updated[0](2, { url: "https://example.com/other" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(b.updates.map((u) => u.id), [1, 2]);
});

test("addSite refuses non-web pages; unknown messages fail cleanly", async () => {
  const b = await boot();
  assert.equal((await b.send("addSite", { url: "about:addons" })).ok, false);
  assert.equal((await b.send("addSite", { url: BLOCKED })).ok, false);
  assert.equal((await b.send("addSite", {})).ok, false);
  assert.equal((await b.send("nope")).ok, false);
  assert.equal((await b.dispatch(undefined)).ok, false);
});

test("inherited object methods are not runtime handlers", async () => {
  const b = await boot();
  for (const type of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
    const res = await b.send(type);
    assert.equal(res.ok, false, type);
    assert.equal(res.error, "Unknown request.", type);
  }
});

test("external storage changes sweep sites that become blocked", async () => {
  const b = await boot({ blocklist: ["youtube.com"] }, [{ id: 9, url: "https://youtube.com/" }]);
  assert.equal(b.updates.length, 0);
  await b.browser.storage.local.set({ enabled: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(b.updates.map((u) => u.id), [9]);
});

test("externally started and stopped pomodoros synchronize phase timers", async () => {
  const b = await boot();
  await b.browser.storage.local.set({ pomodoroRun: { ...POMO, startedAt: b.clock.Date.now() } });
  await b.advance(25 * MIN + 1000);
  assert.ok(b.notifications.includes("Break: 5 min. Sites are open."));
  await b.browser.storage.local.set({ pomodoroRun: null });
  assert.equal(b.clock.pending(), 0);
});

test("a failed tab query does not reject background sweeps", async () => {
  const b = await boot();
  b.browser.tabs.query = async () => { throw new Error("Tab query unavailable"); };
  await assert.doesNotReject(b.sweep());
});

test("failed writes preserve blocking and do not poison later queued changes", async () => {
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] });
  const save = b.browser.storage.local.set;
  b.browser.storage.local.set = async () => { throw new Error("Storage unavailable"); };
  const res = await b.send("update", { patch: { enabled: false } });
  assert.equal(res.ok, false);
  assert.equal(res.error, "Storage unavailable");
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  b.browser.storage.local.set = save;
  assert.equal((await b.send("update", { patch: { enabled: false } })).ok, true);
  assert.equal(await b.request("https://youtube.com/"), "allowed");
});

test("a failed startup repair write keeps the loaded blocking rules", async () => {
  const b = await boot({ enabled: true, schemaVersion: 1, blocklist: ["youtube.com"] }, [], makeClock(), ({ browser }) => {
    browser.storage.local.set = async () => { throw new Error("Storage unavailable"); };
  });
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  assert.equal(b.errors.length, 1);
});

test("an external lock timer arriving during password verification prevents loosening", async () => {
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] });
  await b.send("setPassword", { newPassword: "secret" });
  let release;
  let entered;
  const waiting = new Promise((r) => { entered = r; });
  const gate = new Promise((r) => { release = r; });
  const verify = b.lock.verifyPassword;
  b.lock.verifyPassword = async (...args) => { entered(); await gate; return verify(...args); };
  const update = b.send("update", { patch: { enabled: false }, password: "secret" });
  await waiting;
  await b.browser.storage.local.set({ timerEnd: b.clock.Date.now() + 5 * MIN });
  release();
  const res = await update;
  assert.equal(res.ok, false);
  assert.equal(res.code, "errTimerLocked");
  assert.equal((await b.send("getState")).state.enabled, true);
});

test("an externally replaced password invalidates an in-flight password check", async () => {
  const b = await boot({ enabled: true, blocklist: ["youtube.com"] });
  await b.send("setPassword", { newPassword: "secret" });
  const replacement = await b.lock.hashPassword("changed");
  let release;
  let entered;
  const waiting = new Promise((r) => { entered = r; });
  const gate = new Promise((r) => { release = r; });
  const verify = b.lock.verifyPassword;
  b.lock.verifyPassword = async (...args) => { entered(); await gate; return verify(...args); };
  const update = b.send("update", { patch: { enabled: false }, password: "secret" });
  await waiting;
  await b.browser.storage.local.set({ passwordHash: replacement.hash, passwordSalt: replacement.salt });
  release();
  const res = await update;
  assert.equal(res.ok, false);
  assert.equal(res.code, "errWrongPassword");
  assert.equal((await b.send("getState")).state.enabled, true);
});

test("an external lock arriving while a new password is hashed prevents its commit", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  let release;
  let entered;
  const waiting = new Promise((r) => { entered = r; });
  const gate = new Promise((r) => { release = r; });
  const hash = b.lock.hashPassword;
  b.lock.hashPassword = async (...args) => { entered(); await gate; return hash(...args); };
  const setting = b.send("setPassword", { newPassword: "secret" });
  await waiting;
  await b.browser.storage.local.set({ timerEnd: b.clock.Date.now() + 5 * MIN });
  release();
  assert.equal((await setting).code, "errTimerLocked");
  assert.equal((await b.send("getState")).state.hasPassword, false);
});

test("a startup read failure returns an error without breaking requests", async () => {
  const b = await boot({}, [], makeClock(), ({ browser }) => {
    browser.storage.local.get = async () => { throw new Error("Storage unavailable"); };
  });
  const res = await b.send("getState");
  assert.equal(res.ok, false);
  assert.equal(res.error, "Storage unavailable");
  assert.equal(await b.request("https://youtube.com/"), "allowed");
  assert.equal(b.errors.length, 1);
});

test("clock rollback cannot overflow the pomodoro timeout", async () => {
  const clock = makeClock();
  const b = await boot({ pomodoroRun: { ...POMO, startedAt: clock.Date.now() + 40 * 24 * 60 * MIN } }, [], clock);
  assert.ok(b.clock.delays()[0] <= 2147483647);
  assert.ok(b.clock.delays()[0] >= 250);
});

// Chromium (MV3): no webRequest; blocking is done by declarativeNetRequest rules, and alarms wake
// the service worker. The fakes keep the rules and alarms the background writes.
function chromium(env, session = new Map()) {
  delete env.browser.webRequest;
  // storage.session outlives a stopped worker (unlike its globals), so it is shared between boots.
  env.session = session;
  env.browser.storage.session = {
    get: async (key) => (session.has(key) ? { [key]: session.get(key) } : {}),
    set: async (patch) => void Object.entries(patch).forEach(([k, v]) => session.set(k, v)),
  };
  env.dnr = { rules: [], writes: 0 };
  env.browser.declarativeNetRequest = {
    getDynamicRules: async () => plain(env.dnr.rules),
    updateDynamicRules: async ({ removeRuleIds, addRules }) => {
      env.dnr.rules = env.dnr.rules.filter((r) => !removeRuleIds.includes(r.id)).concat(plain(addRules));
      env.dnr.writes++;
    },
  };
  env.alarms = new Map();
  const onAlarm = [];
  env.browser.alarms = {
    create: async (name, { when }) => void env.alarms.set(name, when),
    clearAll: async () => (env.alarms.clear(), true),
    onAlarm: { addListener: (fn) => onAlarm.push(fn) },
  };
  env.fireAlarm = (name) => onAlarm.forEach((fn) => fn({ name, scheduledTime: env.alarms.get(name) }));
}

const bootChromium = (initial, tabs, clock, session) => boot(initial, tabs, clock, (env) => chromium(env, session));
const settle = () => new Promise((r) => setTimeout(r, 0));

// The subset of declarativeNetRequest matching these rules use, for a main-frame request.
const domainIn = (host, list) => list.some((d) => host === d || host.endsWith("." + d));
function dnrMatch(rules, url) {
  const host = new URL(url).hostname;
  const rule = rules.find(({ condition: c }) =>
    new RegExp(c.regexFilter, "i").test(url) &&
    c.resourceTypes.includes("main_frame") &&
    (!c.requestDomains || domainIn(host, c.requestDomains)) &&
    (!c.excludedRequestDomains || !domainIn(host, c.excludedRequestDomains)));
  return rule ? rule.action.redirect.regexSubstitution.replace("\\0", url.match(rule.condition.regexFilter)[0]) : null;
}

test("chromium: no webRequest listener; rules follow focus, mode and lists", async () => {
  const b = await bootChromium({ blocklist: ["youtube.com"] });
  assert.equal(b.listeners.request.length, 0);
  assert.deepEqual(b.dnr.rules, [], "focus off blocks nothing");

  await b.send("update", { patch: { enabled: true } });
  await settle();
  const url = "https://m.youtube.com/watch?v=1&t=2";
  assert.equal(dnrMatch(b.dnr.rules, url), BLOCKED + "#" + url, "the full url survives after #");
  assert.equal(dnrMatch(b.dnr.rules, "https://example.com/"), null);
  assert.equal(dnrMatch(b.dnr.rules, "https://notyoutube.com/"), null);

  await b.send("update", { patch: { mode: "allowlist", allowlist: ["example.org"] } });
  await settle();
  assert.equal(dnrMatch(b.dnr.rules, "https://docs.example.org/"), null);
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/"));
  assert.ok(dnrMatch(b.dnr.rules, "http://anything.net/"));

  await b.send("update", { patch: { enabled: false } });
  await settle();
  assert.deepEqual(b.dnr.rules, []);
});

test("chromium: rules block exactly what blockReason blocks", async () => {
  const urls = ["https://youtube.com/", "https://www.youtube.com/a", "https://tiktok.com/", "https://example.org/",
    "https://sub.example.org/", "http://localhost:8080/", "https://news.site.net/"];
  const now = Date.UTC(2026, 0, 1, 9);
  const states = [];
  for (const enabled of [false, true])
    for (const mode of ["blocklist", "allowlist"])
      for (const lists of [[], ["youtube.com", "example.org"]])
        for (const timer of [null, now + 5 * MIN])
          for (const run of [null, { ...POMO, startedAt: now }, { ...POMO, startedAt: now - 26 * MIN },
            { ...POMO, useMainRules: true, blocklist: [], startedAt: now }])
            states.push({ enabled, mode, blocklist: lists, allowlist: lists, timerEnd: timer, pomodoroRun: run });
  for (const s of states) {
    const b = await bootChromium(s, [], makeClock(now));
    await settle();
    for (const url of urls) {
      const { reason } = (await b.send("check", { url })).state;
      assert.equal(Boolean(dnrMatch(b.dnr.rules, url)), Boolean(reason), `${url} in ${JSON.stringify(s)}`);
    }
  }
});

test("chromium: lock timer end removes its rules; an alarm is set for a stopped worker", async () => {
  const b = await bootChromium({ blocklist: ["youtube.com"] });
  await b.send("startTimer", { minutes: 5 });
  await settle();
  const end = (await b.send("getState")).state.timerEnd;
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/"));
  assert.deepEqual([...b.alarms], [["wake:" + end, end + 250]]);

  await b.advance(5 * MIN + 1000);
  await settle();
  assert.deepEqual(b.dnr.rules, []);
  assert.equal(b.alarms.size, 0, "nothing left to wake for");
});

test("chromium: check refreshes rules a stopped worker could not update in time", async () => {
  const b = await bootChromium({ blocklist: ["youtube.com"] });
  await b.send("startTimer", { minutes: 5 });
  await settle();
  b.clock.jump(6 * MIN); // the worker was stopped: its timeout never ran
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/"), "stale rule still there");
  const res = await b.send("check", { url: "https://youtube.com/" });
  assert.equal(res.state.reason, null);
  assert.deepEqual(b.dnr.rules, [], "check rewrote the rules before answering");
});

test("chromium: pomodoro phases switch rules; a fresh worker announces the change once", async () => {
  const clock = makeClock();
  const b = await bootChromium({}, [], clock);
  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await settle();
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/"), "work blocks");
  const breakAt = clock.Date.now() + 25 * MIN;
  assert.ok(b.alarms.has("wake:" + breakAt));

  await b.advance(25 * MIN + 1000);
  await settle();
  assert.deepEqual(b.dnr.rules, [], "break opens sites");
  assert.equal(b.notifications.filter((n) => n.startsWith("Break")).length, 1, "timeout and wake notify once");

  // The worker stops during the break and an alarm restarts it after the next boundary.
  const workAt = breakAt + 5 * MIN;
  clock.jump(workAt + 1000 - clock.Date.now());
  const fresh = await bootChromium({ ...b.store }, [{ id: 4, url: "https://youtube.com/" }], clock);
  await settle();
  assert.equal(fresh.notifications.length, 0, "startup alone does not know a phase just changed");
  fresh.fireAlarm("wake:" + workAt);
  await settle();
  assert.deepEqual(fresh.notifications, ["Work: 25 min. Distracting sites are blocked."]);
  assert.ok(dnrMatch(fresh.dnr.rules, "https://youtube.com/"));
  fresh.fireAlarm("wake:" + workAt);
  await settle();
  assert.equal(fresh.notifications.length, 1, "a repeated alarm does not notify twice");
});

test("chromium: a lock timer alarm does not re-announce the running phase", async () => {
  const clock = makeClock();
  const start = clock.Date.now();
  const b = await bootChromium({ blocklist: ["youtube.com"], timerEnd: start + 10 * MIN,
    pomodoroRun: { ...POMO, startedAt: start } }, [], clock);
  await settle();
  assert.ok(b.alarms.has("wake:" + (start + 10 * MIN)), "the timer ends before the work phase");
  clock.jump(10 * MIN + 1000);
  b.fireAlarm("wake:" + (start + 10 * MIN));
  await settle();
  assert.deepEqual(b.notifications, []);
  assert.ok(b.alarms.has("wake:" + (start + 25 * MIN)), "next wake is the phase end");
});

test("chromium: a failed rule update still schedules the wake for the next change", async () => {
  const b = await bootChromium({ blocklist: ["youtube.com"] });
  const update = b.browser.declarativeNetRequest.updateDynamicRules;
  b.browser.declarativeNetRequest.updateDynamicRules = async () => {
    throw new Error("quota");
  };
  await b.send("startTimer", { minutes: 5 });
  await settle();
  const end = (await b.send("getState")).state.timerEnd;
  assert.deepEqual([...b.alarms], [["wake:" + end, end + 250]], "the alarm is set despite the failure");
  b.browser.declarativeNetRequest.updateDynamicRules = update;
  await b.advance(5 * MIN + 1000);
  await settle();
  assert.deepEqual(b.dnr.rules, [], "the wake retried and wrote the rules");
});

test("chromium: a phase announced before the worker stopped is not announced again by its alarm", async () => {
  const clock = makeClock();
  const session = new Map();
  const b = await bootChromium({}, [], clock, session);
  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await settle();
  const breakAt = clock.Date.now() + 25 * MIN;
  await b.advance(25 * MIN + 1000); // the live worker's timeout announces the break
  await settle();
  assert.equal(b.notifications.filter((n) => n.startsWith("Break")).length, 1);

  // The worker stops; a late alarm for the same boundary starts a fresh one.
  clock.jump(30 * 1000);
  const fresh = await bootChromium({ ...b.store }, [], clock, session);
  fresh.fireAlarm("wake:" + breakAt);
  await settle();
  assert.deepEqual(fresh.notifications, []);
});

// --- v0.5 features ---

test("pause: loosening needs the retyped phrase or the wait; one pass unlocks one change", async () => {
  const b = await boot({ blocklist: ["youtube.com"], enabled: true });
  assert.equal((await b.send("setChallengeLock", { on: true })).ok, true, "turning it on only tightens");
  const off = await b.send("update", { patch: { enabled: false } });
  assert.equal(off.code, "errChallengeRequired");

  const ch = (await b.send("startChallenge")).state;
  assert.equal(ch.phrase.split(" ").length, 10);
  assert.equal((await b.send("startChallenge")).state.id, ch.id, "reopening keeps the same challenge and wait");
  const wrong = await b.send("update", { patch: { enabled: false }, unlock: { id: ch.id, text: "nope" } });
  assert.equal(wrong.code, "errChallengeFailed");
  const right = await b.send("update", { patch: { enabled: false }, unlock: { id: ch.id, text: ch.phrase } });
  assert.equal(right.ok, true);
  assert.equal(b.store.enabled, false);

  await b.send("update", { patch: { blocklist: ["youtube.com", "x.com"] } });
  const reused = await b.send("update", { patch: { blocklist: [] }, unlock: { id: ch.id, text: ch.phrase } });
  assert.equal(reused.ok, false, "a passed challenge is used up");

  const next = (await b.send("startChallenge")).state;
  assert.notEqual(next.id, ch.id);
  await b.advance(2 * MIN);
  assert.equal((await b.send("update", { patch: { blocklist: [] }, unlock: { id: next.id, text: "" } })).ok, true, "after the wait");
});

test("pause and password replace each other", async () => {
  const b = await boot();
  await b.send("setPassword", { newPassword: "secret" });
  assert.equal((await b.send("setChallengeLock", { on: true })).code, "errWrongPassword");
  const on = await b.send("setChallengeLock", { on: true, password: "secret" });
  assert.equal(on.state.challengeLock, true);
  assert.equal(on.state.hasPassword, false);

  assert.equal((await b.send("setPassword", { newPassword: "again" })).code, "errChallengeRequired");
  const ch = (await b.send("startChallenge")).state;
  const set = await b.send("setPassword", { newPassword: "again", unlock: { id: ch.id, text: ch.phrase } });
  assert.equal(set.state.hasPassword, true);
  assert.equal(set.state.challengeLock, false);
  assert.equal((await b.send("startChallenge")).code, "errNoChallenge");
});

test("pause: the lock timer still wins", async () => {
  const b = await boot({ blocklist: ["youtube.com"], challengeLock: true });
  await b.send("startTimer", { minutes: 5 });
  const ch = (await b.send("startChallenge")).state;
  const res = await b.send("update", { patch: { blocklist: [] }, unlock: { id: ch.id, text: ch.phrase } });
  assert.equal(res.code, "errTimerLocked");
});

test("always-blocked list blocks with focus off; removing from it is protected", async () => {
  const b = await boot();
  await b.send("setPassword", { newPassword: "secret" });
  assert.equal((await b.send("update", { patch: { alwaysList: ["reddit.com", "youtube.com/shorts"] } })).ok, true);
  assert.equal(await b.request("https://www.reddit.com/r/x"), "blocked");
  assert.equal(await b.request("https://youtube.com/shorts/abc"), "blocked");
  assert.equal(await b.request("https://youtube.com/watch?v=1"), "allowed");
  assert.equal((await b.send("check", { url: "https://reddit.com/" })).state.reason, "always");
  assert.equal((await b.send("update", { patch: { alwaysList: [] } })).code, "errWrongPassword");
  assert.equal((await b.send("update", { patch: { alwaysList: [] }, password: "secret" })).ok, true);
});

test("block page visits and Pomodoro sessions become statistics", async () => {
  const clock = makeClock();
  const b = await boot({ blocklist: ["youtube.com"], enabled: true }, [], clock);
  await b.send("check", { url: "https://www.youtube.com/watch", hit: true });
  await b.send("check", { url: "https://www.youtube.com/watch" }); // a later re-check is not a visit
  await b.send("check", { url: "https://example.com/", hit: true }); // not blocked: not counted
  let s = (await b.send("getStats")).state;
  assert.equal(s.today.blocked, 1);
  assert.deepEqual(plain(s.topSites), [{ host: "youtube.com", count: 1 }]);

  await b.send("savePomodoro", { config: POMO });
  await b.send("startPomodoro");
  await b.advance(25 * MIN + 1000);
  await b.advance(5 * MIN);
  await b.advance(10 * MIN);
  s = (await b.send("getStats")).state;
  assert.equal(s.today.sessions, 1, "credited at the phase change");
  await b.send("stopPomodoro");
  s = (await b.send("getStats")).state;
  assert.equal(s.today.focusMin, 35, "plus the minutes of the stopped session");

  const reset = (await b.send("resetStats")).state;
  assert.equal(reset.today.focusMin, 0);
  assert.equal(reset.today.blocked, 0);
});

test("export has settings and statistics, never the password", async () => {
  const b = await boot({ blocklist: ["youtube.com"], blockNote: "IELTS" });
  await b.send("setPassword", { newPassword: "secret" });
  const data = (await b.send("exportData")).state;
  assert.equal(data.app, "Heads Down");
  assert.equal(data.version, "9.9.9");
  assert.deepEqual(plain(data.settings.blocklist), ["youtube.com"]);
  assert.equal(data.settings.blockNote, "IELTS");
  assert.equal(data.settings.protection, "password");
  const text = JSON.stringify(data);
  assert.ok(!text.includes(b.store.passwordHash) && !text.includes("passwordHash") && !text.includes(b.store.passwordSalt));
});

test("keyboard shortcuts toggle focus and start a Pomodoro, but never pass a lock", async () => {
  const b = await boot({ blocklist: ["youtube.com"] });
  const command = async (name) => {
    b.listeners.command[0](name);
    await settle();
  };
  await command("toggle-focus");
  assert.equal(b.store.enabled, true);
  assert.match(b.notifications.at(-1), /Focus on/);
  await b.send("setPassword", { newPassword: "secret" });
  await command("toggle-focus");
  assert.equal(b.store.enabled, true, "turning focus off is protected");
  assert.match(b.notifications.at(-1), /protected/);

  await b.send("savePomodoro", { config: POMO });
  await command("start-pomodoro");
  assert.ok(b.store.pomodoroRun);
  await command("start-pomodoro");
  assert.match(b.notifications.at(-1), /already running/);

  const empty = await boot({ mode: "allowlist" });
  empty.listeners.command[0]("toggle-focus");
  await settle();
  assert.equal(empty.store.enabled, false, "would block every website");
  assert.match(empty.notifications.at(-1), /allowlist is empty/);
});

test("a first install opens the welcome page; an update does not", async () => {
  const b = await boot();
  b.listeners.installed[0]({ reason: "update" });
  b.listeners.installed[0]({ reason: "install" });
  await settle();
  assert.deepEqual(b.created, ["moz-extension://test-id/ui/options.html#welcome"]);
});

test("schedule: blocks during its time, sweeps open tabs when a range starts", async () => {
  const start = new Date(2026, 11, 14, 8, 59).getTime(); // a Monday, local time
  const clock = makeClock(start);
  const tabs = [{ id: 3, url: "https://youtube.com/" }];
  const b = await boot({ blocklist: ["youtube.com"] }, tabs, clock);
  const schedule = { enabled: true, windows: [{ days: [1], start: 9 * 60, end: 10 * 60 }] };
  assert.equal((await b.send("update", { patch: { schedule } })).ok, true);
  await settle();
  assert.equal(await b.request("https://youtube.com/"), "allowed");
  assert.equal(b.updates.length, 0);
  await b.advance(MIN + 1000);
  await settle();
  assert.equal(await b.request("https://youtube.com/"), "blocked");
  assert.deepEqual(b.updates.map((u) => u.id), [3], "the open tab is swept when the range starts");
  assert.equal((await b.send("check", { url: "https://youtube.com/" })).state.reason, "schedule");
  await b.advance(60 * MIN);
  assert.equal(await b.request("https://youtube.com/"), "allowed");
});

test("chromium: always list, paths and schedule are rules; a schedule start wakes the worker", async () => {
  const start = new Date(2026, 11, 14, 8, 0).getTime();
  const clock = makeClock(start);
  const b = await bootChromium({ alwaysList: ["reddit.com", "youtube.com/shorts"], blocklist: ["x.com/home"],
    schedule: { enabled: true, windows: [{ days: [1], start: 9 * 60, end: 10 * 60 }] } }, [], clock);
  await settle();
  assert.ok(dnrMatch(b.dnr.rules, "https://old.reddit.com/"));
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/shorts/1?a=b"));
  assert.equal(dnrMatch(b.dnr.rules, "https://youtube.com/shortsx"), null);
  assert.equal(dnrMatch(b.dnr.rules, "https://x.com/home"), null, "the schedule has not started");
  const nine = new Date(2026, 11, 14, 9, 0).getTime();
  assert.ok(b.alarms.has("wake:" + nine));
  clock.jump(nine + 1000 - clock.Date.now());
  b.fireAlarm("wake:" + nine);
  await settle();
  assert.ok(dnrMatch(b.dnr.rules, "https://x.com/home/feed"));
  assert.equal(dnrMatch(b.dnr.rules, "https://x.com/messages"), null);
});

test("chromium: rules match blockReason with always lists, paths and schedules", async () => {
  const urls = ["https://youtube.com/", "https://youtube.com/shorts", "https://m.youtube.com/shorts/a?b=1",
    "https://youtube.com/shortsx", "https://reddit.com/r/a", "https://example.org/", "https://x.com/a.b/c"];
  const now = new Date(2026, 11, 14, 9, 30).getTime();
  const windows = [{ days: [1], start: 9 * 60, end: 10 * 60 }];
  for (const enabled of [false, true])
    for (const mode of ["blocklist", "allowlist"])
      for (const always of [[], ["reddit.com", "youtube.com/shorts"]])
        for (const sched of [null, { enabled: true, windows }])
          for (const lists of [["youtube.com/shorts", "x.com/a.b"], ["example.org"]]) {
            const s = { enabled, mode, blocklist: lists, allowlist: lists, alwaysList: always, schedule: sched };
            const b = await bootChromium(s, [], makeClock(now));
            await settle();
            for (const url of urls) {
              const { reason } = (await b.send("check", { url })).state;
              assert.equal(Boolean(dnrMatch(b.dnr.rules, url)), Boolean(reason), `${url} in ${JSON.stringify(s)}`);
            }
          }
});

test("chromium: a pause challenge survives a stopped worker", async () => {
  const clock = makeClock();
  const session = new Map();
  const b = await bootChromium({ blocklist: ["youtube.com"], enabled: true, challengeLock: true }, [], clock, session);
  const ch = (await b.send("startChallenge")).state;
  const fresh = await bootChromium({ ...b.store }, [], clock, session);
  assert.equal((await fresh.send("startChallenge")).state.id, ch.id);
  const res = await fresh.send("update", { patch: { enabled: false }, unlock: { id: ch.id, text: ch.phrase } });
  assert.equal(res.ok, true);
});

test("chromium: if the browser rejects the path rules, the domain rules still apply", async () => {
  const b = await bootChromium({ blocklist: ["youtube.com", "x.com/home"] });
  const update = b.browser.declarativeNetRequest.updateDynamicRules;
  b.browser.declarativeNetRequest.updateDynamicRules = async (change) => {
    if (change.addRules.some((r) => r.condition.regexFilter !== "^https?://.*")) throw new Error("regex too big");
    return update(change);
  };
  await b.send("update", { patch: { enabled: true } });
  await settle();
  assert.ok(dnrMatch(b.dnr.rules, "https://youtube.com/"), "focus applied despite the rejected path rule");
  assert.equal(b.errors.length, 1);
});

test("language setting switches background locale and works during locks", async () => {
  const b = await boot({ schemaVersion: 2, enabled: true, blocklist: ["youtube.com"], timerEnd: Date.now() + 60_000 });
  const setPass = await b.send("update", { patch: { language: "az" } });
  assert.equal(setPass.ok, true);
  assert.equal(setPass.state.language, "az");
  const blocked = await b.send("update", { patch: { enabled: false } });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "Taymer işləyir. Bitənə qədər ayarlar kilidlidir.");
});
