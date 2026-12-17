const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ui = (file) => fs.readFileSync(path.join(__dirname, "..", "ui", file), "utf8");
const flush = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

class Element {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.dataset = {};
    this.style = { setProperty() {} };
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
    };
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  async fire(type) {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this.listeners[type] || []) await fn(event);
    return event;
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { (this.attributes ||= {})[name] = value; }
  getAttribute(name) { return this.attributes?.[name]; }
  focus() {}
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.fire("close"); }
  remove() { this.removed = true; }
}

function load(page, onMessage, tabUrl = "https://example.com", configure = () => {}) {
  const elements = Object.fromEntries([...ui(page + ".html").matchAll(/id="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  const radios = { mode: ["blocklist", "allowlist"], "pomo-rules": ["custom", "main"] };
  const radioEls = Object.fromEntries(Object.entries(radios).map(([name, values]) => [name, Object.fromEntries(values.map((v) => [v, new Element("input")]))]));
  const document = new Element("document");
  document.body = new Element("body");
  document.documentElement = new Element("html");
  document.createElement = (tag) => new Element(tag);
  document.getElementById = (id) => elements[id];
  document.querySelectorAll = () => [];
  document.querySelector = (selector) => {
    const m = selector.match(/name="([^"]+)"/);
    if (!m) return null;
    const value = selector.match(/value="([^"]+)"/);
    return value ? radioEls[m[1]][value[1]] : Object.values(radioEls[m[1]]).find((el) => el.checked);
  };
  // Native radios uncheck their siblings when selected.
  for (const group of Object.values(radioEls)) for (const el of Object.values(group)) {
    let selected = false;
    Object.defineProperty(el, "checked", { get: () => selected, set: (v) => {
      if (v) for (const sibling of Object.values(group)) if (sibling !== el) sibling.checked = false;
      selected = v;
    } });
  }
  const window = new Element("window");
  const ctx = vm.createContext({ document, window, URL, URLSearchParams, Date, console,
    FG: { i18n: { t: (key) => key, applyI18n() {} } },
    browser: { runtime: { sendMessage: onMessage, getURL: (p) => "moz-extension://ours/" + p },
      storage: { onChanged: { addListener() {} } }, tabs: { query: async () => [{ url: tabUrl }] } },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, confirm: () => true,
    location: { hash: "", pathname: "/ui/" + page + ".html" }, history: { replaceState() {} }, Intl, crypto,
  });
  configure(ctx);
  for (const file of ["schedule.js", "challenge.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8"), ctx);
  }
  vm.runInContext(ui("common.js"), ctx);
  vm.runInContext(ui(page + ".js"), ctx);
  return { ctx, elements, document };
}

const state = () => ({ enabled: false, mode: "blocklist", blocklist: [], allowlist: [], timerEnd: null,
  alwaysList: [], schedule: { enabled: false, windows: [] }, scheduleEnd: null, blockNote: "", challengeLock: false,
  timerMinutes: 50, now: Date.now(), hasPassword: false, pomodoroStatus: null,
  pomodoro: { workMin: 25, shortMin: 5, longMin: 20, cycles: 4, useMainRules: false, blocklist: [] } });

