// Single gatekeeper: blocks navigation and is the only place that changes settings.
// Rules live in policy.js (pure); this file holds the effects: listeners, tabs, timers, storage.
// Firefox (MV2) runs it as a persistent background page and blocks with webRequest. Chrome and
// Edge (MV3) run it as a service worker that can stop at any time and block with declarativeNetRequest.
const { lock, storage, policy, i18n, challenge, stats } = FG;
const { t } = i18n;
const { fail } = policy;

// Present only in the Chromium build, which requests the declarativeNetRequest permission.
const dnr = browser.declarativeNetRequest;

let state = null;
const ready = storage.load().then(async (s) => {
  state = s;
  await i18n.loadLocale(s.language);
  return s;
});

// Changes written elsewhere (or by an older copy of this page) are re-validated on the way in.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !state) return;
  const merged = { ...state };
  for (const [key, { newValue }] of Object.entries(changes)) merged[key] = newValue;
  replaceState(storage.sanitize(merged, Date.now()).state);
});

// A storage event can arrive before or after save() resolves. Apply effects once in either order,
// including when settings were written by another extension page or an older background copy.
function replaceState(next) {
  const changed = (key) => JSON.stringify(state[key]) !== JSON.stringify(next[key]);
  const runChanged = changed("pomodoroRun");
  const rulesChanged = ["enabled", "mode", "blocklist", "allowlist", "alwaysList", "schedule", "timerEnd"].some(changed);
  if (changed("language")) i18n.loadLocale(next.language).catch(() => {});
  state = next;
  if (runChanged) onPomodoroTick();
  if (runChanged || rulesChanged) {
    syncRules();
    sweepTabs();
  }
}

const blockReason = (url) => policy.blockReason(state, url, Date.now());
const publicState = () => policy.publicState(state, Date.now());
const timerOn = () => policy.timerOn(state, Date.now());

const blockedPage = (url) => browser.runtime.getURL("ui/blocked.html") + "?url=" + encodeURIComponent(url);

function decide(details) {
  return blockReason(details.url) ? { redirectUrl: blockedPage(details.url) } : {};
}

if (!dnr) {
  browser.webRequest.onBeforeRequest.addListener(
    (details) => (state ? decide(details) : ready.then(() => decide(details), () => ({}))),
    { urls: ["<all_urls>"], types: ["main_frame"] },
    ["blocking"]
  );
}

// Chromium: redirect rules are precomputed (src/dnr.js), so they are rebuilt after every change
// and at every timer or phase end. Dynamic rules persist, so blocking also works before the
// service worker starts. Updates run one at a time, each with the latest state.
let rulesSync = Promise.resolve();
let appliedRules = null; // JSON of the rules this worker last wrote; null after a restart

// Firefox needs no rules (webRequest asks blockReason per request), but still wakes at each
// boundary: open tabs must be swept when a scheduled time range starts.
function syncRules() {
  rulesSync = rulesSync.then(async () => {
    const now = Date.now();
    if (dnr) try {
      const rules = FG.dnr.redirectRules(state, now, browser.runtime.getURL("ui/blocked.html"));
      const json = JSON.stringify(rules);
      if (json !== appliedRules) {
        const old = await dnr.getDynamicRules();
        const removeRuleIds = old.map((r) => r.id);
        try {
          await dnr.updateDynamicRules({ removeRuleIds, addRules: rules });
        } catch (error) {
          console.error("Path rules were rejected; blocking by domain only:", error);
          await dnr.updateDynamicRules({ removeRuleIds, addRules: FG.dnr.withoutPaths(rules) });
        }
        appliedRules = json;
      }
    } catch (error) {
      console.error("Could not update blocking rules:", error);
    }
    // Scheduled even after a failed update: the wake is also the next retry.
    try {
      await scheduleWake(now);
    } catch (error) {
      console.error("Could not schedule the next rules update:", error);
    }
  });
  return rulesSync;
}

