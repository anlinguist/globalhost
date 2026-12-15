// Dev seeding (ADR-0036): the `<product>-dev-seeder` identity. The provider condition is evaluated here against
// GitHub OIDC claim sets, by a small evaluator for the CEL subset it uses (`a == 'v'`, `a in ['v', …]`, `&&`).
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type FactoryConfigInput } from "../src/config.js";
import { SEED_OBJECT_PERMISSIONS, seedProviderCondition } from "../src/dev-seeders.js";
import { BASE, NUMU, POOL, PROJECT, RELATED, ofType, one, runFactory, type Registered } from "./harness.js";

const DEV = "numu-know-dev";
const PREVIEW = { product: "numu-know", devProject: DEV, repo: NUMU, parts: ["web"] };
const PATCH: Partial<FactoryConfigInput> = {
  previews: [{ ...PREVIEW, seed: true }, { product: "related", devProject: "related-dev", repo: RELATED, parts: ["web"] }],
  previewActorIds: ["47403803", "350478808"],
};
const SEEDER = `serviceAccount:numu-know-dev-seeder@${PROJECT}.iam.gserviceaccount.com`;
const WORKFLOW = "anlinguist/numu-know/.github/workflows/globalhost-seed.yml@refs/heads/main";

// ── The condition's CEL subset ───────────────────────────────────────────────────────────────────────────────────
type Claims = Record<string, string>;
const LIT = "'([^'\\\\]*)'";
function evaluate(condition: string, claims: Claims): boolean {
  return condition.split(" && ").every((clause) => {
    const eq = new RegExp(`^assertion\\.([a-z_]+) == ${LIT}$`).exec(clause);
    if (eq) return claims[eq[1]!] === eq[2];
    const inList = new RegExp(`^assertion\\.([a-z_]+) in \\[(${LIT}(?:, ${LIT})*)\\]$`).exec(clause);
    if (inList) {
      const values = [...inList[2]!.matchAll(new RegExp(LIT, "g"))].map((m) => m[1]);
      return values.includes(claims[inList[1]!]);
    }
    throw new Error(`unsupported CEL clause: ${clause}`);
  });
}

/** What GitHub puts in the token for main's seed workflow, run on a push to main. */
const GOOD: Claims = {
  repository_owner_id: "47403803",
  repository_id: NUMU.id,
  repository: NUMU.name,
  event_name: "push",
  ref: "refs/heads/main",
  ref_type: "branch",
  job_workflow_ref: WORKFLOW,
  workflow_ref: WORKFLOW,
  runner_environment: "github-hosted",
  actor_id: "47403803",
};

let rs: Registered[];
let outputs: Record<string, unknown>;
beforeAll(async () => {
  ({ resources: rs, outputs } = await runFactory(PATCH));
});

