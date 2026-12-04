// Cloud Run releases (ADR-0032): the deployer identity, the release image repository and its rights on one service.
// Off by default: with no `cloudRunReleases` entry nothing is created.
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig } from "../src/config.js";
import { RUN_DEPLOYER_PROJECT_PERMISSIONS, RUN_DEPLOYER_SERVICE_PERMISSIONS } from "../src/run-releases.js";
import { BASE, NUMU, POOL, PROJECT, ofType, one, runFactory, type Registered } from "./harness.js";

const OBSERVER = { product: "numu-know", prodProject: "numu-know", repo: NUMU };
const RUN = {
  product: "numu-know",
  prodProject: "numu-know",
  repo: NUMU,
  region: "us-central1",
  service: "numu-know",
  runtimeServiceAccount: "numu-know-run@numu-know.iam.gserviceaccount.com",
};
const DEPLOYER = `serviceAccount:numu-know-deploy@${PROJECT}.iam.gserviceaccount.com`;
const TRIGGER = { key: "main", id: "11111111-2222-3333-4444-555555555555", name: "deploy", branch: "^main$", filename: "cloudbuild.yaml", service: "numu-know" };

describe("off by default", () => {
  it("creates no deployer, repository or prod grant without a cloudRunReleases entry", async () => {
    const { resources } = await runFactory({ releaseObservers: [OBSERVER] });
    expect(resources.some((r) => r.name.includes("run-deploy") || r.type.startsWith("gcp:artifactregistry/repository:") && r.name.includes("release-images"))).toBe(false);
  });
});

describe("config", () => {
  it("needs the product's release observer (the observe job confirms the rollout with it)", () => {
    expect(() => parseFactoryConfig({ ...BASE, cloudRunReleases: [RUN] })).toThrow(/needs a releaseObservers entry/);
  });

  it("refuses an enabled Cloud Build deploy trigger alongside it: one deploy path only", () => {
    expect(() => parseFactoryConfig({ ...BASE, releaseObservers: [{ ...OBSERVER, triggers: [TRIGGER] }], cloudRunReleases: [RUN] })).toThrow(/triggers must all be disabled/);
    expect(() => parseFactoryConfig({ ...BASE, releaseObservers: [{ ...OBSERVER, triggers: [{ ...TRIGGER, disabled: true }] }], cloudRunReleases: [RUN] })).not.toThrow();
  });

  it("refuses the default compute account as the runtime account", () => {
    expect(() => parseFactoryConfig({ ...BASE, releaseObservers: [OBSERVER], cloudRunReleases: [{ ...RUN, runtimeServiceAccount: "123-compute@developer.gserviceaccount.com" }] })).toThrow();
  });
});

describe("deployer (ADR-0032 §6)", () => {
  let rs: Registered[];
  beforeAll(async () => {
    ({ resources: rs } = await runFactory({ releaseObservers: [OBSERVER], cloudRunReleases: [RUN] }));
  });

  it("can be minted only by the default branch's release workflow, pushed, in the release environment", () => {
    const p = one(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "numu-know-run-deploy-provider");
    const cond = String(p.inputs.attributeCondition);
    for (const clause of [
      `assertion.repository_id == '${NUMU.id}'`,
      "assertion.event_name == 'push'",
      "assertion.ref == 'refs/heads/main'",
      "assertion.job_workflow_ref == 'anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.workflow_ref == 'anlinguist/numu-know/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.environment == 'release'",
      "assertion.runner_environment == 'github-hosted'",
    ]) {
      expect(cond).toContain(clause);
    }
    expect(cond).not.toContain("||");
    const wif = one(rs, "gcp:serviceaccount/iAMMember:IAMMember", "numu-know-run-deploy-wif");
    expect(wif.inputs.member).toBe(`principalSet://iam.googleapis.com/${POOL}/attribute.run_deploy/${NUMU.id}`);
    for (const other of ofType(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").filter((x) => x.name !== p.name)) {
      expect(Object.keys(other.inputs.attributeMapping as object)).not.toContain("attribute.run_deploy");
    }
  });

  it("gets get/update on the one service only, by IAM condition, plus operation and metric reads", () => {
    const roles = ofType(rs, "gcp:projects/iAMCustomRole:IAMCustomRole").filter((r) => r.name.startsWith("numu-know-run-deployer"));
    expect(roles.map((r) => r.inputs.permissions).sort()).toEqual([[...RUN_DEPLOYER_PROJECT_PERMISSIONS], [...RUN_DEPLOYER_SERVICE_PERMISSIONS]]);
    const all = roles.flatMap((r) => r.inputs.permissions as string[]);
    for (const p of all) expect(p).not.toMatch(/setIamPolicy|\.delete|\.create|secretmanager/);
    const svc = one(rs, "gcp:projects/iAMMember:IAMMember", "numu-know-run-deployer-service");
    expect(svc.inputs.member).toBe(DEPLOYER);
    expect((svc.inputs.condition as { expression: string }).expression).toBe(
      'resource.name == "projects/numu-know/locations/us-central1/services/numu-know" || resource.name.startsWith("projects/numu-know/locations/us-central1/services/numu-know/")',
    );
  });

  it("may act as the service's runtime account only", () => {
    const actAs = ofType(rs, "gcp:serviceaccount/iAMMember:IAMMember").filter((m) => m.inputs.member === DEPLOYER);
    expect(actAs.map((m) => [m.inputs.serviceAccountId, m.inputs.role])).toEqual([["projects/numu-know/serviceAccounts/numu-know-run@numu-know.iam.gserviceaccount.com", "roles/iam.serviceAccountUser"]]);
  });

  it("writes only its own release image repository, which cleans itself up", () => {
    const repo = one(rs, "gcp:artifactregistry/repository:Repository", "numu-know-release-images");
    expect(repo.inputs).toMatchObject({ project: "numu-know", location: "us-central1", repositoryId: "numu-know-releases", format: "DOCKER", cleanupPolicyDryRun: false });
    expect((repo.inputs.cleanupPolicies as unknown[]).length).toBe(3);
    const w = one(rs, "gcp:artifactregistry/repositoryIamMember:RepositoryIamMember", "numu-know-release-images-writer");
    expect(w.inputs).toMatchObject({ role: "roles/artifactregistry.writer", member: DEPLOYER });
  });
});