// A setTimeout works while the worker runs; the alarm wakes a stopped worker. Its name carries
// the boundary, so a fresh worker knows which phase change it still has to announce.
const WAKE = "wake:";
let wakeTimer = null;

async function scheduleWake(now) {
  clearTimeout(wakeTimer);
  wakeTimer = null;
  const at = FG.dnr.nextChange(state, now);
  if (at) wakeTimer = setTimeout(() => onWake(at), Math.min(2147483647, Math.max(250, at - Date.now() + 250)));
  if (!dnr) return;
  await browser.alarms.clearAll();
  if (at) await browser.alarms.create(WAKE + at, { when: at + 250 });
}

// The end of the scheduled block last seen by onWake: a new value means a time range just began,
// and tabs opened before it must be swept (Pomodoro phase changes sweep in phaseChanged).
let lastScheduleEnd = null;

async function onWake(boundary) {
  syncRules();
  const scheduleEnd = policy.scheduleEnd(state, Date.now());
  if (scheduleEnd !== null && scheduleEnd !== lastScheduleEnd) sweepTabs();
  lastScheduleEnd = scheduleEnd;
  creditStats();
  await announcedLoaded;
  const status = publicState().pomodoroStatus;
  if (status && status.phaseStart >= boundary) phaseChanged(status);
}

if (dnr) {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (!alarm.name.startsWith(WAKE)) return;
    ready.then(() => onWake(Number(alarm.name.slice(WAKE.length))), () => {});
  });
}

// webRequest misses pages restored from the back/forward cache, so check every committed URL too.
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!state || !changeInfo.url) return;
  if (blockReason(changeInfo.url)) {
    browser.tabs.update(tabId, { url: blockedPage(changeInfo.url) }).catch(() => {});
  }
});

// Tabs opened before blocking started are not caught by webRequest, so sweep them.
async function sweepTabs() {
  let tabs;
  try {
    tabs = await browser.tabs.query({});
  } catch (error) {
    console.warn("Could not check open tabs:", error);
    return;
  }
  for (const tab of tabs) {
    if (tab.url && blockReason(tab.url)) {
      browser.tabs.update(tab.id, { url: blockedPage(tab.url) }).catch(() => {});
    }
  }
}

// Pomodoro phase changes: notify and sweep tabs. In Firefox the background page is persistent,
// so a plain setTimeout is enough; blocking itself never depends on it firing on time.
// In Chromium a stopped worker loses these, and onWake announces the change instead.
let phaseTimer = null;
let lastPhaseKey = null;
let announcedKey = null; // the phase change last notified, so the timeout and the alarm notify once
// In Chromium it is also kept in storage.session: a worker that announced a phase by timeout can
// stop before the alarm for the same boundary fires (alarms may run late), and the fresh worker
// must not announce it again.
const session = dnr && browser.storage.session;
const announcedLoaded = session
  ? session.get("announcedKey").then((r) => (announcedKey ??= r.announcedKey ?? null), () => {})
  : Promise.resolve();

const phaseKey = (phase) => `${phase.phase}:${phase.phaseEnd}`;

function phaseChanged(phase) {
  const key = phaseKey(phase);
  if (key === announcedKey) return;
  announcedKey = key;
  if (session) session.set({ announcedKey: key }).catch(() => {});
  notify(phaseText(phase.phase, state.pomodoroRun));
  sweepTabs();
}

function phaseText(phase, run) {
  if (phase === "work") return t("notifyWork", run.workMin);
  if (phase === "break") return t("notifyBreak", run.shortMin);
  return t("notifyLongBreak", run.longMin);
}

function notify(message) {
  // Chromium requires iconUrl and does not accept SVG for it.
  const iconUrl = browser.runtime.getURL("icons/icon-128.png");
  browser.notifications
    .create({ type: "basic", iconUrl, title: t("extName"), message })
    .catch(() => {});
}