test("changing language translates existing schedule rows and preserves unsaved edits", async () => {
  const saved = state();
  saved.language = "auto";
  saved.schedule.windows = [{ days: [1], start: 600, end: 660 }];
  const readLocale = (lang) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "_locales", lang, "messages.json"), "utf8"));
  const en = readLocale("en");
  const de = readLocale("de");
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "update") Object.assign(saved, msg.patch);
    return { ok: true, state: saved };
  }, undefined, (ctx) => {
    ctx.browser.i18n = { getMessage: (key) => key === "@@ui_locale" ? "en" : en[key]?.message || "", getUILanguage: () => "en" };
    ctx.fetch = async (url) => ({ ok: true, json: async () => readLocale(url.match(/_locales\/([^/]+)\//)[1]) });
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src/i18n.js"), "utf8"), ctx);
  });
  await flush();
  const row = el["schedule-rows"].children[0];
  const monday = row.children[0].children[0];
  monday.children[0].checked = false;
  row.children[1].value = "09:15";
  el.blocklist.value = "unsaved.test";
  el.language.value = "de";
  await el.language.fire("change");
  assert.equal(el["schedule-rows"].children[0], row);
  assert.equal(monday.children[1].textContent, new Intl.DateTimeFormat("de", { weekday: "short" }).format(new Date(2024, 0, 8)));
  assert.equal(row.children[4].textContent, de.btnRemove.message);
  assert.equal(row.children[1].getAttribute("aria-label"), de.lblFrom.message);
  assert.equal(row.children[3].getAttribute("aria-label"), de.lblTo.message);
  assert.equal(monday.children[0].checked, false);
  assert.equal(row.children[1].value, "09:15");
  assert.equal(el.blocklist.value, "unsaved.test");
});

for (const [id, value, next] of [["blocklist", "first.com", "later.com"], ["pomo-work", "30", "40"]]) {
  test(`save preserves ${id} edits made while its request is pending`, async () => {
    const saved = state();
    const pending = deferred();
    const { elements: el } = load("options", async (msg) => {
      if (msg.type === "getState") return { ok: true, state: saved };
      await pending.promise;
      if (msg.type === "update") saved.blocklist = ["first.com"];
      else saved.pomodoro.workMin = 30;
      return { ok: true, state: saved };
    });
    await flush();
    el[id].value = value;
    const saving = el.save.fire("click");
    await flush();
    el[id].value = next;
    pending.resolve();
    await saving;
    assert.equal(el[id].value, next);
    assert.equal(el.savebar.classList.contains("hidden"), false);
  });
}

test("popup adds the original site from its own blocked page", async () => {
  let added;
  const { elements } = load("popup", async (msg) => {
    if (msg.type === "addSite") added = msg.url;
    return { ok: true, state: state() };
  }, "moz-extension://ours/ui/blocked.html?url=https%3A%2F%2Fexample.com%2Fwatch");
  await flush();
  await elements["add-site"].fire("click");
  await flush();
  assert.equal(added, "https://example.com/watch");
});

test("password dialog cannot be dismissed while its action is pending", async () => {
  const { ctx, document } = load("popup", async () => ({ ok: true, state: state() }));
  await flush();
  const pending = deferred();
  let settled = false;
  const result = ctx.formDialog({ title: "Unlock", submitLabel: "Unlock", action: () => pending.promise });
  result.then(() => { settled = true; });
  const dlg = document.body.children.at(-1);
  const form = dlg.children[0];
  const buttons = form.children.at(-1);
  const submitting = form.fire("submit");
  await flush();
  assert.equal(buttons.children[0].disabled, true);
  assert.equal((await dlg.fire("cancel")).defaultPrevented, true);
  assert.equal(settled, false);
  pending.resolve({ saved: true });
  await submitting;
  assert.equal((await result).saved, true);
});

test("a double click on Save sends one update", async () => {
  const saved = state();
  const pending = deferred();
  let updates = 0;
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "update") {
      updates++;
      await pending.promise;
      saved.blocklist = ["first.com"];
    }
    return { ok: true, state: saved };
  });
  await flush();
  el.blocklist.value = "first.com";
  const first = el.save.fire("click");
  await flush();
  const second = el.save.fire("click");
  await flush();
  pending.resolve();
  await Promise.all([first, second]);
  assert.equal(updates, 1);
});

test("Pomodoro does not start with stale settings when edited during its pre-start save", async () => {
  const saved = state();
  const pending = deferred();
  let started = false;
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "savePomodoro") {
      await pending.promise;
      saved.pomodoro.workMin = 30;
    }
    if (msg.type === "startPomodoro") started = true;
    return { ok: true, state: saved };
  });
  await flush();
  el["pomo-work"].value = "30";
  const starting = el["pomo-start"].fire("click");
  await flush();
  el["pomo-work"].value = "40";
  pending.resolve();
  await starting;
  await flush();
  assert.equal(started, false);
  assert.equal(el["pomo-work"].value, "40");
});

for (const page of ["options", "popup"]) {
  test(`${page} confirms enabling focus with an empty allowlist`, async () => {
    const saved = { ...state(), mode: "allowlist" };
    let changed = false;
    const { ctx, elements: el, document } = load(page, async (msg) => {
      if (msg.type === "update") changed = true;
      return { ok: true, state: saved };
    });
    await flush();
    ctx.confirm = () => false;
    if (page === "options") {
      el.enabled.checked = true;
      await el.enabled.fire("change");
    } else {
      await el.toggle.fire("click");
    }
    await flush();
    assert.equal(changed, false);
    if (page === "popup") assert.equal(document.body.children.at(-1)?.tag, "dialog");
    else assert.equal(el.enabled.checked, false);
  });
}

test("options refreshes an untouched timer duration and preserves pending input", async () => {
  let saved = state();
  const { ctx, elements: el } = load("options", async () => ({ ok: true, state: saved }));
  await flush();
  assert.equal(String(el.minutes.value), "50");
  saved = { ...saved, timerMinutes: 20 };
  await ctx.refresh();
  assert.equal(String(el.minutes.value), "20");
  el.minutes.value = "35";
  saved = { ...saved, timerMinutes: 10 };
  await ctx.refresh();
  assert.equal(el.minutes.value, "35");
});

