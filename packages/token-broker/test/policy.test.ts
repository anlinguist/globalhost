import { describe, expect, it } from "vitest";
import { parseBrokerConfig } from "../src/config.js";
import { authorize, runIdentity } from "../src/policy.js";
import { CONFIG, NUMU, RELATED, claims, reviewClaims } from "./helpers.js";

const decide = (c: Record<string, unknown>, job = "dispatch", config = CONFIG) => {
  const d = authorize(c, job, config);
  return d.ok ? `${d.repository.id}/${d.job.name}` : d.reason;
};

describe("authorize", () => {
  it("allows the dispatcher job of a listed repo, for its own repo only", () => {
    expect(decide(claims())).toBe(`${NUMU.id}/dispatch`);
    expect(decide(claims({ event_name: "issues" }))).toBe(`${NUMU.id}/dispatch`);
  });

  it("allows the reviewer job on its two events", () => {
    expect(decide(reviewClaims(), "review")).toBe(`${NUMU.id}/review`);
    expect(decide(reviewClaims({ event_name: "pull_request_target" }), "review")).toBe(`${NUMU.id}/review`);
  });

  it("derives the repository from repository_id alone: numu-know can never be minted related's token", () => {
    // numu-know's workflow, but the token (validly signed) says related's id: its workflow_ref doesn't match related's.
    expect(decide(claims({ repository_id: RELATED.id }))).toBe("bad_workflow_ref");
    // related's own run gets related's repository, never numu-know's.
    const relatedRun = claims({
      repository: RELATED.name,
      repository_id: RELATED.id,
      workflow_ref: `${RELATED.name}/.github/workflows/globalhost.yml@refs/heads/main`,
      job_workflow_ref: `${RELATED.name}/.github/workflows/globalhost.yml@refs/heads/main`,
    });
    expect(decide(relatedRun)).toBe(`${RELATED.id}/dispatch`);
    // Changing the name claim changes nothing: names aren't trusted for the lookup.
    expect(decide(claims({ repository: RELATED.name }))).toBe(`${NUMU.id}/dispatch`);
  });

  it("refuses an unlisted repository, or one with a missing or non-string id", () => {
    expect(decide(claims({ repository_id: "1" }))).toBe("unknown_repository");
    expect(decide(claims({ repository_id: undefined }))).toBe("unknown_repository");
    expect(decide(claims({ repository_id: Number(NUMU.id) }))).toBe("unknown_repository");
  });

  it("refuses another owner", () => {
    expect(decide(claims({ repository_owner_id: "1" }))).toBe("bad_owner");
    expect(decide(claims({ repository_owner_id: undefined }))).toBe("bad_owner");
  });

  it("refuses a job name the repo doesn't list", () => {
    expect(decide(claims(), "admin")).toBe("unknown_job");
    expect(decide(claims(), "")).toBe("unknown_job");
  });

  it("refuses a PR's own run (refs/pull/N/merge) and any other branch", () => {
    expect(decide(claims({ ref: "refs/pull/12/merge" }))).toBe("bad_ref");
    expect(decide(claims({ ref: "refs/heads/factory/issue-3" }))).toBe("bad_ref");
    expect(decide(claims({ ref: "refs/tags/main" }))).toBe("bad_ref");
    expect(decide(claims({ ref: undefined }))).toBe("bad_ref");
  });

  it("refuses the workflow file from another branch or another workflow", () => {
    expect(decide(claims({ workflow_ref: `${NUMU.name}/.github/workflows/globalhost.yml@refs/heads/dev` }))).toBe("bad_workflow_ref");
    expect(decide(claims({ workflow_ref: `${NUMU.name}/.github/workflows/evil.yml@refs/heads/main` }))).toBe("bad_workflow_ref");
    expect(decide(claims({ workflow_ref: `${NUMU.name}/.github/workflows/globalhost.yml@refs/pull/12/merge` }))).toBe("bad_workflow_ref");
  });

  it("refuses a reusable-workflow caller whose job_workflow_ref doesn't match", () => {
    // Another workflow on main calls the dispatcher workflow as a reusable workflow: workflow_ref is the caller.
    expect(
      decide(claims({ workflow_ref: `${NUMU.name}/.github/workflows/caller.yml@refs/heads/main` })),
    ).toBe("bad_workflow_ref");
    // The dispatcher workflow calls a reusable workflow from elsewhere: job_workflow_ref is that one.
    expect(decide(claims({ job_workflow_ref: "someone/else/.github/workflows/x.yml@refs/heads/main" }))).toBe("bad_job_workflow_ref");
    expect(decide(claims({ job_workflow_ref: `${NUMU.name}/.github/workflows/globalhost.yml@refs/heads/dev` }))).toBe("bad_job_workflow_ref");
  });

  it("refuses unlisted events, including PR-data events on a job that doesn't list them", () => {
    for (const event_name of ["pull_request_target", "workflow_run", "push", "workflow_dispatch", "pull_request", undefined]) {
      expect(decide(claims({ event_name }))).toBe("bad_event");
    }
    expect(decide(reviewClaims({ event_name: "issue_comment" }), "review")).toBe("bad_event");
  });

  it("refuses the wrong or a missing environment, so one job can't take another's permissions", () => {
    expect(decide(claims({ environment: "globalhost-review" }))).toBe("bad_environment");
    expect(decide(claims({ environment: undefined }))).toBe("bad_environment");
    expect(decide(reviewClaims({ environment: "globalhost" }), "review")).toBe("bad_environment");
    // The review job asking for the dispatch job's (wider) permissions fails on the workflow first.
    expect(decide(reviewClaims(), "dispatch")).toBe("bad_workflow_ref");
  });

  it("refuses self-hosted runners", () => {
    expect(decide(claims({ runner_environment: "self-hosted" }))).toBe("bad_runner");
    expect(decide(claims({ runner_environment: undefined }))).toBe("bad_runner");
  });

  it("refuses everything when nothing is listed", () => {
    expect(decide(claims(), "dispatch", parseBrokerConfig({ appId: "1", repositories: [] }))).toBe("unknown_repository");
  });
});

describe("runIdentity", () => {
  it("keeps only short plain values for the log", () => {
    const who = runIdentity(claims({ actor_id: "1\n{\"x\":1}", sha: "b".repeat(40) }));
    expect(who).toMatchObject({ repository_id: NUMU.id, repository: NUMU.name, sha: "b".repeat(40), run_id: "1234567890" });
    expect(who.actor_id).toBeUndefined();
  });
});
