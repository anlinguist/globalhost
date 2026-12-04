// Per-repository bucket principals (ADR-0022 §3). Instead of one shared service account per role that every product
// repo's job impersonates, each repo's dispatcher and reviewer job reaches the buckets as its own WIF principal set,
// `principalSet://…/attribute.dispatch/<repo id>@<env>` or `…/attribute.review/<repo id>@<env>`, and each grant is
// conditioned on that repo's object names only. A job in one repo then can't read or write another repo's objects.
//
// The attributes are the provider-specific `attribute.dispatch` / `attribute.review` (both `repository_id + '@' +
// environment`), not the pool-wide `attribute.repository_id`: several providers in the `github` pool map
// `repository_id`, including the preview provider that serves PR-triggered workflows, so a binding on it would reach
// further than the dispatcher's and reviewer's providers allow.
//
// Object layout (packages/dispatch gcp.ts and dispatch.ts), already keyed by repo, so no migration is needed:
//   control  state.json                               read only (the kill switch)
//            spend/<day>/<owner>__<name>.json         dispatcher and reviewer (shared daily record)
//            locks/<owner>__<name>/builder-<i>.json   dispatcher
//            budget/limits.json                       read only (the owner's global budget, ADR-0032)
//            budget/days/<day>.json                   dispatcher and reviewer, every repo (the global ledger, ADR-0032)
//            reviews/<owner>/<name>/…  (lowercased)   reviewer
//   runs     <owner>/<name>/<runId>/turn-<n>/…         dispatcher (create, read)
//            <owner>/<name>/reviews/…  (lowercased)   reviewer (create only)
// The spend, lock and dispatcher-runs keys keep GITHUB_REPOSITORY's case, so the configured name must be GitHub's
// canonical casing; a mismatch fails closed. GCS `list` is checked against the bucket, not an object, so none of these
// conditions allow listing; neither job lists.
import * as gcp from "@pulumi/gcp";
import type * as pulumi from "@pulumi/pulumi";
import type { DispatchRepo } from "./config.js";
import { reviewRepoControlCondition, reviewRepoRunsCondition } from "./reviews.js";

const objectPrefix = (bucket: string, prefix: string) => `resource.name.startsWith("projects/_/buckets/${bucket}/objects/${prefix}")`;

/** The owner's global limits (ADR-0032): every dispatcher and reviewer reads it; only the owner writes it. */
export const GLOBAL_LIMITS_OBJECT = "budget/limits.json";
/** The day's global ledger (ADR-0032): shared by every repo's jobs, so one prefix, not one repo's objects. */
export const GLOBAL_DAYS_PREFIX = "budget/days/";

/**
 * The global budget's two grants (ADR-0032), for a dispatcher or reviewer identity: read the owner's limits, and
 * compare-and-swap the day's global ledger. The ledger is shared on purpose (it's what makes the budget global), so
 * any repo's job can rewrite it: a subverted one could inflate it (refusing every repo's runs for the day) or empty
 * it (each repo's own daily budget and the Console workspace limit still hold). Versioning keeps its history.
 */
export function createGlobalBudgetGrants(prefix: string, member: pulumi.Input<string>, control: gcp.storage.Bucket): void {
  new gcp.storage.BucketIAMMember(`${prefix}-global-limits`, {
    bucket: control.name,
    role: "roles/storage.objectViewer", // read, never write: the owner sets it with `globalhost budget set-global`
    member,
    condition: { title: "global-limits-read", expression: control.name.apply((b) => `resource.name == "projects/_/buckets/${b}/objects/${GLOBAL_LIMITS_OBJECT}"`) },
  });
  new gcp.storage.BucketIAMMember(`${prefix}-global-days`, {
    bucket: control.name,
    role: "roles/storage.objectUser", // compare-and-swap on the day's ledger
    member,
    condition: { title: "global-ledger", expression: control.name.apply((b) => objectPrefix(b, GLOBAL_DAYS_PREFIX)) },
  });
}