test("pause dialog: Continue waits for the retyped phrase, pasting is blocked", async () => {
  const sent = [];
  const { ctx, document } = load("popup", async (msg) => {
    sent.push(msg);
    if (msg.type === "startChallenge") {
      return { ok: true, state: { id: "c1", phrase: "apple river", readyAt: Date.now() + 120000, now: Date.now() } };
    }
    if (msg.type === "stopPomodoro" && !msg.unlock) return { ok: false, error: "Pause first", code: "errChallengeRequired" };
    return { ok: true, state: state() };
  });
  await flush();
  const result = ctx.withUnlock((auth) => ctx.send("stopPomodoro", auth));
  await flush();
  const form = document.body.children.at(-1).children[0];
  const phrase = form.children.find((c) => c.className === "pause").children[0];
  assert.equal(phrase.textContent, "apple river");
  const input = form.children.find((c) => c.className === "field").children[1];
  const submit = form.children.at(-1).children[1];
  assert.equal(submit.disabled, true);
  assert.equal((await input.fire("paste")).defaultPrevented, true);
  input.value = "Apple  RIVER ";
  await input.fire("input");
  assert.equal(submit.disabled, false);
  await form.fire("submit");
  assert.ok(await result);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1).unlock)), { id: "c1", text: "Apple  RIVER " });
});

test("options saves a new schedule range with the main settings", async () => {
  const saved = state();
  let patch = null;
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "update") patch = msg.patch;
    return { ok: true, state: saved };
  });
  await flush();
  await el["schedule-add"].fire("click");
  assert.equal(el.savebar.classList.contains("hidden"), false);
  await el.save.fire("click");
  assert.deepEqual(JSON.parse(JSON.stringify(patch)), {
    schedule: { enabled: true, windows: [{ days: [1, 2, 3, 4, 5], start: 540, end: 1020 }] },
  });
});

test("welcome adds the picked groups to the blocklist without a password", async () => {
  const saved = state();
  let patch = null;
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "update") {
      patch = msg.patch;
      saved.blocklist = msg.patch.blocklist;
    }
    return { ok: true, state: saved };
  });
  await flush();
  const shorts = el.presets.children[2]; // "Shorts and Reels only"
  shorts.children[0].children[0].checked = true;
  const listed = shorts.children[1].children[1].children.map((li) => li.textContent);
  assert.ok(listed.includes("youtube.com/shorts"), "every site of the group is listed");
  await el["welcome-add"].fire("click");
  assert.ok(patch.blocklist.includes("youtube.com/shorts"));
  assert.equal(patch.password, undefined);
  assert.equal(el.welcome.classList.contains("hidden"), true);
});

test("a saved schedule with Sunday leaves nothing unsaved", async () => {
  const saved = state();
  const { elements: el } = load("options", async (msg) => {
    if (msg.type === "update") saved.schedule = { enabled: true, windows: [{ days: [0, 1], start: 540, end: 1020 }] };
    return { ok: true, state: saved };
  });
  await flush();
  await el["schedule-add"].fire("click");
  const row = el["schedule-rows"].children[0];
  const days = row.children[0].children.map((label) => label.children[0]);
  days.forEach((d) => (d.checked = false));
  days[0].checked = true; // Monday
  days[6].checked = true; // Sunday
  await el.save.fire("click");
  assert.equal(el.savebar.classList.contains("hidden"), true);
});

test("schedule rows, Remove included, are disabled during a lock timer", async () => {
  const saved = { ...state(), timerEnd: Date.now() + 60000,
    schedule: { enabled: true, windows: [{ days: [1], start: 540, end: 1020 }] } };
  const { elements: el } = load("options", async () => ({ ok: true, state: saved }));
  await flush();
  const row = el["schedule-rows"].children[0];
  const remove = row.children.at(-1);
  assert.equal(remove.disabled, true);
  assert.equal(row.children[1].disabled, true);
});

test("pause dialog: after the wait, Continue submits an empty field", async () => {
  const { ctx, document } = load("popup", async (msg) => {
    if (msg.type === "startChallenge") return { ok: true, state: { id: "c1", phrase: "a b", readyAt: Date.now() - 1, now: Date.now() } };
    if (msg.type === "update" && !msg.unlock) return { ok: false, error: "Pause first", code: "errChallengeRequired" };
    return { ok: true, state: state() };
  });
  await flush();
  ctx.withUnlock((auth) => ctx.send("update", auth));
  await flush();
  const form = document.body.children.at(-1).children[0];
  const input = form.children.find((c) => c.className === "field").children[1];
  assert.equal(input.required, false, "native validation would block the empty field");
  assert.equal(form.children.at(-1).children[1].disabled, false);
});
