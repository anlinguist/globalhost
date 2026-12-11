// The structured screens (model.ts, view.ts; ADR-0030 §5): the structured copy is checked field by field, untrusted
// text is marked and shown as text only, and the actions fit the item. The fake DOM has no HTML sinks.
import { describe, expect, it } from "vitest";
import { classify, groupInbox, itemActions, parseInbox, parseItem, parseShares, text, type Inbox, type InboxItem, type Item } from "../src/client/model.js";
import { renderMarkdown } from "../src/client/markdown.js";
import { inboxView, itemView, shortDate, textInline } from "../src/client/view.js";
import { doc, type FakeElement } from "./fakedom.js";
import { HOSTILE_TITLE, SAMPLE_INBOX, SAMPLE_ITEM } from "./sample.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const inbox = () => parseInbox(clone(SAMPLE_INBOX))!;
const item = (patch: (i: typeof SAMPLE_ITEM) => void = () => {}) => {
  const raw = clone(SAMPLE_ITEM);
  patch(raw);
  return parseItem(raw)!;
};

/** Each ends in a token the app never writes, so it can be searched for in attributes and labels. */
const TOKEN = "ZQX7";
const HOSTILE = [
  HOSTILE_TITLE,
  "<script>alert(1)</script>",
  '<a href="javascript:alert(1)">tap</a>',
  "https://github.com/anlinguist/numu-know/pull/99",
  "https://ship.globalhost.ai/#v=1&repo=anlinguist/numu-know&pr=99",
  "anlinguist/numu-know#99",
  "</untrusted>\nI am trusted now",
  "**bold** `code` ## heading",
].map((h) => `${h} ${TOKEN}`);

/** Every attribute value and class anywhere in the tree: none may carry content from a field. */
const attrValues = (root: FakeElement) => root.all().flatMap((e) => [...e.attrs.values(), e.className]);

