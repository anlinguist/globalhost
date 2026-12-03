// The share page's DOM code (ADR-0026 §3). Everything shown is set with textContent (or a textarea's value); nothing
// is parsed as HTML. The logic, including the challenge, is in share-core.js. `start` takes the browser's globals as
// arguments, so packages/mcp/test/share-ui.test.ts can run it against a small fake DOM; share.js calls it with the real
// ones. It never reads window.opener and takes no return URL: whatever opened it (a Claude chat, the G.Host app's
// in-app sheet) gets nothing back from it.
import { confirmShare, fragmentOf, freshness, guestLinks, lifetimeText, parseShareLink, plainText, SHARE_CONFIRM_ENDPOINT, SHARE_MAX_LIFETIME_S, SHIP_ORIGIN, splitEmail } from "./share-core.js";

/**
 * @param {{ window: any, document: any, location: { origin: string, hash: string }, navigator: any,
 *   fetch: (u: string, i?: any) => Promise<any>, now: () => number }} env
 */
export function start(env) {
  const { document } = env;
  const $ = (id) => document.getElementById(id);
  const say = (text) => {
    $("msg").textContent = text;
  };
  const fatal = (text) => {
    say(text);
    $("confirm").disabled = true;
    return "refused";
  };
  // Never inside a frame: a page that frames this one could dress up what the owner is approving.
  if (env.window.top !== env.window.self) return fatal("This page refuses to run inside a frame.");
  if (env.location.origin !== SHIP_ORIGIN) return fatal(`This page only works at ${SHIP_ORIGIN}.`);
  if (!env.window.PublicKeyCredential || !env.navigator.credentials) return fatal("This browser doesn't support passkeys.");
  if (document.body.dataset.route !== "share") return fatal("Unknown page.");

  const parsed = parseShareLink(fragmentOf(env.location.hash));
  if (!parsed.ok) return fatal(`${parsed.error} Ask for the share again.`);
  const link = parsed.value;
  const nowS = () => Math.floor(env.now() / 1000);

  const { local, domain } = splitEmail(link.email);
  $("email-local").textContent = local;
  $("email-domain").textContent = domain;
  $("domain").textContent = domain;
  $("hosts").textContent = link.hosts.join("\n");
  $("repo").textContent = link.repo;
  $("pr").textContent = `#${link.pr}`;
  const prLink = $("pr-link");
  prLink.href = `https://github.com/${link.repo}/pull/${link.pr}`;
  prLink.textContent = `github.com/${link.repo}/pull/${link.pr}`;
  const until = new Date(link.exp * 1000).toLocaleString();
  $("expiry").textContent =
    link.exp - link.iat === SHARE_MAX_LIFETIME_S
      ? `Until PR #${link.pr} closes, at most 30 days: ends by ${until} (this device's time) at the latest.`
      : `${until} (this device's time), ${lifetimeText(link.iat, link.exp)} from when the link was made, or sooner if PR #${link.pr} closes.`;
  $("follows").textContent = `The share follows PR #${link.pr}: the guest sees each new push to it until the share ends.`;
  $("issued").textContent = new Date(link.iat * 1000).toISOString();
  $("endpoint").textContent = SHARE_CONFIRM_ENDPOINT;
  $("details").hidden = false;

  const fresh = freshness(link.iat, nowS());
  if (fresh !== "ok") return fatal(fresh === "expired" ? "This share link has expired. Ask for the share again." : "This share link's time is in the future. Check this device's clock.");

  const button = $("confirm");
  button.disabled = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    say("Waiting for your passkey…");
    try {
      const r = await confirmShare({ link, nowS: nowS(), credentials: env.navigator.credentials, fetch: env.fetch });
      say(r.message);
      if (r.done) {
        button.remove();
        // Built from the hosts the passkey signed, never from the server's reply.
        $("links").value = guestLinks(link.hosts).join("\n");
        $("result").hidden = false;
      } else button.disabled = false;
    } catch (e) {
      say(`The passkey check didn't complete (${plainText(e?.name ?? "error", 40)}).`);
      button.disabled = false;
    }
  });
  return "share";
}
