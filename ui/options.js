let state = null;
let countdowns = [];

const toLines = (list) => list.join("\n");
const fromLines = (text) => text.split(/[\s,]+/).filter(Boolean);
const radio = (name) => {
  const checked = document.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : null; // null before the form is first filled
};
const setRadio = (name, value) => (document.querySelector(`input[name="${name}"][value="${value}"]`).checked = true);

// Each form field knows how to read itself, write a state value, and which state value it shows.
// `base` remembers what was last written, so we can tell user edits from stale values:
// - Save sends only fields the user changed (a stale field never undoes a change made elsewhere).
// - When settings change elsewhere, untouched fields are refilled; edited ones are left alone.
function formSection(fields) {
  const base = {};
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    fill(source, { force = false } = {}) {
      for (const [key, f] of Object.entries(fields)) {
        if (force || same(f.read(), base[key])) {
          f.write(f.from(source));
          base[key] = f.read();
        }
      }
    },
    edited() {
      const out = {};
      for (const [key, f] of Object.entries(fields)) if (!same(f.read(), base[key])) out[key] = f.read();
      return out;
    },
    accept(source, submitted) {
      for (const [key, value] of Object.entries(submitted)) {
        const f = fields[key];
        if (same(f.read(), value)) f.write(f.from(source));
        base[key] = f.from(source);
      }
      this.fill(source);
    },
    isDirty() {
      return Object.keys(this.edited()).length > 0;
    },
    values() {
      return Object.fromEntries(Object.entries(fields).map(([key, f]) => [key, f.read()]));
    },
  };
}

const textList = (id, from) => ({
  read: () => fromLines($(id).value),
  write: (list) => ($(id).value = toLines(list)),
  from,
});
const number = (id, from) => ({ read: () => $(id).value, write: (v) => ($(id).value = v), from });

// --- Schedule rows: built in JS, one per time range ---
const SCHED = FG.schedule;
// Monday first, as most of the world's week; values are Date.getDay() numbers.
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
let scheduleRows = [];

function weekdayName(day) {
  // 2024-01-07 is a Sunday. Falls back to the browser locale if the UI locale is unknown.
  const date = new Date(2024, 0, 7 + day);
  try {
    return new Intl.DateTimeFormat(t("@@ui_locale").replace("_", "-") || undefined, { weekday: "short" }).format(date);
  } catch {
    return date.toLocaleDateString(undefined, { weekday: "short" });
  }
}

function scheduleRow(w) {
  const row = document.createElement("div");
  row.className = "sched-row";
  const days = document.createElement("div");
  days.className = "days";
  const dayLabels = [];
  const dayInputs = WEEK_ORDER.map((day) => {
    const label = document.createElement("label");
    label.className = "day";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "lockable";
    input.checked = w.days.includes(day);
    input.dataset.day = day;
    const span = document.createElement("span");
    span.textContent = weekdayName(day);
    dayLabels.push(span);
    label.append(input, span);
    days.append(label);
    return input;
  });
  const time = (value, labelKey) => {
    // A text field, not <input type="time">: that one follows the OS locale (AM/PM in en-US)
    // and cannot be switched to 24 hours.
    const input = document.createElement("input");
    input.type = "text";
    input.className = "lockable time";
    input.inputMode = "numeric";
    input.maxLength = 5;
    input.placeholder = "00:00";
    input.value = SCHED.toTime(value);
    input.setAttribute("aria-label", t(labelKey));
    const check = () => input.setAttribute("aria-invalid", String(Number.isNaN(SCHED.fromTime(input.value))));
    input.addEventListener("input", check);
    input.addEventListener("blur", () => {
      const m = SCHED.fromTime(input.value);
      if (!Number.isNaN(m)) input.value = SCHED.toTime(m); // "9:5" stays invalid, "9:05" becomes "09:05"
      check();
    });
    return input;
  };
  const start = time(w.start, "lblFrom");
  const end = time(w.end, "lblTo");
  const dash = document.createElement("span");
  dash.className = "muted";
  dash.textContent = "–";
  const remove = document.createElement("button");
  remove.className = "ghost sm lockable";
  remove.textContent = t("btnRemove");
  const entry = { row, dayInputs, dayLabels, start, end, remove };
  remove.addEventListener("click", () => {
    scheduleRows = scheduleRows.filter((r) => r !== entry);
    row.remove();
    renderScheduleRows();
  });
  row.append(days, start, dash, end, remove);
  return entry;
}

