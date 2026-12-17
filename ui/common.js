// Helpers shared by popup, options and blocked pages. Loaded after ../src/i18n.js.
const t = (key, ...subs) => FG.i18n.t(key, ...subs);
const $ = (id) => document.getElementById(id);

async function send(type, payload = {}) {
  const res = await browser.runtime.sendMessage({ type, ...payload });
  if (!res || !res.ok) {
    throw Object.assign(new Error((res && res.error) || t("errNoResponse")), { code: res && res.code });
  }
  return res.state;
}

// Modal form in a <dialog>. `action(values)` runs on submit; on error the dialog stays open and
// shows the message, so the user can fix a typo. Resolves with action's result, or null on cancel.
// fields: [{ name, label, type = "password", autocomplete, noPaste, optional }]
// content: a node shown above the fields. setup({ inputs, submit }) runs once the dialog is open
// and may return a cleanup function, called when it closes.
function formDialog({ title, text, fields = [], submitLabel, danger = false, action, content, setup }) {
  return new Promise((resolve) => {
    const dlg = document.createElement("dialog");
    dlg.className = "dialog";
    const form = document.createElement("form");
    const h = document.createElement("h2");
    h.textContent = title;
    form.append(h);
    if (text) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = text;
      form.append(p);
    }
    if (content) form.append(content);
    const inputs = fields.map((f) => {
      const label = document.createElement("label");
      label.className = "field";
      const span = document.createElement("span");
      span.className = "field-label";
      span.textContent = f.label;
      const input = document.createElement("input");
      input.type = f.type || "password";
      input.name = f.name;
      input.autocomplete = f.autocomplete || "off";
      input.required = !f.optional;
      if (f.noPaste) {
        input.spellcheck = false;
        for (const type of ["paste", "drop"]) input.addEventListener(type, (e) => e.preventDefault());
      }
      label.append(span, input);
      form.append(label);
      return input;
    });
    const error = document.createElement("p");
    error.className = "msg error";
    error.setAttribute("role", "alert");
    const buttons = document.createElement("div");
    buttons.className = "dialog-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ghost";
    cancel.textContent = t("btnCancel");
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = danger ? "danger" : "primary";
    submit.textContent = submitLabel;
    buttons.append(cancel, submit);
    form.append(error, buttons);
    dlg.append(form);

    let result = null;
    let busy = false;
    let cleanup = null;
    const finish = () => dlg.close();
    cancel.addEventListener("click", () => { if (!busy) finish(); });
    dlg.addEventListener("cancel", (e) => { if (busy) e.preventDefault(); });
    dlg.addEventListener("close", () => {
      if (cleanup) cleanup();
      dlg.remove();
      resolve(result);
    });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (busy) return;
      const values = Object.fromEntries(inputs.map((i) => [i.name, i.value]));
      busy = true;
      submit.disabled = cancel.disabled = true;
      error.textContent = "";
      try {
        result = await action(values);
        finish();
      } catch (err) {
        error.textContent = err.message;
        if (inputs[0]) inputs[0].select();
      } finally {
        busy = false;
        submit.disabled = cancel.disabled = false;
        if (refreshSubmit) refreshSubmit();
      }
    });

    document.body.append(dlg);
    dlg.showModal();
    let refreshSubmit = null;
    if (setup) {
      const hooks = setup({ inputs, submit }) || {};
      cleanup = hooks.cleanup || null;
      refreshSubmit = hooks.refresh || null;
    }
    if (inputs[0]) inputs[0].focus();
  });
}

// Runs call(auth) with no credentials first. Only if the background says the change is protected,
// asks for the password or runs the pause, then retries with { password } or { unlock }.
// Resolves to null if the user cancels.
async function withUnlock(call) {
  try {
    return await call({});
  } catch (e) {
    if (e.code === "errChallengeRequired") return pauseDialog(call);
    if (e.code !== "errWrongPassword") throw e;
    return formDialog({
      title: t("dlgUnlockTitle"),
      text: t("dlgUnlockText"),
      fields: [{ name: "password", label: t("lblPassword"), autocomplete: "current-password" }],
      submitLabel: t("btnUnlock"),
      action: (v) => call({ password: v.password }),
    });
  }
}

