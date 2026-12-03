// Notification templates (ADR-0031 §4): every word is fixed text, filled only with the repo's name and a number; the
// request schema refuses anything that could carry text.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NOTIFY_KINDS, NOTIFY_WORKFLOWS, notificationFor, NotifyRequestSchema, notifyTier, type NotifyRequest } from "../src/index.js";

const REPO = "anlinguist/numu-know";

describe("notificationFor", () => {
  it("has a fixed text for every kind", () => {
    const all = NOTIFY_KINDS.map((kind) =>
      notificationFor(REPO, kind === "review_posted" ? { v: 1, kind, number: 7, verdict: "changes" } : { v: 1, kind, number: 7 }),
    );
    expect(all.map((n) => [n.title, n.body, n.url, n.urgency])).toEqual([
      ["Plan ready · numu-know #7", "The planner posted a plan on issue #7. Apply factory:build, or reply to revise it.", "https://github.com/anlinguist/numu-know/issues/7", "high"],
      ["Question for you · numu-know #7", "The agent stopped with questions on #7. Answer them in a comment.", "https://github.com/anlinguist/numu-know/issues/7", "high"],
      ["PR opened · numu-know #7", "The builder opened PR #7. Its preview is building.", "https://github.com/anlinguist/numu-know/pull/7", "normal"],
      ["PR updated · numu-know #7", "The builder pushed new commits to PR #7. A new preview is building.", "https://github.com/anlinguist/numu-know/pull/7", "normal"],
      ["Review posted · numu-know #7", "The reviewer asked for changes on PR #7.", "https://github.com/anlinguist/numu-know/pull/7", "normal"],
      ["Run failed · numu-know #7", "A factory run on #7 failed. The details are on GitHub.", "https://github.com/anlinguist/numu-know/issues/7", "high"],
      ["Deployed · numu-know #7", "PR #7 is live in prod.", "https://github.com/anlinguist/numu-know/pull/7", "normal"],
      ["Deploy not confirmed · numu-know #7", "The release of PR #7 wasn't confirmed live. See the comment on the PR.", "https://github.com/anlinguist/numu-know/pull/7", "high"],
    ]);
    expect(all.map((n) => n.tag)).toEqual(NOTIFY_KINDS.map((k) => `anlinguist/numu-know#7:${k}${k === "review_posted" ? ":changes" : ""}`));
  });

  it("never gives two kinds, or two review verdicts, about one item the same tag (a later one would silently replace it)", () => {
    const tags = [
      ...NOTIFY_KINDS.filter((k) => k !== "review_posted").map((kind) => notificationFor(REPO, { v: 1, kind, number: 12 }).tag),
      ...(["pass", "changes", "escalate"] as const).map((verdict) => notificationFor(REPO, { v: 1, kind: "review_posted", number: 12, verdict }).tag),
    ];
    expect(new Set(tags).size).toBe(tags.length);
    expect(notificationFor(REPO, { v: 1, kind: "pr_updated", number: 12 }).tag).toBe(notificationFor(REPO, { v: 1, kind: "pr_updated", number: 12 }).tag);
  });

  it("each review verdict has its own text, and an escalation is urgent", () => {
    const r = (verdict: "pass" | "changes" | "escalate") => notificationFor(REPO, { v: 1, kind: "review_posted", number: 3, verdict });
    expect(r("pass").body).toBe("The reviewer passed PR #3.");
    expect(r("escalate").body).toBe("The reviewer escalated PR #3 to you.");
    expect(r("escalate").urgency).toBe("high");
    expect(r("pass").urgency).toBe("normal");
  });

  it("re-validates its input, so text smuggled past a caller's types still can't get in", () => {
    const smuggled = { v: 1, kind: "plan_ready", number: 1, title: "<b>pwn</b>" } as unknown as NotifyRequest;
    expect(() => notificationFor(REPO, smuggled)).toThrow();
    expect(() => notificationFor(REPO, { v: 1, kind: "plan_ready", number: "1" } as unknown as NotifyRequest)).toThrow();
  });

  it("refuses a repo that isn't a plain owner/name", () => {
    for (const bad of ["evil.example/x/y", "a/b c", "../x", "a", "a/b#1", "a/b\nTitle"]) {
      expect(() => notificationFor(bad, { v: 1, kind: "plan_ready", number: 1 })).toThrow();
    }
  });
});

