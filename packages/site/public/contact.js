// The contact form. Nothing from another origin loads until the visitor reaches for the form: only then does the page
// ask /api/contact for the Turnstile sitekey and load Turnstile's script. The message is POSTed as JSON to the same
// endpoint (packages/site/src/contact.ts), which verifies the Turnstile token before it sends any email.
const ENDPOINT = "/api/contact";
const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
// How long Send waits for the spam check to hand over a token before asking the visitor to try again.
const TOKEN_WAIT_MS = 10_000;

const MESSAGES = {
  invalid: "Check the highlighted fields and try again.",
  challenge: "The spam check didn't pass. Send again to retry it.",
  "challenge-unreachable": "The spam check couldn't be reached. Try again in a moment.",
  "too-large": "That message is too long.",
  unavailable: "The form isn't switched on yet.",
  send: "The message couldn't be sent. Try again in a moment.",
  waiting: "The spam check hasn't finished. If a checkbox appeared above, tick it, then send again.",
};
const FALLBACK = "Something went wrong. Try again in a moment.";

const form = document.getElementById("contact-form");
const status = document.getElementById("contact-status");
const button = document.getElementById("contact-send");
const check = document.getElementById("contact-check");

let token = "";
let widget = null;
/** "off": the server has no sitekey. Otherwise the form is usable (once `widget` is set). */
let state = "idle";
let starting = null;
let script = null;
/** Resolvers waiting for the next token (or for the widget to report an error). */
let waiters = [];

function say(text, kind = "") {
  status.textContent = text;
  status.className = kind;
}

function setToken(value) {
  token = value;
  for (const done of waiters) done();
  waiters = [];
}

/** Turnstile's script, loaded once; a failed load can be retried. */
function loadTurnstile() {
  script ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();
      script = null;
      reject(new Error("turnstile"));
    };
    document.head.append(s);
  });
  return script;
}

/** Runs once, the first time the visitor focuses or touches the form; later calls wait for that same run. */
function start() {
  starting ??= prepare();
  return starting;
}

async function prepare() {
  try {
    const resp = await fetch(ENDPOINT, { headers: { accept: "application/json" } });
    const { sitekey } = await resp.json();
    if (typeof sitekey !== "string" || sitekey === "") {
      state = "off";
      button.disabled = true;
      say(MESSAGES.unavailable);
      return;
    }
    await loadTurnstile();
    widget = window.turnstile.render(check, {
      sitekey,
      theme: "auto",
      appearance: "interaction-only",
      callback: (t) => setToken(t),
      "expired-callback": () => setToken(""),
      "error-callback": () => setToken(""),
    });
  } catch {
    // Let the next focus or submit try again.
    starting = null;
    say(MESSAGES["challenge-unreachable"], "error");
  }
}

/** Resolves when a token is in hand, the widget reports an error, or the wait runs out. */
function tokenReady() {
  if (token !== "") return Promise.resolve();
  return new Promise((resolve) => {
    waiters.push(resolve);
    setTimeout(resolve, TOKEN_WAIT_MS);
  });
}

function markFields(fields) {
  for (const el of form.querySelectorAll("[aria-invalid]")) el.removeAttribute("aria-invalid");
  let first = null;
  for (const name of fields) {
    const el = form.elements.namedItem(name);
    if (el instanceof HTMLElement) {
      el.setAttribute("aria-invalid", "true");
      first ??= el;
    }
  }
  first?.focus();
}

function localProblems(data) {
  const fields = [];
  if (data.name.trim() === "") fields.push("name");
  if (!/^\S+@\S+\.\S+$/.test(data.email)) fields.push("email");
  if (data.message.trim().length < 10) fields.push("message");
  return fields;
}

async function submit(event) {
  event.preventDefault();
  if (button.disabled) return;
  const data = {
    name: form.elements.namedItem("name").value,
    email: form.elements.namedItem("email").value.trim(),
    message: form.elements.namedItem("message").value,
  };
  const problems = localProblems(data);
  markFields(problems);
  if (problems.length > 0) return say(MESSAGES.invalid, "error");

  button.disabled = true;
  say("Sending…");
  let outcome = { error: "network" };
  try {
    await start();
    if (state === "off") return;
    if (widget === null) {
      outcome = { error: "challenge-unreachable" };
    } else {
      await tokenReady();
      if (token === "") {
        outcome = { error: "waiting" };
      } else {
        const resp = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ ...data, token }),
        });
        outcome = await resp.json();
      }
    }
  } catch {
    // Reported below.
  }
  if (outcome.ok === true) {
    form.reset();
    for (const el of form.querySelectorAll("input, textarea, button")) el.disabled = true;
    check.hidden = true;
    return say("Thanks. Your message was sent.", "sent");
  }
  button.disabled = false;
  if (outcome.error === "invalid" && Array.isArray(outcome.fields)) markFields(outcome.fields);
  say(MESSAGES[outcome.error] ?? FALLBACK, "error");
  // A token is good for one try: once it has been sent, get a fresh one for the next.
  if (outcome.error !== "waiting" && widget !== null) {
    token = "";
    try {
      window.turnstile.reset(widget);
    } catch {
      // The next Send reports that the check hasn't finished.
    }
  }
}

if (form && status && button && check) {
  form.addEventListener("focusin", start, { once: true });
  form.addEventListener("pointerdown", start, { once: true });
  form.addEventListener("submit", submit);
}
