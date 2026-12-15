// The dev project's default Storage bucket (ADR-0036 amendment): adopted as it is live, its rules, and the preview
// runtime's read grant on that bucket only.
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { beforeAll, describe, expect, it } from "vitest";
import { parseFactoryConfig, type FactoryConfigInput } from "../src/config.js";
import { BASE, NUMU, RELATED, ofType, one, runFactory, type Registered } from "./harness.js";

const DEV = "numu-know-dev";
const BUCKET = `${DEV}.firebasestorage.app`;
const RULESET_ID = "9e4b6f15-c323-41d7-91f2-c3cdc4b98994";
const RUNTIME = `serviceAccount:preview-runtime@${DEV}.iam.gserviceaccount.com`;

const stack = parseYaml(readFileSync(new URL("../Pulumi.prod.yaml", import.meta.url), "utf8")) as { config: Record<string, unknown> };
const committed = parseFactoryConfig({ ...BASE, previews: stack.config["globalhost-factory:previews"], previewActorIds: ["1"] });
const NUMU_PREVIEW = committed.previews.find((p) => p.product === "numu-know")!;
const RULES = NUMU_PREVIEW.storage!.rules;

const PREVIEW = { product: "numu-know", devProject: DEV, repo: NUMU, parts: ["web"] };
const PATCH: Partial<FactoryConfigInput> = {
  previews: [
    { ...PREVIEW, seed: true, storage: { rules: RULES, importRulesetId: RULESET_ID } },
    { product: "related", devProject: "related-dev", repo: RELATED, parts: ["web"] },
  ],
  previewActorIds: ["47403803", "350478808"],
};

const BUCKET_TYPE = "gcp:storage/bucket:Bucket";
const LINK_TYPE = "gcp:firebase/storageBucket:StorageBucket";
const RULESET_TYPE = "gcp:firebaserules/ruleset:Ruleset";
const RELEASE_TYPE = "gcp:firebaserules/release:Release";
const BUCKET_MEMBER = "gcp:storage/bucketIAMMember:BucketIAMMember";

let rs: Registered[];
beforeAll(async () => {
  ({ resources: rs } = await runFactory(PATCH));
});

/** Every grant naming the runtime account by its dev-project email, wherever it is. */
const runtimeGrants = (all: Registered[]) => all.filter((r) => JSON.stringify(r.inputs).includes(`preview-runtime@${DEV}.`));