describe("NotifyRequestSchema", () => {
  it.each([
    [{ v: 1, kind: "plan_ready", number: 1 }, true],
    [{ v: 1, kind: "review_posted", number: 1, verdict: "pass" }, true],
    [{ v: 1, kind: "review_posted", number: 1 }, false],
    [{ v: 1, kind: "pr_opened", number: 1, verdict: "pass" }, false],
    [{ v: 1, kind: "plan_ready", number: 1, text: "hi" }, false],
    [{ v: 1, kind: "plan_ready", number: 0 }, false],
    [{ v: 1, kind: "plan_ready", number: -1 }, false],
    [{ v: 1, kind: "plan_ready", number: 1e10 }, false],
    [{ v: 1, kind: "plan_ready", number: 1.5 }, false],
    [{ v: 1, kind: "PLAN_READY", number: 1 }, false],
    [{ kind: "plan_ready", number: 1 }, false],
  ])("%j -> %s", (input, ok) => {
    expect(NotifyRequestSchema.safeParse(input).success).toBe(ok);
  });
});

describe("tiers and workflows", () => {
  it("maps kinds to factory.yaml tiers", () => {
    expect(notifyTier({ kind: "pr_opened" })).toBe("previews");
    expect(notifyTier({ kind: "pr_updated" })).toBe("previews");
    expect(notifyTier({ kind: "deployed" })).toBe("routine");
    expect(notifyTier({ kind: "review_posted", verdict: "pass" })).toBe("routine");
    expect(notifyTier({ kind: "review_posted", verdict: "escalate" })).toBe("blocking");
    for (const k of ["plan_ready", "blocked", "run_failed", "deploy_failed"] as const) expect(notifyTier({ kind: k })).toBe("blocking");
  });

  it("every kind is sent by exactly one workflow", () => {
    const owners = NOTIFY_KINDS.map((k) => Object.entries(NOTIFY_WORKFLOWS).filter(([, w]) => w.kinds.includes(k)).map(([f]) => f));
    for (const o of owners) expect(o).toHaveLength(1);
  });
});

describe("NOTIFY_WORKFLOWS against the installed workflows", () => {
  // A trigger a factory workflow gains without its notify events (as globalhost.yml's pull_request_target for
  // factory:fix-review once did) makes the Worker refuse every notification from that path as bad_event. Exact on
  // purpose: a new trigger that must not notify needs a deliberate exception here.
  const root = fileURLToPath(new URL("../../../templates/", import.meta.url));
  const sets = readdirSync(`${root}new-product/`, { withFileTypes: true }).filter((d) => d.isDirectory());
  const dirs = [".github/workflows/", ...sets.map((d) => `new-product/${d.name}/.github/workflows/`)].filter((d) => existsSync(`${root}${d}`));
  const cases = dirs.flatMap((dir) => readdirSync(`${root}${dir}`).filter((f) => Object.hasOwn(NOTIFY_WORKFLOWS, f)).map((f) => [`${dir}${f}`, f] as const));

  it("finds globalhost.yml in the installed set and in each new-product set", () => {
    expect(cases.filter(([, f]) => f === "globalhost.yml")).toHaveLength(1 + sets.length);
  });

  it.each(cases)("%s: every trigger is an event it may notify from, and no more", (path, file) => {
    const on = (parse(readFileSync(`${root}${path}`, "utf8")) as { on: Record<string, unknown> }).on;
    expect([...NOTIFY_WORKFLOWS[file]!.events].sort()).toEqual(Object.keys(on).sort());
  });
});
