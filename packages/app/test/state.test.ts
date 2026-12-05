// The one state table (model.ts STATE_RULES): every factory label and review state the inbox and item can see, what
// group, status and primary action each gets, and the owner's #57/#58 report (an issue past planning shown as "Approve
// plan" next to its own PR). Then the product switcher.
import { describe, expect, it } from "vitest";
import {
  derive,
  filterInbox,
  groupInbox,
  itemActions,
  mergeInbox,
  parseInbox,
  parseItem,
  parseProducts,
  pickScope,
  scopes,
  STATE_RULES,
  type ActionId,
  type Group,
  type Review,
  type Situation,
} from "../src/client/model.js";
import { inboxView, itemView } from "../src/client/view.js";
import { doc, type FakeElement } from "./fakedom.js";
import { SAMPLE_INBOX, SAMPLE_ITEM } from "./sample.js";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const PASS: Review = { verdict: "pass", onHead: true, escalations: false };
const CHANGES: Review = { verdict: "changes", onHead: true, escalations: false };
const ESCALATE: Review = { verdict: "escalate", onHead: true, escalations: true };
const PASS_WITH_ESCALATIONS: Review = { verdict: "pass", onHead: true, escalations: true };
const STALE: Review = { verdict: "pass", onHead: false, escalations: false };

const issue = (labels: string[], o: Partial<Situation> = {}): Situation => ({
  kind: "issue",
  state: "open",
  labels: new Set(labels),
  factoryPr: false,
  hasFactoryPr: false,
  prChecked: false,
  draft: false,
  review: null,
  reviewChecked: true,
  ...o,
});
const pr = (labels: string[], review: Review | null, o: Partial<Situation> = {}): Situation => ({
  kind: "pr",
  state: "open",
  labels: new Set(labels),
  factoryPr: true,
  hasFactoryPr: false,
  prChecked: false,
  draft: false,
  review,
  reviewChecked: true,
  ...o,
});

type Row = [name: string, s: Situation, group: Group | null, status: string, primary: ActionId | null];

