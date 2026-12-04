// The preview workflow template (templates/.github/workflows/globalhost-preview.yml) against ADR-0026 §8 and the
// nightly cleanup: the deploy authorizes the PR's owner and guest hosts, the teardown removes both, and the cleanup
// recognizes both. actionlint and zizmor check syntax and the usual hazards in `pnpm lint`; this runs the two
// authorized-domain steps with a fake `curl` and checks what they send.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { prFromDomain } from "../src/cleanup.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const text = readFileSync(`${root}templates/.github/workflows/globalhost-preview.yml`, "utf8");

const Step = z.object({ name: z.string().optional(), run: z.string().optional(), shell: z.string().optional() }).loose();
const Workflow = z.object({
  env: z.object({ DEV_PROJECT: z.string(), HOST_PREFIX: z.string(), ZONE: z.string() }).loose(),
  jobs: z.record(z.string(), z.object({ steps: z.array(Step) }).loose()),
});
const workflow = Workflow.parse(parseYaml(text));
const { DEV_PROJECT, HOST_PREFIX, ZONE } = workflow.env;
const [PRODUCT, PART] = [HOST_PREFIX.slice(0, HOST_PREFIX.lastIndexOf("-")), HOST_PREFIX.slice(HOST_PREFIX.lastIndexOf("-") + 1)];

/**
 * The bash flags GitHub uses for a step's `shell:` (no workflow `defaults:` here): unset is `bash -e {0}`,
 * `bash` is `bash --noprofile --norc -eo pipefail {0}`. The steps run under exactly what production runs.
 */
function githubBashFlags(shell: string | undefined): string[] {
  if (shell === undefined) return ["-e"];
  if (shell === "bash") return ["-e", "-o", "pipefail"];
  throw new Error(`unexpected shell: ${shell}`);
}

interface Script {
  body: string;
  shell: string | undefined;
}
function script(job: string, name: RegExp): Script {
  const steps = workflow.jobs[job]!.steps.filter((s) => s.name !== undefined && name.test(s.name));
  expect(steps).toHaveLength(1);
  return { body: steps[0]!.run!, shell: steps[0]!.shell };
}
const DEPLOY = script("deploy", /authorized|sign-in/i);
const TEARDOWN = script("teardown", /authorized domain/i);

/** Logs each call; a GET prints the fixture, a PATCH saves its `-d` body. */
const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$WORK/calls"
body=""; patch=0
while [ $# -gt 0 ]; do
  case "$1" in
    -X) [ "$2" = PATCH ] && patch=1; shift ;;
    -d) body="$2"; shift ;;
  esac
  shift
