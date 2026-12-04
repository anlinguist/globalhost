// `globalhost budget` (P2-05, ADR-0032): spend against limits from the same ledgers the jobs admit against, and
// set-global. A small fake of the GCS JSON API and of GitHub's contents API.
import { describe, expect, it } from "vitest";
import { budgetCommand } from "../src/budget-command.js";

const NOW = new Date("2026-12-03T12:00:00.000Z");
const DAY = "2026-12-03";

function fake(objects: Record<string, string>, opts: { factoryYaml?: Record<string, string>; listStatus?: number } = {}) {
  const store = new Map(Object.entries(objects));
  const gh: string[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    if (url.host === "api.github.com") {
      gh.push(url.pathname);
      const m = /^\/repos\/([^/]+\/[^/]+)(\/contents\/factory\.yaml)?$/.exec(url.pathname);
      const yaml = m ? opts.factoryYaml?.[m[1]!] : undefined;
      if (!m || yaml === undefined) return new Response("{}", { status: 404 });
      if (!m[2]) return Response.json({ default_branch: "main" });
      return Response.json({ content: Buffer.from(yaml).toString("base64"), encoding: "base64" });
    }
    const list = /^\/storage\/v1\/b\/globalhost-control\/o$/.exec(url.pathname);
    if (method === "GET" && list) {
      if (opts.listStatus) return new Response("{}", { status: opts.listStatus });
      const prefix = url.searchParams.get("prefix") ?? "";
      return Response.json({ items: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) });
    }
    const obj = /^\/storage\/v1\/b\/globalhost-control\/o\/(.+)$/.exec(url.pathname);
    if (method === "GET" && obj) {
      const name = decodeURIComponent(obj[1]!);
      const body = store.get(name);
      if (body === undefined) return new Response("{}", { status: 404 });
      return url.searchParams.get("alt") === "media" ? new Response(body) : Response.json({ generation: "1" });
    }
    if (method === "POST" && url.pathname === "/upload/storage/v1/b/globalhost-control/o") {
      store.set(url.searchParams.get("name")!, String(init.body));
      return Response.json({});
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { fetchImpl, store, gh };
}

const yaml = (limits: string) => `version: 1\nproduct: demo\nowners:\n  - { login: anlinguist, id: 47403803 }\nparts:\n  web: { path: ., profile: web-app, preview: { enabled: false } }\nlimits: ${limits}\n`;

async function run(argv: string[], f: ReturnType<typeof fake>) {
  let out = "";
  let err = "";
  const code = await budgetCommand(argv, { out: (t) => (out += t), err: (t) => (err += t), env: {}, token: async () => "owner", fetchImpl: f.fetchImpl, now: () => NOW });
  return { code, out, err };
}

const at = NOW.toISOString();

describe("globalhost budget", () => {
  it("shows the factory's and each repo's spend against their limits", async () => {
    const f = fake(
      {
        [`spend/${DAY}/anlinguist__numu-know.json`]: JSON.stringify({ usd: 12.5, runs: [], reservations: [{ runId: "b", usd: 4, at, kind: "dispatch" }, { runId: "r", usd: 2, at }] }),
        [`spend/${DAY}/anlinguist__related.json`]: JSON.stringify({ usd: 1.25 }),
        [`spend/2026-12-02/anlinguist__numu-know.json`]: JSON.stringify({ usd: 99 }),
        [`budget/days/${DAY}.json`]: JSON.stringify({
          version: 1,
          entries: [
            { runId: "a", repo: "anlinguist/numu-know", kind: "dispatch", heldUsd: 4, settledUsd: 12.5, at },
            { runId: "b", repo: "anlinguist/numu-know", kind: "dispatch", heldUsd: 4, at },
            { runId: "r", repo: "anlinguist/numu-know", kind: "review", heldUsd: 2, at },
            { runId: "c", repo: "anlinguist/related", kind: "dispatch", heldUsd: 4, settledUsd: 1.25, at },
          ],
        }),
      },
      { factoryYaml: { "anlinguist/numu-know": yaml("{ dailyUsd: 30 }") } },
    );
    const r = await run(["budget"], f);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Factory budget, ${DAY} (UTC)`);
    expect(r.out).toContain("all repos: $19.75 of $60.00 (default): $13.75 spent, $6.00 held by 2 open session(s), 4 admitted");
    expect(r.out).toMatch(/anlinguist\/numu-know\s+\$12\.50\s+\$6\.00\s+\$30\.00\s+1\/4/);
    // related's factory.yaml isn't readable here: its limit is unknown, never guessed.
    expect(r.out).toMatch(/anlinguist\/related\s+\$1\.25\s+\$0\.00\s+\?\s+0\/4\?/);
    expect(r.out).not.toContain("99");
  });

  it("prints JSON with --json, and reads another day with --day", async () => {
    const f = fake({ [`spend/2026-12-02/anlinguist__demo.json`]: JSON.stringify({ usd: 3 }), "budget/limits.json": JSON.stringify({ version: 1, dailyUsd: 45 }) });
    const r = await run(["budget", "--day", "2026-12-02", "--json"], f);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as { day: string; global: { limitUsd: number; source: string }; repos: { repo: string; settledUsd: number }[] };
    expect(report).toMatchObject({ day: "2026-12-02", global: { limitUsd: 45, source: "owner" }, repos: [{ repo: "anlinguist/demo", settledUsd: 3 }] });
  });

  it("fails (exit 1) and names a corrupt record, since that repo's runs are refused", async () => {
    const f = fake({ [`spend/${DAY}/anlinguist__demo.json`]: "{nope" });
    const r = await run(["budget"], f);
    expect(r.code).toBe(1);
    expect(r.out).toContain("anlinguist/demo  corrupt spend record");
  });

  it("fails (exit 1) on a corrupt global ledger", async () => {
    const f = fake({ [`budget/days/${DAY}.json`]: '{"version":1,"entries":[{"runId":"x"}]}' });
    const r = await run(["budget"], f);
    expect(r.code).toBe(1);
    expect(r.out).toContain("the global ledger is corrupt");
  });

  it("fails when the bucket can't be listed, rather than showing an empty day", async () => {
    const r = await run(["budget"], fake({}, { listStatus: 403 }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("HTTP 403");
  });

  it.each([["--day", "yesterday"], ["--day", "2026-13-45"], ["--bogus"]])("refuses %s", async (...args) => {
    expect((await run(["budget", ...args.filter((a) => a !== undefined)], fake({}))).code).toBe(2);
  });
});

describe("globalhost budget set-global", () => {
  it("writes the owner's limit, which the jobs then read", async () => {
    const f = fake({});
    const r = await run(["budget", "set-global", "75.50"], f);
    expect(r.code).toBe(0);
    expect(JSON.parse(f.store.get("budget/limits.json")!)).toEqual({ version: 1, dailyUsd: 75.5, updatedAt: NOW.toISOString() });
    expect((await run(["budget", "--json"], f)).out).toContain('"limitUsd":75.5');
  });

  it.each([["0"], ["-5"], ["1001"], ["12.345"], ["1e3"], ["sixty"], [""]])("refuses %j without writing", async (amount) => {
    const f = fake({});
    expect((await run(["budget", "set-global", amount], f)).code).toBe(2);
    expect(f.store.size).toBe(0);
  });
});
