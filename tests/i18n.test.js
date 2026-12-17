// Locale consistency: both languages have the same keys and placeholders,
// and every key used in code or HTML exists.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const LOCALES = ["en", "ru", "az", "de", "fr", "ja", "zh_CN"];
const messages = Object.fromEntries(
  LOCALES.map((l) => [l, JSON.parse(fs.readFileSync(path.join(ROOT, "_locales", l, "messages.json"), "utf8"))])
);
const placeholders = (msg) => (msg.match(/\$\d/g) || []).sort().join(",");

for (const next of ["auto", "fr"]) {
  test(`a delayed locale load cannot override a newer ${next} selection`, async () => {
    const pending = [];
    const ctx = vm.createContext({
      browser: { runtime: { getURL: (url) => url } },
      fetch: (url) => new Promise((resolve) => pending.push({ url, resolve })),
    });
    vm.runInContext(fs.readFileSync(path.join(ROOT, "src/i18n.js"), "utf8"), ctx);
    const i18n = ctx.FG.i18n;
    const first = i18n.loadLocale("de");
    const latest = i18n.loadLocale(next);
    if (next !== "auto") pending[1].resolve({ ok: true, json: async () => messages[next] });
    await latest;
    pending[0].resolve({ ok: true, json: async () => messages.de });
    assert.equal(await first, false);
    assert.equal(i18n.activeLocale(), next);
  });
}

function sourceFiles(dir, ext) {
  return fs
    .readdirSync(path.join(ROOT, dir))
    .filter((f) => f.endsWith(ext))
    .map((f) => fs.readFileSync(path.join(ROOT, dir, f), "utf8"));
}

test("all locales have the same keys as en", () => {
  const enKeys = Object.keys(messages.en).sort();
  for (const l of LOCALES) assert.deepEqual(Object.keys(messages[l]).sort(), enKeys, l);
});

test("translations keep the same placeholders", () => {
  for (const l of LOCALES) {
    for (const [key, { message }] of Object.entries(messages.en)) {
      assert.equal(placeholders(messages[l][key].message), placeholders(message), `${l}:${key}`);
    }
  }
});

test("no empty messages", () => {
  for (const l of LOCALES) for (const [key, v] of Object.entries(messages[l])) assert.ok(v.message.trim(), `${l}:${key}`);
});

test("every key used in HTML and JS exists", () => {
  const used = new Set();
  for (const html of sourceFiles("ui", ".html")) {
    for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) used.add(m[1]);
  }
  for (const js of [...sourceFiles("ui", ".js"), ...sourceFiles("src", ".js")]) {
    for (const m of js.matchAll(/\b(?:t|fail)\(\s*"([A-Za-z_]+)"\s*[,)]/g)) used.add(m[1]);
    for (const m of js.matchAll(/"((?:st|btn|reason|phase|summary|title)[A-Z][A-Za-z]*)"/g)) used.add(m[1]);
  }
  for (const f of ["workMin", "shortMin", "longMin", "cycles"]) used.add("pomo_" + f);
  const missing = [...used].filter((k) => !(k in messages.en));
  assert.deepEqual(missing, []);
});

test("no unused keys", () => {
  const sources = [
    ...sourceFiles("ui", ".html"),
    ...sourceFiles("ui", ".js"),
    ...sourceFiles("src", ".js"),
    fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"),
  ].join("\n");
  const dynamic = (k) => k.startsWith("pomo_"); // built as "pomo_" + field
  const unused = Object.keys(messages.en).filter(
    (k) => !dynamic(k) && !sources.includes(`"${k}"`) && !sources.includes(`__MSG_${k}__`)
  );
  assert.deepEqual(unused, []);
});

test("manifest strings are localized", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.default_locale, "en");
  for (const field of [manifest.name, manifest.description]) {
    const key = field.match(/^__MSG_(\w+)__$/)[1];
    for (const l of LOCALES) assert.ok(messages[l][key], `${l}:${key}`);
  }
});

// Chrome rejects a manifest description over 132 characters, localized values included.
test("extension name and description fit the Chrome manifest limits", () => {
  for (const l of LOCALES) {
    assert.ok([...messages[l].extName.message].length <= 75, `${l}: extName`);
    assert.ok([...messages[l].extDescription.message].length <= 132, `${l}: extDescription`);
  }
});
