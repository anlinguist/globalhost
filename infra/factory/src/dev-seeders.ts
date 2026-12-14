// Dev seeding (ADR-0036): a preview product with `seed: true` gets `<product>-dev-seeder`, which the product repo's
// `globalhost-seed.yml` becomes on a push to the default branch (or a manual run there) to write its fixtures to the
// dev project. The identity lives in the factory project; its grants are on the dev project only: Firestore through
// `roles/datastore.user`, and object create/delete on the dev project's default Firebase Storage bucket. No Firebase
// Auth, no project-wide Storage role, nothing on any prod project.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { FactoryConfig, PreviewProduct } from "./config.js";

export const SEED_WORKFLOW = ".github/workflows/globalhost-seed.yml";
/** The two triggers the workflow has: a push to the default branch that touches the seed, and a manual run. */
export const SEED_EVENTS = ["push", "workflow_dispatch"] as const;
export const SEED_FIRESTORE_ROLE = "roles/datastore.user";
/**
 * Overwriting an object needs create and delete; nothing reads, lists or changes ACLs. Narrower than any predefined
 * role (`objectCreator` can't overwrite, `objectUser` also reads and lists everything).
 */
export const SEED_OBJECT_PERMISSIONS = ["storage.objects.create", "storage.objects.delete"] as const;

export const seedProviderId = (p: PreviewProduct) => `${p.product}-seed`;
export const seederAccountId = (p: PreviewProduct) => `${p.product}-dev-seeder`;
/** The dev project's default Firebase Storage bucket: the only bucket the seeder can write. */
export const seedBucket = (p: PreviewProduct) => `${p.devProject}.firebasestorage.app`;

/**
 * Only the default branch's copy of the seed workflow, on a push to that branch or a manual run of it there, on a
 * GitHub-hosted runner. A PR (any event, any branch) can't mint it, and neither can another workflow, even one that
 * calls this one.
 */
export function seedProviderCondition(config: FactoryConfig, p: PreviewProduct): string {
  const ref = `refs/heads/${p.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${p.repo.id}'`,
    `assertion.event_name in [${SEED_EVENTS.map((e) => `'${e}'`).join(", ")}]`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${p.repo.name}/${SEED_WORKFLOW}@${ref}'`,
    // The top-level workflow too: if the seed file ever became callable (workflow_call), job_workflow_ref would name
    // it even when another workflow called it.
    `assertion.workflow_ref == '${p.repo.name}/${SEED_WORKFLOW}@${ref}'`,
    `assertion.runner_environment == 'github-hosted'`,
  ].join(" && ");
}

export interface DevSeederInputs {
  config: FactoryConfig;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
}

export function createDevSeeders({ config, pool, afterApis }: DevSeederInputs) {
  const { project } = config;
  const seeders = config.previews
    .filter((p) => p.seed)
    .map((p) => {
      const n = (s: string) => `${p.product}-${s}`;
      const dev = p.devProject;
      const provider = new gcp.iam.WorkloadIdentityPoolProvider(
        n("seed-provider"),
        {
          project,
          workloadIdentityPoolId: pool.workloadIdentityPoolId,
          workloadIdentityPoolProviderId: seedProviderId(p),
          displayName: `${p.product} dev seeder`,
          description: `${p.repo.name} ${SEED_WORKFLOW} on ${p.repo.defaultBranch} (push, workflow_dispatch) -> seed ${dev}`,
          oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
          attributeMapping: {
            "google.subject": "assertion.sub",
            "attribute.repository_id": "assertion.repository_id",
            // No other provider maps this attribute, so only this provider's tokens match the binding below.
            "attribute.dev_seed": "assertion.repository_id",
          },
          attributeCondition: seedProviderCondition(config, p),
        },
        afterApis,
      );
      const sa = new gcp.serviceaccount.Account(
        n("dev-seeder"),
        {
          project,
          accountId: seederAccountId(p),
          displayName: `${p.product} dev seeder`,
          description: `Writes ${p.product}'s fixtures to ${dev}: Firestore, and objects in ${seedBucket(p)}. Nothing else.`,
        },
        afterApis,
      );
      const member = pulumi.interpolate`serviceAccount:${sa.email}`;
      new gcp.serviceaccount.IAMMember(n("dev-seeder-wif"), {
        serviceAccountId: sa.name,
        role: "roles/iam.workloadIdentityUser",
        member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.dev_seed/${p.repo.id}`,
      });
      new gcp.projects.IAMMember(n("dev-seeder-firestore"), { project: dev, role: SEED_FIRESTORE_ROLE, member });
      const objectsRole = new gcp.projects.IAMCustomRole(n("dev-seeder-objects-role"), {
        project: dev,
        roleId: "globalhostDevSeederObjects",
        title: "globalhost dev seeder: write objects",
        description: "Create and overwrite (delete) objects, granted on the default Firebase Storage bucket only. Managed by globalhost infra/factory.",
        permissions: [...SEED_OBJECT_PERMISSIONS],
      });
      new gcp.storage.BucketIAMMember(n("dev-seeder-objects"), { bucket: seedBucket(p), role: objectsRole.name, member });
      return pulumi.output({
        product: p.product,
        devProject: dev,
        workloadIdentityProvider: provider.name,
        serviceAccount: sa.email,
      });
    });
  return { devSeeders: pulumi.all(seeders) };
}
