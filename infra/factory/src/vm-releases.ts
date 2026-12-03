// VM releases (ADR-0022 §8-12; packages/adapters/gce-vm-pull). Per product in `vmReleases`:
//   - `<product>-release`, a service account in the factory project that only the default branch's
//     `globalhost-release.yml`, on a push, in the `release` environment, on a GitHub-hosted runner, can impersonate
//     (its own WIF provider, keyed on the immutable repository ID);
//   - two asymmetric Cloud KMS keys in the prod project, both software: EC P-256 / SHA-256 and SLH-DSA-SHA2-128s
//     (post-quantum, FIPS 205; ADR-0022 §8a). That account is the only signerVerifier on each. Every release carries
//     both signatures and the VM requires both. The P-256 public half is exported for the owner to install on the VM;
//     the SLH-DSA one isn't (the provider can't read PQC public keys: see below);
//   - a release bucket in the prod project, in the VM's region: that account may create objects under `releases/`
//     (never overwrite or delete them) and may read and replace only `current.json`; the VM's own service account may
//     read; age-based cleanup of old releases;
//   - a daily snapshot schedule for the VM's disk, kept 7 days, attached when `disk` is set.
// Nothing here can reach the VM: it pulls and verifies releases itself.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { FactoryConfig, VmRelease } from "./config.js";
import { RELEASE_WORKFLOW } from "./releases.js";

/** The GitHub environment the publish job runs in (the adapter's RELEASE_ENVIRONMENT). */
export const VM_RELEASE_ENVIRONMENT = "release";
export const SIGNING_ALGORITHM = "EC_SIGN_P256_SHA256";
/**
 * Pure (not pre-hash) SLH-DSA-SHA2-128s: Cloud KMS signs the manifest bytes themselves. Name as listed in the Cloud KMS
 * algorithm reference (https://docs.cloud.google.com/kms/docs/algorithms), software protection only.
 */
export const PQ_SIGNING_ALGORITHM = "PQ_SIGN_SLH_DSA_SHA2_128S";
/**
 * Release objects are deleted after this many days. GCS lifecycle rules can't count "the last N releases" or exclude
 * the one `current.json` names, so this is long: the running release only disappears from the bucket if nothing has
 * shipped for a year. Even then the VM keeps running it (its last five releases are on disk, and the snapshots hold
 * them); only a VM rebuilt from nothing would need a fresh merge to get a release.
 */
export const RELEASE_RETENTION_DAYS = 365;
export const SNAPSHOT_RETENTION_DAYS = 7;

export const vmReleaseProviderId = (v: VmRelease) => `${v.product}-vm-release`;
export const vmReleaseAccountId = (v: VmRelease) => `${v.product}-release`;
export const vmReleaseBucket = (v: VmRelease) => v.bucket ?? `${v.prodProject}-${v.product}-releases`;
const objectName = (bucket: string, name: string) => `projects/_/buckets/${bucket}/objects/${name}`;

/**
 * Only the default branch's release workflow, pushed, in the `release` environment, on a GitHub-hosted runner. A PR
 * (its own ref), another workflow, a manual dispatch or a job outside the environment can't mint this identity.
 */
export function vmReleaseProviderCondition(config: FactoryConfig, v: VmRelease): string {
  const ref = `refs/heads/${v.repo.defaultBranch}`;
  return [
    `assertion.repository_owner_id == '${config.githubOwnerId}'`,
    `assertion.repository_id == '${v.repo.id}'`,
    `assertion.event_name == 'push'`,
    `assertion.ref == '${ref}'`,
    `assertion.job_workflow_ref == '${v.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.workflow_ref == '${v.repo.name}/${RELEASE_WORKFLOW}@${ref}'`,
    `assertion.environment == '${VM_RELEASE_ENVIRONMENT}'`,
    `assertion.runner_environment == 'github-hosted'`,
  ].join(" && ");
}

export interface VmReleaseInputs {
  config: FactoryConfig;
  pool: gcp.iam.WorkloadIdentityPool;
  afterApis: pulumi.CustomResourceOptions;
}

