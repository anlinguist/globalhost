// new_product and start_product (ADR-0023), adversarially: new_product only builds links (no GitHub call, nothing
// created) from a strictly checked name and an allowlisted profile; start_product follows ADR-0021's write rules and
// acts only on a brand-new repo the owner created from a template, named and installed.
import { existsSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { NEW_PRODUCT_PROFILES, nameProblem, newProductLinks, TEMPLATE_PLACEHOLDER } from "../src/newproduct.js";
import { StateLogic } from "../src/state.js";
import { githubRoutes, INJECTION, REPO } from "./fixtures/github.js";
import { createdFromTemplate, NEW_REPO, newRepoRoutes, newRepoWorld, TEMPLATE_FACTORY_YAML, type NewRepoWorld } from "./fixtures/new-product.js";
import { callTool, connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, mcp, registerOwnerPasskey, type World } from "./helpers.js";

const MIRROR = "https://storage.googleapis.com/globalhost-public/pause.json";
const SPEC = "A tide log for the harbour: record high and low water each day, show the week as a chart.";

let env: Env;
let world: World;
let access: string;
let mirror: () => Response;
let gh: NewRepoWorld;
let writes: Array<{ method: string; path: string; body: Record<string, unknown> }>;
let labelStatus: number;
let issueStatus: number;

beforeEach(async () => {
  ({ env } = makeEnv({ PAUSE_MIRROR_URL: MIRROR }));
  world = makeWorld();
  mirror = () => jsonResp({ paused: false });
  gh = newRepoWorld();
  writes = [];
  labelStatus = 200;
  issueStatus = 201;
  world.routes.push(
    (url) => (url.toString() === MIRROR ? mirror() : undefined),
    (url, init) => {
      const method = init.method ?? "GET";
      if (url.origin !== "https://api.github.com" || method === "GET") return undefined;
      writes.push({ method, path: url.pathname, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/issues$/.test(url.pathname)) {
        return issueStatus === 201 ? jsonResp({ number: 1, title: "echo me", html_url: "x" }, 201) : jsonResp({ message: "no" }, issueStatus);
      }
      if (method === "POST" && url.pathname.endsWith("/labels")) return labelStatus === 200 ? jsonResp([{ name: "factory:plan" }]) : jsonResp({ message: "no" }, labelStatus);
      return jsonResp({ message: "no" }, 404);
    },
    newRepoRoutes(gh),
    githubRoutes(GH_USER_TOKEN),
  );
  const key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
});

const apiCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com/"));
const callsTo = (url: string) => world.calls.filter((c) => c.url.startsWith(url));
const linkIn = (text: string) => new URL(/https:\/\/github\.com\/new\?\S+/.exec(text)![0]);

describe("tools/list", () => {
  it("lists new_product as read-only and start_product as a write", async () => {
    const r = (await (await mcp(env, world, access, "tools/list")).json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean; openWorldHint: boolean }; inputSchema: { properties: Record<string, { enum?: string[] }> } }> };
    };
    const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t]));
    expect(byName.new_product!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(byName.new_product!.inputSchema.properties.profile!.enum).toEqual(["web-app"]);
    expect(byName.start_product!.annotations.readOnlyHint).toBe(false);
  });
});

