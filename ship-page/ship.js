// The ship page's DOM glue (ADR-0025 §4). Everything shown is set with textContent; nothing is parsed as HTML. The
// logic, including the challenge, is in ship-core.js.
import {
  CONFIRM_ENDPOINTS,
  confirmShip,
  freshness,
  linkParams,
  parseShipParams,
  passkeyFromRegistration,
  plainText,
  registrationOptions,
  SHIP_ORIGIN,
} from "./ship-core.js";

const $ = (id) => document.getElementById(id);
const say = (text) => {
  $("msg").textContent = text;
};
const show = (id, on = true) => {
  $(id).hidden = !on;
};

function fatal(text) {
  say(text);
  for (const id of ["confirm", "register"]) {
    const b = $(id);
    if (b) b.disabled = true;
  }
}

function start() {
  // Never inside a frame: a page that frames this one could dress up what the owner is approving.
  if (window.top !== window.self) return fatal("This page refuses to run inside a frame.");
  if (location.origin !== SHIP_ORIGIN) return fatal(`This page only works at ${SHIP_ORIGIN}.`);
  if (!window.PublicKeyCredential || !navigator.credentials) return fatal("This browser doesn't support passkeys.");
  const route = document.body.dataset.route;
  if (route === "confirm") return startConfirm();
  if (route === "register") return startRegister();
  return fatal("Unknown page.");
}

// ---- confirm -----------------------------------------------------------------------------------------------------------

async function showPullFromGitHub(p) {
  // Public repos only: GitHub's public API, read without credentials. A private repo answers 404, which is fine: the
  // repo, PR and SHA above are what's signed.
  try {
    const r = await fetch(`https://api.github.com/repos/${p.repo}/pulls/${p.pr}`, {
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { accept: "application/vnd.github+json" },
    });
    if (!r.ok) {
      $("title").textContent = r.status === 404 ? "(not visible: a private repo, or no such PR)" : `(GitHub answered HTTP ${r.status})`;
      return;
    }
    const j = await r.json();
    $("title").textContent = typeof j?.title === "string" ? plainText(j.title) : "(no title)";
    const head = j?.head?.sha;
    if (typeof head === "string" && head !== p.sha) {
      $("head-warning").textContent = `GitHub reports a different head for this PR (${plainText(head, 40)}). Don't confirm. If you just pushed, wait a minute and reload.`;
      show("head-warning");
      $("confirm").disabled = true;
    } else if (head === p.sha) {
      $("head-check").textContent = "GitHub reports this same head for the PR.";
    }
  } catch {
    $("title").textContent = "(couldn't reach GitHub)";
  }
}

function startConfirm() {
  const parsed = parseShipParams(linkParams(location.hash, location.search));
  if (!parsed.ok) return fatal(`${parsed.error} Ask for ship again.`);
  const p = parsed.value;
  $("repo").textContent = p.repo;
  $("pr").textContent = `#${p.pr}`;
  $("sha").textContent = p.sha;
  $("issued").textContent = new Date(p.iat * 1000).toISOString();
  $("endpoint").textContent = p.endpoint;
  const link = $("pr-link");
  link.href = `https://github.com/${p.repo}/pull/${p.pr}`;
  link.textContent = `github.com/${p.repo}/pull/${p.pr}`;
  show("details");
  const fresh = freshness(p.iat, Math.floor(Date.now() / 1000));
  if (fresh !== "ok") return fatal(fresh === "expired" ? "This ship link has expired. Ask for ship again." : "This ship link's time is in the future. Check this device's clock.");
  void showPullFromGitHub(p);
  $("confirm").addEventListener("click", async () => {
    const button = $("confirm");
    button.disabled = true;
    say("Waiting for your passkey…");
    try {
      const r = await confirmShip({ params: p, nowS: Math.floor(Date.now() / 1000), credentials: navigator.credentials, fetch: (u, i) => fetch(u, i) });
      say(r.message);
      if (r.done) button.remove();
      else button.disabled = false;
    } catch (e) {
      say(`The passkey check didn't complete (${plainText(e?.name ?? "error", 40)}).`);
      button.disabled = false;
    }
  });
}

// ---- register ----------------------------------------------------------------------------------------------------------

function startRegister() {
  $("endpoints").textContent = CONFIRM_ENDPOINTS.join(", ");
  $("register").addEventListener("click", async () => {
    const button = $("register");
    button.disabled = true;
    say("Waiting for your passkey…");
    try {
      const cred = await navigator.credentials.create(registrationOptions((a) => crypto.getRandomValues(a)));
      const key = await passkeyFromRegistration(cred.response.attestationObject, cred.rawId);
      $("cred-id").textContent = key.id;
      $("jwk").value = JSON.stringify([key]);
      show("result");
      say("Passkey created. Copy the value below.");
    } catch (e) {
      say(e instanceof Error && e.name === "Error" ? e.message : `Registration didn't complete (${plainText(e?.name ?? "error", 40)}).`);
      button.disabled = false;
    }
  });
}

start();