describe("default bucket, adopted (ADR-0036 amendment)", () => {
  it("imports the bucket with exactly its live settings, never creates it", () => {
    const b = one(rs, BUCKET_TYPE, "numu-know-dev-bucket");
    expect(b.importId).toBe(BUCKET);
    // Each input set here must equal the live bucket, or the import fails: nothing about soft delete, labels or
    // lifecycle, which would be a change.
    expect(b.inputs).toEqual({
      name: BUCKET,
      project: DEV,
      location: "US-CENTRAL1",
      storageClass: "STANDARD",
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "inherited",
    });
    expect(one(rs, LINK_TYPE, "numu-know-dev-bucket-firebase")).toMatchObject({
      importId: `projects/${DEV}/buckets/${BUCKET}`,
      inputs: { project: DEV, bucketId: BUCKET },
    });
  });

  it("imports the hand-made ruleset with the committed source, and its release", () => {
    const ruleset = one(rs, RULESET_TYPE, "numu-know-dev-storage-rules");
    expect(ruleset.importId).toBe(`projects/${DEV}/rulesets/${RULESET_ID}`);
    // `source` is immutable: anything but the live file name and content would fail the import.
    expect(ruleset.inputs).toEqual({ project: DEV, source: { files: [{ name: "storage.rules", content: RULES }] } });
    const release = one(rs, RELEASE_TYPE, "numu-know-dev-storage-rules-release");
    expect(release.importId).toBe(`projects/${DEV}/releases/firebase.storage/${BUCKET}`);
    expect(release.inputs).toEqual({ project: DEV, name: `firebase.storage/${BUCKET}`, rulesetName: `projects/${DEV}/rulesets/${RULESET_ID}` });
  });

  it("bills the Firebase resources' API calls to the dev project, not the factory (which lacks those APIs)", () => {
    const provider = one(rs, "pulumi:providers:gcp", "numu-know-dev-firebase");
    expect(provider.inputs).toMatchObject({ project: DEV, billingProject: DEV, userProjectOverride: "true" });
    for (const [type, name] of [
      [LINK_TYPE, "numu-know-dev-bucket-firebase"],
      [RULESET_TYPE, "numu-know-dev-storage-rules"],
      [RELEASE_TYPE, "numu-know-dev-storage-rules-release"],
    ] as const) {
      expect(one(rs, type, name).provider, name).toMatch(/::numu-know-dev-firebase::/);
    }
    // Storage itself is enabled on the factory project: the bucket and the grant keep the default provider.
    expect(one(rs, BUCKET_TYPE, "numu-know-dev-bucket").provider).toBeUndefined();
    expect(one(rs, BUCKET_MEMBER, "numu-know-runtime-dev-bucket-read").provider).toBeUndefined();
  });

  it("imports the runtime's grant under the ID GCP gives it", () => {
    const grant = one(rs, BUCKET_MEMBER, "numu-know-runtime-dev-bucket-read");
    expect(grant.importId).toBe(`b/${BUCKET} roles/storage.objectViewer ${RUNTIME}`);
    expect(grant.inputs).toEqual({ bucket: BUCKET, role: "roles/storage.objectViewer", member: RUNTIME });
  });

  it("without importRulesetId, creates the ruleset, release and grant but still only imports the bucket", async () => {
    const { resources } = await runFactory({ ...PATCH, previews: [{ ...PREVIEW, storage: { rules: RULES } }] });
    expect(one(resources, BUCKET_TYPE, "numu-know-dev-bucket").importId).toBe(BUCKET);
    expect(one(resources, LINK_TYPE, "numu-know-dev-bucket-firebase").importId).toBe(`projects/${DEV}/buckets/${BUCKET}`);
    for (const [type, name] of [
      [RULESET_TYPE, "numu-know-dev-storage-rules"],
      [RELEASE_TYPE, "numu-know-dev-storage-rules-release"],
      [BUCKET_MEMBER, "numu-know-runtime-dev-bucket-read"],
    ] as const) {
      expect(one(resources, type, name).importId).toBeUndefined();
    }
  });

  it("exists only for previews with storage set", async () => {
    expect(rs.some((r) => r.name.startsWith("related-") && /bucket-read|dev-bucket|storage-rules/.test(r.name))).toBe(false);
    const { resources } = await runFactory({ ...PATCH, previews: [PREVIEW] });
    expect([...ofType(resources, RULESET_TYPE), ...ofType(resources, RELEASE_TYPE), ...ofType(resources, LINK_TYPE)]).toEqual([]);
    expect(ofType(resources, BUCKET_TYPE).map((b) => b.inputs.name)).not.toContain(BUCKET);
    expect(runtimeGrants(resources).map((r) => r.inputs.bucket)).not.toContain(BUCKET);
  });
});

describe("runtime read grant (adversarial)", () => {
  it("is objectViewer on the dev project's default bucket only: no project grant, no other bucket, no wider role", () => {
    const grants = runtimeGrants(rs);
    expect(grants.map((r) => `${r.type} ${r.name}`)).toEqual([`${BUCKET_MEMBER} numu-know-runtime-dev-bucket-read`]);
    const [g] = grants;
    expect(g!.inputs.bucket).toBe(BUCKET);
    expect(g!.inputs.role).toBe("roles/storage.objectViewer");
    expect(g!.inputs).not.toHaveProperty("condition");
    // Nothing else in the dev project, or anywhere, grants a Storage role to the runtime.
    const storageRoles = rs.filter((r) => /iam/i.test(r.type) && String(r.inputs.member).includes("preview-runtime") && /storage/i.test(String(r.inputs.role)));
    expect(storageRoles.map((r) => r.name)).toEqual(["numu-know-runtime-dev-bucket-read"]);
    // No project-wide Storage role on any dev project, for anyone, by member, binding or policy.
    expect(rs.filter((r) => r.type.startsWith("gcp:projects/iAM") && r.type !== "gcp:projects/iAMCustomRole:IAMCustomRole").filter((r) => String(r.inputs.project).endsWith("-dev") && /storage/i.test(String(r.inputs.role)))).toEqual([]);
  });

  it("binds the account in the product's own dev project, not another product's", async () => {
    const { resources } = await runFactory({
      ...PATCH,
      previews: [
        { ...PREVIEW, storage: { rules: RULES } },
        { product: "related", devProject: "related-dev", repo: RELATED, parts: ["web"], storage: { rules: RULES } },
      ],
    });
    const pairs = ofType(resources, BUCKET_MEMBER)
      .filter((r) => r.name.endsWith("runtime-dev-bucket-read"))
      .map((r) => [r.inputs.bucket, r.inputs.member]);
    expect(pairs).toEqual([
      [BUCKET, RUNTIME],
      ["related-dev.firebasestorage.app", "serviceAccount:preview-runtime@related-dev.iam.gserviceaccount.com"],
    ]);
    expect(ofType(resources, RELEASE_TYPE).map((r) => [r.inputs.project, r.inputs.name])).toEqual([
      [DEV, `firebase.storage/${BUCKET}`],
      ["related-dev", "firebase.storage/related-dev.firebasestorage.app"],
    ]);
  });
});

