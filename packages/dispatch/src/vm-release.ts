// `globalhost dispatch vm-release-publish` (ADR-0022 §8): the gce-vm-pull release workflow's publish job. Runs after
// `verify-owner-merge` (its own job, which this one `needs:`) and the credential-free build, as `<product>-release`
// through WIF. It runs no product code: it reads the build's tarball as bytes and hands everything to the adapter's
// signer (`publishRelease`), which checks ancestry, signs with Cloud KMS and uploads create-only.
//
// The bucket and both key versions come from the workflow file (rendered from factory.yaml by the adapter and reviewed as
// part of the release execution set), never from a repo variable.
import { PublishRefusal, publishRelease, type PublishResult } from "@globalhost/adapter-gce-vm-pull";
import type { Env } from "./dispatch.js";
import { gcloudAccessToken, type AccessToken } from "./gcp.js";
import { GitHubClient, GitHubError } from "./github.js";
import { z } from "zod";

export interface VmReleasePublishDeps {
  env: Env;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  gcpToken?: AccessToken;
}

const REPO_SLUG = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export async function vmReleasePublishStep(deps: VmReleasePublishDeps): Promise<PublishResult> {
  const { env, log } = deps;
  const repo = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  const token = env.GITHUB_TOKEN ?? "";
  if (!REPO_SLUG.test(repo) || !token) throw new PublishRefusal("bad-input");
  // Defence in depth: the WIF binding already requires a push to the default branch in the `release` environment.
  if (env.GITHUB_EVENT_NAME !== "push") throw new Error("vm-release-publish: this job wasn't started by a push");
  let defaultBranch: string;
  try {
    defaultBranch = (await new GitHubClient(token, deps.fetchImpl).request("GET", `/repos/${repo}`, undefined, z.object({ default_branch: z.string().min(1) })))
      .default_branch;
  } catch (e) {
    throw new Error(`vm-release-publish: reading the repo failed${e instanceof GitHubError ? ` (HTTP ${e.status})` : ""}`, { cause: e });
  }
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) throw new Error("vm-release-publish: this job isn't running on the default branch");

  return publishRelease(
    {
      repo,
      sha,
      tarballPath: env.GLOBALHOST_RELEASE_TARBALL ?? "",
      bucket: env.GLOBALHOST_RELEASE_BUCKET ?? "",
      keyVersion: env.GLOBALHOST_RELEASE_KMS_KEY ?? "",
      pqKeyVersion: env.GLOBALHOST_RELEASE_PQ_KMS_KEY ?? "",
    },
    { githubToken: token, accessToken: deps.gcpToken ?? gcloudAccessToken, fetch: deps.fetchImpl, log },
  );
}