function renderScheduleRows() {
  // Update captions in place so language changes preserve incomplete time edits.
  for (const r of scheduleRows) {
    r.dayLabels.forEach((label, i) => (label.textContent = weekdayName(WEEK_ORDER[i])));
    r.start.setAttribute("aria-label", t("lblFrom"));
    r.end.setAttribute("aria-label", t("lblTo"));
    r.remove.textContent = t("btnRemove");
  }
  $("schedule-rows").replaceChildren(...scheduleRows.map((r) => r.row));
  $("schedule-empty").classList.toggle("hidden", scheduleRows.length > 0);
  $("schedule-add").disabled = Boolean(state && state.timerEnd) || scheduleRows.length >= SCHED.MAX_WINDOWS;
  for (const r of scheduleRows) for (const el of [...r.dayInputs, r.start, r.end, r.remove]) el.disabled = Boolean(state && state.timerEnd);
  updateSavebar();
}

const scheduleField = {
  read: () => ({
    enabled: $("schedule-on").checked,
    windows: scheduleRows.map((r) => ({
      // Sorted like the background stores them (Sunday = 0 first), so a saved range reads back equal.
      days: r.dayInputs.filter((i) => i.checked).map((i) => Number(i.dataset.day)).sort((a, b) => a - b),
      start: SCHED.fromTime(r.start.value),
      end: SCHED.fromTime(r.end.value),
    })),
  }),
  write: (v) => {
    $("schedule-on").checked = v.enabled;
    scheduleRows = v.windows.map(scheduleRow);
    renderScheduleRows();
  },
  from: (s) => s.schedule,
};

$("schedule-add").addEventListener("click", () => {
  scheduleRows.push(scheduleRow(SCHED.NEW_WINDOW));
  // A first range is what turning the schedule on is for.
  if (scheduleRows.length === 1) $("schedule-on").checked = true;
  renderScheduleRows();
});

const mainForm = formSection({
  mode: { read: () => radio("mode"), write: (v) => setRadio("mode", v), from: (s) => s.mode },
  blocklist: textList("blocklist", (s) => s.blocklist),
  allowlist: textList("allowlist", (s) => s.allowlist),
  alwaysList: textList("always", (s) => s.alwaysList),
  blockNote: { read: () => $("block-note").value.trim(), write: (v) => ($("block-note").value = v), from: (s) => s.blockNote },
  schedule: scheduleField,
});

const timerForm = formSection({ timerMinutes: number("minutes", (s) => String(s.timerMinutes)) });

const pomoForm = formSection({
  workMin: number("pomo-work", (s) => String(s.pomodoro.workMin)),
  shortMin: number("pomo-short", (s) => String(s.pomodoro.shortMin)),
  longMin: number("pomo-long", (s) => String(s.pomodoro.longMin)),
  cycles: number("pomo-cycles", (s) => String(s.pomodoro.cycles)),
  useMainRules: {
    read: () => radio("pomo-rules") === "main",
    write: (v) => setRadio("pomo-rules", v ? "main" : "custom"),
    from: (s) => s.pomodoro.useMainRules,
  },
  blocklist: textList("pomo-blocklist", (s) => s.pomodoro.blocklist),
});

let formsFilled = false; // nothing can be "unsaved" before the forms show the saved state
const isDirty = () => formsFilled && (mainForm.isDirty() || pomoForm.isDirty());
const updateSavebar = () => $("savebar").classList.toggle("hidden", !isDirty());

