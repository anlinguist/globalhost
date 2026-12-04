// Per-repository bucket principals (ADR-0022 §3): numu-know's jobs can't read or write related's objects. The IAM
// conditions are evaluated here, against real object names from packages/dispatch's layout, by a small evaluator for
// the CEL subset these conditions use (==, startsWith, endsWith, &&, ||, parentheses on resource.name).
import { describe, expect, it } from "vitest";
import { parseFactoryConfig } from "../src/config.js";
import { BASE, BROKER_IMAGE, NUMU, POOL, PROJECT, RELATED, appKeyReaders, ofType, runFactory, type Registered } from "./harness.js";

const CONTROL = "globalhost-control";
const RUNS = "globalhost-runs";
const TOKEN_BROKER = { image: BROKER_IMAGE, appId: "1234567" };
const DISPATCH_SA = `serviceAccount:globalhost-gh-dispatch@${PROJECT}.iam.gserviceaccount.com`;
const REVIEW_SA = `serviceAccount:globalhost-gh-review@${PROJECT}.iam.gserviceaccount.com`;
const dispatchOf = (id: string) => `principalSet://iam.googleapis.com/${POOL}/attribute.dispatch/${id}@globalhost`;
const reviewOf = (id: string) => `principalSet://iam.googleapis.com/${POOL}/attribute.review/${id}@globalhost-review`;