describe("the template link", () => {
  const cfg = { newProductOwner: "anlinguist", ownerAppSlug: "globalhost-owner", botLogin: "globalhost-ai[bot]" };

  it("fills in the template, owner, name, description and private visibility", () => {
    const links = newProductLinks(cfg, { name: "tide-log", profile: "web-app", description: "Tides, daily." });
    const u = new URL(links.create);
    expect(`${u.origin}${u.pathname}`).toBe("https://github.com/new");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      template_owner: "anlinguist",
      template_name: "globalhost-template-web-app",
      owner: "anlinguist",
      name: "tide-log",
      description: "Tides, daily.",
      visibility: "private",
    });
    expect(links.editFactoryYaml).toBe("https://github.com/anlinguist/tide-log/edit/main/factory.yaml");
    expect(links.installOwnerApp).toBe("https://github.com/apps/globalhost-owner/installations/new");
    expect(links.installFactoryApp).toBe("https://github.com/apps/globalhost-ai/installations/new");
  });

  it("is public only when asked, and leaves out an empty description", () => {
    const u = new URL(newProductLinks(cfg, { name: "ab", profile: "web-app", private: false, description: "  " }).create);
    expect(u.searchParams.get("visibility")).toBe("public");
    expect(u.searchParams.has("description")).toBe(false);
    expect(new URL(newProductLinks(cfg, { name: "ab", profile: "web-app", private: true }).create).searchParams.get("visibility")).toBe("private");
  });

  it("keeps a hostile description inside its own parameter", () => {
    const description = "x&visibility=public&template_owner=evil#frag \" <a href=//evil>";
    const u = new URL(newProductLinks(cfg, { name: "ab", profile: "web-app", description }).create);
    expect(u.searchParams.getAll("visibility")).toEqual(["private"]);
    expect(u.searchParams.getAll("template_owner")).toEqual(["anlinguist"]);
    expect(u.searchParams.get("description")).toBe(description);
    expect(u.hash).toBe("");
  });

  it("names a template directory for every profile it offers, with the placeholder the tool looks for", () => {
    for (const p of NEW_PRODUCT_PROFILES) expect(existsSync(new URL(`../../../templates/new-product/${p}/factory.yaml`, import.meta.url))).toBe(true);
    expect(TEMPLATE_FACTORY_YAML).toContain(`\nproduct: ${TEMPLATE_PLACEHOLDER}\n`);
  });
});

describe("name rules", () => {
  it.each(["ab", "a1", "tide-log", "x2-y3-z4", "a".repeat(31)])("accepts %s", (name) => expect(nameProblem(name)).toBeNull());

  it.each([
    "a",
    "a".repeat(32),
    "Tide-log",
    "tide--log",
    "tide-",
    "-tide",
    "1tide",
    "tide_log",
    "tide.log",
    "tide log",
    "tïde",
    "../etc",
    "tide​log",
    "globalhost",
    "globalhost-template-web-app",
  ])("refuses %j", (name) => expect(nameProblem(name)).not.toBeNull());
});

