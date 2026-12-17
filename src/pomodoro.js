// Pomodoro schedule math. Browser global (FG.pomodoro) and Node module for tests.
// The current phase is computed from the start time, so it stays correct across
// sleep, restarts and late timers; nothing depends on a timer firing on time.
(function (root) {
  const MIN = 60 * 1000;

  const DEFAULTS = {
    workMin: 25,
    shortMin: 5,
    longMin: 20,
    cycles: 4, // work sessions before a long break
    useMainRules: false, // true: block with the main mode and lists; false: use `blocklist`
    blocklist: [],
  };

  const LIMITS = { workMin: [1, 180], shortMin: [1, 60], longMin: [1, 120], cycles: [1, 12] };

  // Validates numbers and flags; the blocklist is validated by the caller (it needs the matcher).
  function validateConfig(input) {
    const src = { ...DEFAULTS, ...(input || {}) };
    const out = { useMainRules: Boolean(src.useMainRules), blocklist: src.blocklist };
    for (const [key, [min, max]] of Object.entries(LIMITS)) {
      const n = Number(src[key]);
      if (!Number.isInteger(n) || n < min || n > max) {
        // field/min/max let the caller build a localized message.
        throw Object.assign(new Error(`${key} must be a whole number from ${min} to ${max}.`), { field: key, min, max });
      }
      out[key] = n;
    }
    return out;
  }

  // One round: work, break, work, break, ..., work, long break (`cycles` work sessions).
  // Returns { phase: "work" | "break" | "longBreak", cycle, phaseEnd }.
  function phaseAt(run, now) {
    const work = run.workMin * MIN;
    const short = run.shortMin * MIN;
    const long = run.longMin * MIN;
    const round = run.cycles * work + (run.cycles - 1) * short + long;
    const current = Math.max(now, run.startedAt);
    let t = (current - run.startedAt) % round;
    for (let cycle = 1; cycle <= run.cycles; cycle++) {
      if (t < work) return { phase: "work", cycle, phaseEnd: current - t + work };
      t -= work;
      const isLong = cycle === run.cycles;
      const pause = isLong ? long : short;
      if (t < pause) return { phase: isLong ? "longBreak" : "break", cycle, phaseEnd: current - t + pause };
      t -= pause;
    }
    throw new Error("unreachable: offset is always inside a round");
  }

  // Work sessions of `run` finished by `now`: their total `count`, and the end times of those that
  // ended at or after `since`, oldest first. Whole rounds are skipped arithmetically, so a run
  // left going for months (or a clock jump) costs no more than the window it is asked about.
  function workEnds(run, now, since = run.startedAt) {
    const work = run.workMin * MIN;
    const short = run.shortMin * MIN;
    const round = run.cycles * work + (run.cycles - 1) * short + run.longMin * MIN;
    const elapsed = now - run.startedAt;
    if (!(elapsed >= work)) return { count: 0, ends: [] };
    // Sessions finished in whole rounds, then walk the rest.
    const doneRounds = Math.floor(elapsed / round);
    let count = doneRounds * run.cycles;
    for (let cycle = 1, t = doneRounds * round + work; cycle <= run.cycles && t <= elapsed; cycle++, t += work + short) count++;
    const ends = [];
    const firstRound = Math.max(0, Math.floor((since - run.startedAt) / round));
    for (let r = firstRound; r <= doneRounds; r++) {
      for (let cycle = 0; cycle < run.cycles; cycle++) {
        const end = run.startedAt + r * round + cycle * (work + short) + work;
        if (end > now) return { count, ends };
        if (end >= since) ends.push(end);
      }
    }
    return { count, ends };
  }

  const api = { DEFAULTS, LIMITS, validateConfig, phaseAt, workEnds };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else (root.FG = root.FG || {}).pomodoro = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