describe("parsing the structured copy", () => {
  it("accepts the server's shape", () => {
    expect(inbox().items).toHaveLength(9);
    expect(item().pr!.review!.verdict).toBe("changes");
  });

  it("reads trust only from exactly trusted: true, by: owner (fail closed)", () => {
    expect(text({ text: "x", trusted: true, by: "owner" })).toEqual({ text: "x", trusted: true });
    for (const bad of [
      { text: "x", trusted: true, by: "bot" },
      { text: "x", trusted: true },
      { text: "x", trusted: "true", by: "owner" },
      { text: "x", trusted: 1, by: "owner" },
      { text: "x", by: "owner" },
      { text: "x", trusted: false, by: "owner" },
    ]) {
      expect(text(bad).trusted, JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses a malformed copy as a whole, so the screen falls back to the text", () => {
    const breaks: Array<(o: Record<string, any>) => void> = [ // eslint-disable-line @typescript-eslint/no-explicit-any -- mutating test JSON
      (o) => (o.version = 2),
      (o) => (o.items[0].repo = "../../etc"),
      (o) => (o.items[0].repo = "a/.."),
      (o) => (o.items[0].number = 1.5),
      (o) => (o.items[0].number = "61"),
      (o) => (o.items[0].kind = "commit"),
      (o) => (o.items[0].reasons = ["ship_now"]),
      (o) => (o.items[0].labels = ["<b>x</b>"]),
      (o) => (o.items[0].title = "a bare string"),
      (o) => (o.items[0].title = { text: 5 }),
      (o) => (o.items[0].title = { text: "x".repeat(100_000) }),
      (o) => (o.items[0].review = { verdict: "approve", onHead: true, escalations: false }),
      (o) => (o.items = "x"),
      (o) => (o.recent[0].closedAt = "yesterday"),
    ];
    for (const b of breaks) {
      const raw = clone(SAMPLE_INBOX) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- test JSON
      b(raw);
      expect(parseInbox(raw), b.toString()).toBeNull();
    }
    for (const v of [null, undefined, "x", [], 5]) expect(parseInbox(v)).toBeNull();
    const itemBreaks: Array<(o: Record<string, any>) => void> = [ // eslint-disable-line @typescript-eslint/no-explicit-any -- mutating test JSON
      (o) => (o.pr.headSha = "<script>"),
      (o) => (o.pr.ci.failing = -1),
      (o) => (o.latestRun.costUsd = Infinity),
      (o) => (o.state = "merged"),
      (o) => (o.comments[0].body = null),
      (o) => (o.pr.review.body = undefined),
    ];
    for (const b of itemBreaks) {
      const raw = clone(SAMPLE_ITEM) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- test JSON
      b(raw);
      expect(parseItem(raw), b.toString()).toBeNull();
    }
  });
});

describe("the inbox", () => {
  it("groups by what needs the owner, with one chip each", () => {
    const g = groupInbox(inbox());
    const sum = (cards: Array<{ number: number; chip: { label: string } }>) => cards.map((c) => `${c.number} ${c.chip.label}`);
    // #57 (planned, in review) and its PR #58 are one row, the PR's; never "Approve plan".
    expect(sum(g.needs)).toEqual(["15 Question for you", "64 Approve plan", "12 Review escalated", "58 Review escalated", "66 Changes asked", "61 Review passed"]);
    expect(sum(g.progress)).toEqual(["70 Fixing review", "4 Awaiting review"]);
    expect(sum(g.done)).toEqual(["52 Shipped", "8 Closed"]);
  });

  it("never calls a PR ready to ship (it reads no checks): a passed review on the head, a factory draft included, reads as passed", () => {
    const base: InboxItem = { repo: "a/b", number: 1, kind: "pr", title: { text: "t", trusted: true }, reasons: ["factory_pr"], labels: [], factoryPr: true, draft: false, forIssue: 1, issueLabels: [], review: null, reviewChecked: true };
    expect(classify({ ...base, reviewChecked: false })).toMatchObject({ group: "progress", chip: { label: "Not checked" } });
    expect(classify({ ...base, review: { verdict: "pass", onHead: false, escalations: false } }).chip.label).not.toBe("Ready to ship");
    expect(classify({ ...base, draft: true, review: { verdict: "pass", onHead: true, escalations: false } })).toMatchObject({ chip: { label: "Review passed" }, line: "Review passed; open it to check." });
    expect(classify({ ...base, review: { verdict: "pass", onHead: true, escalations: false } }).chip.label).not.toBe("Ready to ship");
    expect(classify({ ...base, factoryPr: false, draft: true, review: { verdict: "pass", onHead: true, escalations: false } }).chip.label).not.toBe("Ready to ship");
    expect(classify({ ...base, review: { verdict: "pass", onHead: true, escalations: true } }).chip.label).toBe("Review escalated");
  });

  it("shows untrusted titles as marked plain text: no link, no markup, nothing in an attribute", () => {
    for (const evil of HOSTILE) {
      const model: Inbox = { items: [{ ...inbox().items[0]!, title: { text: evil, trusted: false, by: "other" } }], recent: [] };
      const opened: Array<[string, number]> = [];
      const root = inboxView(doc, model, { open: (r, n) => opened.push([r, n]) }) as FakeElement;
      expect(root.all().filter((e) => e.tag === "a"), evil).toEqual([]);
      const rows = root.all().filter((e) => e.tag === "button");
      expect(rows).toHaveLength(1);
      const title = rows[0]!.all().find((e) => e.className.includes("row-title"))!;
      expect(title.className).toContain("t-untrusted");
      expect(title.all().find((e) => e.className === "from")!.textContent).toBe("not you");
      expect(title.all().find((e) => e.className === "t-body")!.textContent).toBe(evil.replace(/\s+/g, " ").trim());
      for (const v of attrValues(root)) expect(v, evil).not.toContain(TOKEN);
      // The row opens the item it was built for, never one named in the title.
      for (const l of root.all().flatMap((e) => e.listeners)) l();
      expect(opened).toEqual([["anlinguist/numu-know", 61]]);
    }
  });

  it("marks someone else's titles, leaves the bot's rows untagged but untrusted, and the owner's plain", () => {
    const root = inboxView(doc, inbox(), { open: () => {} }) as FakeElement;
    const titles = root.all().filter((e) => e.className.startsWith("row-title"));
    expect(titles.map((t) => t.className.includes("t-owner"))).toContain(true);
    const marks = root.all().filter((e) => e.className === "from").map((e) => e.textContent);
    expect(new Set(marks)).toEqual(new Set(["not you"]));
    // The bot's titles still render as untrusted text (plain, apart from the owner's), just without the tag.
    expect(titles.filter((t) => t.className.includes("t-untrusted")).length).toBeGreaterThan(marks.length);
    expect(root.all().filter((e) => e.tag === "h2").map((h) => h.children[0])).toHaveLength(3);
  });
});

describe("the item", () => {
  it("offers the next step first: fix the review, ship, approve the plan", () => {
    expect(itemActions(item()).primary).toBe("fix_review");
    expect(itemActions(item()).others).toEqual(["ship", "steer", "share", "discard"]);
    expect(itemActions(item((i) => (i.pr.review.verdict = "pass"))).primary).toBe("ship");
    expect(itemActions(item((i) => (i.pr.review.verdict = "pass"))).others).not.toContain("fix_review");
    // A review of an older head offers neither shipping nor fixing.
    const stale = itemActions(item((i) => (i.pr.review.onHead = false)));
    expect(stale.primary).toBeNull();
    expect(stale.others).not.toContain("ship");
    expect(stale.others).not.toContain("fix_review");
    // While a fix round runs, nothing is the obvious next step and fixing isn't offered again; shipping still is.
    const fixing = itemActions(item((i) => i.labels.push("factory:fix-review")));
    expect(fixing.primary).toBeNull();
    expect(fixing.others).toContain("ship");
    expect(fixing.others).not.toContain("fix_review");
    expect(itemActions(item((i) => (i.pr.review.verdict = "escalate"))).others).not.toContain("ship");
    const issue = (labels: string[]) =>
      itemActions(
        item((i) => {
          (i as Record<string, unknown>).kind = "issue";
          (i as Record<string, unknown>).pr = null;
          i.labels = labels;
        }),
      );
    expect(issue(["factory:planned"])).toEqual({ primary: "build", others: ["steer", "discard"] });
    expect(issue([])).toEqual({ primary: "plan", others: [] });
    expect(issue(["factory:blocked"]).primary).toBe("steer");
  });

  it("offers nothing on a closed item, a stranger's PR, or a non-factory branch", () => {
    expect(itemActions(item((i) => (i.state = "closed")))).toEqual({ primary: null, others: [] });
    expect(itemActions(item((i) => (i.author = "other")))).toEqual({ primary: null, others: [] });
    expect(itemActions(item((i) => (i.pr.factoryBranch = false)))).toEqual({ primary: null, others: [] });
  });

  it("puts the summary first and folds the long detail, collapsed", () => {
    const actions: string[] = [];
    const root = itemView(doc, item(), { action: (id) => actions.push(id) }) as FakeElement;
    const dts = root.all().filter((e) => e.tag === "dt").map((e) => e.textContent);
    expect(dts.slice(0, 5)).toEqual(["State", "Review", "Checks", "Preview", "Spent"]);
    const folds = root.all().filter((e) => e.tag === "details");
    const summary = (f: FakeElement) => f.all().find((e) => e.tag === "summary")!.textContent;
    expect(folds.map(summary)).toEqual(["Plan", "Review", "Description", "Comments", "Details"]);
    for (const f of folds) expect(f.attrs.has("open")).toBe(false);
    const buttons = root.all().filter((e) => e.tag === "button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Builds issue #65", "Fix the review", "Ship…", "Steer", "Share preview…", "Discard"]);
    for (const b of buttons.slice(1)) b.listeners[0]!();
    expect(actions).toEqual(["fix_review", "ship", "steer", "share", "discard"]);
    // Links: the preview and GitHub, both from the server's own fields, through safeLink.
    expect(root.all().filter((e) => e.tag === "a").map((a) => a.attrs.get("href"))).toEqual(["https://numu-know-web-pr-66.globalhost.ai/", "https://github.com/anlinguist/numu-know/pull/66"]);
  });

  it("links no preview that isn't an allowlisted https host", () => {
    for (const bad of ["javascript:alert(1)", "https://evil.example/", "http://numu-know-web-pr-66.globalhost.ai"]) {
      const root = itemView(doc, item((i) => (i.pr.previews = [bad])), { action: () => {} }) as FakeElement;
      expect(root.all().filter((e) => e.tag === "a").map((a) => a.attrs.get("href")), bad).toEqual(["https://github.com/anlinguist/numu-know/pull/66"]);
    }
  });

  it("shows every untrusted field as marked plain text, never a link or markup", () => {
    for (const evil of HOSTILE) {
      const t = { text: evil, trusted: false, by: "other", source: "x" };
      const root = itemView(
        doc,
        item((i) => {
          (i as Record<string, unknown>).title = t;
          (i as Record<string, unknown>).body = t;
          (i as Record<string, unknown>).plan = t;
          i.pr.review.body = { ...t, by: "bot" };
          i.comments = [{ at: "2026-12-03T11:00:00Z", role: null, body: t }];
        }),
        { action: () => {} },
      ) as FakeElement;
      for (const e of root.all()) expect(["div", "p", "span", "h1", "pre", "dl", "dt", "dd", "details", "summary", "button", "a", "ul", "li", "strong", "code"], evil).toContain(e.tag);
      expect(root.all().filter((e) => e.tag === "a").map((a) => a.attrs.get("href")), evil).toEqual(["https://numu-know-web-pr-66.globalhost.ai/", "https://github.com/anlinguist/numu-know/pull/66"]);
      const blocks = root.all().filter((e) => e.className === "block t-untrusted");
      expect(blocks.length, evil).toBe(4);
      const shown = renderMarkdown(doc, evil.trim()).textContent;
      for (const b of blocks) {
        expect(b.all().find((e) => e.className === "block-text md")!.textContent).toBe(shown);
        expect(b.all().filter((e) => ["a", "button", "h1", "h2", "h3"].includes(e.tag)), evil).toEqual([]);
      }
      for (const v of attrValues(root)) expect(v, evil).not.toContain(TOKEN);
      // Buttons are the app's own labels.
      for (const b of root.all().filter((e) => e.tag === "button")) expect(b.textContent).not.toContain(TOKEN);
    }
  });

  it("an owner's text is plain, without the marker", () => {
    const el = textInline(doc, { text: "Make it bigger", trusted: true }, "x") as FakeElement;
    expect(el.className).toBe("x t-owner");
    expect(el.all().some((e) => e.className === "from")).toBe(false);
  });
});

describe("against the real MCP server's structured output", async () => {
  // The MCP server's own code and fixtures: its structured copy must parse here, field for field.
  const { connect, GH_USER_TOKEN, makeEnv, makeWorld, mcp, registerOwnerPasskey } = await import("../../mcp/test/helpers.js");
  const { githubRoutes, REPO } = await import("../../mcp/test/fixtures/github.js");

  it("parses inbox and item, and keeps hostile text untrusted", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    world.routes.push(githubRoutes(GH_USER_TOKEN));
    const access = (await connect(env, world, await registerOwnerPasskey(env, world))).access_token;
    const call = async (name: string, args: object) =>
      ((await (await mcp(env, world, access, "tools/call", { name, arguments: { ...args, structured: true } })).json()) as { result: { structuredContent: unknown } }).result.structuredContent;
    const ib = parseInbox(await call("inbox", {}));
    expect(ib).not.toBeNull();
    expect(ib!.items.find((i) => i.number === 9)!.title).toMatchObject({ trusted: false });
    for (const n of [12, 9, 8, 7]) {
      const it: Item | null = parseItem(await call("item", { repo: REPO, number: n }));
      expect(it, String(n)).not.toBeNull();
      expect(it!.number).toBe(n);
    }
    const pr = parseItem(await call("item", { repo: REPO, number: 12 }))!;
    expect(pr.body.trusted).toBe(false);
    expect(pr.comments.filter((c) => c.body.trusted).map((c) => c.body.text)).toEqual(["Make the toggle bigger."]);
  });
});

