// Localized strings from _locales/*/messages.json. Browser global (FG.i18n) and Node module.
// Used by the background (error messages, notifications) and every UI page.
(function (root) {
  const SUPPORTED = Object.freeze({
    en: "English",
    ru: "Русский",
    az: "Azərbaycanca",
    de: "Deutsch",
    fr: "Français",
    ja: "日本語",
    zh_CN: "简体中文",
  });
  const LOCALES = Object.freeze(Object.keys(SUPPORTED));
  const isNode = typeof module !== "undefined" && module.exports;
  const cache = {};
  let englishFallback = null;
  let overrideLocale = null;
  let overrideMessages = null;
  let localeRequest = 0;

  function normalizeLocale(lang) {
    return typeof lang === "string" && Object.hasOwn(SUPPORTED, lang) ? lang : "auto";
  }

  function browserLocale() {
    const api = root.browser && root.browser.i18n;
    return (api && ((api.getUILanguage && api.getUILanguage()) || api.getMessage("@@ui_locale"))) || "en";
  }

  function localeName(code) {
    const raw = String(code || "");
    const norm = raw.replace("-", "_");
    if (SUPPORTED[norm]) return SUPPORTED[norm];
    const base = norm.split("_")[0].toLowerCase();
    if (base === "zh") return SUPPORTED.zh_CN;
    if (SUPPORTED[base]) return SUPPORTED[base];
    try {
      return new Intl.DisplayNames([raw.replace("_", "-")], { type: "language" }).of(raw.replace("_", "-")) || raw;
    } catch {
      return raw;
    }
  }

  async function loadLocale(lang) {
    const request = ++localeRequest;
    const next = normalizeLocale(lang);
    const prev = overrideLocale || "auto";
    if (next === "auto") {
      overrideLocale = null;
      overrideMessages = null;
      return prev !== "auto";
    }
    if (!cache[next]) {
      if (isNode) {
        const fs = require("node:fs");
        const path = require("node:path");
        cache[next] = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "_locales", next, "messages.json"), "utf8"));
      } else if (root.browser && root.browser.runtime && root.browser.runtime.getURL && typeof fetch === "function") {
        const res = await fetch(root.browser.runtime.getURL(`_locales/${next}/messages.json`));
        if (!res.ok) return false;
        cache[next] = await res.json();
      }
    }
    // A slower fetch must not undo a newer selection, including a return to auto.
    if (request !== localeRequest || !cache[next]) return false;
    overrideLocale = next;
    overrideMessages = cache[next];
    return prev !== next;
  }

  const activeLocale = () => overrideLocale || "auto";

  // Node has no browser.i18n: read the English file so tests see real texts.
  function nodeLookup(key, subs) {
    if (!englishFallback) {
      const fs = require("node:fs");
      const path = require("node:path");
      const file = path.join(__dirname, "..", "_locales", "en", "messages.json");
      englishFallback = JSON.parse(fs.readFileSync(file, "utf8"));
    }
    const entry = englishFallback[key];
    return entry ? entry.message.replace(/\$(\d)/g, (_, i) => subs[i - 1] ?? "") : "";
  }

  // t("errNotDomain", "foo") -> "Not a domain: foo". Falls back to the key, so a missing
  // string is visible instead of silently blank.
  function t(key, ...subs) {
    const strSubs = subs.map(String);
    if (overrideMessages) {
      if (key === "@@ui_locale") return overrideLocale;
      const entry = overrideMessages[key];
      if (entry) return entry.message.replace(/\$(\d)/g, (_, i) => strSubs[i - 1] ?? "");
    }
    const api = root.browser && root.browser.i18n;
    if (!api) return nodeLookup(key, strSubs) || key;
    return api.getMessage(key, strSubs) || (key.startsWith("@@") ? "" : key);
  }

  // Fills elements marked with data-i18n (text) and data-i18n-<attr> (attributes).
  function applyI18n(doc) {
    for (const el of doc.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
    for (const attr of ["placeholder", "title", "aria-label"]) {
      const data = "i18n" + attr.replace(/(^|-)([a-z])/g, (_, __, c) => c.toUpperCase());
      for (const el of doc.querySelectorAll(`[data-i18n-${attr}]`)) el.setAttribute(attr, t(el.dataset[data]));
    }
    const lang = t("@@ui_locale");
    if (lang) doc.documentElement.lang = lang.replace("_", "-");
  }

  const api = { SUPPORTED, LOCALES, normalizeLocale, browserLocale, localeName, loadLocale, activeLocale, t, applyI18n };
  if (isNode) module.exports = api;
  else (root.FG = root.FG || {}).i18n = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