done
if [ "$patch" = 1 ]; then printf '%s' "$body" > "$WORK/patched"; exit 0; fi
if [ -n "\${FAIL_GET:-}" ]; then printf '%s' "$FAIL_GET"; exit 22; fi
cat "$WORK/config.json"
`;

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "preview-template-"));
  writeFileSync(join(work, "curl"), FAKE_CURL);
  chmodSync(join(work, "curl"), 0o755);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function run(step: Script, pr: number, config: unknown, env: Record<string, string> = {}): { domains: string[]; calls: string[]; stdout: string } {
  writeFileSync(join(work, "config.json"), JSON.stringify(config));
  const stdout = execFileSync("bash", [...githubBashFlags(step.shell), "-c", step.body], {
    env: { PATH: `${work}:${process.env.PATH}`, WORK: work, PR: String(pr), TOKEN: "tok", DEV_PROJECT, HOST_PREFIX, ZONE, ...env },
    encoding: "utf8",
  });
  const domains = (JSON.parse(readFileSync(join(work, "patched"), "utf8")) as { authorizedDomains: string[] }).authorizedDomains;
  const calls = readFileSync(join(work, "calls"), "utf8").trim().split("\n");
  return { domains, calls, stdout };
}

const owner = (pr: number) => `${HOST_PREFIX}-pr-${pr}.${ZONE}`;
const guest = (pr: number) => `${HOST_PREFIX}-pr-${pr}-share.${ZONE}`;
const LIVE = ["localhost", `${DEV_PROJECT}.firebaseapp.com`, `${DEV_PROJECT}.web.app`];

describe("globalhost-preview.yml template", () => {
  it("is a template: example values, no product's names", () => {
    expect(DEV_PROJECT).toBe("example-dev");
    expect(HOST_PREFIX).toBe("example-web");
    expect(ZONE).toBe("globalhost.ai");
    expect(text).not.toMatch(/numu|related/i);
  });

  it("names hosts the nightly cleanup recognizes, owner and guest", () => {
    expect(prFromDomain(owner(58), PRODUCT, PART)).toBe(58);
    expect(prFromDomain(guest(58), PRODUCT, PART)).toBe(58);
  });

  it("runs both domain steps with pipefail in production (`shell: bash`), and the tests under the same flags", () => {
    expect(DEPLOY.shell).toBe("bash");
    expect(TEARDOWN.shell).toBe("bash");
    expect(githubBashFlags(undefined)).toEqual(["-e"]);
  });

  // curl -f exits non-zero on an HTTP error; whatever it printed must never reach the PATCH. Without pipefail the
  // pipeline's status is jq's, so an error body that parses as a config (or a filter added after jq) would be written.
  it.each([
    ["deploy", () => DEPLOY],
    ["teardown", () => TEARDOWN],
  ])("%s writes nothing when the GET fails, even if its body parses", (_name, step) => {
    expect(() => run(step(), 58, { authorizedDomains: LIVE }, { FAIL_GET: JSON.stringify({ authorizedDomains: [] }) })).toThrow();
    expect(() => readFileSync(join(work, "patched"))).toThrow();
  });

  describe("deploy", () => {
    it("adds the owner and guest hosts, keeps every other domain, and writes only the domain list", () => {
      const { domains, calls } = run(DEPLOY, 58, { authorizedDomains: [...LIVE, owner(7)] });
      expect(domains).toEqual([...LIVE, owner(7), owner(58), guest(58)].sort());
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain(`https://identitytoolkit.googleapis.com/admin/v2/projects/${DEV_PROJECT}/config?updateMask=authorizedDomains`);
      expect(calls.every((c) => c.includes(`x-goog-user-project: ${DEV_PROJECT}`))).toBe(true);
    });

    it("doesn't duplicate hosts already there (a redeploy)", () => {
      const { domains } = run(DEPLOY, 58, { authorizedDomains: [...LIVE, owner(58), guest(58)] });
      expect(domains).toEqual([...LIVE, owner(58), guest(58)].sort());
    });

    it("leaves out a guest host whose label would pass 63 characters, and still adds the owner host", () => {
      const prefix = `${"p".repeat(48)}-web`; // label `<prefix>-pr-58-share` is 64 characters
      const { domains, stdout } = run(DEPLOY, 58, { authorizedDomains: LIVE }, { HOST_PREFIX: prefix });
      expect(domains).toEqual([...LIVE, `${prefix}-pr-58.${ZONE}`].sort());
      expect(stdout).toContain("::notice::guest host label over 63 characters");
    });

    it("adds a guest host whose label is exactly 63 characters", () => {
      const prefix = `${"p".repeat(47)}-web`;
      expect(`${prefix}-pr-58-share`).toHaveLength(63);
      const { domains } = run(DEPLOY, 58, { authorizedDomains: [] }, { HOST_PREFIX: prefix });
      expect(domains).toEqual([`${prefix}-pr-58-share.${ZONE}`, `${prefix}-pr-58.${ZONE}`].sort());
    });

    it("fails, and writes nothing, when the config has no domain list", () => {
      expect(() => run(DEPLOY, 58, { name: "config" })).toThrow();
      expect(() => readFileSync(join(work, "patched"))).toThrow();
    });
  });

  describe("teardown", () => {
    it("removes the PR's owner and guest hosts and nothing else", () => {
      const lookalikes = [owner(580), guest(5), `${HOST_PREFIX}-pr-58-shared.${ZONE}`, `${owner(58)}.evil.example`];
      const { domains } = run(TEARDOWN, 58, { authorizedDomains: [...LIVE, owner(58), ...lookalikes, guest(58)] });
      expect(domains).toEqual([...LIVE, ...lookalikes]);
    });

    it("removes a guest host left alone (deployed before stage 4's owner host went)", () => {
      const { domains } = run(TEARDOWN, 58, { authorizedDomains: [...LIVE, guest(58)] });
      expect(domains).toEqual(LIVE);
    });

    it("fails, and writes nothing, when the config has no domain list", () => {
      expect(() => run(TEARDOWN, 58, {})).toThrow();
      expect(() => readFileSync(join(work, "patched"))).toThrow();
    });
  });
});