function renderStatus() {
  const timerOn = Boolean(state.timerEnd);
  const pomo = state.pomodoroStatus;

  $("enabled").checked = state.enabled;
  $("enabled").disabled = timerOn;
  $("lock-pill").classList.toggle("hidden", !timerOn);
  $("pomo-pill").classList.toggle("hidden", !pomo);
  if (pomo) {
    $("pomo-pill").dataset.state = pomo.phase === "work" ? "work" : "break";
    $("pomo-pill").textContent = phaseLabel(pomo);
  }

  $("password-state").textContent = t(
    state.hasPassword ? "passwordIsSet" : state.challengeLock ? "passwordPauseInstead" : "passwordNotSet"
  );
  $("set-password").classList.toggle("hidden", state.hasPassword);
  $("change-password").classList.toggle("hidden", !state.hasPassword);
  $("remove-password").classList.toggle("hidden", !state.hasPassword);
  $("pause-state").textContent = t(state.challengeLock ? "pauseIsOn" : "pauseIsOff");
  $("pause-on").classList.toggle("hidden", state.challengeLock);
  $("pause-off").classList.toggle("hidden", !state.challengeLock);
  $("schedule-now").textContent = state.scheduleEnd
    ? t("scheduleActiveUntil", SCHED.toTime(new Date(state.scheduleEnd).getHours() * 60 + new Date(state.scheduleEnd).getMinutes()))
    : "";
  $("language").value = state.language || "auto";

  // The lock timer freezes the main settings and the password; Pomodoro settings stay editable.
  for (const el of document.querySelectorAll(".lockable")) el.disabled = timerOn;
  renderScheduleRows();
  $("pomo-start").classList.toggle("hidden", Boolean(pomo));
  $("pomo-stop").classList.toggle("hidden", !pomo);
  $("pomo-stop").disabled = timerOn;
  timerForm.fill(state, { force: !formsFilled });

  countdowns.forEach(clearInterval);
  countdowns = [];
  $("timer-line").classList.toggle("hidden", !timerOn);
  countdowns.push(startCountdown($("timer"), state, refresh));
  $("pomo-status").classList.toggle("hidden", !pomo);
  if (pomo) {
    const ring = $("pomo-ring");
    ring.dataset.phase = pomo.phase === "work" ? "work" : "break";
    $("pomo-phase").textContent = phaseLabel(pomo);
    countdowns.push(
      startCountdown($("pomo-left"), state, refresh, pomo.phaseEnd, (left) =>
        ring.style.setProperty("--progress", phaseProgress(pomo, left))
      )
    );
  }
  updateSavebar();
}

async function refresh() {
  state = await send("getState");
  if (await syncLocale(state.language)) {
    populateLanguageSelect();
    updatePresetLabels();
  }
  renderStatus();
  refreshStats().catch(() => {});
}

let toastTimer = null;
function toast(text, isError = false) {
  clearTimeout(toastTimer);
  showMessage($("msg"), text, isError);
  if (text && !isError) toastTimer = setTimeout(() => showMessage($("msg"), ""), 4000);
}

// Runs a background request. A null result means the user cancelled a dialog: nothing to report.
async function run(action, okText) {
  try {
    const result = await action();
    if (!result) return;
    state = result;
    renderStatus();
    if (okText) toast(okText);
  } catch (e) {
    toast(e.message, true);
  }
}

// --- Focus switch: applies at once ---
$("enabled").addEventListener("change", () => {
  const enabled = $("enabled").checked;
  $("enabled").checked = state.enabled; // shows the real state until the background confirms
  if (enabled && state.mode === "allowlist" && !state.allowlist.length && !confirm(t("confirmEmptyAllowlist"))) return;
  run(() => withUnlock((auth) => send("update", { patch: { enabled }, ...auth })));
});

// --- One save for everything on the page ---
// A double click (or Start during a save) joins the save in progress instead of sending twice,
// which with a password set would open two dialogs.
let saving = null;
function saveAll() {
  saving ||= doSave().finally(() => (saving = null));
  return saving;
}