// The pause: Continue unlocks once the phrase is retyped (no pasting) or the wait is over. The
// background checks the same, this only enables the button.
async function pauseDialog(call) {
  const ch = await send("startChallenge");
  const offset = ch.now - Date.now();
  const content = document.createElement("div");
  content.className = "pause";
  const phrase = document.createElement("p");
  phrase.className = "phrase";
  phrase.textContent = ch.phrase;
  const wait = document.createElement("p");
  wait.className = "hint";
  wait.setAttribute("role", "timer");
  content.append(phrase, wait);
  return formDialog({
    title: t("dlgPauseTitle"),
    text: t("dlgPauseText"),
    content,
    // Optional: once the wait is over, an empty field must submit (Continue is enabled by setup).
    fields: [{ name: "text", label: t("lblRetype"), type: "text", noPaste: true, optional: true }],
    submitLabel: t("btnUnlock"),
    action: (v) => call({ unlock: { id: ch.id, text: v.text } }),
    setup({ inputs, submit }) {
      const refresh = () => {
        const left = ch.readyAt - (Date.now() + offset);
        wait.textContent = left > 0 ? t("pauseWait", formatRemaining(left)) : t("pauseReady");
        submit.disabled = !(left <= 0 || FG.challenge.phraseMatches(inputs[0].value, ch.phrase));
      };
      inputs[0].addEventListener("input", refresh);
      const id = setInterval(refresh, 1000);
      refresh();
      return { cleanup: () => clearInterval(id), refresh };
    },
  });
}

function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// Ticks a countdown text node until `end`; calls onDone once it reaches zero.
// Optional onTick(left) runs on every tick (e.g. to move a progress ring).
// state.now comes from the background clock, so the offset handles any skew.
function startCountdown(el, state, onDone, end = state.timerEnd, onTick) {
  if (!end) return null;
  const offset = state.now - Date.now();
  const tick = () => {
    const left = end - (Date.now() + offset);
    el.textContent = formatRemaining(left);
    if (onTick) onTick(left);
    if (left <= 0) {
      clearInterval(id);
      if (onDone) onDone();
    }
  };
  const id = setInterval(tick, 1000);
  tick();
  return id;
}

const PHASE_KEY = { work: "phaseWork", break: "phaseBreak", longBreak: "phaseLongBreak" };

// "Work 2/4" for the current pomodoro phase, or "" when no pomodoro runs.
function phaseLabel(status) {
  return status ? t(PHASE_KEY[status.phase], status.cycle, status.cycles) : "";
}

// Elapsed share of the current pomodoro phase, 0..1.
function phaseProgress(status, left) {
  if (!status) return 0;
  const length = status.phaseEnd - status.phaseStart;
  if (!(length > 0)) return 0;
  return Math.min(1, Math.max(0, 1 - left / length));
}

// The original address from a block page URL: "?url=" when the background redirects a tab,
// "#<url>" when a Chromium redirect rule does (see src/dnr.js). "" if there is none.
function blockedTarget(href) {
  try {
    const url = new URL(href);
    return url.searchParams.get("url") || url.hash.slice(1);
  } catch {
    return "";
  }
}

function showMessage(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", isError);
}

// Calls fn (debounced) whenever settings change anywhere: another page, the popup, a phase.
function onSettingsChanged(fn) {
  let pending = null;
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    clearTimeout(pending);
    pending = setTimeout(fn, 50);
  });
}

async function syncLocale(lang) {
  if (!FG.i18n.loadLocale || !(await FG.i18n.loadLocale(lang))) return false;
  FG.i18n.applyI18n(document);
  return true;
}

if (typeof document !== "undefined" && document.querySelector) FG.i18n.applyI18n(document);
