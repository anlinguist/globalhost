// The ship page's DOM code (ADR-0025 §4). Everything shown is set with textContent; nothing is parsed as HTML. The
// logic, including the challenge, is in ship-core.js. `start` takes the browser's globals as arguments, so
// packages/mcp/test/ship-ui.test.ts can run it against a small fake DOM; ship.js calls it with the real ones.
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

/** How long the confirm button waits for GitHub's answer before it's enabled anyway (with a warning). */
export const GITHUB_CHECK_TIMEOUT_MS = 4000;
/** A head commit newer than this gets a warning: did the owner expect a change since they last looked? */
export const NEW_COMMIT_S = 15 * 60;
const COULDNT_CHECK = "Couldn't check this against GitHub. Compare the PR number with the one you asked to ship.";

/**
 * @param {{ window: any, document: any, location: { origin: string, hash: string, search: string }, navigator: any,
 *   fetch: (u: string, i?: any) => Promise<any>, now: () => number, setTimeout: (f: () => void, ms: number) => unknown,
 *   random: (a: Uint8Array) => Uint8Array }} env
 */
export function start(env) {
  const { document } = env;
  const $ = (id) => document.getElementById(id);
  const say = (text) => {
    $("msg").textContent = text;
  };
  const fatal = (text) => {
    say(text);
    for (const id of ["confirm", "register"]) {
      const b = $(id);
      if (b) b.disabled = true;
    }
    return "refused";
  };
  // Never inside a frame: a page that frames this one could dress up what the owner is approving.
  if (env.window.top !== env.window.self) return fatal("This page refuses to run inside a frame.");
  if (env.location.origin !== SHIP_ORIGIN) return fatal(`This page only works at ${SHIP_ORIGIN}.`);
  if (!env.window.PublicKeyCredential || !env.navigator.credentials) return fatal("This browser doesn't support passkeys.");
  const route = document.body.dataset.route;
  if (route === "confirm") return startConfirm(env, $, say, fatal);
  if (route === "register") return startRegister(env, $, say);
  return fatal("Unknown page.");
}

function startConfirm(env, $, say, fatal) {
  const parsed = parseShipParams(linkParams(env.location.hash, env.location.search));
  if (!parsed.ok) return fatal(`${parsed.error} Ask for ship again.`);
  const p = parsed.value;
  const nowS = () => Math.floor(env.now() / 1000);
  $("repo").textContent = p.repo;
  $("pr").textContent = `#${p.pr}`;
  $("sha").textContent = p.sha;
  $("issued").textContent = new Date(p.iat * 1000).toISOString();
  $("endpoint").textContent = p.endpoint;
  const link = $("pr-link");
  link.href = `https://github.com/${p.repo}/pull/${p.pr}`;
  link.textContent = `github.com/${p.repo}/pull/${p.pr}`;
  $("details").hidden = false;
  const fresh = freshness(p.iat, nowS());
  if (fresh !== "ok") return fatal(fresh === "expired" ? "This ship link has expired. Ask for ship again." : "This ship link's time is in the future. Check this device's clock.");

  const button = $("confirm");
  // `blocked` is set when GitHub contradicts the link; nothing clears it, so no later failure path re-enables the button.
  const state = { blocked: false, settled: false };
  button.disabled = true;
  const block = (text) => {
    state.blocked = true;
    button.disabled = true;
    const w = $("head-warning");
    w.textContent = text;
    w.hidden = false;
  };
  const settle = (warning) => {
    if (state.settled) return;
    state.settled = true;
    if (warning) {
      const w = $("gh-warning");
      w.textContent = warning;
      w.hidden = false;
    }
    if (!state.blocked) button.disabled = false;
  };
  env.setTimeout(() => settle(COULDNT_CHECK), GITHUB_CHECK_TIMEOUT_MS);
  void checkGitHub(env, p, $, block, nowS).then((r) => settle(r === "ok" ? null : COULDNT_CHECK), () => settle(COULDNT_CHECK));

  button.addEventListener("click", async () => {
    if (state.blocked || !state.settled) return;
    button.disabled = true;
    say("Waiting for your passkey…");
    try {
      const r = await confirmShip({ params: p, nowS: nowS(), credentials: env.navigator.credentials, fetch: env.fetch });
      say(r.message);
      if (r.done) button.remove();
      else button.disabled = state.blocked;
    } catch (e) {
      say(`The passkey check didn't complete (${plainText(e?.name ?? "error", 40)}).`);
      button.disabled = state.blocked;
    }
  });
  return "confirm";
}

async function getJson(env, url) {
  const r = await env.fetch(url, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", headers: { accept: "application/vnd.github+json" } });
  if (!r.ok) return { ok: false, status: r.status };
  return { ok: true, body: await r.json() };
}

/**
 * Public repos only: GitHub's public API, read without credentials. A private repo answers 404 and gets a visible
 * "couldn't check" warning. Returns "ok" when GitHub could be read (whatever it said), else "unchecked".
 */
async function checkGitHub(env, p, $, block, nowS) {
  const pull = await getJson(env, `https://api.github.com/repos/${p.repo}/pulls/${p.pr}`);
  if (!pull.ok) {
    $("title").textContent = pull.status === 404 ? "(not visible: a private repo, or no such PR)" : `(GitHub answered HTTP ${pull.status})`;
    return "unchecked";
  }
  $("title").textContent = typeof pull.body?.title === "string" ? plainText(pull.body.title) : "(no title)";
  const head = pull.body?.head?.sha;
  if (typeof head === "string" && head !== p.sha) {
    block(`GitHub reports a different head for this PR (${plainText(head, 40)}). Don't confirm. If you just pushed, wait a minute and reload.`);
    return "ok";
  }
  if (head === p.sha) $("head-check").textContent = "GitHub reports this same head for the PR.";
  const commit = await getJson(env, `https://api.github.com/repos/${p.repo}/commits/${p.sha}`);
  if (!commit.ok) return "unchecked";
  const when = commit.body?.commit?.committer?.date;
  const message = commit.body?.commit?.message;
  const ms = typeof when === "string" ? Date.parse(when) : NaN;
  $("commit-time").textContent = Number.isNaN(ms) ? "(unknown)" : new Date(ms).toISOString();
  $("commit-msg").textContent = typeof message === "string" ? plainText(message.split("\n")[0] ?? "", 200) : "(none)";
  if (!Number.isNaN(ms) && nowS() - ms / 1000 < NEW_COMMIT_S) {
    const w = $("new-commit");
    w.textContent = "This commit is new. Did you expect a change since you last looked at this PR?";
    w.hidden = false;
  }
  return "ok";
}

function startRegister(env, $, say) {
  $("endpoints").textContent = CONFIRM_ENDPOINTS.join(", ");
  const button = $("register");
  button.addEventListener("click", async () => {
    button.disabled = true;
    say("Waiting for your passkey…");
    try {
      const cred = await env.navigator.credentials.create(registrationOptions(env.random));
      const key = await passkeyFromRegistration(cred.response.attestationObject, cred.rawId);
      $("cred-id").textContent = key.id;
      $("jwk").value = JSON.stringify([key]);
      $("result").hidden = false;
      say("Passkey created. Copy the value below.");
    } catch (e) {
      say(e instanceof Error && e.name === "Error" ? e.message : `Registration didn't complete (${plainText(e?.name ?? "error", 40)}).`);
      button.disabled = false;
    }
  });
  return "register";
}