async function doSave() {
  const main = mainForm.edited();
  const mode = main.mode || state.mode;
  const allowlist = main.allowlist || state.allowlist;
  if (state.enabled && mode === "allowlist" && allowlist.length === 0) {
    if (!confirm(t("confirmEmptyAllowlist"))) return false;
  }
  try {
    // Pomodoro first: it never needs the password, so a cancelled password prompt for the
    // main settings does not lose it.
    if (pomoForm.isDirty()) {
      const config = pomoForm.values();
      state = await send("savePomodoro", { config });
      pomoForm.accept(state, config);
    }
    if (Object.keys(main).length) {
      const result = await withUnlock((auth) => send("update", { patch: main, ...auth }));
      if (!result) {
        renderStatus();
        return false;
      }
      state = result;
      mainForm.accept(state, main);
    }
    renderStatus();
    toast(t("msgSaved"));
    return true;
  } catch (e) {
    renderStatus();
    toast(e.message, true);
    return false;
  }
}

$("save").addEventListener("click", () => saveAll());
$("discard").addEventListener("click", () => {
  mainForm.fill(state, { force: true });
  pomoForm.fill(state, { force: true });
  updateSavebar();
});
document.addEventListener("input", updateSavebar);
document.addEventListener("change", updateSavebar);
window.addEventListener("beforeunload", (e) => {
  if (isDirty()) e.preventDefault();
});

// --- Pomodoro ---
// Start saves pending changes first, so what you see is what runs.
$("pomo-start").addEventListener("click", async () => {
  if (isDirty() && !(await saveAll())) return;
  if (isDirty()) return;
  run(() => send("startPomodoro"), t("msgPomodoroStarted"));
});

$("pomo-stop").addEventListener("click", () =>
  run(() => withUnlock((auth) => send("stopPomodoro", auth)), t("msgPomodoroStopped"))
);

// --- Password: each action is one dialog with exactly the fields it needs ---
const newPasswordFields = [
  { name: "newPassword", label: t("lblNewPassword"), autocomplete: "new-password" },
  { name: "confirm", label: t("lblConfirmPassword"), autocomplete: "new-password" },
];

function checkNew(v) {
  if (v.newPassword !== v.confirm) throw new Error(t("errPasswordMismatch"));
}

$("set-password").addEventListener("click", () =>
  run(
    () =>
      formDialog({
        title: t("dlgSetPasswordTitle"),
        text: t("dlgSetPasswordText"),
        fields: newPasswordFields,
        submitLabel: t("btnSetPassword"),
        // With the pause on, setting a password replaces it, so the pause runs first.
        action: (v) => (checkNew(v), withUnlock((auth) => send("setPassword", { newPassword: v.newPassword, ...auth }))),
      }),
    t("msgPasswordSet")
  )
);

$("change-password").addEventListener("click", () =>
  run(
    () =>
      formDialog({
        title: t("dlgChangePasswordTitle"),
        fields: [{ name: "password", label: t("lblCurrentPassword"), autocomplete: "current-password" }, ...newPasswordFields],
        submitLabel: t("btnChangePassword"),
        action: (v) => (checkNew(v), send("setPassword", { newPassword: v.newPassword, password: v.password })),
      }),
    t("msgPasswordChanged")
  )
);

$("remove-password").addEventListener("click", () =>
  run(
    () =>
      formDialog({
        title: t("dlgRemovePasswordTitle"),
        text: t("dlgRemovePasswordText"),
        fields: [{ name: "password", label: t("lblCurrentPassword"), autocomplete: "current-password" }],
        submitLabel: t("btnRemovePassword"),
        danger: true,
        action: (v) => send("removePassword", { password: v.password }),
      }),
    t("msgPasswordRemoved")
  )
);

// --- Pause lock ---
$("pause-on").addEventListener("click", () => {
  if (state.hasPassword && !confirm(t("confirmPauseReplaces"))) return;
  run(() => withUnlock((auth) => send("setChallengeLock", { on: true, ...auth })), t("msgPauseOn"));
});
$("pause-off").addEventListener("click", () =>
  run(() => withUnlock((auth) => send("setChallengeLock", { on: false, ...auth })), t("msgPauseOff"))
);