const repoKey = (r: DispatchRepo) => r.name.replace("/", "__");

/** Control bucket, read/write/delete: this repo's daily spend records and builder locks. Not state.json. */
export function dispatchRepoControlCondition(r: DispatchRepo, bucket: string): string {
  return (
    `(${objectPrefix(bucket, "spend/")} && resource.name.endsWith("/${repoKey(r)}.json")) || ` +
    objectPrefix(bucket, `locks/${repoKey(r)}/`)
  );
}

/** Runs bucket, create and read: this repo's run archives (`<owner>/<name>/`, GITHUB_REPOSITORY's case). */
export function dispatchRepoRunsCondition(r: DispatchRepo, bucket: string): string {
  return objectPrefix(bucket, `${r.name}/`);
}

/**
 * Runs bucket, read only: the run archives above, plus this repo's review archives, which a fix round reads its
 * findings from (ADR-0027). Those are keyed by the lowercased name, so a repo whose name has capitals needs the extra
 * prefix; for an all-lowercase name it's already covered and the condition is unchanged.
 */
export function dispatchRepoRunsReadCondition(r: DispatchRepo, bucket: string): string {
  const runs = dispatchRepoRunsCondition(r, bucket);
  return r.name === r.name.toLowerCase() ? runs : `${runs} || ${reviewRepoRunsCondition(r, bucket)}`;
}

export interface RepoGrantInputs {
  kind: "dispatch" | "review";
  repo: DispatchRepo;
  /** The repo's own principal set. */
  member: pulumi.Input<string>;
  control: gcp.storage.Bucket;
  runs: gcp.storage.Bucket;
  controlStateObject: string;
}

/** The grants of one repository's principal: the shared identity's, narrowed to that repo's objects. */
export function createRepoBucketGrants({ kind, repo, member, control, runs, controlStateObject }: RepoGrantInputs): void {
  const n = (suffix: string) => `${kind}-${repo.id}-${suffix}`;
  const controlRw = kind === "dispatch" ? dispatchRepoControlCondition : reviewRepoControlCondition;
  new gcp.storage.BucketIAMMember(n("control-rw"), {
    bucket: control.name,
    role: "roles/storage.objectUser", // compare-and-swap on spend, locks, claims and ledgers
    member,
    condition: { title: `${kind}-${repo.id}-objects`, expression: control.name.apply((b) => controlRw(repo, b)) },
  });
  new gcp.storage.BucketIAMMember(n("control-state"), {
    bucket: control.name,
    role: "roles/storage.objectViewer", // the kill switch: read, never write
    member,
    condition: {
      title: "state-object-read",
      expression: control.name.apply((b) => `resource.name == "projects/_/buckets/${b}/objects/${controlStateObject}"`),
    },
  });
  createGlobalBudgetGrants(`${kind}-${repo.id}`, member, control);
  if (kind === "dispatch") {
    const expression = runs.name.apply((b) => dispatchRepoRunsCondition(repo, b));
    new gcp.storage.BucketIAMMember(n("runs-create"), {
      bucket: runs.name,
      role: "roles/storage.objectCreator", // archive; no overwrite or delete
      member,
      condition: { title: `dispatch-${repo.id}-runs`, expression },
    });
    new gcp.storage.BucketIAMMember(n("runs-read"), {
      bucket: runs.name,
      role: "roles/storage.objectViewer",
      member,
      condition: { title: `dispatch-${repo.id}-runs`, expression: runs.name.apply((b) => dispatchRepoRunsReadCondition(repo, b)) },
    });
  } else {
    new gcp.storage.BucketIAMMember(n("runs-create"), {
      bucket: runs.name,
      role: "roles/storage.objectCreator", // create-only archive; no read, overwrite or delete
      member,
      condition: { title: `review-${repo.id}-archives`, expression: runs.name.apply((b) => reviewRepoRunsCondition(repo, b)) },
    });
  }
}
