// Cloud Run releases (ADR-0033; packages/adapters/cloud-run). Off by default: nothing here exists until the owner adds
// a `cloudRunReleases` entry. Per entry:
//   - `<product>-deploy`, a service account in the factory project that only the default branch's
//     `globalhost-release.yml`, on a push, in the `release` environment, on a GitHub-hosted runner, can impersonate
//     (its own WIF provider, keyed on the immutable repository ID). The build job of that workflow has no id-token, so
//     it can't mint this or any identity;
//   - an Artifact Registry repository in the prod project, with cleanup policies, that only the deployer can write;
//   - on the prod project: get/update of the one service and get of its revisions (IAM-conditioned on its name),
//     operation reads and request-count metric reads, and actAs on the service's runtime account only.
// The deployer can't create or delete services, change IAM, read secrets or touch any other service.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { CloudRunRelease, FactoryConfig } from "./config.js";
import { RELEASE_WORKFLOW } from "./releases.js";

/** The GitHub environment the deploy job runs in (the adapter's RELEASE_ENVIRONMENT). */
export const RUN_DEPLOY_ENVIRONMENT = "release";
/** Scoped to the one service by an IAM condition on the resource name. */
export const RUN_DEPLOYER_SERVICE_PERMISSIONS = ["run.revisions.get", "run.services.get", "run.services.update"] as const;
/** Not scoped by name: an operation's status, and request counts for the error-rate gate. */
export const RUN_DEPLOYER_PROJECT_PERMISSIONS = ["monitoring.timeSeries.list", "run.operations.get"] as const;
/** Images older than this that no longer carry a commit tag are deleted; the newest KEEP_RECENT are always kept. */
export const UNTAGGED_RETENTION_DAYS = 7;
export const KEEP_RECENT = 20;

export const runDeployProviderId = (r: CloudRunRelease) => `${r.product}-run-deploy`;
export const runDeployAccountId = (r: CloudRunRelease) => `${r.product}-deploy`;
export const runReleaseRepository = (r: CloudRunRelease) => r.repository ?? `${r.product}-releases`;

/** Only the default branch's release workflow, pushed, in the `release` environment, on a GitHub-hosted runner. */
export function runDeployProviderCondition(config: FactoryConfig, r: CloudRunRelease): string {
  const ref = `refs/heads/${r.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${r.repo.id}'`,
    `assertion.event_name == 'push'`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${r.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.workflow_ref == '${r.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.environment == '${RUN_DEPLOY_ENVIRONMENT}'`,
    `assertion.runner_environment == 'github-hosted'`,
  ].join(" && ");
}

/**
 * The IAM condition limiting the service-scoped role to the one service and its revisions. Written with the project
 * ID; IAM may evaluate `resource.name` with the project number for Cloud Run v2 (`projects/123…/locations/…`). Not
 * verified live yet (ADR-0033 Consequences): if the deployer's first `services.get` is denied, switch to the number here.
 */
export const serviceCondition = (r: CloudRunRelease) => {
  const name = `projects/${r.prodProject}/locations/${r.region}/services/${r.service}`;
  return `resource.name == "${name}" || resource.name.startsWith("${name}/")`;
};

export interface RunReleaseInputs {
  config: FactoryConfig;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
}

