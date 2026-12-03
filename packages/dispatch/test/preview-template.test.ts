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