// ---- targeted routes (the builder's, via the publisher's PR-body line) and the fresh preview comment ------------------

const FACTORY_BOT_ID = String((workflow.env as Record<string, unknown>).FACTORY_BOT_ID);
const TARGETED = (() => {
  const steps = workflow.jobs.resolve!.steps.filter((s) => (s as { id?: string }).id === "targeted");
  expect(steps).toHaveLength(1);
  return { body: steps[0]!.run!, shell: steps[0]!.shell };
})();
const CONFIG = script("resolve", /factory\.yaml allows previews/);
const COMMENT = script("comment", /Comment on the PR/);

/** Runs a step with GITHUB_OUTPUT and RUNNER_TEMP in the work dir; returns its outputs. */
function runStep(step: Script, env: Record<string, string>): Record<string, string> {
  const out = join(work, "github-output");
  writeFileSync(out, "");
  execFileSync("bash", [...githubBashFlags(step.shell), "-c", step.body], {
    cwd: work,
    env: { PATH: `${work}:${process.env.PATH}`, WORK: work, RUNNER_TEMP: work, GITHUB_OUTPUT: out, FACTORY_BOT_ID, ...env },
    encoding: "utf8",
  });
  return Object.fromEntries(
    readFileSync(out, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

function targeted(body: string, author = FACTORY_BOT_ID): string {
  writeFileSync(join(work, "pr.json"), JSON.stringify({ number: 58, author, body }));
  return runStep(TARGETED, {}).targeted!;
}

const marker = (routes: string) => `Refs #12.\n\nBuilt by the globalhost builder.\n\n<!-- globalhost-routes: ${routes} -->`;

describe("targeted routes", () => {
  it("reads the publisher's line on a PR the factory bot opened", () => {
    expect(FACTORY_BOT_ID).toMatch(/^[1-9][0-9]+$/);
    expect(targeted(marker("/learn,/dictionary"))).toBe("/learn,/dictionary");
    expect(targeted(marker("/learn,/dictionary").replace(/\n/g, "\r\n"))).toBe("/learn,/dictionary");
  });

  it("ignores the line on a PR anyone else opened, the owner included", () => {
    expect(targeted(marker("/learn"), "47403803")).toBe("");
    expect(targeted(marker("/learn"), "999")).toBe("");
  });

  it("keeps only plain paths: no traversal, other hosts, encodings or shell metacharacters", () => {
    const hostile = ["//evil.com", "/../x", "/a/../b", "/%2e%2e", "/a?x=1", "/$(id)", "/`id`", "/a;id", "/a|b", "/a&b", "/a'b", '/a"b', "/a\\b", "/a b", "dictionary", `/${"a".repeat(101)}`];
    expect(targeted(marker([...hostile, "/ok"].join(",")))).toBe("/ok");
    // Nothing the line held ran: the hostile entries are only ever compared, never evaluated.
    expect(() => readFileSync(join(work, "pwned"))).toThrow();
    expect(targeted(marker("/$(touch pwned),/`touch pwned`"))).toBe("");
    expect(() => readFileSync(join(work, "pwned"))).toThrow();
  });

  it("caps at six and drops duplicates", () => {
    expect(targeted(marker("/1,/1,/2,/3,/4,/5,/6,/7,/8"))).toBe("/1,/2,/3,/4,/5,/6");
  });

  it("reads only a whole line in the publisher's form, and nothing else in the body", () => {
    expect(targeted("text <!-- globalhost-routes: /learn -->")).toBe("");
    expect(targeted("<!-- globalhost-routes: /learn --> trailing")).toBe("");
    expect(targeted("no marker at all")).toBe("");
    expect(targeted("")).toBe("");
  });
});

/** A yq stand-in for the config step: answers its five queries from a fixed factory.yaml. */
const FAKE_YQ = `#!/usr/bin/env bash
case "$*" in
  *".parts.web.preview.enabled"*) echo true ;;
  *".environments.prod.gcpProject"*) echo example ;;
  *".environments.dev.gcpProject"*) echo example-dev ;;
  *"-o=json"*) echo '{}' ;;
  *".parts.web.config.routes"*) echo "$ROUTES_YAML" ;;
esac
`;

describe("the routes to shoot", () => {
  const routes = (targetedRoutes: string, main: string) => {
    writeFileSync(join(work, "yq"), FAKE_YQ);
    chmodSync(join(work, "yq"), 0o755);
    return runStep(CONFIG, { TARGETED: targetedRoutes, ROUTES_YAML: main, DEV_PROJECT }).routes;
  };

  it("puts the builder's routes first, then main's, without duplicates", () => {
    expect(routes("/learn/1,/store", "/,/dictionary,/learn,/store")).toBe("/learn/1,/store,/,/dictionary,/learn");
    expect(routes("", "/,/dictionary")).toBe("/,/dictionary");
  });

  it("shoots at most ten in all", () => {
    expect(routes("/t1,/t2,/t3,/t4,/t5,/t6", "/,/a,/b,/c,/d,/e")!.split(",")).toEqual(["/t1", "/t2", "/t3", "/t4", "/t5", "/t6", "/", "/a", "/b", "/c"]);
  });
});

describe("the results.json the bucket gets", () => {
  // The screenshot step's own jq filter, run on what a browser that ran PR code might print.
  const shoot = script("screenshots", /Screenshot the routes/).body;
  const filter = /jq -c --arg routes ",\$\{ROUTES\}," --arg targeted ",\$\{TARGETED\}," '([\s\S]*?)' \\\n/.exec(shoot)?.[1];
  const check = (raw: unknown, routes: string, targetedRoutes: string) => {
    writeFileSync(join(work, "raw.json"), JSON.stringify(raw));
    return JSON.parse(execFileSync("jq", ["-c", "--arg", "routes", `,${routes},`, "--arg", "targeted", `,${targetedRoutes},`, filter!, join(work, "raw.json")], { encoding: "utf8" }));
  };

  it("keeps entries for asked routes with a plain PNG name for their viewport, and marks the builder's", () => {
    expect(filter).toBeDefined();
    const out = check(
      [
        { vp: "mobile", route: "/learn", status: 200, file: "mobile-learn.png" },
        { vp: "desktop", route: "/", status: 200, file: "desktop-home.png", extra: "dropped" },
        { vp: "mobile", route: "/evil", status: 200, file: "mobile-evil.png" },
        { vp: "mobile", route: "/", status: 200, file: "../../x.png" },
        { vp: "mobile", route: "/", status: 200, file: "desktop-home.png" },
        { vp: "tablet", route: "/", status: 200, file: "tablet-home.png" },
        { vp: "mobile", route: "/", status: "200", file: "mobile-home.png" },
        "junk",
      ],
      "/learn,/",
      "/learn",
    );
    expect(out).toEqual([
      { route: "/learn", vp: "mobile", status: 200, file: "mobile-learn.png", targeted: true },
      { route: "/", vp: "desktop", status: 200, file: "desktop-home.png", targeted: false },
      { route: "/", vp: "mobile", status: 0, file: "mobile-home.png", targeted: false },
    ]);
  });
});

/** A gh stand-in: the PR's head, a POST that returns id 900, the bot's comments, and a log of every call. */
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$WORK/gh-calls"
case "$*" in
  *"-X POST"*) echo 900 ;;
  *"-X DELETE"*) : ;;
  *"/pulls/"*) echo "$PR_HEAD" ;;
  *"/comments --paginate"*) printf '%s\\n' 700 900 701 ;;
