// The ship page's DOM code (ship-page/ship-ui.js), run against a small fake DOM: no DOM library in the workspace, and
// the page touches only getElementById, textContent, hidden, disabled, href, value and click listeners.
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { SHIP_PAGE_DIR } from "./ship-page.js";

interface Ui {
  start(env: unknown): string;
  GITHUB_CHECK_TIMEOUT_MS: number;
}
const ui = (await import(pathToFileURL(`${SHIP_PAGE_DIR}ship-ui.js`).href)) as Ui;

const NOW = Date.parse("2026-12-02T12:00:00Z");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "f".repeat(40);
const REPO = "anlinguist/numu-know";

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

interface Reply {
  status: number;
  body?: unknown;
}

function page(opts: { route?: string; framed?: boolean; origin?: string; iat?: number; replies?: Record<string, Reply | Promise<Reply>> } = {}) {
  const els = new Map<string, El>();
  const el = (id: string) => {
    if (!els.has(id)) {
      const e = new El();
      // As in index.html: the confirm button and the warnings start disabled/hidden.
      if (id === "confirm") e.disabled = true;
      if (["details", "head-warning", "new-commit", "gh-warning", "result"].includes(id)) e.hidden = true;
      els.set(id, e);
    }
    return els.get(id)!;
  };
  const timers: Array<() => void> = [];
  const fetched: string[] = [];
  const gets: Array<{ resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  const self = {};
  const q = new URLSearchParams({ v: "1", repo: REPO, pr: "12", sha: SHA, iat: String(opts.iat ?? NOW / 1000 - 30), nonce: "n".repeat(32) });
  const env = {
    window: { top: opts.framed ? {} : self, self, PublicKeyCredential: function PublicKeyCredential() {} },
    document: { getElementById: el, body: { dataset: { route: opts.route ?? "confirm" } } },
    location: { origin: opts.origin ?? "https://ship.globalhost.ai", hash: `#${q}`, search: "" },
    navigator: {
      credentials: {
        get: () => new Promise((resolve, reject) => gets.push({ resolve, reject })),
      },
    },
    fetch: async (url: string) => {
      fetched.push(url);
      const reply = await (opts.replies?.[url] ?? { status: 404 });
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
    },
    now: () => NOW,
    setTimeout: (f: () => void, ms: number) => {
      expect(ms).toBe(ui.GITHUB_CHECK_TIMEOUT_MS);
      timers.push(f);
    },
    random: (a: Uint8Array) => a,
  };
  return { env, el, timers, fetched, gets, result: () => ui.start(env) };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
/** Waits (by event-loop turns, not a fixed delay) until `cond` holds: Web Crypto's digest resolves off the main loop. */
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
};
const pullUrl = `https://api.github.com/repos/${REPO}/pulls/12`;
const commitUrl = `https://api.github.com/repos/${REPO}/commits/${SHA}`;
const pullReply = (head: string): Reply => ({ status: 200, body: { title: "Add \u202eevil\u200b thing", head: { sha: head } } });
const commitReply = (date: string): Reply => ({ status: 200, body: { commit: { committer: { date }, message: "Fix the thing\u202e\n\nbody" } } });

describe("ship page UI: refusing to run", () => {
  it("inside a frame: refuses and attaches no handler", () => {
    const p = page({ framed: true });
    expect(p.result()).toBe("refused");
    expect(p.el("msg").textContent).toContain("inside a frame");
    expect(p.el("confirm").disabled).toBe(true);
    expect(p.el("confirm").listeners).toHaveLength(0);
    expect(p.fetched).toEqual([]);
  });

  it("on another origin: refuses and attaches no handler", () => {
    for (const origin of ["https://mcp.globalhost.ai", "https://anlinguist.github.io", "http://ship.globalhost.ai"]) {
      const p = page({ origin });
      expect(p.result()).toBe("refused");
      expect(p.el("msg").textContent).toContain("only works at https://ship.globalhost.ai");
      expect(p.el("confirm").listeners).toHaveLength(0);
    }
  });

  it("with an expired link: refuses and attaches no handler", () => {
    const p = page({ iat: NOW / 1000 - 601 });
    expect(p.result()).toBe("refused");
    expect(p.el("msg").textContent).toContain("expired");
    expect(p.el("confirm").disabled).toBe(true);
    expect(p.el("confirm").listeners).toHaveLength(0);
  });
});

describe("ship page UI: the GitHub cross-check", () => {
  it("shows the link's repo, PR and full SHA, keeps the button disabled until GitHub answers, then enables it", async () => {
    const p = page({ replies: { [pullUrl]: pullReply(SHA), [commitUrl]: commitReply("2026-12-01T09:00:00Z") } });
    expect(p.result()).toBe("confirm");
    expect([p.el("repo").textContent, p.el("pr").textContent, p.el("sha").textContent]).toEqual([REPO, "#12", SHA]);
    expect(p.el("confirm").disabled).toBe(true);
    await p.el("confirm").click();
    expect(p.gets).toHaveLength(0);
    await flush();
    expect(p.el("confirm").disabled).toBe(false);
    expect(p.el("title").textContent).toBe("Add  evil  thing");
    expect(p.el("commit-msg").textContent).toBe("Fix the thing ");
    expect(p.el("commit-time").textContent).toBe("2026-12-01T09:00:00.000Z");
    expect(p.el("head-check").textContent).toContain("same head");
    expect(p.el("new-commit").hidden).toBe(true);
    expect(p.el("gh-warning").hidden).toBe(true);
  });

  it("warns when the head commit is newer than 15 minutes", async () => {
    const p = page({ replies: { [pullUrl]: pullReply(SHA), [commitUrl]: commitReply("2026-12-02T11:50:00Z") } });
    p.result();
    await flush();
    expect(p.el("new-commit").hidden).toBe(false);
    expect(p.el("new-commit").textContent).toContain("This commit is new");
    expect(p.el("confirm").disabled).toBe(false);
  });

  it("a private repo (404): a visible warning, then the button is enabled", async () => {
    const p = page({ replies: {} });
    p.result();
    await flush();
    expect(p.el("gh-warning").hidden).toBe(false);
    expect(p.el("gh-warning").textContent).toBe("Couldn't check this against GitHub. Compare the PR number with the one you asked to ship.");
    expect(p.el("confirm").disabled).toBe(false);
  });

  it("GitHub slower than the timeout: the warning shows and the button is enabled", async () => {
    let answer!: (r: Reply) => void;
    const p = page({ replies: { [pullUrl]: new Promise<Reply>((r) => (answer = r)) } });
    p.result();
    expect(p.el("confirm").disabled).toBe(true);
    p.timers.forEach((t) => t());
    expect(p.el("gh-warning").hidden).toBe(false);
    expect(p.el("confirm").disabled).toBe(false);
    // A late mismatch still blocks.
    answer(pullReply(OTHER));
    await flush();
    expect(p.el("head-warning").hidden).toBe(false);
    expect(p.el("confirm").disabled).toBe(true);
  });

  it("a head mismatch disables the button for good: the timeout doesn't enable it, and neither does a failed confirm", async () => {
    // Already blocked before any click.
    const blocked = page({ replies: { [pullUrl]: pullReply(OTHER) } });
    blocked.result();
    await flush();
    blocked.timers.forEach((t) => t());
    expect(blocked.el("head-warning").textContent).toContain("different head");
    expect(blocked.el("confirm").disabled).toBe(true);
    await blocked.el("confirm").click();
    expect(blocked.gets).toHaveLength(0);

    // Blocked while a confirm is in flight, which then fails.
    let answer!: (r: Reply) => void;
    const racing = page({ replies: { [pullUrl]: new Promise<Reply>((r) => (answer = r)) } });
    racing.result();
    racing.timers.forEach((t) => t());
    const clicking = racing.el("confirm").click();
    await until(() => racing.gets.length === 1);
    answer(pullReply(OTHER));
    await flush();
    racing.gets[0]!.reject(Object.assign(new Error("cancelled"), { name: "NotAllowedError" }));
    await clicking;
    expect(racing.el("msg").textContent).toContain("NotAllowedError");
    expect(racing.el("confirm").disabled).toBe(true);
    await racing.el("confirm").click();
    expect(racing.gets).toHaveLength(1);
  });
});