// --- Statistics ---
async function refreshStats() {
  const s = await send("getStats");
  $("stat-focus").textContent = s.today.focusMin;
  $("stat-sessions").textContent = s.today.sessions;
  $("stat-blocked").textContent = s.today.blocked;
  $("stat-streak").textContent = s.streak;
  const max = Math.max(1, ...s.week.map((d) => d.focusMin));
  $("stat-week").replaceChildren(
    ...s.week.map((d) => {
      const col = document.createElement("div");
      col.className = "week-day";
      col.title = t("statDayTitle", weekdayName(d.weekday), d.focusMin, d.sessions, d.blocked);
      const bar = document.createElement("span");
      bar.className = "week-bar";
      bar.style.setProperty("--h", d.focusMin / max);
      const num = document.createElement("span");
      num.className = "week-num";
      num.textContent = d.focusMin || "";
      const label = document.createElement("span");
      label.className = "week-label";
      label.textContent = weekdayName(d.weekday);
      col.append(num, bar, label);
      return col;
    })
  );
  const w = s.weekTotals;
  $("stat-week").setAttribute("aria-label", t("statWeekTotal", w.focusMin, w.sessions, w.blocked));
  $("stat-week-total").textContent = t("statWeekTotal", w.focusMin, w.sessions, w.blocked);
  $("stat-top").replaceChildren(
    ...s.topSites.map(({ host, count }) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = host;
      const n = document.createElement("span");
      n.className = "muted";
      n.textContent = count;
      li.append(name, n);
      return li;
    })
  );
  $("stat-top-empty").classList.toggle("hidden", s.topSites.length > 0);
}

$("stats-reset").addEventListener("click", async () => {
  if (!confirm(t("confirmResetStats"))) return;
  try {
    await send("resetStats");
    await refreshStats();
    toast(t("msgStatsReset"));
  } catch (e) {
    toast(e.message, true);
  }
});

