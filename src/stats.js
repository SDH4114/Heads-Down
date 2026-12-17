// Work statistics, kept only in local storage: blocked visits, Pomodoro sessions and focus minutes
// per local day. Pure: every function takes `now` and returns a new object.
// Browser global (FG.stats) and Node module for tests.
(function (root) {
  const isNode = typeof module !== "undefined" && module.exports;
  const { pomodoro } = isNode ? { pomodoro: require("./pomodoro.js") } : root.FG;

  const KEEP_DAYS = 90;
  const SITES_PER_DAY = 30;
  const MIN = 60 * 1000;

  const EMPTY = Object.freeze({ days: {}, credited: { startedAt: null, count: 0 } });

  // Local calendar day, "2026-12-15".
  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);

  function cleanDay(day) {
    const d = day && typeof day === "object" ? day : {};
    const sites = {};
    if (d.sites && typeof d.sites === "object") {
      for (const [host, n] of Object.entries(d.sites)) if (typeof host === "string" && count(n)) sites[host] = count(n);
    }
    return { blocked: count(d.blocked), sessions: count(d.sessions), focusMin: count(d.focusMin), sites };
  }

  function sanitizeStats(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const days = {};
    if (src.days && typeof src.days === "object") {
      for (const [key, day] of Object.entries(src.days)) if (/^\d{4}-\d{2}-\d{2}$/.test(key)) days[key] = cleanDay(day);
    }
    const c = src.credited && typeof src.credited === "object" ? src.credited : {};
    return {
      days,
      credited: { startedAt: Number.isFinite(c.startedAt) ? c.startedAt : null, count: count(c.count) },
    };
  }

  // Drops days older than KEEP_DAYS.
  function prune(stats, now) {
    const oldest = dayKey(now - KEEP_DAYS * 24 * 60 * MIN);
    const days = Object.fromEntries(Object.entries(stats.days).filter(([key]) => key >= oldest));
    return { ...stats, days };
  }

  function withDay(stats, ts, change) {
    const key = dayKey(ts);
    const day = cleanDay(stats.days[key]);
    change(day);
    return { ...stats, days: { ...stats.days, [key]: day } };
  }

  // One visit to a blocked page. Only the busiest sites of a day are kept by name.
  function recordBlock(stats, host, now) {
    return prune(
      withDay(stats, now, (day) => {
        day.blocked++;
        if (host) day.sites[host] = (day.sites[host] || 0) + 1;
        const names = Object.entries(day.sites);
        if (names.length > SITES_PER_DAY) {
          day.sites = Object.fromEntries(names.sort((a, b) => b[1] - a[1]).slice(0, SITES_PER_DAY));
        }
      }),
      now
    );
  }

  // Credits every finished work session of `run` once, on the day it finished.
  function creditRun(stats, run, now) {
    if (!run) return stats;
    const same = stats.credited.startedAt === run.startedAt;
    const done = same ? stats.credited.count : 0;
    // Sessions older than the kept days would be pruned anyway, so they are not even listed.
    const { count, ends } = pomodoro.workEnds(run, now, now - KEEP_DAYS * 24 * 60 * MIN);
    if (same && count <= done) return stats;
    let next = stats;
    for (const end of ends.slice(Math.max(0, ends.length - (count - done)))) {
      next = withDay(next, end, (day) => {
        day.sessions++;
        day.focusMin += run.workMin;
      });
    }
    return prune({ ...next, credited: { startedAt: run.startedAt, count } }, now);
  }

  // On stop: finished sessions, plus the whole minutes of a work session cut short.
  function creditStop(stats, run, now) {
    const next = creditRun(stats, run, now);
    const phase = pomodoro.phaseAt(run, now);
    if (phase.phase !== "work") return next;
    const minutes = Math.floor((now - (phase.phaseEnd - run.workMin * MIN)) / MIN);
    return minutes > 0 ? withDay(next, now, (day) => (day.focusMin += minutes)) : next;
  }

  // What the statistics card shows.
  function summary(stats, now) {
    const day = (offset) => {
      const d = new Date(now);
      const ts = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset, 12).getTime();
      return { date: dayKey(ts), weekday: new Date(ts).getDay(), ...cleanDay(stats.days[dayKey(ts)]) };
    };
    const week = Array.from({ length: 7 }, (_, i) => day(i - 6));
    const sites = {};
    for (const d of week) for (const [host, n] of Object.entries(d.sites)) sites[host] = (sites[host] || 0) + n;
    const topSites = Object.entries(sites)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([host, n]) => ({ host, count: n }));
    // Days in a row with focus time, ending today, or yesterday if today has none yet.
    let streak = 0;
    for (let offset = day(0).focusMin > 0 ? 0 : -1; day(offset).focusMin > 0; offset--) streak++;
    const total = (key) => week.reduce((sum, d) => sum + d[key], 0);
    return {
      today: week[6],
      week: week.map(({ sites: _, ...d }) => d),
      weekTotals: { blocked: total("blocked"), sessions: total("sessions"), focusMin: total("focusMin") },
      topSites,
      streak,
    };
  }

  const api = { EMPTY, KEEP_DAYS, dayKey, sanitizeStats, prune, recordBlock, creditRun, creditStop, summary };
  if (isNode) module.exports = api;
  else (root.FG = root.FG || {}).stats = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
