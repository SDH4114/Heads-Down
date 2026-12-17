// Chromium (Manifest V3) has no blocking webRequest, so blocking is done by declarativeNetRequest
// redirect rules. They are computed here from the same state as policy.blockReason, for one moment
// `now`; the background rebuilds them whenever the state changes or a timer, phase or scheduled
// time range ends. Browser global (FG.dnr) and Node module for tests.
(function (root) {
  const isNode = typeof module !== "undefined" && module.exports;
  const { policy, matcher, schedule } = isNode
    ? { policy: require("./policy.js"), matcher: require("./matcher.js"), schedule: require("./schedule.js") }
    : root.FG;

  // Only web pages are blocked (as in matcher.isBlocked). The whole URL is the match, so it can be
  // passed to the block page. It goes after "#": in a query string its own "&" would cut it short.
  const WEB_URL = "^https?://.*";

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // A path entry matches that path or anything below it, whatever the query or hash
  // (matcher.entryMatches). Regex filters are case-insensitive by default, like the matcher.
  const pathRegex = (path) => `^https?://[^/?#]*${escapeRegex(path)}(?:[/?#].*)?$`;

  // Rule conditions for one set of lists; none when it blocks nothing (an empty blocklist).
  // requestDomains and excludedRequestDomains also cover subdomains, like matcher.hostMatches.
  function listConditions({ mode, blocklist, allowlist }) {
    if (mode === "allowlist") return [allowlist.length ? { excludedRequestDomains: [...allowlist] } : {}];
    const domains = [];
    const out = [];
    for (const entry of blocklist) {
      const [domain, path] = matcher.splitEntry(entry);
      if (path) out.push({ requestDomains: [domain], regexFilter: pathRegex(path) });
      else domains.push(domain);
    }
    if (domains.length) out.unshift({ requestDomains: domains });
    return out;
  }

  function redirectRule(id, condition, blockedPage) {
    return {
      id,
      priority: 1,
      action: { type: "redirect", redirect: { regexSubstitution: blockedPage + "#\\0" } },
      condition: { regexFilter: WEB_URL, resourceTypes: ["main_frame"], ...condition },
    };
  }

  // The rules that make policy.blockReason(state, url, now) hold for every main-frame request.
  function redirectRules(state, now, blockedPage) {
    const rules = [];
    const add = (lists) => {
      for (const condition of listConditions(lists)) rules.push(redirectRule(rules.length + 1, condition, blockedPage));
    };
    add({ mode: "blocklist", blocklist: state.alwaysList });
    if (policy.mainActive(state, now)) add(state);
    const phase = policy.pomodoroStatus(state, now);
    if (phase && phase.phase === "work") {
      const run = state.pomodoroRun;
      add(run.useMainRules ? state : { mode: "blocklist", blocklist: run.blocklist });
    }
    return rules;
  }

  // When the rules next change on their own (lock timer end, Pomodoro phase end, a scheduled
  // time range starting or ending), or null.
  function nextChange(state, now) {
    const times = [];
    if (policy.timerOn(state, now)) times.push(state.timerEnd);
    const phase = policy.pomodoroStatus(state, now);
    if (phase) times.push(phase.phaseEnd);
    const boundary = schedule.nextBoundary(state.schedule, now);
    if (boundary !== null) times.push(boundary);
    return times.length ? Math.min(...times) : null;
  }

  // The same rules without the path ones: if the browser rejects a path rule (it fails the whole
  // update), domain blocking must still follow the state rather than stay as it was.
  const withoutPaths = (rules) =>
    rules.filter((r) => r.condition.regexFilter === WEB_URL).map((r, i) => ({ ...r, id: i + 1 }));

  const api = { redirectRules, nextChange, pathRegex, withoutPaths };
  if (isNode) module.exports = api;
  else (root.FG = root.FG || {}).dnr = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