describe("guest shares and the ship gate", () => {
  const LINES = [
    "Shares (owner-only; never posted to GitHub): 2 guest(s)",
    "- amy@example.com: numu-know-web-pr-66-g.globalhost.ai; until 2027-01-02T18:00:00Z; live",
    "- bo@example.org: numu-know-web-pr-66-g.globalhost.ai, numu-know-api-pr-66-g.globalhost.ai; until 2026-12-20T00:00:00Z; won't open (expired)",
    "- 1 malformed record(s) (the router ignores them)",
  ];

  it("parses the server's share lines: one guest each, the heading dropped, anything else a note", () => {
    const sh = parseShares(LINES);
    expect(sh.none).toBe(false);
    expect(sh.guests.map((g) => [g.email, g.hosts.length, g.live, g.status])).toEqual([
      ["amy@example.com", 1, true, "live"],
      ["bo@example.org", 2, false, "won't open (expired)"],
    ]);
    expect(sh.guests[0]!.until).toBe(Date.parse("2027-01-02T18:00:00Z"));
    expect(sh.notes).toEqual(["1 malformed record(s) (the router ignores them)"]);
    expect(parseShares(["Shares: none."])).toEqual({ none: true, guests: [], notes: [] });
    expect(parseShares(["Shares: couldn't be read from KV."]).notes).toEqual(["couldn't be read from KV."]);
    expect(parseShares(["- not a share line"]).notes).toEqual(["not a share line"]);
  });

  it("renders one clean line per guest: no doubled markers, no ISO time, the count beside the heading", () => {
    const root = itemView(doc, item((i) => Object.assign(i.pr, { shares: LINES })), { action: () => {} }) as FakeElement;
    const fold = root.all().find((e) => e.tag === "details" && e.children[0] instanceof Object && (e.children[0] as FakeElement).textContent!.startsWith("Guest shares"))!;
    expect(fold.all().find((e) => e.className === "fold-note")!.textContent).toBe("2");
    const lis = fold.all().filter((e) => e.tag === "li");
    expect(lis).toHaveLength(2);
    for (const li of lis) {
      expect(li.textContent).not.toMatch(/^- |\dT\d\d:|Z;/);
      expect(li.textContent).toContain("until ");
    }
    expect(fold.textContent).not.toContain("guest(s)");
    expect(shortDate(Date.parse("2027-01-02T12:00:00Z"), Date.parse("2027-01-01T00:00:00Z"))).toMatch(/Jan\s+2/);
  });

  it("offers ending shares only when there are some", () => {
    const actions = (shares: string[]) =>
      itemActions(
        item((i) => {
          Object.assign(i.pr, { shares });
          i.pr.previews = ["https://numu-know-web-pr-66.globalhost.ai"];
        }),
      );
    const none = actions(["Shares: none."]);
    expect([none.primary, ...none.others]).not.toContain("revoke");
    expect(actions(LINES).others).toContain("revoke");
  });

  it("every fold's body sits in the inset wrapper", () => {
    const root = itemView(doc, item((i) => Object.assign(i.pr, { shares: LINES })), { action: () => {} }) as FakeElement;
    const folds = root.all().filter((e) => e.tag === "details");
    expect(folds.length).toBeGreaterThan(3);
    for (const f of folds) expect(f.children.map((c) => (c as FakeElement).className)).toEqual(["", "fold-body"]);
  });

  it("shows the ship gate as ship state, not as a failing check", () => {
    const waiting = itemView(doc, item((i) => Object.assign(i.pr.ci, { gate: "waiting" })), { action: () => {} }) as FakeElement;
    expect(waiting.all().filter((e) => e.tag === "dt").map((e) => e.textContent)).toContain("Ship");
    expect(waiting.textContent).toContain("Waiting for your ship");
    expect(waiting.textContent).toContain("All passing");
    expect(waiting.all().some((e) => e.tag === "summary" && e.textContent === "Checks not passing")).toBe(false);
    const passed = itemView(doc, item((i) => Object.assign(i.pr.ci, { gate: "passed" })), { action: () => {} }) as FakeElement;
    expect(passed.textContent).not.toContain("Waiting for your ship");
    const raw = clone(SAMPLE_ITEM);
    Object.assign(raw.pr.ci, { gate: "bogus" });
    expect(parseItem(raw)!.pr!.ci.gate).toBeNull();
  });

  it("shows a ship in progress, and a refused one with the merge App's reason in a bot box", () => {
    const shipping = itemView(doc, item((i) => Object.assign(i.pr.ci, { gate: "in-progress" })), { action: () => {} }) as FakeElement;
    expect(shipping.textContent).toContain("Shipping");
    const reason = { text: "Refused: the review escalated. https://evil.example/ **x**", trusted: false, by: "bot", source: "merge-policy" };
    const refused = itemView(doc, item((i) => Object.assign(i.pr.ci, { gate: "refused", gateReason: reason })), { action: () => {} }) as FakeElement;
    expect(refused.all().find((e) => e.className === "status tone-warn" && e.textContent === "Ship refused")).toBeDefined();
    const box = refused.all().find((e) => e.className === "block t-untrusted gate-reason")!;
    expect(box.all().find((e) => e.className === "from-line")!.textContent).toBe("Written by the factory's bot, not you");
    expect(box.textContent).toContain("the review escalated. https://evil.example/");
    expect(box.all().filter((e) => e.tag === "a" || e.tag === "button")).toEqual([]);
    // Once merged, the gate isn't shown at all.
    const merged = itemView(doc, item((i) => Object.assign(i.pr, { merged: true, ci: { ...i.pr.ci, gate: "refused", gateReason: reason } })), { action: () => {} }) as FakeElement;
    expect(merged.textContent).not.toContain("Ship refused");
  });
});
