// The dev project's default Firebase Storage bucket (ADR-0036 amendment), for a preview product with `storage` set.
// Firebase makes the bucket (`<dev project>.firebasestorage.app`, a domain only Firebase can create buckets in), so it
// is always imported and protected, never created. Pulumi owns its Storage rules (a ruleset and the bucket's release)
// and one grant: `preview-runtime` may read objects in this bucket, so preview code can check that a file exists.
import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import type { PreviewProduct } from "./config.js";

/** Read objects only: no list of other buckets, no writes, no ACL or IAM changes. */
export const RUNTIME_OBJECT_ROLE = "roles/storage.objectViewer";
export const RULES_FILE = "storage.rules";

export const devBucket = (p: PreviewProduct) => `${p.devProject}.firebasestorage.app`;
export const runtimeAccountMember = (p: PreviewProduct) => `serviceAccount:preview-runtime@${p.devProject}.iam.gserviceaccount.com`;
/** Firebase names a bucket's Storage rules release after the bucket. */
export const rulesReleaseName = (p: PreviewProduct) => `firebase.storage/${devBucket(p)}`;

/** Import IDs, as each resource's `pulumi import` takes them. */
export function devStorageImportIds(p: PreviewProduct) {
  const dev = p.devProject;
  const bucket = devBucket(p);
  return {
    bucket,
    firebaseBucket: `projects/${dev}/buckets/${bucket}`,
    ...(p.storage?.importRulesetId
      ? {
          ruleset: `projects/${dev}/rulesets/${p.storage.importRulesetId}`,
          release: `projects/${dev}/releases/${rulesReleaseName(p)}`,
          runtimeRead: `b/${bucket} ${RUNTIME_OBJECT_ROLE} ${runtimeAccountMember(p)}`,
        }
      : {}),
  };
}

export interface DevStorageInputs {
  p: PreviewProduct;
  /** The product's `preview-runtime` account (previews.ts); the grant waits for it. */
  runtime: gcp.serviceaccount.Account;
}

export function createDevStorage({ p, runtime }: DevStorageInputs) {
  const storage = p.storage;
  if (!storage) return undefined;
  const dev = p.devProject;
  const n = (s: string) => `${p.product}-${s}`;
  const ids = devStorageImportIds(p);
  const adopt = (id: string | undefined): pulumi.CustomResourceOptions => (id ? { import: id } : {});
  // The stack bills API calls to the factory project (`gcp:billingProject`), which doesn't enable the Firebase Rules
  // and Firebase Storage APIs. The dev project does, so the Firebase resources bill their calls to it.
  const firebase = new gcp.Provider(n("dev-firebase"), { project: dev, billingProject: dev, userProjectOverride: true });

  // As Firebase made it. Only these inputs are compared on import; soft delete and the rest stay as they are.
  const bucket = new gcp.storage.Bucket(
    n("dev-bucket"),
    {
      name: devBucket(p),
      project: dev,
      location: "US-CENTRAL1",
      storageClass: "STANDARD",
      uniformBucketLevelAccess: true,
      publicAccessPrevention: "inherited",
    },
    { import: ids.bucket, protect: true },
  );
  // The bucket's Firebase link (what makes it the app's Storage bucket). Deleting it would unlink the bucket.
  const link = new gcp.firebase.StorageBucket(
    n("dev-bucket-firebase"),
    { project: dev, bucketId: bucket.name },
    { provider: firebase, import: ids.firebaseBucket, protect: true },
  );

  // A changed `rules` replaces the ruleset (rulesets are immutable), and with it the release, whose ruleset can't change
  // in place. The old release goes first (a release name is unique): for a moment the bucket has no rules, which
  // Firebase treats as deny-all.
  const ruleset = new gcp.firebaserules.Ruleset(
    n("dev-storage-rules"),
    { project: dev, source: { files: [{ name: RULES_FILE, content: storage.rules }] } },
    { provider: firebase, ...adopt(ids.ruleset) },
  );
  new gcp.firebaserules.Release(
    n("dev-storage-rules-release"),
    { project: dev, name: rulesReleaseName(p), rulesetName: pulumi.interpolate`projects/${dev}/rulesets/${ruleset.name}` },
    { provider: firebase, ...adopt(ids.release), dependsOn: [bucket, link], deleteBeforeReplace: true },
  );

  // This bucket only, never project-wide.
  new gcp.storage.BucketIAMMember(
    n("runtime-dev-bucket-read"),
    { bucket: bucket.name, role: RUNTIME_OBJECT_ROLE, member: runtimeAccountMember(p) },
    { ...adopt(ids.runtimeRead), dependsOn: [runtime] },
  );
  return { bucket: bucket.name };
}