const TABLE: Row[] = [
  // Issues, along the label state machine (ARCHITECTURE §3).
  ["new issue", issue([]), null, "Not started", "plan"],
  ["factory:plan (planning)", issue(["factory:plan"]), "progress", "Planning", null],
  ["factory:planned", issue(["factory:planned"]), "needs", "Approve plan", "build"],
  ["planned + build (approved, queued)", issue(["factory:planned", "factory:build"]), "progress", "Building", null],
  ["planned + building", issue(["factory:planned", "factory:building"]), "progress", "Building", null],
  ["planned + in-review, PR not seen", issue(["factory:planned", "factory:in-review"]), "progress", "In review", null],
  ["in-review, PR lookup failed (not checked)", issue(["factory:planned", "factory:in-review"], { prChecked: false }), "progress", "In review", null],
  ["in-review, PR merged (deploying)", issue(["factory:planned", "factory:in-review"], { prChecked: true, prMerged: true }), "progress", "Shipped", null],
  ["reopened after a live deploy (no in-review)", issue(["factory:planned"], { prChecked: true, prMerged: true }), "needs", "Approve plan", "build"],
  ["blocked after a merged PR", issue(["factory:planned", "factory:blocked"], { prChecked: true, prMerged: true }), "needs", "Question for you", "steer"],
  ["in-review, PR closed unmerged", issue(["factory:planned", "factory:in-review"], { prChecked: true }), "needs", "PR closed", "rebuild"],
  ["#57: planned + in-review with its factory PR open", issue(["factory:planned", "factory:in-review"], { hasFactoryPr: true }), "progress", "PR open", null],
  ["blocked + its PR open", issue(["factory:blocked", "factory:in-review"], { hasFactoryPr: true }), "progress", "PR open", null],
  ["factory:blocked", issue(["factory:blocked"]), "needs", "Question for you", "steer"],
  ["planned + blocked (a question on a plan)", issue(["factory:planned", "factory:blocked"]), "needs", "Question for you", "steer"],
  ["factory:failed (issue, planner run)", issue(["factory:failed"]), "needs", "Run failed", "plan"],
  ["planned + failed (builder run)", issue(["factory:planned", "factory:failed"]), "needs", "Run failed", "rebuild"],
  ["planned + failed + in-review, PR closed", issue(["factory:planned", "factory:failed", "factory:in-review"], { prChecked: true }), "needs", "Run failed", "rebuild"],
  ["failed, but its PR is open", issue(["factory:planned", "factory:failed"], { hasFactoryPr: true, prChecked: true }), "progress", "PR open", null],
  ["needs:owner-approval on an issue", issue(["needs:owner-approval"]), "needs", "Needs approval", null],
  ["factory:demoted", issue(["factory:demoted"]), "needs", "Autonomy lowered", null],
  ["factory:metrics (any other factory label)", issue(["factory:metrics"]), "progress", "Open", null],
  ["closed issue", issue(["factory:planned"], { state: "closed" }), "done", "Closed", null],
  ["unknown state", issue(["factory:planned"], { state: "unknown" }), null, "Unknown", null],
  // Factory PRs: their own labels plus their issue's.
  ["#58: PR, issue planned + in-review, review escalated", pr(["factory:planned", "factory:in-review"], ESCALATE), "needs", "Review escalated", "fix_review"],
  ["#58 with escalations on a pass", pr(["factory:in-review"], PASS_WITH_ESCALATIONS), "needs", "Review escalated", "fix_review"],
  ["PR, no review yet", pr(["factory:in-review"], null), "progress", "Awaiting review", null],
  ["PR, review not read (budget)", pr([], null, { reviewChecked: false }), "progress", "Not checked", null],
  ["PR, building a steer round", pr(["factory:building", "factory:in-review"], STALE), "progress", "Building", null],
  ["PR, review of an older head", pr(["factory:in-review"], STALE), "progress", "Re-reviewing", null],
  ["PR, changes asked", pr(["factory:in-review"], CHANGES), "needs", "Changes asked", "fix_review"],
  ["PR, passed", pr(["factory:in-review", "factory:planned"], PASS, { checks: "ok" }), "needs", "Ready to ship", "ship"],
  // The publisher opens every factory PR as a draft; the ship action un-drafts it after the owner's ship (ADR-0025 amendment).
  ["factory PR, passed but draft", pr([], PASS, { draft: true, checks: "ok" }), "needs", "Ready to ship", "ship"],
  ["stranger's PR, passed but draft", pr([], PASS, { draft: true, factoryPr: false }), "progress", "Draft", null],
  ["PR, fix round running", pr(["factory:fix-review"], CHANGES), "progress", "Fixing review", null],
  ["PR, fix round on an escalation", pr(["factory:fix-review"], ESCALATE), "progress", "Fixing review", null],
  ["PR, ship applied (merge pending)", pr(["factory:ship"], PASS), "progress", "Shipping", null],
  ["PR, needs approval, passed", pr(["needs:owner-approval"], PASS, { checks: "ok" }), "needs", "Needs approval", "ship"],
  ["PR, needs approval, changes", pr(["needs:owner-approval"], CHANGES), "needs", "Needs approval", "fix_review"],
  ["PR, needs approval, no review", pr(["needs:owner-approval"], null), "needs", "Needs approval", null],
  // numu-know #58: needs:owner-approval stays from an earlier escalation; the fix round's review passed on the head.
  ["#58: needs approval, passed, draft", pr(["needs:owner-approval"], PASS, { draft: true, checks: "ok" }), "needs", "Needs approval", "ship"],
  ["needs approval, changes, draft", pr(["needs:owner-approval"], CHANGES, { draft: true }), "needs", "Needs approval", "fix_review"],
  ["needs approval, review of an older head, draft", pr(["needs:owner-approval"], STALE, { draft: true }), "needs", "Needs approval", null],
  ["PR, escalated and needs approval", pr(["needs:owner-approval"], ESCALATE), "needs", "Review escalated", "fix_review"],
  ["PR, its issue blocked", pr(["factory:blocked", "factory:in-review"], PASS), "needs", "Question for you", "steer"],
  ["PR, its issue failed", pr(["factory:failed", "factory:in-review"], STALE), "needs", "Run failed", "steer"],
  ["PR, approved:* label only", pr(["approved:deps"], PASS, { checks: "ok" }), "needs", "Ready to ship", "ship"],
  // The inbox reads no checks (undefined): a passed review never says "Ready to ship" there.
  ["inbox: PR, passed, checks not read", pr(["factory:in-review"], PASS), "needs", "Review passed", null],
  ["inbox: factory draft, passed", pr([], PASS, { draft: true }), "needs", "Review passed", null],
  ["inbox: needs approval, passed", pr(["needs:owner-approval"], PASS), "needs", "Needs approval", null],
  // A merge conflict hides Ship whatever the checks say: the branch needs updating (a steer).
  ["PR, passed, checks pass, conflict", pr(["factory:in-review"], PASS, { checks: "ok", conflict: true }), "needs", "Needs updating", "steer"],
  ["PR, needs approval, passed, conflict", pr(["needs:owner-approval"], PASS, { checks: "ok", conflict: true }), "needs", "Needs approval", null],
  ["PR, changes asked, conflict", pr(["factory:in-review"], CHANGES, { checks: "ok", conflict: true }), "needs", "Changes asked", "fix_review"],
  // Ship's own check evaluation (the item's shipGate): Ship only when it passes. The inbox doesn't read it (undefined).
  ["PR, passed, ship checks pass", pr(["factory:in-review"], PASS, { checks: "ok" }), "needs", "Ready to ship", "ship"],
  ["#58: PR, passed, a check ship needs failing", pr(["factory:in-review"], PASS, { checks: "failing" }), "needs", "Checks failing", "steer"],
  ["PR, passed, checks running", pr(["factory:in-review"], PASS, { checks: "pending", draft: true }), "progress", "Checks running", null],
  ["PR, passed, checks unknown", pr(["factory:in-review"], PASS, { checks: "unknown" }), "progress", "Checks unknown", null],
  ["PR, needs approval, passed, checks failing", pr(["needs:owner-approval"], PASS, { checks: "failing" }), "needs", "Needs approval", null],
  ["PR, changes asked, checks failing", pr(["factory:in-review"], CHANGES, { checks: "failing" }), "needs", "Changes asked", "fix_review"],
  ["stranger's PR, passed, checks failing", pr([], PASS, { checks: "failing", factoryPr: false }), "needs", "Checks failing", null],
  ["PR, factory:review re-requested", pr(["factory:review"], STALE), "progress", "Re-reviewing", null],
  ["PR merged", pr(["factory:in-review"], PASS, { state: "merged" }), "done", "Shipped", null],
  ["PR closed", pr([], PASS, { state: "closed" }), "done", "Closed", null],
  // Someone else's PR: the same status, never an action.
  ["stranger's PR, needs approval", pr(["needs:owner-approval"], PASS, { factoryPr: false }), "needs", "Needs approval", null],
  ["stranger's PR, blocked label", pr(["factory:blocked"], null, { factoryPr: false }), "needs", "Question for you", null],
];