function onPomodoroTick() {
  clearTimeout(phaseTimer);
  phaseTimer = null;
  creditStats();
  const phase = policy.pomodoroStatus(state, Date.now());
  if (!phase) {
    lastPhaseKey = null;
    return;
  }
  const key = phaseKey(phase);
  if (lastPhaseKey !== null && key !== lastPhaseKey) phaseChanged(phase);
  lastPhaseKey = key;
  // A clock rollback can put the end beyond setTimeout's signed 32-bit delay limit.
  phaseTimer = setTimeout(onPomodoroTick, Math.min(2147483647, Math.max(250, phase.phaseEnd - Date.now() + 250)));
}

// Loosening needs the password if one is set, or a passed pause challenge if that lock is on.
async function assertUnlocked(password, unlock) {
  for (;;) {
    if (timerOn()) fail("errTimerLocked");
    const { passwordHash, passwordSalt, passwordIterations } = state;
    if (!passwordHash) {
      if (!state.challengeLock) return;
      const pending = await loadChallenge();
      if (timerOn()) fail("errTimerLocked");
      if (!challenge.passes(pending, unlock, Date.now())) fail(unlock ? "errChallengeFailed" : "errChallengeRequired");
      await saveChallenge(null); // one passed challenge unlocks one change
      return;
    }
    const valid = await lock.verifyPassword(password, passwordHash, passwordSalt, passwordIterations);
    // storage.onChanged is outside the message queue and can change the lock during PBKDF2.
    if (timerOn()) fail("errTimerLocked");
    if (passwordHash !== state.passwordHash || passwordSalt !== state.passwordSalt || passwordIterations !== state.passwordIterations) continue;
    if (!valid) fail("errWrongPassword");
    return;
  }
}

async function commit(patch) {
  await storage.save(patch);
  replaceState({ ...state, ...patch });
}

async function applyUpdate(patch, password, unlock) {
  const clean = policy.changedOnly(policy.validatePatch(patch), state);
  if (!Object.keys(clean).length) return publicState();
  if (!policy.isTightening(clean, state)) await assertUnlocked(password, unlock);
  await commit(clean);
  if ("language" in clean) await i18n.loadLocale(clean.language);
  return publicState();
}

// Handlers that change state run one at a time. Without this, two requests could both pass
// their checks against the old state (e.g. two timers, the shorter one committing last).
let queue = Promise.resolve();
function serial(fn) {
  return (msg) => {
    const result = queue.then(() => fn(msg));
    queue = result.catch(() => {});
    return result;
  };
}