esac
`;

describe("the preview comment", () => {
  const SHA = "a".repeat(40);
  function comment(head: string): string[] {
    writeFileSync(join(work, "gh"), FAKE_GH);
    chmodSync(join(work, "gh"), 0o755);
    writeFileSync(join(work, "gh-calls"), "");
    writeFileSync(
      join(work, "results.json"),
      JSON.stringify([
        { route: "/", vp: "desktop", status: 200, file: "desktop-home.png", targeted: false },
        { route: "/", vp: "mobile", status: 200, file: "mobile-home.png", targeted: false },
        { route: "/learn", vp: "desktop", status: 200, file: "desktop-learn.png", targeted: true },
        { route: "/learn", vp: "mobile", status: 200, file: "mobile-learn.png", targeted: true },
      ]),
    );
    runStep(COMMENT, { PR: "58", SHA, PR_HEAD: head, REPO: "o/r", GH_TOKEN: "t", BUCKET: "example-dev-previews", HOST_PREFIX, ZONE });
    return readFileSync(join(work, "gh-calls"), "utf8").trim().split("\n");
  }

  it("posts a new comment, then deletes the bot's earlier ones (never the new one)", () => {
    const calls = comment(SHA);
    expect(calls.findIndex((c) => c.includes("-X POST"))).toBeLessThan(calls.findIndex((c) => c.includes("-X DELETE")));
    expect(calls.filter((c) => c.includes("-X DELETE"))).toEqual(["api -X DELETE repos/o/r/issues/comments/700", "api -X DELETE repos/o/r/issues/comments/701"]);
    expect(calls.some((c) => c.includes("PATCH"))).toBe(false);
    // Only the bot's own marked comments are listed for deletion.
    expect(calls.find((c) => c.includes("--paginate"))).toContain('.user.id == 41898282 and .user.type == "Bot" and (.body | startswith("<!-- globalhost-preview -->"))');
    const body = readFileSync(join(work, "body.md"), "utf8");
    expect(body.startsWith("<!-- globalhost-preview -->")).toBe(true);
    // The builder's route first, marked.
    expect(body.indexOf("`/learn` (this change)")).toBeGreaterThan(0);
    expect(body.indexOf("`/learn` (this change)")).toBeLessThan(body.indexOf("`/` |"));
  });

  it("deletes only github-actions[bot]'s own marked comments, by its user id, not by a login anyone can imitate", () => {
    const filter = /--paginate \\\n\s+--jq '([^']+)'/.exec(COMMENT.body)?.[1];
    expect(filter).toBeDefined();
    const M = "<!-- globalhost-preview -->\nold";
    const comments = [
      { id: 1, user: { id: 41898282, login: "github-actions[bot]", type: "Bot" }, body: M },
      { id: 2, user: { id: 666, login: "github-actions[bot]", type: "Bot" }, body: M },
      { id: 3, user: { id: 47403803, login: "anlinguist", type: "User" }, body: M },
      { id: 4, user: { id: 41898282, login: "github-actions[bot]", type: "Bot" }, body: "a CI note" },
      { id: 5, user: { id: 41898282, login: "github-actions[bot]", type: "User" }, body: M },
    ];
    writeFileSync(join(work, "comments.json"), JSON.stringify(comments));
    expect(execFileSync("jq", ["-r", filter!, join(work, "comments.json")], { encoding: "utf8" }).trim()).toBe("1");
  });

  it("posts nothing when the PR has moved past this head", () => {
    const calls = comment("b".repeat(40));
    expect(calls.some((c) => c.includes("-X POST") || c.includes("-X DELETE"))).toBe(false);
  });
});