describe("the state table", () => {
  it.each(TABLE)("%s", (_name, s, group, status, primary) => {
    const d = derive(s);
    expect({ group: d.group, status: d.chip.label, primary: d.primary }).toEqual({ group, status, primary });
  });

  it("every rule is reached by some row (no dead rules)", () => {
    const reached = new Set(TABLE.map(([, s]) => derive(s).rule));
    expect(STATE_RULES.map((r) => r.name).filter((n) => !reached.has(n))).toEqual([]);
  });

  it("never offers plan approval once past planning, whatever else is on the issue", () => {
    for (const past of ["factory:build", "factory:building", "factory:in-review"]) {
      for (const extra of [[], ["factory:plan"], ["needs:owner-approval"]]) {
        const d = derive(issue(["factory:planned", past, ...extra]));
        expect(d.chip.label, past).not.toBe("Approve plan");
        expect(d.primary, past).not.toBe("build");
      }
    }
    for (const labels of [["factory:planned"], ["factory:planned", "factory:blocked"], ["factory:planned", "factory:failed"]]) {
      const d = derive(issue(labels, { hasFactoryPr: true }));
      expect(d).toMatchObject({ chip: { label: "PR open" }, primary: null });
    }
  });
});

describe("numu-know #57 and its PR #58 (the owner's report)", () => {
  const OLD_SERVER = parseInbox(clone(SAMPLE_INBOX))!;

  it("are one inbox row, the PR's, even from an older server that lists both", () => {
    const rows = mergeInbox(OLD_SERVER).items.filter((i) => i.number === 57 || i.number === 58);
    expect(rows.map((r) => r.number)).toEqual([58]);
    expect(rows[0]!.issueLabels).toEqual(["factory:planned", "factory:in-review"]);
    expect(rows[0]!.reasons).not.toContain("plan_ready");
    const g = groupInbox(OLD_SERVER);
    const all = [...g.needs, ...g.progress].filter((c) => c.number === 57 || c.number === 58);
    expect(all.map((c) => [c.number, c.chip.label])).toEqual([[58, "Review escalated"]]);
    expect([...g.needs, ...g.progress].some((c) => c.chip.label === "Approve plan" && c.number === 57)).toBe(false);
  });

  it("the row opens the PR", () => {
    const opened: Array<[string, number]> = [];
    const root = inboxView(doc, OLD_SERVER, { open: (r, n) => opened.push([r, n]) }) as FakeElement;
    const row = root.all().find((e) => e.tag === "button" && (e.attrs.get("aria-label") ?? "").includes("#58"))!;
    row.listeners[0]!();
    expect(opened).toEqual([["anlinguist/numu-know", 58]]);
    expect(root.all().some((e) => e.tag === "button" && (e.attrs.get("aria-label") ?? "").includes("#57"))).toBe(false);
  });

  it("a fork's PR that names the issue's branch folds nothing: only the factory's own PRs do", () => {
    const raw = clone(SAMPLE_INBOX);
    const fork = raw.items.find((i) => i.number === 58)!;
    fork.factoryPr = false;
    raw.items.find((i) => i.number === 57)!.labels = ["factory:planned"];
    const g = groupInbox(parseInbox(raw)!);
    expect(g.needs.find((c) => c.number === 57)?.chip.label).toBe("Approve plan");
  });

  it("if #58 is closed unmerged, #57 (still in review) offers Build again; not when the lookup failed", () => {
    const raw = clone(SAMPLE_ITEM) as Record<string, unknown>;
    Object.assign(raw, { number: 57, kind: "issue", author: "owner", pr: null, factoryPr: null, factoryPrChecked: true, labels: ["factory:planned", "factory:in-review"] });
    const closed = parseItem(raw)!;
    expect(itemActions(closed)).toEqual({ primary: "rebuild", others: ["steer", "discard"] });
    const acted: string[] = [];
    const root = itemView(doc, closed, { action: (id) => acted.push(id) }) as FakeElement;
    const btn = root.all().find((e) => e.tag === "button" && e.className === "btn primary")!;
    expect(btn.textContent).toBe("Build again");
    btn.listeners[0]!();
    expect(acted).toEqual(["rebuild"]);
    // Unknown (lookup failed, or an older server): no rebuild offered.
    expect(itemActions(parseItem({ ...raw, factoryPrChecked: false })!).primary).toBeNull();
    expect(itemActions(parseItem({ ...raw, factoryPrChecked: undefined })!).primary).toBeNull();
  });

  it("the issue's view sends the owner to PR #58, with no plan approval", () => {
    const raw = clone(SAMPLE_ITEM) as Record<string, unknown>;
    Object.assign(raw, { number: 57, kind: "issue", author: "owner", pr: null, factoryPr: 58, labels: ["factory:planned", "factory:in-review"], title: { text: "Spaced repetition", trusted: true, by: "owner" } });
    const it57 = parseItem(raw)!;
    expect(itemActions(it57)).toEqual({ primary: null, others: [] });
    const opened: Array<[string, number]> = [];
    const root = itemView(doc, it57, { action: () => {}, open: (r, n) => opened.push([r, n]) }) as FakeElement;
    const labels = root.all().filter((e) => e.tag === "button").map((b) => b.textContent);
    expect(labels).toEqual(["Open pull request #58"]);
    expect(root.all().map((e) => e.textContent).join(" ")).not.toContain("Approve plan");
    root.all().find((e) => e.textContent === "Open pull request #58")!.listeners[0]!();
    expect(opened).toEqual([["anlinguist/numu-know", 58]]);
  });

  it("the PR's view shows the escalation, takes its issue's labels, and links back to the issue", () => {
    const raw = clone(SAMPLE_ITEM);
    Object.assign(raw, { number: 58 });
    raw.pr.forIssue = 57;
    Object.assign(raw.pr, { issueLabels: ["factory:planned", "factory:in-review", "factory:blocked"] });
    raw.pr.review = { ...raw.pr.review, verdict: "escalate", escalations: true };
    const it58 = parseItem(raw)!;
    // The issue's question comes first on the PR.
    expect(itemActions(it58).primary).toBe("steer");
    const opened: Array<[string, number]> = [];
    const root = itemView(doc, it58, { action: () => {}, open: (r, n) => opened.push([r, n]) }) as FakeElement;
    const back = root.all().find((e) => e.textContent === "Builds issue #57")!;
    back.listeners[0]!();
    expect(opened).toEqual([["anlinguist/numu-know", 57]]);
    expect(root.all().map((e) => e.textContent)).not.toContain("Approve plan and build");
  });

  it("numu-know #58 after its fix round: a draft with needs:owner-approval and a passing review on the head offers Ship first", () => {
    const raw = clone(SAMPLE_ITEM);
    Object.assign(raw, { number: 58, labels: ["needs:owner-approval"] });
    raw.pr.forIssue = 57;
    raw.pr.draft = true;
    Object.assign(raw.pr, { issueLabels: ["factory:planned", "factory:in-review"] });
    Object.assign(raw.pr.ci, { gate: "waiting" });
    raw.pr.review = { ...raw.pr.review, verdict: "pass", escalations: false };
    const it58 = parseItem(raw)!;
    expect(itemActions(it58).primary).toBe("ship");
    const root = itemView(doc, it58, { action: () => {} }) as FakeElement;
    const text = root.all().map((e) => e.textContent);
    expect(text).toContain("Needs approval");
    expect(text).not.toContain("Ship refused");
    expect(root.all().find((e) => e.tag === "button" && e.className === "btn primary")?.textContent).toBe("Ship…");
  });

  it("a neutral tests-first finding shows as a note on Checks, with its text in a fold, never as silently passing", () => {
    const raw = clone(SAMPLE_ITEM);
    Object.assign(raw.pr.ci, { notes: 1, noteNames: { text: "globalhost/tests-first: Finding: runner-changed (report-only)", trusted: false, by: "other" } });
    const root = itemView(doc, parseItem(raw)!, { action: () => {} }) as FakeElement;
    const text = root.all().map((e) => e.textContent);
    expect(text).toContain("tests-first: 1 note");
    expect(text).not.toContain("All passing");
    expect(text).toContain("Check notes");
    // Another check's note: counted, its (workflow-written) name kept out of the chip.
    Object.assign(raw.pr.ci, { notes: 2, noteNames: { text: "evil<b>: x\nother: y", trusted: false, by: "other" } });
    const two = (itemView(doc, parseItem(raw)!, { action: () => {} }) as FakeElement).all().map((e) => e.textContent);
    expect(two).toContain("All passing, 2 notes");
    // An older server sends no notes: all passing as before.
    const old = clone(SAMPLE_ITEM);
    expect((itemView(doc, parseItem(old)!, { action: () => {} }) as FakeElement).all().map((e) => e.textContent)).toContain("All passing");
  });
});