const handlers = {
  getState: async () => publicState(),

  // Used by the blocked page to show why it is blocked and when the site is open again.
  // In Chromium a just-woken worker may still have rules from before a timer or phase ended;
  // refreshing them here makes "Open site" work as soon as the page offers it.
  // `hit` marks the first check of a freshly opened block page: it counts as a blocked visit.
  check: async ({ url, hit }) => {
    await syncRules();
    const target = String(url || "");
    const reason = blockReason(target);
    if (hit && reason) await recordHit(target);
    return { ...publicState(), reason };
  },

  getStats: async () => {
    await creditStats();
    return stats.summary(state.stats, Date.now());
  },

  // Keeps `credited`, so sessions of a running Pomodoro are not counted again.
  resetStats: serial(async () => {
    await commit({ stats: { ...stats.EMPTY, credited: state.stats.credited } });
    return stats.summary(state.stats, Date.now());
  }),

  // Settings and statistics as a file; never the password hash.
  exportData: async () => {
    const s = state;
    return {
      app: "Heads Down",
      version: browser.runtime.getManifest ? browser.runtime.getManifest().version : "",
      exportedAt: new Date().toISOString(),
      settings: {
        enabled: s.enabled,
        mode: s.mode,
        blocklist: s.blocklist,
        allowlist: s.allowlist,
        alwaysList: s.alwaysList,
        schedule: s.schedule,
        blockNote: s.blockNote,
        timerMinutes: s.timerMinutes,
        pomodoro: s.pomodoro,
        protection: s.passwordHash ? "password" : s.challengeLock ? "pause" : "none",
      },
      statistics: s.stats.days,
    };
  },

  update: serial(({ patch, password, unlock }) => applyUpdate(patch, password, unlock)),

  // Reads the current list inside the queue, so it never extends a stale copy.
  addSite: serial(({ url, password, unlock }) => {
    const domain = /^https?:/i.test(url || "") && FG.matcher.normalizeDomain(url);
    if (!domain) fail("errNoDomain");
    const key = state.mode === "allowlist" ? "allowlist" : "blocklist";
    return applyUpdate({ [key]: [...state[key], domain] }, password, unlock);
  }),

  // A password replaces the pause lock: there is one kind of protection at a time.
  setPassword: serial(async ({ newPassword, password, unlock }) => {
    if (typeof newPassword !== "string" || newPassword.length < 4) fail("errPasswordShort");
    await assertUnlocked(password, unlock);
    const { hash, salt, iterations } = await lock.hashPassword(newPassword);
    if (timerOn()) fail("errTimerLocked");
    if (state.passwordHash) await assertUnlocked(password);
    await commit({ passwordHash: hash, passwordSalt: salt, passwordIterations: iterations, challengeLock: false });
    return publicState();
  }),

  removePassword: serial(async ({ password }) => {
    await assertUnlocked(password);
    await commit({ passwordHash: null, passwordSalt: null });
    return publicState();
  }),

  // Turns the pause lock on (replacing a password, which is needed for that) or off (which needs
  // the pause itself).
  setChallengeLock: serial(async ({ on, password, unlock }) => {
    const enable = on === true;
    if (enable === publicState().challengeLock) return publicState();
    await assertUnlocked(password, unlock);
    await commit(enable ? { challengeLock: true, passwordHash: null, passwordSalt: null } : { challengeLock: false });
    return publicState();
  }),

  // The pending pause challenge, or a new one. Reopening the dialog does not restart the wait.
  startChallenge: serial(async () => {
    if (!publicState().challengeLock) fail("errNoChallenge");
    const now = Date.now();
    let pending = await loadChallenge();
    if (!challenge.isValidPending(pending, now)) {
      pending = challenge.create(t("@@ui_locale"), now);
      await saveChallenge(pending);
    }
    return { id: pending.id, phrase: pending.phrase, readyAt: pending.readyAt, now };
  }),

  // Starting or extending a timer only adds restrictions, so no password is needed.
  // It can never be shortened: the new end must be later than the current one.
  startTimer: serial(async ({ minutes }) => {
    const m = policy.parseTimerMinutes(minutes);
    // An empty allowlist would block the whole web; an empty blocklist would lock settings while
    // blocking nothing. The latter is fine only to lock a running Pomodoro so it cannot be stopped.
    if (state.mode === "allowlist" && !state.allowlist.length) fail("errTimerAllowlistEmpty");
    if (state.mode === "blocklist" && !state.blocklist.length && !state.pomodoroRun) fail("errTimerBlocklistEmpty");
    const end = Date.now() + m * 60 * 1000;
    if (timerOn() && end <= state.timerEnd) fail("errTimerExtendOnly");
    await commit({ timerEnd: end, timerMinutes: m });
    return publicState();
  }),

  // Remembers the timer length as soon as it is typed, not only when a timer starts.
  saveTimerMinutes: serial(async ({ minutes }) => {
    await commit({ timerMinutes: policy.parseTimerMinutes(minutes) });
    return publicState();
  }),

  // Saving pomodoro settings never loosens a running pomodoro (it uses its own snapshot),
  // so it needs no password.
  savePomodoro: serial(async ({ config }) => {
    let clean;
    try {
      clean = FG.pomodoro.validateConfig(config);
    } catch (e) {
      fail("errPomodoroField", t("pomo_" + e.field), e.min, e.max);
    }
    clean.blocklist = policy.cleanList(clean.blocklist || []);
    await commit({ pomodoro: clean });
    return publicState();
  }),

  startPomodoro: serial(async () => {
    if (state.pomodoroRun) fail("errPomodoroRunning");
    const cfg = state.pomodoro;
    policy.assertPomodoroBlocksSomething(cfg, state);
    await commit({ pomodoroRun: { ...cfg, startedAt: Date.now() } });
    notify(phaseText("work", cfg));
    return publicState();
  }),

  // Stopping removes blocking, so it follows the same rules as any loosening change.
  stopPomodoro: serial(async ({ password, unlock }) => {
    if (!state.pomodoroRun) return publicState();
    await assertUnlocked(password, unlock);
    await commit({ pomodoroRun: null, stats: stats.creditStop(state.stats, state.pomodoroRun, Date.now()) });
    return publicState();
  }),
};

