// Weekly schedule: time ranges in local time during which the main rules block as if focus were on.
// Pure: every function takes `now`. Browser global (FG.schedule) and Node module for tests.
(function (root) {
  const DAY_MIN = 24 * 60;
  const MAX_WINDOWS = 10;

  const DEFAULTS = Object.freeze({ enabled: false, windows: [] });
  // What "Add time range" offers: weekdays, 9:00 to 17:00.
  const NEW_WINDOW = Object.freeze({ days: [1, 2, 3, 4, 5], start: 9 * 60, end: 17 * 60 });

  // A window: { days: [0..6] (0 = Sunday, like Date.getDay), start, end: minutes after midnight }.
  // end < start runs past midnight into the next day; end === start is refused (zero or 24 h is
  // ambiguous). The days are the days on which the range starts.
  function validateWindow(w) {
    if (!w || typeof w !== "object") return null;
    const days = Array.isArray(w.days) ? [...new Set(w.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    const ok = (m) => Number.isInteger(m) && m >= 0 && m < DAY_MIN;
    if (!days.length || !ok(w.start) || !ok(w.end) || w.start === w.end) return null;
    return { days: days.sort((a, b) => a - b), start: w.start, end: w.end };
  }

  // Strict: returns a clean schedule or throws { field: "schedule" } with the index of a bad window.
  function validateSchedule(input) {
    const src = input && typeof input === "object" ? input : {};
    const list = Array.isArray(src.windows) ? src.windows : [];
    if (list.length > MAX_WINDOWS) throw Object.assign(new Error("Too many time ranges."), { code: "errScheduleTooMany" });
    const windows = list.map((w, i) => {
      const clean = validateWindow(w);
      if (!clean) throw Object.assign(new Error(`Time range ${i + 1} is not valid.`), { code: "errScheduleWindow", index: i });
      return clean;
    });
    return { enabled: src.enabled === true, windows };
  }

  // Lenient: for stored data, drops bad windows.
  function salvageSchedule(input) {
    const src = input && typeof input === "object" ? input : {};
    const windows = (Array.isArray(src.windows) ? src.windows : []).map(validateWindow).filter(Boolean).slice(0, MAX_WINDOWS);
    return { enabled: src.enabled === true, windows };
  }

  // Local midnight `offset` days from the day of `now`, plus `minutes`. Date handles DST and month ends.
  function at(now, offset, minutes) {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, 0, minutes).getTime();
  }

  // Every occurrence [start, end) of every window that starts between `from` and `to` days from today.
  function occurrences(schedule, now, from, to) {
    const out = [];
    for (let offset = from; offset <= to; offset++) {
      const weekday = new Date(at(now, offset, 0)).getDay();
      for (const w of schedule.windows) {
        if (!w.days.includes(weekday)) continue;
        const length = (w.end - w.start + DAY_MIN) % DAY_MIN;
        out.push([at(now, offset, w.start), at(now, offset, w.start + length)]);
      }
    }
    return out;
  }

  // End of the schedule block covering `now`, or null when the schedule does not block now.
  // Ranges that touch or overlap are merged, so 9-12 and 12-17 end at 17.
  function activeUntil(schedule, now) {
    if (!schedule || !schedule.enabled || !schedule.windows.length) return null;
    const ranges = occurrences(schedule, now, -1, 8).sort((a, b) => a[0] - b[0]);
    let end = null;
    for (const [s, e] of ranges) {
      if (end === null) {
        if (s <= now && now < e) end = e;
      } else if (s <= end) {
        end = Math.max(end, e);
      }
    }
    return end;
  }

  // The next moment after `now` when the schedule starts or stops blocking, or null.
  function nextBoundary(schedule, now) {
    if (!schedule || !schedule.enabled || !schedule.windows.length) return null;
    const end = activeUntil(schedule, now);
    if (end !== null) return end;
    const starts = occurrences(schedule, now, -1, 8).map(([s]) => s).filter((s) => s > now);
    return starts.length ? Math.min(...starts) : null;
  }

  // "09:00" <-> 540, for <input type="time">.
  const toTime = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  function fromTime(text) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || ""));
    if (!m) return NaN;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h < 24 && min < 60 ? h * 60 + min : NaN;
  }

  const api = { DEFAULTS, NEW_WINDOW, MAX_WINDOWS, validateSchedule, salvageSchedule, activeUntil, nextBoundary, toTime, fromTime };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else (root.FG = root.FG || {}).schedule = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
