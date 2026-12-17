// Pure URL/domain matching. Works as a browser global (FG.matcher) and as a Node module for tests.
(function (root) {
  // "https://www.YouTube.com/watch?v=1" -> "youtube.com"; returns "" for junk input.
  // Parsing through URL gives the same punycode form as real hostnames ("пример.рф" -> "xn--...").
  function normalizeDomain(input) {
    if (typeof input !== "string") return "";
    // "*.x.com" and cookie-style ".x.com" both mean x.com and its subdomains.
    let s = input.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+/, "");
    if (!s) return "";
    if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = "http://" + s;
    let url;
    try {
      url = new URL(s);
    } catch {
      return "";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    const host = url.hostname.replace(/\.$/, "").replace(/^www\./, "");
    if (!host.includes(".") && host !== "localhost") return "";
    if (host.split(".").some((label) => !label)) return ""; // "x..com", ".x.com" never match
    // The URL parser lets "," "*" "!" and similar through; no real host has them, and Chromium's
    // requestDomains may reject the whole rule update over one such entry. IDN is punycode by now.
    if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(host)) return "";
    // The URL parser turns "5" or "1.2" into IPv4 ("0.0.0.5"); accept an IP only if typed in full.
    if (/^\d+(\.\d+){3}$/.test(host)) {
      const authority = s.slice(s.indexOf("://") + 3).split(/[/?#]/, 1)[0];
      const typedHost = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "").replace(/\.$/, "").replace(/^www\./, "");
      if (typedHost !== host) return "";
    }
    return host;
  }

  // Chromium turns each path entry into a regex rule: it rejects a regex over 2 KB of memory
  // (measured: an 80-character path passes, 90 fails) and more than 1000 regex rules, and one bad
  // rule fails the whole update. So paths are limited in length, and lists in path entries
  // (three lists of 300 stay under 1000).
  const MAX_PATH = 64;
  const MAX_PATHS = 300;

  // A list entry is a domain ("youtube.com") or a domain with a path ("youtube.com/shorts").
  // "https://www.YouTube.com/Shorts/?x=1" -> "youtube.com/shorts". Query and hash are dropped;
  // the path is lowercase, percent-encoded as in real URLs, without a trailing slash.
  // allowPath=false keeps only the domain (the allowlist cannot match by path in Chromium).
  function normalizeEntry(input, allowPath = true) {
    const host = normalizeDomain(input);
    if (!host || !allowPath) return host;
    let s = input.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+/, "");
    if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = "http://" + s;
    const path = new URL(s).pathname.replace(/\/+$/, "").toLowerCase();
    if (path.length > MAX_PATH) return "";
    return path ? host + path : host;
  }

  // True when `input` is a valid site whose path is too long to be an entry.
  const pathTooLong = (input) => !normalizeEntry(input) && Boolean(normalizeDomain(input));

  // Keeps the first MAX_PATHS path entries; domain entries are not limited.
  function capPaths(list) {
    let paths = 0;
    return list.filter((e) => !e.includes("/") || ++paths <= MAX_PATHS);
  }

  // Splits a normalized entry: "youtube.com/shorts" -> ["youtube.com", "/shorts"].
  function splitEntry(entry) {
    const i = entry.indexOf("/");
    return i < 0 ? [entry, ""] : [entry.slice(0, i), entry.slice(i)];
  }

  // Domain entry matches the host itself and every subdomain of it.
  function hostMatches(host, domain) {
    return host === domain || host.endsWith("." + domain);
  }

  // A path entry also needs the path to be that path or below it: "/shorts" matches
  // "/shorts" and "/shorts/abc", not "/shortsfoo".
  function entryMatches(host, path, entry) {
    const [domain, prefix] = splitEntry(entry);
    if (!hostMatches(host, domain)) return false;
    return !prefix || path === prefix || path.startsWith(prefix + "/");
  }

  function matchesAny(host, path, list) {
    return (list || []).some((e) => entryMatches(host, path, e));
  }

  // Only web pages are subject to blocking; browser and extension pages are always allowed.
  function isBlocked(url, state) {
    if (!state || !state.active) return false;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const path = parsed.pathname.toLowerCase();
    if (state.mode === "allowlist") return !matchesAny(host, path, state.allowlist);
    return matchesAny(host, path, state.blocklist);
  }

  // Normalizes a user list. Throws listing every bad entry, so typos are not dropped silently.
  function cleanList(list, allowPath = true) {
    if (!Array.isArray(list)) throw new Error("List must be an array.");
    const bad = list.filter((d) => !normalizeEntry(d, allowPath));
    if (bad.length) throw new Error("Not a domain: " + bad.join(", "));
    const clean = [...new Set(list.map((d) => normalizeEntry(d, allowPath)))];
    if (clean.filter((e) => e.includes("/")).length > MAX_PATHS) throw new Error("Too many paths.");
    return clean;
  }

  // Lenient variant for stored data: keeps valid entries, drops the rest.
  function salvageList(list, allowPath = true) {
    return Array.isArray(list) ? capPaths([...new Set(list.map((d) => normalizeEntry(d, allowPath)).filter(Boolean))]) : [];
  }

  const api = { MAX_PATH, MAX_PATHS, pathTooLong, normalizeDomain, normalizeEntry, splitEntry, hostMatches, entryMatches, isBlocked, cleanList, salvageList };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else (root.FG = root.FG || {}).matcher = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