// --- Statistics ---
// Finished work sessions are credited whenever a phase may have changed; creditRun is idempotent.
const creditStats = serial(async () => {
  const next = stats.creditRun(state.stats, state.pomodoroRun, Date.now());
  if (next !== state.stats) await commit({ stats: next });
});

const recordHit = serial(async (url) => {
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {}
  await commit({ stats: stats.recordBlock(state.stats, host, Date.now()) });
});

// --- Pause challenge ---
// Chromium may stop the worker during the two-minute wait, so the challenge lives in
// storage.session there; Firefox keeps it in memory (its background page is persistent).
let memoryChallenge = null;
const challengeStore = dnr && browser.storage.session;
async function loadChallenge() {
  if (!challengeStore) return memoryChallenge;
  const { pauseChallenge } = await challengeStore.get("pauseChallenge");
  return pauseChallenge || null;
}
async function saveChallenge(value) {
  memoryChallenge = value;
  if (challengeStore) await challengeStore.set({ pauseChallenge: value });
}

// --- Keyboard shortcuts ---
// They do what the popup buttons do; a protected change cannot ask for anything here, so the
// notification says where to do it instead.
async function onCommand(name) {
  try {
    await ready;
    if (name === "toggle-focus") {
      const enabled = !state.enabled;
      if (enabled && state.mode === "allowlist" && !state.allowlist.length) fail("errShortcutAllowlistEmpty");
      await handlers.update({ patch: { enabled } });
      notify(t(enabled ? "notifyFocusOn" : "notifyFocusOff"));
    } else if (name === "start-pomodoro") {
      const status = publicState().pomodoroStatus;
      if (status) notify(t("notifyPomodoroRunning"));
      else await handlers.startPomodoro();
    }
  } catch (e) {
    const locked = e.code === "errWrongPassword" || e.code === "errChallengeRequired";
    notify(locked ? t("notifyProtected") : e.message);
  }
}
if (browser.commands) browser.commands.onCommand.addListener((name) => void onCommand(name));

// A first install opens the settings with the welcome card.
if (browser.runtime.onInstalled) {
  browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "install") browser.tabs.create({ url: browser.runtime.getURL("ui/options.html#welcome") }).catch(() => {});
  });
}

async function respond(msg) {
  try {
    await ready;
    const handler = msg && typeof msg.type === "string" && Object.hasOwn(handlers, msg.type) && handlers[msg.type];
    if (!handler) return { ok: false, error: t("errUnknownRequest") };
    return { ok: true, state: await handler(msg) };
  } catch (e) {
    return { ok: false, error: e.message, code: e.code };
  }
}

// sendResponse + `return true` works in Firefox and every Chromium version; returning a promise
// from the listener only works in Chrome 148+.
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  respond(msg).then(sendResponse);
  return true;
});

ready.then(() => {
  onPomodoroTick();
  sweepTabs();
  syncRules();
}).catch((error) => {
  console.error("Could not load settings:", error);
});