describe("storage rules (adversarial)", () => {
  /** The rules with comments dropped and whitespace collapsed. */
  const normalize = (r: string) =>
    r
      .replace(/\/\/[^\n]*/g, "")
      .replace(/\s+/g, " ")
      .trim();

  it("committed for numu-know: only stories/** is readable, by anyone, and nothing is writable", () => {
    expect(normalize(RULES)).toBe(
      "rules_version = '2'; service firebase.storage { match /b/{bucket}/o { match /stories/{allPaths=**} { allow read: if true; } } }",
    );
    expect(RULES.match(/\ballow\b/g)).toHaveLength(1);
    expect(RULES.match(/\bmatch\b/g)).toHaveLength(2);
    expect(RULES).not.toMatch(/\b(write|create|update|delete)\b\s*[:,]/);
  });

  it("is on for numu-know only in the committed stack, adopting the hand-made ruleset", () => {
    expect(committed.previews.map((p) => [p.product, p.storage?.importRulesetId])).toEqual([["numu-know", RULESET_ID]]);
  });

  it.each<[string, string]>([
    ["allow write", RULES.replace("allow read: if true;", "allow read, write: if true;")],
    ["allow create", RULES.replace("allow read: if true;", "allow read: if true;\n      allow create: if request.auth != null;")],
    ["allow update across lines", RULES.replace("allow read: if true;", "allow read,\n        update: if true;")],
    ["allow delete behind a comment", RULES.replace("allow read: if true;", "allow /* read */ delete: if true;")],
    ["allow write even if false", RULES.replace("allow read: if true;", "allow read: if true;\n      allow write: if false;")],
    ["a write hidden behind a ; in a block comment", RULES.replace("allow read: if true;", "allow /*;*/ write: if true;")],
    ["a write hidden behind a ; in a line comment", RULES.replace("allow read: if true;", "allow read, // ;\n        write: if true;")],
    ["a write hidden behind a : in a comment", RULES.replace("allow read: if true;", "allow read /*:*/, write: if true;")],
    ["a write after a string holding //", RULES.replace("allow read: if true;", "allow read: if request.path == '//'; allow read // :\n        , write: if true;")],
    ["an upper-case WRITE", RULES.replace("allow read: if true;", "allow read, WRITE: if true;")],
    ["Firestore rules", RULES.replace("service firebase.storage", "service cloud.firestore")],
    ["no rules_version 2", RULES.replace("rules_version = '2';\n", "")],
    ["empty rules", ""],
  ])("rejects rules with %s", (_name, rules) => {
    expect(() => parseFactoryConfig({ ...BASE, ...PATCH, previews: [{ ...PREVIEW, storage: { rules } }] })).toThrow();
  });

  it.each<[string, unknown]>([
    ["a ruleset ID that isn't a UUID (import path injection)", { rules: RULES, importRulesetId: "../releases/x" }],
    ["an unknown storage field", { rules: RULES, bucket: "other-bucket" }],
    ["a missing rules field", { importRulesetId: RULESET_ID }],
  ])("rejects %s", (_name, storage) => {
    expect(() => parseFactoryConfig({ ...BASE, ...PATCH, previews: [{ ...PREVIEW, storage }] })).toThrow();
  });
});