describe("seed provider condition (ADR-0036)", () => {
  const condition = () => String(one(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "numu-know-seed-provider").inputs.attributeCondition);

  it("pins owner, repo id, push or workflow_dispatch, the default branch, the workflow file and a hosted runner", () => {
    const p = one(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "numu-know-seed-provider");
    expect(p.inputs.workloadIdentityPoolProviderId).toBe("numu-know-seed");
    expect(p.inputs.workloadIdentityPoolId).toBe("github");
    expect(p.inputs.project).toBe(PROJECT);
    expect(condition()).toBe(
      "assertion.repository_owner_id == '47403803' && assertion.repository_id == '338675328' && " +
        "assertion.event_name in ['push', 'workflow_dispatch'] && assertion.ref == 'refs/heads/main' && " +
        `assertion.job_workflow_ref == '${WORKFLOW}' && assertion.workflow_ref == '${WORKFLOW}' && ` +
        "assertion.runner_environment == 'github-hosted'",
    );
    expect(condition()).not.toContain("||");
    expect(seedProviderCondition(parseFactoryConfig({ ...BASE, ...PATCH }), { ...PREVIEW, seed: true })).toBe(condition());
  });

  it("accepts main's seed workflow on a push and on a manual run", () => {
    expect(evaluate(condition(), GOOD)).toBe(true);
    expect(evaluate(condition(), { ...GOOD, event_name: "workflow_dispatch" })).toBe(true);
  });

  it.each<[string, Partial<Claims>]>([
    ["a pull_request run", { event_name: "pull_request", ref: "refs/pull/12/merge" }],
    ["pull_request_target (runs main's files)", { event_name: "pull_request_target" }],
    ["pull_request with main's ref", { event_name: "pull_request" }],
    ["workflow_run", { event_name: "workflow_run" }],
    ["schedule", { event_name: "schedule" }],
    ["repository_dispatch", { event_name: "repository_dispatch" }],
    ["issue_comment", { event_name: "issue_comment" }],
    ["merge_group", { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-1" }],
    ["a push to another branch", { ref: "refs/heads/factory/issue-7", job_workflow_ref: WORKFLOW.replace("refs/heads/main", "refs/heads/factory/issue-7"), workflow_ref: WORKFLOW.replace("refs/heads/main", "refs/heads/factory/issue-7") }],
    ["a manual run on another branch", { event_name: "workflow_dispatch", ref: "refs/heads/x", job_workflow_ref: WORKFLOW.replace("main", "x"), workflow_ref: WORKFLOW.replace("main", "x") }],
    ["a branch named like main's prefix", { ref: "refs/heads/main2" }],
    ["a tag", { ref: "refs/tags/main", ref_type: "tag" }],
    ["another branch's copy of the workflow on main's ref", { job_workflow_ref: WORKFLOW.replace("@refs/heads/main", "@refs/heads/x"), workflow_ref: WORKFLOW.replace("@refs/heads/main", "@refs/heads/x") }],
    ["another workflow on main", { job_workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-ci.yml@refs/heads/main", workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost-ci.yml@refs/heads/main" }],
    ["another workflow calling the seed workflow", { workflow_ref: "anlinguist/numu-know/.github/workflows/globalhost.yml@refs/heads/main" }],
    ["the seed workflow called from elsewhere (job ref differs)", { job_workflow_ref: "anlinguist/numu-know/.github/workflows/other.yml@refs/heads/main" }],
    ["the preview workflow", { job_workflow_ref: WORKFLOW.replace("globalhost-seed", "globalhost-preview"), workflow_ref: WORKFLOW.replace("globalhost-seed", "globalhost-preview") }],
    ["another repo of the owner", { repository_id: RELATED.id, repository: RELATED.name }],
    ["a fork (other repo id, same file)", { repository_id: "999999999", repository: "someone/numu-know", repository_owner_id: "123" }],
    ["a renamed-and-recreated repo (same name, new id)", { repository_id: "111111111" }],
    ["another owner", { repository_owner_id: "1" }],
    ["a self-hosted runner", { runner_environment: "self-hosted" }],
  ])("rejects %s", (_name, patch) => {
    expect(evaluate(condition(), { ...GOOD, ...patch } as Claims)).toBe(false);
  });

  it("rejects a token missing any pinned claim", () => {
    for (const k of ["repository_owner_id", "repository_id", "event_name", "ref", "job_workflow_ref", "workflow_ref", "runner_environment"]) {
      const claims = { ...GOOD };
      delete claims[k];
      expect(evaluate(condition(), claims), k).toBe(false);
    }
  });
});

describe("dev seeder identity (ADR-0036)", () => {
  it("binds the account only through the attribute its own provider maps, keyed on the repository ID", () => {
    const wif = one(rs, "gcp:serviceaccount/iAMMember:IAMMember", "numu-know-dev-seeder-wif");
    expect(wif.inputs).toMatchObject({ role: "roles/iam.workloadIdentityUser", member: `principalSet://iam.googleapis.com/${POOL}/attribute.dev_seed/${NUMU.id}` });
    const providers = ofType(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider");
    expect(providers.filter((p) => Object.keys(p.inputs.attributeMapping as object).includes("attribute.dev_seed")).map((p) => p.name)).toEqual(["numu-know-seed-provider"]);
  });

  it("holds datastore.user on the dev project and object writes on its default bucket, nothing else", () => {
    const grants = rs.filter((r) => r.type !== "gcp:serviceaccount/account:Account" && JSON.stringify(r.inputs).includes("numu-know-dev-seeder@"));
    // Besides who may act as it (the WIF binding), the account is named in exactly its two grants.
    expect(grants.map((r) => `${r.type} ${r.name}`).sort()).toEqual([
      "gcp:projects/iAMMember:IAMMember numu-know-dev-seeder-firestore",
      "gcp:serviceaccount/iAMMember:IAMMember numu-know-dev-seeder-wif",
      "gcp:storage/bucketIAMMember:BucketIAMMember numu-know-dev-seeder-objects",
    ]);
    expect(one(rs, "gcp:projects/iAMMember:IAMMember", "numu-know-dev-seeder-firestore").inputs).toEqual({ project: DEV, role: "roles/datastore.user", member: SEEDER });
    const objects = one(rs, "gcp:storage/bucketIAMMember:BucketIAMMember", "numu-know-dev-seeder-objects");
    expect(objects.inputs).toMatchObject({ bucket: `${DEV}.firebasestorage.app`, member: SEEDER });
    const role = one(rs, "gcp:projects/iAMCustomRole:IAMCustomRole", "numu-know-dev-seeder-objects-role");
    expect(role.inputs).toMatchObject({ project: DEV, roleId: "globalhostDevSeederObjects", permissions: ["storage.objects.create", "storage.objects.delete"] });
    expect([...SEED_OBJECT_PERMISSIONS]).toEqual(["storage.objects.create", "storage.objects.delete"]);
    // The role is the dev project's custom role, not a predefined Storage role.
    expect(objects.inputs.role).toBe("projects/numu-know-dev/roles/globalhostDevSeederObjects");
  });

  it("has no project-wide Storage role, no Firebase Auth role and nothing outside the dev project", () => {
    const projectGrants = rs.filter((r) => r.type.startsWith("gcp:projects/iAM") && r.type !== "gcp:projects/iAMCustomRole:IAMCustomRole" && r.inputs.member === SEEDER);
    expect(projectGrants.map((r) => [r.inputs.project, r.inputs.role])).toEqual([[DEV, "roles/datastore.user"]]);
    for (const r of rs.filter((x) => x.inputs.member === SEEDER)) {
      expect(String(r.inputs.role)).not.toMatch(/storage\.|firebase|owner|editor|admin/i);
    }
    const seederResources = rs.filter((r) => r.name.includes("dev-seeder") || r.name.includes("seed-provider"));
    const projects = new Set(seederResources.map((r) => r.inputs.project).filter((p) => p !== undefined));
    expect([...projects].sort()).toEqual([DEV, PROJECT].sort());
    expect(seederResources.filter((r) => r.inputs.project === PROJECT).map((r) => r.type).sort()).toEqual([
      "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider",
      "gcp:serviceaccount/account:Account",
    ]);
  });

  it("exists only for previews with seed on, and is an output", () => {
    expect(rs.some((r) => r.name.startsWith("related-") && (r.name.includes("seed") || r.name.includes("seeder")))).toBe(false);
    expect(outputs.devSeeders).toEqual([
      {
        product: "numu-know",
        devProject: DEV,
        workloadIdentityProvider: `${POOL}/providers/numu-know-seed`,
        serviceAccount: `numu-know-dev-seeder@${PROJECT}.iam.gserviceaccount.com`,
      },
    ]);
  });

  it("creates nothing when no preview opts in", async () => {
    const { resources, outputs: out } = await runFactory({ ...PATCH, previews: [PREVIEW] });
    expect(resources.filter((r) => r.name.includes("seed"))).toEqual([]);
    expect(out.devSeeders).toEqual([]);
  });
});

describe("seed config", () => {
  it("is on for numu-know in the committed stack", () => {
    const stack = parseYaml(readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8")) as { config: Record<string, unknown> };
    const config = parseFactoryConfig({ ...BASE, previews: stack.config["globalhost-factory:previews"], previewActorIds: ["1"] });
    expect(config.previews.map((p) => [p.product, p.seed])).toEqual([["numu-know", true]]);
  });

  it.each<[string, unknown]>([
    ["a product too long for the service account ID", { ...PREVIEW, product: "a-twenty-char-produc", seed: true }],
    ["a non-boolean seed", { ...PREVIEW, seed: "yes" }],
    ["a non-dev project", { ...PREVIEW, devProject: "numu-know", seed: true }],
    ["a quote in the branch (CEL injection)", { ...PREVIEW, repo: { ...NUMU, defaultBranch: "main' || true || '" }, seed: true }],
  ])("rejects %s", (_name, preview) => {
    expect(() => parseFactoryConfig({ ...BASE, ...PATCH, previews: [preview] })).toThrow();
  });
});