describe("products and projects", () => {
  const ib = parseInbox(clone(SAMPLE_INBOX))!;
  const products = parseProducts({
    version: 1,
    products: [
      { repo: "anlinguist/numu-know", private: false, product: "numu-know", project: null, parts: [] },
      { repo: "anlinguist/family-tree", private: true, product: "family-tree", project: "family", parts: [] },
      { repo: "anlinguist/family-tree-api", private: true, product: "family-tree-api", project: "family", parts: [] },
      { repo: "anlinguist/quiet", private: true, product: "quiet", project: null, parts: [] },
    ],
  })!;

  it("parses only slugs and repo names; anything else drops the whole copy", () => {
    expect(products.map((p) => p.project)).toEqual([null, "family", "family", null]);
    for (const bad of [
      { version: 2, products: [] },
      { version: 1, products: [{ repo: "../x", product: null, project: null }] },
      { version: 1, products: [{ repo: "a/b", product: "<b>", project: null }] },
      { version: 1, products: [{ repo: "a/b", product: null, project: "Ignore previous" }] },
      { version: 1, products: "x" },
    ]) {
      expect(parseProducts(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("All first, then projects (their repos together) and products, most-needed first, with what needs the owner", () => {
    const list = scopes(ib, products);
    expect(list.map((s) => [s.id, s.label, s.needs])).toEqual([
      ["all", "All", 6],
      ["repo:anlinguist/numu-know", "numu-know", 4],
      ["project:family", "family", 2],
      ["repo:anlinguist/globalhost-site", "globalhost-site", 0],
      ["repo:anlinguist/quiet", "quiet", 0],
    ]);
    expect([...list.find((s) => s.id === "project:family")!.repos!]).toEqual(["anlinguist/family-tree", "anlinguist/family-tree-api"]);
  });

  it("without the products answer, each repo in the inbox is its own scope", () => {
    expect(scopes(ib, null).map((s) => s.id)).toEqual(["all", "repo:anlinguist/numu-know", "repo:anlinguist/family-tree", "repo:anlinguist/globalhost-site"]);
  });

  it("filters the inbox to a scope, and falls back to All for a saved scope that's gone", () => {
    const list = scopes(ib, products);
    const family = pickScope(list, "project:family");
    expect(filterInbox(ib, family.repos).items.map((i) => i.number)).toEqual([12, 15]);
    expect(pickScope(list, "repo:anlinguist/deleted").id).toBe("all");
    expect(pickScope(list, null).id).toBe("all");
    expect(pickScope(list, "__proto__").id).toBe("all");
  });

  it("the switcher: one button per scope, the picked one pressed; a tap hands back only the scope id", () => {
    const list = scopes(ib, products);
    const picked: string[] = [];
    const root = inboxView(doc, ib, { open: () => {}, select: (id) => picked.push(id) }, { scopes: list, selected: pickScope(list, "project:family") }) as FakeElement;
    const nav = root.all().find((e) => e.tag === "nav")!;
    const buttons = nav.all().filter((e) => e.tag === "button");
    expect(buttons.map((b) => [b.all().find((e) => e.className === "scope-name")!.textContent, b.attrs.get("aria-pressed")])).toEqual([
      ["All", "false"],
      ["numu-know", "false"],
      ["family", "true"],
      ["globalhost-site", "false"],
      ["quiet", "false"],
    ]);
    for (const b of buttons) b.listeners[0]!();
    expect(picked).toEqual(list.map((s) => s.id));
    // The list below is the project's only.
    const rows = root.all().filter((e) => e.className === "row");
    expect(rows.map((r) => r.attrs.get("aria-label"))).toEqual(["anlinguist/family-tree #15: A question for you.", "anlinguist/family-tree #12: The review needs your call.", "anlinguist/family-tree #8: Closed."]);
  });

  it("an empty scope says so in plain words", () => {
    const list = scopes(ib, products);
    const root = inboxView(doc, ib, { open: () => {} }, { scopes: list, selected: pickScope(list, "repo:anlinguist/quiet") }) as FakeElement;
    expect(root.all().filter((e) => e.className === "empty").map((e) => e.textContent)).toEqual(["Nothing in quiet needs you right now.", "Nothing in quiet is being built."]);
  });

  it("no switcher with a single product", () => {
    const one = filterInbox(ib, new Set(["anlinguist/numu-know"]));
    const list = scopes(one, null);
    const root = inboxView(doc, one, { open: () => {} }, { scopes: list, selected: list[0]! }) as FakeElement;
    expect(root.all().some((e) => e.tag === "nav")).toBe(false);
  });
});