export function createRunReleases({ config, pool, afterApis }: RunReleaseInputs) {
  const { project } = config;
  const out = config.cloudRunReleases.map((r) => {
    const n = (s: string) => `${r.product}-${s}`;
    const repository = runReleaseRepository(r);

    const provider = new gcp.iam.WorkloadIdentityPoolProvider(
      n("run-deploy-provider"),
      {
        project,
        workloadIdentityPoolId: pool.workloadIdentityPoolId,
        workloadIdentityPoolProviderId: runDeployProviderId(r),
        displayName: `${r.product} Cloud Run deploy`,
        description: `${r.repo.name} ${RELEASE_WORKFLOW} on push to ${r.repo.defaultBranch}, environment ${RUN_DEPLOY_ENVIRONMENT} -> push and roll out`,
        oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.repository_id": "assertion.repository_id",
          // Only this provider maps it, so a binding on it can't be reached through any other provider in the pool.
          "attribute.run_deploy": "assertion.repository_id",
        },
        attributeCondition: runDeployProviderCondition(config, r),
      },
      afterApis,
    );
    const sa = new gcp.serviceaccount.Account(
      n("run-deploy"),
      {
        project,
        accountId: runDeployAccountId(r),
        displayName: `${r.product} Cloud Run deployer`,
        description: `Pushes ${r.repo.name} release images and rolls out the ${r.service} service in ${r.prodProject}. Nothing else.`,
      },
      afterApis,
    );
    new gcp.serviceaccount.IAMMember(n("run-deploy-wif"), {
      serviceAccountId: sa.name,
      role: "roles/iam.workloadIdentityUser",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.run_deploy/${r.repo.id}`,
    });
    const deployer = pulumi.interpolate`serviceAccount:${sa.email}`;

    // ── Release images ──
    const arApi = new gcp.projects.Service(n("api-artifactregistry"), { project: r.prodProject, service: "artifactregistry.googleapis.com", disableOnDestroy: false });
    const repo = new gcp.artifactregistry.Repository(
      n("release-images"),
      {
        project: r.prodProject,
        location: r.region,
        repositoryId: repository,
        format: "DOCKER",
        description: `${r.product} release images, pushed by digest by ${runDeployAccountId(r)}. Managed by globalhost infra/factory.`,
        // Untagged images go after a week; the newest are kept whatever their age, so a rollback target is always there.
        cleanupPolicyDryRun: false,
        cleanupPolicies: [
          { id: "delete-untagged", action: "DELETE", condition: { tagState: "UNTAGGED", olderThan: `${UNTAGGED_RETENTION_DAYS * 86400}s` } },
          { id: "delete-old", action: "DELETE", condition: { tagState: "ANY", olderThan: `${90 * 86400}s` } },
          { id: "keep-recent", action: "KEEP", mostRecentVersions: { keepCount: KEEP_RECENT } },
        ],
        labels: { "managed-by": "globalhost" },
      },
      { dependsOn: [arApi] },
    );
    new gcp.artifactregistry.RepositoryIamMember(n("release-images-writer"), {
      project: r.prodProject,
      location: r.region,
      repository: repo.repositoryId,
      role: "roles/artifactregistry.writer",
      member: deployer,
    });

    // ── The service ──
    const roleSuffix = r.product.replace(/-/g, "_");
    const serviceRole = new gcp.projects.IAMCustomRole(n("run-deployer-role"), {
      project: r.prodProject,
      roleId: `globalhostRunDeployer_${roleSuffix}`,
      title: `globalhost ${r.product} Cloud Run deployer`,
      description: "Get and update one Cloud Run service and get its revisions (IAM-conditioned on its name). Managed by globalhost infra/factory.",
      permissions: [...RUN_DEPLOYER_SERVICE_PERMISSIONS],
    });
    new gcp.projects.IAMMember(n("run-deployer-service"), {
      project: r.prodProject,
      role: serviceRole.name,
      member: deployer,
      condition: { title: `${r.service}-only`, description: `The ${r.service} service and its revisions only`, expression: serviceCondition(r) },
    });
    const projectRole = new gcp.projects.IAMCustomRole(n("run-deployer-ops-role"), {
      project: r.prodProject,
      roleId: `globalhostRunDeployerOps_${roleSuffix}`,
      title: `globalhost ${r.product} Cloud Run deployer: operations and metrics`,
      description: "Read Cloud Run operations and Monitoring time series for the rollout's gates. Managed by globalhost infra/factory.",
      permissions: [...RUN_DEPLOYER_PROJECT_PERMISSIONS],
    });
    new gcp.projects.IAMMember(n("run-deployer-ops"), { project: r.prodProject, role: projectRole.name, member: deployer });
    // A service update creates a revision that runs as the runtime account, so the deployer must be able to act as it,
    // and only it.
    new gcp.serviceaccount.IAMMember(n("run-deployer-actas"), {
      serviceAccountId: `projects/${r.prodProject}/serviceAccounts/${r.runtimeServiceAccount}`,
      role: "roles/iam.serviceAccountUser",
      member: deployer,
    });

    return pulumi.output({
      product: r.product,
      workloadIdentityProvider: provider.name,
      serviceAccount: sa.email,
      image: pulumi.interpolate`${r.region}-docker.pkg.dev/${r.prodProject}/${repo.repositoryId}/${r.service}`,
    });
  });
  return { cloudRunReleases: pulumi.all(out) };
}
