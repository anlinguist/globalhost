// The share page's DOM code (ship-page/share/share-ui.js), run against a small fake DOM (as ship-ui.test.ts does): it
// touches only getElementById, textContent, hidden, disabled, href, value and click listeners.
import { pathToFileURL } from "node:url";
import { buildShareLinkFragment } from "@globalhost/core";
import { describe, expect, it } from "vitest";
import { SHARE_DIR } from "./share-page.js";

const ui = (await import(pathToFileURL(`${SHARE_DIR}share-ui.js`).href)) as { start(env: unknown): string };

const NOW = Date.parse("2026-12-03T12:00:00Z");
const WEB = "numu-know-web-pr-12-share.globalhost.ai";
const API = "numu-know-api-pr-12-share.globalhost.ai";

class El {
  textContent = "";
  hidden = false;
  disabled = false;
  href = "";
  value = "";
  removed = false;
  listeners: Array<() => Promise<void> | void> = [];
  addEventListener(type: string, fn: () => Promise<void> | void) {
    if (type === "click") this.listeners.push(fn);
  }
  remove() {
    this.removed = true;
  }
  async click() {
    if (this.disabled) return;
    for (const l of this.listeners) await l();
  }
}

function page(opts: { framed?: boolean; origin?: string; hash?: string; iatAgo?: number; days?: number; reply?: { status: number; body: unknown }; route?: string } = {}) {
  const els = new Map<string, El>();
  const el = (id: string) => {
    if (!els.has(id)) {
      const e = new El();
      if (id === "confirm") e.disabled = true;
      if (["details", "result"].includes(id)) e.hidden = true;
      els.set(id, e);
    }
    return els.get(id)!;
  };
  const iat = Math.floor(NOW / 1000) - (opts.iatAgo ?? 30);
  const frag = buildShareLinkFragment({ epoch: 1, repo: "anlinguist/numu-know", pr: 12, hosts: [API, WEB], email: "guest@mail.example.com", iat, exp: iat + (opts.days ?? 30) * 86400, nonce: "n".repeat(32) });
  const posted: string[] = [];
  const self = {};
  const env = {
    window: { top: opts.framed ? {} : self, self, PublicKeyCredential: function PublicKeyCredential() {} },
    document: { getElementById: el, body: { dataset: { route: opts.route ?? "share" } } },
    location: { origin: opts.origin ?? "https://ship.globalhost.ai", hash: opts.hash ?? `#${frag}` },
    navigator: {
      credentials: {
        get: async () => ({
          id: "cred",
          rawId: new Uint8Array([1]).buffer,
          type: "public-key",
          response: { clientDataJSON: new Uint8Array([1]).buffer, authenticatorData: new Uint8Array([1]).buffer, signature: new Uint8Array([1]).buffer, userHandle: null },
        }),
      },
    },
    fetch: async (url: string) => {
      posted.push(url);
      const r = opts.reply ?? { status: 200, body: { message: "Shared.", done: true } };
      return { ok: r.status < 300, status: r.status, json: async () => r.body };
    },
    now: () => NOW,
  };
  return { el, posted, result: () => ui.start(env) };
}

describe("share page UI", () => {
  it("shows the email with its domain apart, each host, the expiry, the follow-the-PR line, then enables the button", () => {
    const p = page();
    expect(p.result()).toBe("share");
    expect(p.el("email-local").textContent).toBe("guest");
    expect(p.el("email-domain").textContent).toBe("mail.example.com");
    expect(p.el("domain").textContent).toBe("mail.example.com");
    expect(p.el("hosts").textContent).toBe(`${API}\n${WEB}`);
    expect(p.el("expiry").textContent).toContain("Until PR #12 closes, at most 30 days");
    expect(p.el("follows").textContent).toBe("The share follows PR #12: the guest sees each new push to it until the share ends.");
    expect(p.el("pr-link").href).toBe("https://github.com/anlinguist/numu-know/pull/12");
    expect(p.el("endpoint").textContent).toBe("https://mcp.globalhost.ai/share/confirm");
    expect(p.el("details").hidden).toBe(false);
    expect(p.el("confirm").disabled).toBe(false);
  });

  it("shows an explicit expiry when one was chosen", () => {
    const p = page({ days: 2 });
    p.result();
    expect(p.el("expiry").textContent).toContain("2 days from when the link was made");
  });

  it("on success shows the guest links built from the signed hosts, and removes the button", async () => {
    const p = page();
    p.result();
    await p.el("confirm").click();
    expect(p.posted).toEqual(["https://mcp.globalhost.ai/share/confirm"]);
    expect(p.el("msg").textContent).toBe("Shared.");
    expect(p.el("confirm").removed).toBe(true);
    expect(p.el("links").value).toBe(`https://${API}/\nhttps://${WEB}/`);
    expect(p.el("result").hidden).toBe(false);
  });

  it("shows the server's fixed error and keeps the button for a retry", async () => {
    const p = page({ reply: { status: 409, body: { message: "This share link is for another share epoch. Ask for the share again." } } });
    p.result();
    await p.el("confirm").click();
    expect(p.el("msg").textContent).toContain("another share epoch");
    expect(p.el("result").hidden).toBe(true);
    expect(p.el("confirm").disabled).toBe(false);
  });

  it.each([
    ["framed", { framed: true }, "inside a frame"],
    ["on another origin", { origin: "https://mcp.globalhost.ai" }, "only works at"],
    ["with no fragment", { hash: "" }, "Ask for the share again"],
    ["with an extra field", { hash: `#${"v=1"}&zz=1` }, "unexpected field"],
    ["expired", { iatAgo: 601 }, "expired"],
    ["another route", { route: "confirm" }, "Unknown page"],
  ])("refuses to run %s", (_n, o, text) => {
    const p = page(o);
    expect(p.result()).toBe("refused");
    expect(p.el("msg").textContent).toContain(text);
    expect(p.el("confirm").disabled).toBe(true);
  });
});