// ── A tiny evaluator for the conditions' CEL subset ──────────────────────────────────────────────────────────────
type Tok = { t: "str"; v: string } | { t: "op"; v: string };
function tokenize(expr: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < expr.length) {
    const c = expr[i]!;
    if (c === " ") {
      i++;
    } else if (c === '"') {
      const j = expr.indexOf('"', i + 1);
      if (j < 0) throw new Error("unterminated string");
      out.push({ t: "str", v: expr.slice(i + 1, j) });
      i = j + 1;
    } else {
      const m = /^(resource\.name\.startsWith\(|resource\.name\.endsWith\(|resource\.name ==|&&|\|\||\(|\))/.exec(expr.slice(i));
      if (!m) throw new Error(`unsupported CEL at: ${expr.slice(i, i + 30)}`);
      out.push({ t: "op", v: m[1]! });
      i += m[1]!.length;
    }
  }
  return out;
}

/** Whether `condition` grants access to `resource` (a full `projects/_/buckets/<b>/objects/<name>` resource name). */
function allows(condition: string, resource: string): boolean {
  const toks = tokenize(condition);
  let p = 0;
  const peek = () => toks[p];
  const take = (v?: string) => {
    const t = toks[p++];
    if (!t || (v !== undefined && t.v !== v)) throw new Error(`expected ${v ?? "token"}`);
    return t;
  };
  const str = () => {
    const t = take();
    if (t.t !== "str") throw new Error("expected string");
    return t.v;
  };
  const atom = (): boolean => {
    const t = take();
    if (t.v === "(") {
      const v = or();
      take(")");
      return v;
    }
    if (t.v === "resource.name ==") return resource === str();
    if (t.v === "resource.name.startsWith(") {
      const v = resource.startsWith(str());
      take(")");
      return v;
    }
    if (t.v === "resource.name.endsWith(") {
      const v = resource.endsWith(str());
      take(")");
      return v;
    }
    throw new Error(`unexpected ${t.v}`);
  };
  const and = (): boolean => {
    let v = atom();
    while (peek()?.v === "&&") {
      take();
      v = atom() && v;
    }
    return v;
  };
  const or = (): boolean => {
    let v = and();
    while (peek()?.v === "||") {
      take();
      v = and() || v;
    }
    return v;
  };
  const result = or();
  if (p !== toks.length) throw new Error("trailing tokens");
  return result;
}

const obj = (bucket: string, name: string) => `projects/_/buckets/${bucket}/objects/${name}`;

/** What a principal may do with one object: the roles of every bucket grant whose condition matches. */
function rolesOn(rs: Registered[], member: string, bucket: string, name: string): string[] {
  return ofType(rs, "gcp:storage/bucketIAMMember:BucketIAMMember")
    .filter((g) => g.inputs.member === member && g.inputs.bucket === bucket)
    .filter((g) => {
      const c = g.inputs.condition as { expression: string } | undefined;
      return c === undefined || allows(c.expression, obj(bucket, name));
    })
    .map((g) => String(g.inputs.role))
    .sort();
}

// Every object a repo's jobs touch, in packages/dispatch's layout.
const objectsOf = (r: { name: string }) => {
  const key = r.name.replace("/", "__");
  const lower = r.name.toLowerCase();
  return {
    control: [`spend/2026-12-02/${key}.json`, `locks/${key}/builder-0.json`, `reviews/${lower}/pr-7.json`, `reviews/${lower}/pr-7/${"a".repeat(40)}.claim.json`],
    runs: [`${r.name}/run-123/turn-1/run.json`, `${r.name}/run-123/turn-1/result.bundle`, `${lower}/reviews/pr-7/${"a".repeat(40)}/run-1/review.json`],
  };
};

describe("bucketPrincipals: per-repo", () => {
  const patch = { tokenBroker: TOKEN_BROKER, removeDirectAppKeyAccess: true, bucketPrincipals: "per-repo" as const };

  it("AC: numu-know's dispatcher and reviewer principals can't read or write any of related's objects", async () => {
    const { resources } = await runFactory(patch);
    const theirs = objectsOf(RELATED);
    for (const member of [dispatchOf(NUMU.id), reviewOf(NUMU.id)]) {
      for (const name of theirs.control) expect(rolesOn(resources, member, CONTROL, name), `${member} on ${name}`).toEqual([]);
      for (const name of theirs.runs) expect(rolesOn(resources, member, RUNS, name), `${member} on ${name}`).toEqual([]);
    }
    // And the other way round.
    for (const name of [...objectsOf(NUMU).control]) expect(rolesOn(resources, dispatchOf(RELATED.id), CONTROL, name)).toEqual([]);
  });

  it("gives each repo's dispatcher exactly what it uses today, on its own objects", async () => {
    const { resources } = await runFactory(patch);
    const m = dispatchOf(NUMU.id);
    expect(rolesOn(resources, m, CONTROL, "spend/2026-12-02/anlinguist__numu-know.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, CONTROL, "locks/anlinguist__numu-know/builder-1.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, CONTROL, "state.json")).toEqual(["roles/storage.objectViewer"]);
    expect(rolesOn(resources, m, RUNS, "anlinguist/numu-know/run-9/turn-2/report.json")).toEqual(["roles/storage.objectCreator", "roles/storage.objectViewer"]);
    // The global budget (ADR-0032): the owner's limits read-only; the shared day ledger, and nothing else under budget/.
    expect(rolesOn(resources, m, CONTROL, "budget/limits.json")).toEqual(["roles/storage.objectViewer"]);
    expect(rolesOn(resources, m, CONTROL, "budget/days/2026-12-02.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, CONTROL, "budget/limits.json.bak")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "budget/other.json")).toEqual([]);
    // Not the reviewer's state, not metrics, not a lookalike repo.
    expect(rolesOn(resources, m, CONTROL, "reviews/anlinguist/numu-know/pr-7.json")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "metrics/2026-12-02.json")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "locks/anlinguist__numu-know-evil/builder-0.json")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "spend/2026-12-02/anlinguist__numu-know.json.bak")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "spend/2026-12-02/x__anlinguist__numu-know.json")).toEqual([]);
    expect(rolesOn(resources, m, RUNS, "anlinguist/numu-know-evil/run/turn-1/run.json")).toEqual([]);
  });

  it("lets a dispatcher read, not write, its own repo's review archives for fix rounds (ADR-0027), also when its name has capitals", async () => {
    const mixed = { name: "Anlinguist/Mixed-Case", id: "900000002", defaultBranch: "main" };
    const { resources } = await runFactory({ ...patch, dispatchRepos: [NUMU, mixed], reviewRepos: [NUMU, mixed] });
    const review = (name: string) => `${name.toLowerCase()}/reviews/pr-7/${"a".repeat(40)}/run-1/review.json`;
    // All-lowercase: already under its run prefix (unchanged condition).
    expect(rolesOn(resources, dispatchOf(NUMU.id), RUNS, review(NUMU.name))).toContain("roles/storage.objectViewer");
    // Mixed case: read only on the lowercased review prefix; no create there.
    expect(rolesOn(resources, dispatchOf(mixed.id), RUNS, review(mixed.name))).toEqual(["roles/storage.objectViewer"]);
    // Never another repo's reviews.
    expect(rolesOn(resources, dispatchOf(mixed.id), RUNS, review(NUMU.name))).toEqual([]);
    expect(rolesOn(resources, dispatchOf(NUMU.id), RUNS, review(mixed.name))).toEqual([]);
  });

  it("gives each repo's reviewer exactly what the shared review identity has, on its own objects", async () => {
    const { resources } = await runFactory(patch);
    const m = reviewOf(NUMU.id);
    expect(rolesOn(resources, m, CONTROL, "reviews/anlinguist/numu-know/pr-7.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, CONTROL, "spend/2026-12-02/anlinguist__numu-know.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, CONTROL, "state.json")).toEqual(["roles/storage.objectViewer"]);
    expect(rolesOn(resources, m, CONTROL, "locks/anlinguist__numu-know/builder-0.json")).toEqual([]);
    expect(rolesOn(resources, m, CONTROL, "budget/limits.json")).toEqual(["roles/storage.objectViewer"]);
    expect(rolesOn(resources, m, CONTROL, "budget/days/2026-12-02.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, m, RUNS, `anlinguist/numu-know/reviews/pr-7/${"a".repeat(40)}/run-1/review.json`)).toEqual(["roles/storage.objectCreator"]);
    expect(rolesOn(resources, m, RUNS, "anlinguist/numu-know/run-9/turn-2/report.json")).toEqual([]);
  });

  it("conditions every per-repo grant and grants nothing on the bucket itself (no listing)", async () => {
    const { resources } = await runFactory(patch);
    const perRepo = ofType(resources, "gcp:storage/bucketIAMMember:BucketIAMMember").filter((g) => String(g.inputs.member).startsWith("principalSet://"));
    expect(perRepo.length).toBe(2 * 6 + 2 * 5); // dispatch: 6 grants per repo; review: 5 (2 each for the global budget)
    for (const g of perRepo) {
      const c = g.inputs.condition as { expression: string } | undefined;
      expect(c?.expression, g.name).toBeTruthy();
      expect(allows(c!.expression, `projects/_/buckets/${String(g.inputs.bucket)}`), g.name).toBe(false);
    }
  });

  it("deletes the shared accounts: no sa:gh-dispatch or sa:globalhost-gh-review, no bindings to them", async () => {
    const { resources, outputs } = await runFactory(patch);
    const text = JSON.stringify(resources.map((r) => r.inputs));
    expect(text).not.toContain("globalhost-gh-dispatch@");
    expect(text).not.toContain("globalhost-gh-review@");
    expect(ofType(resources, "gcp:serviceaccount/account:Account").map((r) => r.inputs.accountId)).not.toContain("globalhost-gh-dispatch");
    expect(appKeyReaders(resources)).toEqual([`serviceAccount:globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`]);
    expect(outputs.ghDispatchServiceAccount).toBeUndefined();
    expect(outputs.reviewServiceAccount).toBeUndefined();
    // The providers stay: the per-repo principals are minted through them.
    expect(ofType(resources, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").map((r) => r.name)).toEqual(
      expect.arrayContaining(["dispatch-provider", "review-provider"]),
    );
  });

  it("leaves nightly metrics and cleanup with their full reads (factory repo's main only)", async () => {
    const { resources } = await runFactory(patch);
    const nightly = `serviceAccount:globalhost-gh-nightly@${PROJECT}.iam.gserviceaccount.com`;
    const cleanup = `serviceAccount:globalhost-gh-cleanup@${PROJECT}.iam.gserviceaccount.com`;
    for (const name of [...objectsOf(NUMU).runs, ...objectsOf(RELATED).runs]) expect(rolesOn(resources, nightly, RUNS, name)).toContain("roles/storage.objectViewer");
    for (const name of [...objectsOf(NUMU).control, ...objectsOf(RELATED).control]) {
      expect(rolesOn(resources, nightly, CONTROL, name)).toContain("roles/storage.objectViewer");
      expect(rolesOn(resources, cleanup, CONTROL, name)).toContain("roles/storage.objectViewer");
    }
  });
});

describe("bucketPrincipals: both (transition)", () => {
  it("keeps the shared accounts and their grants, and adds the per-repo ones", async () => {
    const { resources } = await runFactory({ tokenBroker: TOKEN_BROKER, bucketPrincipals: "both" });
    expect(rolesOn(resources, DISPATCH_SA, CONTROL, "spend/2026-12-02/anlinguist__related.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, REVIEW_SA, CONTROL, "reviews/anlinguist/related/pr-1.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, dispatchOf(NUMU.id), CONTROL, "spend/2026-12-02/anlinguist__numu-know.json")).toEqual(["roles/storage.objectUser"]);
    expect(rolesOn(resources, dispatchOf(NUMU.id), CONTROL, "spend/2026-12-02/anlinguist__related.json")).toEqual([]);
    expect(appKeyReaders(resources)).toEqual([`serviceAccount:globalhost-token-broker@${PROJECT}.iam.gserviceaccount.com`, DISPATCH_SA, REVIEW_SA]);
  });
});

describe("bucketPrincipals: service-account (default, today's live config)", () => {
  it("creates no per-repo grants", async () => {
    const { resources } = await runFactory();
    expect(ofType(resources, "gcp:storage/bucketIAMMember:BucketIAMMember").filter((g) => String(g.inputs.member).startsWith("principalSet://"))).toEqual([]);
    expect(parseFactoryConfig(BASE).bucketPrincipals).toBe("service-account");
  });

  it("refuses per-repo without removeDirectAppKeyAccess", () => {
    expect(() => parseFactoryConfig({ ...BASE, tokenBroker: TOKEN_BROKER, bucketPrincipals: "per-repo" })).toThrow(/needs removeDirectAppKeyAccess/);
    expect(() => parseFactoryConfig({ ...BASE, bucketPrincipals: "per-repo-ish" as never })).toThrow();
  });
});

describe("the condition evaluator itself", () => {
  it("evaluates the subset correctly and refuses anything else", () => {
    expect(allows('resource.name == "a"', "a")).toBe(true);
    expect(allows('resource.name.startsWith("a/") && resource.name.endsWith(".json")', "a/x.json")).toBe(true);
    expect(allows('resource.name.startsWith("a/") && resource.name.endsWith(".json")', "a/x.txt")).toBe(false);
    expect(allows('(resource.name == "x") || resource.name.startsWith("b")', "bz")).toBe(true);
    expect(() => allows('resource.name.matches(".*")', "a")).toThrow(/unsupported/);
    expect(() => allows("true", "a")).toThrow(/unsupported/);
  });
});