export function createVmReleases({ config, pool, afterApis }: VmReleaseInputs) {
  const { project } = config;
  // The prod project may not have Cloud KMS on yet; one API resource per project, never disabled on destroy.
  const kmsApis = new Map<string, gcp.projects.Service>();
  for (const prodProject of new Set(config.vmReleases.map((v) => v.prodProject))) {
    kmsApis.set(prodProject, new gcp.projects.Service(`${prodProject}-api-cloudkms`, { project: prodProject, service: "cloudkms.googleapis.com", disableOnDestroy: false }));
  }

  const out = config.vmReleases.map((v) => {
    const n = (s: string) => `${v.product}-${s}`;
    const bucketName = vmReleaseBucket(v);

    const provider = new gcp.iam.WorkloadIdentityPoolProvider(
      n("vm-release-provider"),
      {
        project,
        workloadIdentityPoolId: pool.workloadIdentityPoolId,
        workloadIdentityPoolProviderId: vmReleaseProviderId(v),
        displayName: `${v.product} VM release`,
        description: `${v.repo.name} ${RELEASE_WORKFLOW} on push to ${v.repo.defaultBranch}, environment ${VM_RELEASE_ENVIRONMENT} -> sign and publish`,
        oidc: { issuerUri: "https://token.actions.githubusercontent.com" },
        attributeMapping: {
          "google.subject": "assertion.sub",
          "attribute.repository_id": "assertion.repository_id",
          // Only this provider maps it, so a binding on it can't be reached through any other provider in the pool.
          "attribute.vm_release": "assertion.repository_id",
        },
        attributeCondition: vmReleaseProviderCondition(config, v),
      },
      afterApis,
    );
    const sa = new gcp.serviceaccount.Account(
      n("vm-release"),
      {
        project,
        accountId: vmReleaseAccountId(v),
        displayName: `${v.product} release signer`,
        description: `Signs ${v.repo.name} releases with its KMS key and publishes them to gs://${bucketName}. Nothing else.`,
      },
      afterApis,
    );
    new gcp.serviceaccount.IAMMember(n("vm-release-wif"), {
      serviceAccountId: sa.name,
      role: "roles/iam.workloadIdentityUser",
      member: pulumi.interpolate`principalSet://iam.googleapis.com/${pool.name}/attribute.vm_release/${v.repo.id}`,
    });
    const signer = pulumi.interpolate`serviceAccount:${sa.email}`;

    // ── Signing key ──
    const kmsApi = kmsApis.get(v.prodProject)!;
    const keyRing = new gcp.kms.KeyRing(n("release-keyring"), { project: v.prodProject, location: v.region, name: `${v.product}-release` }, { dependsOn: [kmsApi], protect: true });
    const key = new gcp.kms.CryptoKey(
      n("release-signing-key"),
      {
        keyRing: keyRing.id,
        name: "release-signing",
        purpose: "ASYMMETRIC_SIGN",
        versionTemplate: { algorithm: SIGNING_ALGORITHM, protectionLevel: "SOFTWARE" },
        labels: { "managed-by": "globalhost" },
      },
      // The VM trusts this key's public half; deleting it would stop every release.
      { protect: true },
    );
    new gcp.kms.CryptoKeyIAMMember(n("release-signer"), { cryptoKeyId: key.id, role: "roles/cloudkms.signerVerifier", member: signer });
    const version = gcp.kms.getKMSCryptoKeyVersionOutput({ cryptoKey: key.id, version: 1 });

    // The post-quantum key (ADR-0022 §8a): same ring, protection level and single signer. Its public half isn't read
    // here: getKMSCryptoKeyVersion calls getPublicKey without a format, which Cloud KMS refuses for PQC keys. The owner
    // fetches it with publicKeyFormat=NIST_PQC (adapter README).
    const pqKey = new gcp.kms.CryptoKey(
      n("release-signing-key-slhdsa"),
      {
        keyRing: keyRing.id,
        name: "release-signing-slhdsa",
        purpose: "ASYMMETRIC_SIGN",
        versionTemplate: { algorithm: PQ_SIGNING_ALGORITHM, protectionLevel: "SOFTWARE" },
        labels: { "managed-by": "globalhost" },
      },
      { protect: true },
    );
    new gcp.kms.CryptoKeyIAMMember(n("release-signer-slhdsa"), { cryptoKeyId: pqKey.id, role: "roles/cloudkms.signerVerifier", member: signer });

    // ── Release bucket ──
    const bucket = new gcp.storage.Bucket(
      n("releases"),
      {
        project: v.prodProject,
        name: bucketName,
        location: v.region.toUpperCase(),
        storageClass: "STANDARD",
        uniformBucketLevelAccess: true,
        publicAccessPrevention: "enforced",
        forceDestroy: false,
        lifecycleRules: [
          { action: { type: "Delete" }, condition: { age: RELEASE_RETENTION_DAYS, matchesPrefixes: ["releases/"] } },
          { action: { type: "AbortIncompleteMultipartUpload" }, condition: { age: 1 } },
        ],
        softDeletePolicy: { retentionDurationSeconds: 0 },
        labels: { "managed-by": "globalhost" },
      },
      afterApis,
    );
    // Create-only under releases/ and genesis.json: objectCreator has no get, overwrite or delete, so a published
    // release is immutable and the first release's marker can't be removed by the signer.
    new gcp.storage.BucketIAMMember(n("releases-create"), {
      bucket: bucket.name,
      role: "roles/storage.objectCreator",
      member: signer,
      condition: {
        title: "releases-and-genesis-only",
        description: "Create release objects and genesis.json; nothing else",
        expression: `resource.name.startsWith("${objectName(bucketName, "releases/")}") || resource.name == "${objectName(bucketName, "genesis.json")}"`,
      },
    });
    // Read and replace the pointer, and nothing else. List is a bucket-level check, which this condition never matches.
    new gcp.storage.BucketIAMMember(n("releases-pointer"), {
      bucket: bucket.name,
      role: "roles/storage.objectAdmin",
      member: signer,
      condition: {
        title: "current-json-only",
        description: "Read and replace current.json only",
        expression: `resource.name == "${objectName(bucketName, "current.json")}"`,
      },
    });
    new gcp.storage.BucketIAMMember(n("releases-vm-read"), {
      bucket: bucket.name,
      role: "roles/storage.objectViewer",
      member: `serviceAccount:${v.vmServiceAccount}`,
    });

    // ── Backups (ADR-0022 §12) ──
    const snapshots = new gcp.compute.ResourcePolicy(n("daily-snapshots"), {
      project: v.prodProject,
      region: v.region,
      name: `${v.product}-daily-snapshots`,
      description: `Daily snapshot of the ${v.product} VM's disk, kept ${SNAPSHOT_RETENTION_DAYS} days. Managed by globalhost infra/factory.`,
      snapshotSchedulePolicy: {
        schedule: { dailySchedule: { daysInCycle: 1, startTime: v.snapshotStartTime } },
        retentionPolicy: { maxRetentionDays: SNAPSHOT_RETENTION_DAYS, onSourceDiskDelete: "KEEP_AUTO_SNAPSHOTS" },
        snapshotProperties: { storageLocations: v.region, labels: { "managed-by": "globalhost" } },
      },
    });
    if (v.disk) {
      new gcp.compute.DiskResourcePolicyAttachment(n("daily-snapshots-attach"), {
        project: v.prodProject,
        zone: v.disk.zone,
        disk: v.disk.name,
        name: snapshots.name,
      });
    }

    return pulumi.output({
      product: v.product,
      prodProject: v.prodProject,
      workloadIdentityProvider: provider.name,
      serviceAccount: sa.email,
      bucket: bucket.name,
      signingKeyVersion: version.name,
      publicKeyPem: version.publicKeys.apply((k) => k[0]?.pem ?? ""),
      // A new key's first version is always 1; the CryptoKey's id is its full resource name.
      pqSigningKeyVersion: pulumi.interpolate`${pqKey.id}/cryptoKeyVersions/1`,
      snapshotPolicy: snapshots.name,
    });
  });
  return { vmReleases: pulumi.all(out) };
}
