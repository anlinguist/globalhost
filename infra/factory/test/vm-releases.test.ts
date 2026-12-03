// VM releases (ADR-0022 §8-12): the signer identity, its key, the release bucket and the VM's snapshots.
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig } from "../src/config.js";
import { RELEASE_RETENTION_DAYS, vmReleaseProviderCondition } from "../src/vm-releases.js";
import { BASE, POOL, PROJECT, RELATED, ofType, one, runFactory, type Registered } from "./harness.js";

const VM = {
  product: "related",
  prodProject: "related-prod",
  repo: RELATED,
  region: "us-west1",
  vmServiceAccount: "related-vm@related-prod.iam.gserviceaccount.com",
  disk: { name: "related-vm", zone: "us-west1-b" },
};
const BUCKET = "related-prod-related-releases";
const SIGNER = `serviceAccount:related-release@${PROJECT}.iam.gserviceaccount.com`;

let rs: Registered[];
let outputs: Record<string, unknown>;
beforeAll(async () => {
  ({ resources: rs, outputs } = await runFactory({ vmReleases: [VM] }));
});

const bucketMembers = () => ofType(rs, "gcp:storage/bucketIAMMember:BucketIAMMember").filter((r) => r.inputs.bucket === BUCKET);

describe("VM release signer (ADR-0022 §8)", () => {
  it("can be minted only by the default branch's release workflow, pushed, in the release environment", () => {
    const p = one(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider", "related-vm-release-provider");
    expect(p.inputs.workloadIdentityPoolProviderId).toBe("related-vm-release");
    const cond = String(p.inputs.attributeCondition);
    for (const clause of [
      "assertion.repository_owner_id == '47403803'",
      `assertion.repository_id == '${RELATED.id}'`,
      "assertion.event_name == 'push'",
      "assertion.ref == 'refs/heads/main'",
      "assertion.job_workflow_ref == 'anlinguist/related/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.workflow_ref == 'anlinguist/related/.github/workflows/globalhost-release.yml@refs/heads/main'",
      "assertion.environment == 'release'",
      "assertion.runner_environment == 'github-hosted'",
    ]) {
      expect(cond).toContain(clause);
    }
    expect(cond.split(" && ")).toHaveLength(8);
    expect(cond).not.toContain("||");
  });

  it("binds the account only through the attribute its own provider maps, keyed on the repository ID", () => {
    const wif = one(rs, "gcp:serviceaccount/iAMMember:IAMMember", "related-vm-release-wif");
    expect(wif.inputs.role).toBe("roles/iam.workloadIdentityUser");
    expect(wif.inputs.member).toBe(`principalSet://iam.googleapis.com/${POOL}/attribute.vm_release/${RELATED.id}`);
    const otherProviders = ofType(rs, "gcp:iam/workloadIdentityPoolProvider:WorkloadIdentityPoolProvider").filter((p) => p.name !== "related-vm-release-provider");
    for (const p of otherProviders) expect(Object.keys(p.inputs.attributeMapping as object)).not.toContain("attribute.vm_release");
  });

  it("is the only signerVerifier, on each of its two keys: EC P-256 and SLH-DSA-SHA2-128s", () => {
    const key = one(rs, "gcp:kms/cryptoKey:CryptoKey", "related-release-signing-key");
    expect(key.inputs).toMatchObject({ purpose: "ASYMMETRIC_SIGN", versionTemplate: { algorithm: "EC_SIGN_P256_SHA256", protectionLevel: "SOFTWARE" } });
    const pq = one(rs, "gcp:kms/cryptoKey:CryptoKey", "related-release-signing-key-slhdsa");
    expect(pq.inputs).toMatchObject({
      name: "release-signing-slhdsa",
      purpose: "ASYMMETRIC_SIGN",
      versionTemplate: { algorithm: "PQ_SIGN_SLH_DSA_SHA2_128S", protectionLevel: "SOFTWARE" },
    });
    expect(pq.inputs.keyRing).toBe(key.inputs.keyRing);
    expect(ofType(rs, "gcp:kms/cryptoKey:CryptoKey")).toHaveLength(2);
    const ring = one(rs, "gcp:kms/keyRing:KeyRing", "related-release-keyring");
    expect(ring.inputs).toMatchObject({ project: "related-prod", location: "us-west1" });
    const grants = ofType(rs, "gcp:kms/cryptoKeyIAMMember:CryptoKeyIAMMember");
    expect(grants.map((g) => [g.inputs.cryptoKeyId, g.inputs.role, g.inputs.member]).sort()).toEqual([
      ["related-release-signing-key-id", "roles/cloudkms.signerVerifier", SIGNER],
      ["related-release-signing-key-slhdsa-id", "roles/cloudkms.signerVerifier", SIGNER],
    ]);
    // No project-level role for the signer anywhere.
    const projectGrants = [...ofType(rs, "gcp:projects/iAMMember:IAMMember"), ...ofType(rs, "gcp:projects/iAMBinding:IAMBinding")];
    expect(JSON.stringify(projectGrants)).not.toContain("related-release@");
  });

  it("can create under releases/ and replace only current.json; the VM can read", () => {
    const grants = bucketMembers().map((g) => ({ role: g.inputs.role, member: g.inputs.member, expr: (g.inputs.condition as { expression?: string } | undefined)?.expression }));
    grants.sort((a, b) => String(a.role).localeCompare(String(b.role)));
    expect(grants).toEqual([
      { role: "roles/storage.objectAdmin", member: SIGNER, expr: `resource.name == "projects/_/buckets/${BUCKET}/objects/current.json"` },
      {
        role: "roles/storage.objectCreator",
        member: SIGNER,
        expr: `resource.name.startsWith("projects/_/buckets/${BUCKET}/objects/releases/") || resource.name == "projects/_/buckets/${BUCKET}/objects/genesis.json"`,
      },
      { role: "roles/storage.objectViewer", member: `serviceAccount:${VM.vmServiceAccount}`, expr: undefined },
    ]);
  });

  it("keeps the bucket private, in the VM's region, and cleans up old releases but never current.json", () => {
    const b = one(rs, "gcp:storage/bucket:Bucket", "related-releases");
    expect(b.inputs).toMatchObject({ project: "related-prod", name: BUCKET, location: "US-WEST1", uniformBucketLevelAccess: true, publicAccessPrevention: "enforced" });
    expect(b.inputs.lifecycleRules).toEqual([
      { action: { type: "Delete" }, condition: { age: RELEASE_RETENTION_DAYS, matchesPrefixes: ["releases/"] } },
      { action: { type: "AbortIncompleteMultipartUpload" }, condition: { age: 1 } },
    ]);
  });

  it("snapshots the VM's disk daily and keeps 7 days", () => {
    const policy = one(rs, "gcp:compute/resourcePolicy:ResourcePolicy", "related-daily-snapshots");
    expect(policy.inputs).toMatchObject({
      project: "related-prod",
      region: "us-west1",
      snapshotSchedulePolicy: {
        schedule: { dailySchedule: { daysInCycle: 1, startTime: "04:00" } },
        retentionPolicy: { maxRetentionDays: 7, onSourceDiskDelete: "KEEP_AUTO_SNAPSHOTS" },
      },
    });
    expect(one(rs, "gcp:compute/diskResourcePolicyAttachment:DiskResourcePolicyAttachment", "related-daily-snapshots-attach").inputs).toMatchObject({
      project: "related-prod",
      zone: "us-west1-b",
      disk: "related-vm",
    });
  });

  it("exports what the owner needs: provider, account, bucket, both key versions and the P-256 public key", () => {
    expect(outputs.vmReleases).toEqual([
      {
        product: "related",
        prodProject: "related-prod",
        workloadIdentityProvider: `${POOL}/providers/related-vm-release`,
        serviceAccount: `related-release@${PROJECT}.iam.gserviceaccount.com`,
        bucket: BUCKET,
        signingKeyVersion: "related-release-signing-key-id/cryptoKeyVersions/1",
        publicKeyPem: expect.stringContaining("BEGIN PUBLIC KEY"),
        pqSigningKeyVersion: "related-release-signing-key-slhdsa-id/cryptoKeyVersions/1",
        snapshotPolicy: "related-daily-snapshots",
      },
    ]);
  });

  it("creates nothing without vmReleases", async () => {
    const { resources } = await runFactory();
    expect(ofType(resources, "gcp:kms/cryptoKey:CryptoKey")).toEqual([]);
    expect(resources.some((r) => r.name.includes("vm-release"))).toBe(false);
  });
});

describe("vmReleases config", () => {
  it("refuses a duplicate product or repo, a dev project and a disk outside the region", () => {
    expect(() => parseFactoryConfig({ ...BASE, vmReleases: [VM, { ...VM, product: "other" }] })).toThrow(/duplicate repo/);
    expect(() => parseFactoryConfig({ ...BASE, vmReleases: [VM, { ...VM, repo: { ...RELATED, id: "900000002" } }] })).toThrow(/duplicate product/);
    expect(() => parseFactoryConfig({ ...BASE, vmReleases: [{ ...VM, prodProject: "related-dev" }] })).toThrow();
    expect(() => parseFactoryConfig({ ...BASE, vmReleases: [{ ...VM, disk: { name: "d", zone: "us-east1-b" } }] })).toThrow();
    // The default compute account usually holds Editor on the project: the VM should run as its own account.
    expect(() => parseFactoryConfig({ ...BASE, vmReleases: [{ ...VM, vmServiceAccount: "123456789-compute@developer.gserviceaccount.com" }] })).toThrow(
      /default compute/,
    );
  });

  it("puts the environment in the provider condition, so a release job outside it gets nothing", () => {
    const config = parseFactoryConfig({ ...BASE, vmReleases: [VM] });
    expect(vmReleaseProviderCondition(config, config.vmReleases[0]!)).toContain("assertion.environment == 'release'");
  });
});