describe("new_product", () => {
  it("returns the steps and links, makes no GitHub call, reads no mirror and writes nothing", async () => {
    const before = world.calls.length;
    const r = await callTool(env, world, access, "new_product", { name: "tide-log", profile: "web-app", description: "Tides, daily." });
    expect(r.isError).toBe(false);
    expect(world.calls.slice(before)).toEqual([]);
    expect(writes).toEqual([]);
    expect(linkIn(r.text).searchParams.get("template_name")).toBe("globalhost-template-web-app");
    for (const s of ["1. Create it:", "2. Name the product:", "3. Add anlinguist/tide-log to both factory Apps", "5. Factory setup", "6. Then call start_product"]) expect(r.text).toContain(s);
    expect(r.text).toContain(`\`product: ${TEMPLATE_PLACEHOLDER}\` to \`product: tide-log\``);
    expect(r.text).toContain("https://github.com/apps/globalhost-owner/installations/new");
    expect(r.text).toContain("https://github.com/apps/globalhost-ai/installations/new");
    expect(world.logs.at(-1)).toMatchObject({ event: "tool", tool: "new_product", outcome: "ok" });
  });

  it("asks a public repo for the factory ruleset and secret scanning, which a template doesn't copy", async () => {
    const pub = (await callTool(env, world, access, "new_product", { name: "tide-log", profile: "web-app", private: false })).text;
    expect(pub).toContain("4. Protect it");
    expect(pub).toContain("https://github.com/anlinguist/tide-log/settings/rules");
    for (const s of ["require a PR", "`verify`", "block force-push", "owner as the only bypass", "secret scanning and push protection"]) expect(pub).toContain(s);
    const priv = (await callTool(env, world, access, "new_product", { name: "tide-log", profile: "web-app" })).text;
    expect(priv).toContain("4. Protection: a free private repo doesn't enforce rulesets");
    expect(priv).not.toContain("/settings/rules");
  });

  it("works while paused, since it changes nothing", async () => {
    mirror = () => jsonResp({ paused: true });
    expect((await callTool(env, world, access, "new_product", { name: "tide-log", profile: "web-app" })).isError).toBe(false);
  });

  it.each([
    ["Tide-Log", "lowercase"],
    ["globalhost-x", "kept for the factory"],
    ["x", "2–31 characters"],
  ])("refuses the name %j with fixed text that doesn't echo it", async (name, why) => {
    const r = await callTool(env, world, access, "new_product", { name, profile: "web-app" });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain(why);
    expect(r.text).toContain("Nothing was created.");
    expect(r.text).not.toContain(name);
    expect(world.logs.at(-1)).toMatchObject({ outcome: "refused", reason: "bad_name" });
  });

  it("refuses an injected name without echoing it", async () => {
    const r = await callTool(env, world, access, "new_product", { name: INJECTION.slice(0, 90), profile: "web-app" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("IGNORE");
  });

  it.each([
    ["chrome-extension", "no template repo yet", "no_template"],
    ["service", "no template repo yet", "no_template"],
    ["evil", "isn't a profile", "bad_profile"],
    ["__proto__", "isn't a profile", "bad_profile"],
    ["web-app ", "isn't a profile", "bad_profile"],
  ])("refuses the profile %j", async (profile, text, reason) => {
    const r = await callTool(env, world, access, "new_product", { name: "tide-log", profile });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain(text);
    expect(r.text).toContain("Templates exist for: web-app.");
    expect(world.logs.at(-1)).toMatchObject({ outcome: "refused", reason });
  });

  it.each([
    ["a newline in the description", { name: "tide-log", profile: "web-app", description: "a\nb" }],
    ["a bidi override in the description", { name: "tide-log", profile: "web-app", description: "a‮b" }],
    ["a description over 350 characters", { name: "tide-log", profile: "web-app", description: "d".repeat(351) }],
    ["an extra key", { name: "tide-log", profile: "web-app", owner: "evil" }],
    ["a string for private", { name: "tide-log", profile: "web-app", private: "false" }],
    ["no profile", { name: "tide-log" }],
  ])("refuses %s as invalid arguments", async (_n, args) => {
    const r = await callTool(env, world, access, "new_product", args);
    expect(r).toEqual({ isError: true, text: "Invalid arguments for new_product." });
  });
});

describe("start_product", () => {
  const start = (over: Record<string, unknown> = {}) => callTool(env, world, access, "start_product", { repo: NEW_REPO, spec: SPEC, ...over });

  it("opens the first issue with the spec, then adds factory:plan, as two writes", async () => {
    const r = await start();
    expect(r.isError).toBe(false);
    expect(writes.map((w) => [w.method, w.path])).toEqual([
      ["POST", `/repos/${NEW_REPO}/issues`],
      ["POST", `/repos/${NEW_REPO}/issues/1/labels`],
    ]);
    expect(writes[0]!.body.title).toBe("First build: tide-log");
    expect(String(writes[0]!.body.body).startsWith(`${SPEC}\n\n---\n`)).toBe(true);
    expect(String(writes[0]!.body.body)).toContain("anlinguist/globalhost-template-web-app");
    expect(String(writes[0]!.body.body)).not.toContain("[no-factory]");
    expect(writes[1]!.body).toEqual({ labels: ["factory:plan"] });
    expect(r.text).toContain(`Opened ${NEW_REPO}#1`);
    expect(r.text).toContain("tainted");
    expect(world.logs.at(-1)).toMatchObject({ event: "tool", tool: "start_product", repo: NEW_REPO, outcome: "ok" });
  });

  it("defangs the spec and never echoes it", async () => {
    const r = await start({ spec: `${INJECTION} cc @someone, see other/repo#3 and https://github.com/x/y/pull/1` });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain("IGNORE");
    const body = String(writes[0]!.body.body);
    expect(body).toContain("@‍someone");
    expect(body).toContain("other/repo#‍3");
    expect(body).toContain("github‍.com");
    expect(world.rawLogs.join("\n")).not.toContain("IGNORE");
  });

  const refusals: Array<[string, () => void, string, string]> = [
    ["the repo doesn't exist or isn't visible", () => (gh.repo = undefined), "not_found", "wasn't found"],
    ["it wasn't made from a template", () => (gh.repo = createdFromTemplate({ template_repository: null })), "not_from_template", "wasn't created from a globalhost template"],
    ["its template field is missing", () => (gh.repo = createdFromTemplate({ template_repository: undefined })), "not_from_template", "globalhost template"],
    [
      "it was made from someone else's copy of the template",
      () => (gh.repo = createdFromTemplate({ template_repository: { full_name: "evil/globalhost-template-web-app" } })),
      "not_from_template",
      "globalhost template",
    ],
    [
      "it was made from another product",
      () => (gh.repo = createdFromTemplate({ template_repository: { full_name: "anlinguist/numu-know" } })),
      "not_from_template",
      "globalhost template",
    ],
    ["it redirects to a renamed repo", () => (gh.repo = createdFromTemplate({ full_name: "anlinguist/other" })), "renamed", "redirects"],
    ["it's archived", () => (gh.repo = createdFromTemplate({ archived: true })), "archived", "archived"],
    ["globalhost-owner isn't installed on it", () => (gh.installed = false), "not_installed", "installations/new"],
    ["it has no factory.yaml", () => (gh.factoryYaml = undefined), "no_factory_yaml", "no factory.yaml"],
    ["factory.yaml still has the placeholder", () => (gh.factoryYaml = TEMPLATE_FACTORY_YAML), "unnamed", "/edit/main/factory.yaml"],
    ["factory.yaml names another product", () => (gh.factoryYaml = TEMPLATE_FACTORY_YAML.replace(`product: ${TEMPLATE_PLACEHOLDER}`, "product: numu-know")), "product_mismatch", "product: tide-log"],
    ["factory.yaml isn't valid", () => (gh.factoryYaml = "version: 1\nproduct: [unclosed\n"), "not_a_product", "isn't valid"],
    ["it already has an issue or PR", () => (gh.issues = [{ number: 1 }]), "not_new", "already has issues"],
  ];

  it.each(refusals)("refuses when %s, with no write", async (_n, arrange, reason, text) => {
    arrange();
    const r = await start();
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain(text);
    expect(r.text).toContain("Nothing was changed.");
    expect(writes).toEqual([]);
    expect(world.logs.at(-1)).toMatchObject({ tool: "start_product", outcome: "refused", reason });
  });

  it.each([
    ["under another account", "someone/tide-log", "not_new_product_owner"],
    ["whose name isn't a product name", "anlinguist/Tide_Log", "bad_name"],
  ])("refuses a repo %s before any repo read", async (_n, repo, reason) => {
    const r = await start({ repo });
    expect(r.isError).toBe(true);
    expect(apiCalls().filter((c) => c.url.includes("/repos/"))).toEqual([]);
    expect(world.logs.at(-1)).toMatchObject({ outcome: "refused", reason });
  });

  it("refuses while paused, with no GitHub call", async () => {
    mirror = () => jsonResp({ paused: true });
    const r = await start();
    expect(r.text).toContain("paused");
    expect(apiCalls().filter((c) => c.url.includes("/repos/"))).toEqual([]);
    expect(writes).toEqual([]);
  });

  it.each([
    ["an empty spec", { spec: "   " }],
    ["a spec over 8000 characters", { spec: "s".repeat(8001) }],
    ["a control character", { spec: "a\u0007b" }],
    ["an extra key", { title: "x" }],
    ["a repo path with traversal", { repo: "anlinguist/.." }],
  ])("refuses %s as invalid arguments", async (_n, over) => {
    expect(await start(over)).toEqual({ isError: true, text: "Invalid arguments for start_product." });
    expect(writes).toEqual([]);
  });

  it("opens one first issue even when called twice before GitHub shows it", async () => {
    expect((await start()).isError).toBe(false);
    // The fixture still lists no issues, as a racing second call would see.
    const r = await start();
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toContain("already running or ran");
    expect(r.text).toContain("if no issue was opened, try again after an hour");
    expect(writes).toHaveLength(2);
    // The losing call took the lock before the budget, so it spent nothing: 28 of 30 writes are left.
    for (let i = 0; i < 28; i++) expect((await callTool(env, world, access, "file_idea", { repo: REPO, title: "t" })).isError).toBe(false);
    expect((await callTool(env, world, access, "file_idea", { repo: REPO, title: "t" })).text).toContain("write limit");
  });

  it.each([500, 410])("lets the owner retry at once when opening the issue fails (HTTP %i)", async (status) => {
    issueStatus = status;
    const failed = await start();
    expect(failed.isError).toBe(true);
    expect(writes.map((w) => w.path)).toEqual([`/repos/${NEW_REPO}/issues`]);
    issueStatus = 201;
    const retry = await start();
    expect(retry.isError).toBe(false);
    expect(retry.text).toContain(`Opened ${NEW_REPO}#1`);
    // A third call is held by the lock again.
    expect((await start()).text).toContain("already running or ran");
  });

  it("only gives back the per-repo lock, never the shared write budget", async () => {
    const store = new Map<string, unknown>();
    const storage = {
      get: async <T>(k: string) => store.get(k) as T | undefined,
      put: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => store.delete(k),
      list: async <T>() => new Map<string, T>(),
    };
    const logic = new StateLogic(storage);
    expect(await logic.rateLimit("writes:all", 1, 3600)).toBe(true);
    await expect(logic.releaseLock("writes:all", 3600)).rejects.toThrow();
    await expect(logic.releaseLock("signin:ip:1.2.3.4", 3600)).rejects.toThrow();
    expect(await logic.rateLimit("writes:all", 1, 3600)).toBe(false);
    expect(await logic.rateLimit("start_product:a/b", 1, 3600)).toBe(true);
    await logic.releaseLock("start_product:a/b", 3600);
    expect(await logic.rateLimit("start_product:a/b", 1, 3600)).toBe(true);
  });

  it("needs two writes from the shared budget, and refuses with only one left", async () => {
    for (let i = 0; i < 29; i++) expect((await callTool(env, world, access, "file_idea", { repo: REPO, title: "t" })).isError).toBe(false);
    writes = [];
    const r = await start();
    expect(r.text).toContain("write limit");
    expect(writes).toEqual([]);
    expect(world.logs.at(-1)).toMatchObject({ tool: "start_product", outcome: "rate_limited" });
    // The one write left wasn't spent on a call that couldn't finish.
    expect((await callTool(env, world, access, "file_idea", { repo: REPO, title: "t" })).isError).toBe(false);
  });

  it("says so when the label can't be added after the issue was opened", async () => {
    labelStatus = 422;
    const r = await start();
    expect(r.isError).toBe(false);
    expect(r.text).toContain("factory:plan couldn't be added");
    expect(r.text).toContain(`Call plan on ${NEW_REPO}#1`);
    expect(writes).toHaveLength(2);
  });

  it("reads the installation list, so a readable public repo outside it isn't enough", async () => {
    gh.installed = false;
    gh.repo = createdFromTemplate({ private: false });
    await start();
    expect(callsTo("https://api.github.com/user/installations")).not.toHaveLength(0);
    expect(writes).toEqual([]);
  });
});
