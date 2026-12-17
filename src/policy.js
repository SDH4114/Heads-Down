// Pure rules: what is blocked, what a change is allowed to do, what the UI sees.
// Every function takes `now` explicitly, so one decision never sees the clock change midway.
// Browser global (FG.policy) and Node module for tests.
(function (root) {
  const isNode = typeof module !== "undefined" && module.exports;
  const { matcher, lock, pomodoro, schedule, i18n } = isNode
    ? {
        matcher: require("./matcher.js"),
        lock: require("./lock.js"),
        pomodoro: require("./pomodoro.js"),
        schedule: require("./schedule.js"),
        i18n: require("./i18n.js"),
      }
    : root.FG;
  const { t } = i18n;

  // `code` lets the UI react to specific errors (e.g. ask for the password) without parsing text.
  const fail = (key, ...subs) => {
    throw Object.assign(new Error(t(key, ...subs)), { code: key });
  };

  const timerOn = (state, now) => lock.timerActive(state.timerEnd, now);

  // End of the scheduled block covering `now`, or null.
  const scheduleEnd = (state, now) => schedule.activeUntil(state.schedule, now);

  // The lock timer and the schedule block with the main rules only while they run; neither
  // touches `enabled`.
  const mainActive = (state, now) => state.enabled || timerOn(state, now) || scheduleEnd(state, now) !== null;

  const pomodoroStatus = (state, now) => (state.pomodoroRun ? pomodoro.phaseAt(state.pomodoroRun, now) : null);

  // Why a URL is blocked: "always" | "focus" | "timer" | "schedule" | "pomodoro", or null.
  function blockReason(state, url, now) {
    if (matcher.isBlocked(url, { active: true, mode: "blocklist", blocklist: state.alwaysList })) return "always";
    const main = { ...state, active: true };
    // The reason that lasts longest wins, so the block page never promises an end too early:
    // focus has no end; between the timer and the schedule, the later end.
    if (mainActive(state, now) && matcher.isBlocked(url, main)) {
      if (state.enabled) return "focus";
      const timer = timerOn(state, now) ? state.timerEnd : -1;
      const sched = scheduleEnd(state, now) ?? -1;
      return timer >= sched ? "timer" : "schedule";
    }
    const phase = pomodoroStatus(state, now);
    if (phase && phase.phase === "work") {
      const run = state.pomodoroRun;
      const rules = run.useMainRules ? main : { active: true, mode: "blocklist", blocklist: run.blocklist };
      if (matcher.isBlocked(url, rules)) return "pomodoro";
    }
    return null;
  }

  // What the UI may see: never the password hash or salt.
  function publicState(state, now) {
    const phase = pomodoroStatus(state, now);
    return {
      enabled: state.enabled,
      mode: state.mode,
      blocklist: state.blocklist,
      allowlist: state.allowlist,
      alwaysList: state.alwaysList,
      schedule: state.schedule,
      scheduleEnd: scheduleEnd(state, now),
      blockNote: state.blockNote,
      language: state.language,
      hasPassword: Boolean(state.passwordHash),
      challengeLock: Boolean(state.challengeLock) && !state.passwordHash,
      timerEnd: timerOn(state, now) ? state.timerEnd : null,
      timerMinutes: state.timerMinutes,
      pomodoro: state.pomodoro,
      pomodoroStatus: phase && {
        ...phase,
        cycles: state.pomodoroRun.cycles,
        phaseStart: phase.phaseEnd - phaseLength(state.pomodoroRun, phase.phase),
      },
      now,
    };
  }

  function phaseLength(run, phase) {
    const min = phase === "work" ? run.workMin : phase === "break" ? run.shortMin : run.longMin;
    return min * 60 * 1000;
  }

  function validatePatch(patch) {
    if (!patch || typeof patch !== "object") fail("errNothingToUpdate");
    const clean = {};
    if ("enabled" in patch) clean.enabled = Boolean(patch.enabled);
    if ("mode" in patch) {
      if (patch.mode !== "blocklist" && patch.mode !== "allowlist") fail("errUnknownMode");
      clean.mode = patch.mode;
    }
    // Paths are matched in block lists only: Chromium cannot exclude by path, so an allowlist
    // entry keeps just its domain (as it always did for pasted URLs).
    for (const key of ["blocklist", "alwaysList"]) {
      if (key in patch) clean[key] = cleanList(patch[key]);
    }
    if ("allowlist" in patch) clean.allowlist = cleanList(patch.allowlist, false);
    if ("schedule" in patch) {
      try {
        clean.schedule = schedule.validateSchedule(patch.schedule);
      } catch (e) {
        if (e.code === "errScheduleWindow") fail("errScheduleWindow", e.index + 1);
        fail(e.code || "errScheduleWindow", 1);
      }
    }
    if ("blockNote" in patch) {
      if (typeof patch.blockNote !== "string") fail("errNoteText");
      const note = patch.blockNote.trim();
      if (note.length > NOTE_MAX) fail("errNoteLong", NOTE_MAX);
      clean.blockNote = note;
    }
    if ("language" in patch) {
      if (patch.language !== "auto" && !Object.hasOwn(i18n.SUPPORTED, patch.language)) fail("errUnknownLanguage");
      clean.language = patch.language;
    }
    return clean;
  }

  const NOTE_MAX = 280;

  function cleanList(list, allowPath = true) {
    if (!Array.isArray(list)) fail("errNotAList");
    const long = allowPath ? list.filter((d) => matcher.pathTooLong(d)) : [];
    if (long.length) fail("errPathLong", long.join(", "), matcher.MAX_PATH);
    const bad = list.filter((d) => !matcher.normalizeEntry(d, allowPath));
    if (bad.length) fail("errNotDomain", bad.join(", "));
    const clean = [...new Set(list.map((d) => matcher.normalizeEntry(d, allowPath)))];
    if (clean.filter((e) => e.includes("/")).length > matcher.MAX_PATHS) fail("errTooManyPaths", matcher.MAX_PATHS);
    return clean;
  }

  const sameList = (a, b) => a.length === b.length && a.every((d) => b.includes(d));
  const sameJSON = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // Keeps only the keys that actually change, so the options page can send the whole form.
  function changedOnly(clean, state) {
    const out = {};
    for (const [key, value] of Object.entries(clean)) {
      const same = Array.isArray(value)
        ? sameList(value, state[key])
        : value && typeof value === "object"
          ? sameJSON(value, state[key])
          : value === state[key];
      if (!same) out[key] = value;
    }
    return out;
  }

  // A schedule change only tightens if nothing scheduled before is lost: the old schedule blocked
  // nothing, or the new one is on and keeps every old time range.
  function scheduleTightens(next, old) {
    if (!old.enabled || !old.windows.length) return true;
    return next.enabled && old.windows.every((w) => next.windows.some((n) => sameJSON(n, w)));
  }

  // Turning focus on, adding sites to the blocklist or to the always-blocked list, adding schedule
  // time and editing the block page note only make things stricter (or change nothing), so they
  // are allowed without the password and even while a lock timer runs.
  function isTightening(changes, state) {
    return Object.entries(changes).every(([key, value]) => {
      if (key === "enabled") return value === true;
      if (key === "blocklist" || key === "alwaysList") return state[key].every((d) => value.includes(d));
      if (key === "schedule") return scheduleTightens(value, state.schedule);
      if (key === "blockNote" || key === "language") return true;
      return false;
    });
  }

  function parseTimerMinutes(minutes) {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 1 || m > 24 * 60) fail("errTimerRange");
    return m;
  }

  // Throws unless a pomodoro with this config would block something during work.
  function assertPomodoroBlocksSomething(cfg, state) {
    if (!cfg.useMainRules && !cfg.blocklist.length) fail("errPomodoroEmptyList");
    if (cfg.useMainRules && state.mode === "blocklist" && !state.blocklist.length) fail("errPomodoroMainEmpty");
    // Same rule as the lock timer: an empty allowlist would block every website.
    if (cfg.useMainRules && state.mode === "allowlist" && !state.allowlist.length) fail("errPomodoroAllowlistEmpty");
  }

  const api = {
    fail,
    NOTE_MAX,
    timerOn,
    scheduleEnd,
    mainActive,
    pomodoroStatus,
    blockReason,
    publicState,
    validatePatch,
    cleanList,
    changedOnly,
    isTightening,
    parseTimerMinutes,
    assertPomodoroBlocksSomething,
  };
  if (isNode) module.exports = api;
  else (root.FG = root.FG || {}).policy = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