// A file download from the page itself: no downloads permission needed.
$("export").addEventListener("click", async () => {
  try {
    const data = await send("exportData");
    const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `heads-down-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) {
    toast(e.message, true);
  }
});

// --- Welcome (first install) ---
// Ready-made groups for the blocklist. Paths block only part of a site.
const PRESETS = [
  ["presetSocial", ["facebook.com", "instagram.com", "x.com", "twitter.com", "tiktok.com", "reddit.com", "vk.com", "threads.net", "pinterest.com"]],
  ["presetVideo", ["youtube.com", "twitch.tv", "netflix.com", "kick.com", "rutube.ru"]],
  ["presetShorts", ["youtube.com/shorts", "instagram.com/reels", "instagram.com/reel", "facebook.com/reel", "vk.com/clips"]],
  ["presetNews", ["news.google.com", "news.ycombinator.com", "cnn.com", "bbc.com", "nytimes.com", "lenta.ru", "ria.ru"]],
  ["presetShopping", ["amazon.com", "ebay.com", "aliexpress.com", "temu.com", "ozon.ru", "wildberries.ru"]],
  ["presetGames", ["store.steampowered.com", "roblox.com", "epicgames.com", "chess.com", "lichess.org"]],
  ["presetMessengers", ["web.telegram.org", "web.whatsapp.com", "discord.com", "messenger.com"]],
  ["presetMemes", ["9gag.com", "imgur.com", "tumblr.com", "quora.com", "pikabu.ru", "dtf.ru"]],
];

// Each group: a checkbox, and a disclosure with every site it adds (outside the label, so
// opening the list does not tick the box).
const presetInputs = PRESETS.map(([key, sites]) => {
  const chip = document.createElement("div");
  chip.className = "chip";
  const label = document.createElement("label");
  label.className = "chip-label";
  const input = document.createElement("input");
  input.type = "checkbox";
  const name = document.createElement("span");
  name.dataset.i18n = key;
  name.textContent = t(key);
  label.append(input, name);
  const details = document.createElement("details");
  details.className = "chip-sites";
  const summary = document.createElement("summary");
  summary.textContent = t("presetSites", sites.length);
  const list = document.createElement("ul");
  for (const site of sites) {
    const li = document.createElement("li");
    li.textContent = site;
    list.append(li);
  }
  details.append(summary, list);
  chip.append(label, details);
  $("presets").append(chip);
  return { input, sites, summary };
});

function updatePresetLabels() {
  for (const p of presetInputs) p.summary.textContent = t("presetSites", p.sites.length);
}

const pickedSites = () => presetInputs.filter((p) => p.input.checked).flatMap((p) => p.sites);

function closeWelcome() {
  $("welcome").classList.add("hidden");
  history.replaceState(null, "", location.pathname);
}

// Adding sites only tightens the rules, so it never asks for a password.
async function addPicked() {
  const sites = pickedSites();
  if (!sites.length) return state;
  state = await send("update", { patch: { blocklist: [...state.blocklist, ...sites] } });
  mainForm.fill(state, { force: !mainForm.isDirty() });
  renderStatus();
  return state;
}

$("welcome-skip").addEventListener("click", closeWelcome);
$("welcome-add").addEventListener("click", async () => {
  if (!pickedSites().length) return toast(t("errPickPreset"), true);
  try {
    await addPicked();
    toast(t("msgPresetsAdded"));
    closeWelcome();
  } catch (e) {
    toast(e.message, true);
  }
});
$("welcome-pomodoro").addEventListener("click", async () => {
  try {
    await addPicked();
    if (!state.blocklist.length) return toast(t("errPickPreset"), true);
    // The first run blocks the main blocklist, which is what was just picked.
    await send("savePomodoro", { config: { ...state.pomodoro, useMainRules: true } });
    state = await send("startPomodoro");
    pomoForm.fill(state, { force: true });
    renderStatus();
    toast(t("msgPomodoroStarted"));
    closeWelcome();
  } catch (e) {
    toast(e.message, true);
  }
});

if (location.hash === "#welcome") $("welcome").classList.remove("hidden");

// --- Lock timer ---
$("minutes").addEventListener("change", async () => {
  const minutes = $("minutes").value;
  try {
    state = await send("saveTimerMinutes", { minutes });
    timerForm.accept(state, { timerMinutes: minutes });
    renderStatus();
  } catch (e) {
    toast(e.message, true);
  }
});

$("start-timer").addEventListener("click", () => {
  const m = $("minutes").value;
  if (!confirm(t("confirmTimer", m))) return;
  run(() => send("startTimer", { minutes: m }), t("msgTimerStarted"));
});

// --- Language ---
function populateLanguageSelect() {
  const sel = $("language");
  const current = state ? state.language || "auto" : (FG.i18n.activeLocale ? FG.i18n.activeLocale() : "auto");
  sel.textContent = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "auto";
  const browserLang = FG.i18n.localeName ? FG.i18n.localeName(FG.i18n.browserLocale()) : "English";
  autoOpt.textContent = t("langAuto", browserLang);
  sel.append(autoOpt);
  for (const [code, label] of Object.entries(FG.i18n.SUPPORTED || {})) {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = label;
    sel.append(opt);
  }
  sel.value = current;
}

populateLanguageSelect();

$("language").addEventListener("change", async () => {
  const language = $("language").value;
  try {
    state = await send("update", { patch: { language } });
    if (await syncLocale(state.language)) {
      populateLanguageSelect();
      updatePresetLabels();
    }
    renderStatus();
    refreshStats().catch(() => {});
    toast(t("msgSaved"));
  } catch (e) {
    toast(e.message, true);
  }
});

// Settings changed elsewhere (popup, another tab, a phase change): update status and untouched fields.
onSettingsChanged(() =>
  refresh()
    .then(() => {
      mainForm.fill(state);
      pomoForm.fill(state);
      updateSavebar();
    })
    .catch(() => {})
);

refresh()
  .then(() => {
    mainForm.fill(state, { force: true });
    pomoForm.fill(state, { force: true });
    formsFilled = true;
    updateSavebar();
  })
  .catch((e) => toast(e.message, true));
