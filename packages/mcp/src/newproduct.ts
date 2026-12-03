// Starting a new product from the owner's chat (ADR-0023). The factory holds no administration credential, so the
// owner creates the repo with GitHub's own "Use this template" button:
//   new_product    validates the name and profile and returns the template link (name, description and visibility
//                  filled in, private by default), the factory.yaml edit link and the two App install pages, with the
//                  exact steps. It makes no GitHub call and changes nothing.
//   start_product  once the owner has created, named and installed the repo, opens its first issue with the spec
//                  from the chat and adds factory:plan, as the owner (ADR-0021 write rules: pause, sign-in, the
//                  shared write budget, fixed text, defanged input). It acts only on a repo made from a template,
//                  under the new-product account, installed for globalhost-owner, whose factory.yaml names it, and
//                  that has no issues or PRs yet. It posts no comments.
import { z } from "zod";
import { readFactoryYaml } from "./factory.js";
import { GitHubError, type GitHubReader } from "./github.js";
import type { Ctx } from "./oauth.js";
import { Created, defang, isInstalled, Ok, repoArg, spendWrite, TAINT_NOTE, text, WriteRefused, WRITES_PER_HOUR } from "./writes.js";

/** Profiles with a template repo, `<owner>/globalhost-template-<profile>` (templates/new-product/<profile>/). */
export const NEW_PRODUCT_PROFILES: readonly string[] = Object.freeze(["web-app"]);
/** Profiles the factory knows that have no template yet. */
const PROFILES_WITHOUT_TEMPLATE: ReadonlySet<string> = new Set(["chrome-extension", "service", "custom"]);
/** The template factory.yaml's `product:` value: invalid on purpose until the owner names the product. */
export const TEMPLATE_PLACEHOLDER = "SET-ME-TO-THE-REPO-NAME";
export const templateRepoName = (profile: string) => `globalhost-template-${profile}`;

/** factory.yaml `product` rules (FACTORY-YAML §3.1): the repo name is the product name. */
const PRODUCT = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const NAME_MIN = 2;
export const NAME_MAX = 31;
/** Names the factory keeps for itself: its own repos and the templates. */
const RESERVED_PREFIX = "globalhost";

/** Why a name can't be a new product, or null when it can. Fixed text: the name is never echoed. */
export function nameProblem(name: string): string | null {
  if (name.length < NAME_MIN || name.length > NAME_MAX) return `A product name is ${NAME_MIN}–${NAME_MAX} characters.`;
  if (!PRODUCT.test(name)) {
    return "A product name is lowercase letters and digits, starting with a letter, with single hyphens between them (no trailing hyphen). It's the repo name, the factory.yaml product and the start of every preview host.";
  }
  if (name.startsWith(RESERVED_PREFIX)) return `Names starting with "${RESERVED_PREFIX}" are kept for the factory's own repos.`;
  return null;
}

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const ONE_LINE = /^[^\u0000-\u001f\u007f-\u009f]*$/u;

export const NEW_PRODUCT_ARGS = z.strictObject({
  // Loosely typed here so a bad name or profile gets its own fixed explanation instead of "Invalid arguments".
  name: z.string().min(1).max(100),
  profile: z.string().min(1).max(40),
  private: z.boolean().optional(),
  // GitHub's limit for a repo description is 350 characters.
  description: text(0, 350)
    .refine((t) => ONE_LINE.test(t), "one line")
    .optional(),
});

export const START_PRODUCT_ARGS = z.strictObject({
  repo: repoArg,
  spec: text(1, 8000).refine((t) => t.trim().length > 0, "empty"),
});

const NAME_SCHEMA = { type: "string", minLength: NAME_MIN, maxLength: NAME_MAX, pattern: PRODUCT.source };

export const NEW_PRODUCT_TOOLS = [
  {
    name: "new_product",
    title: "Start a new product",
    description:
      "Links for starting a new product: GitHub's 'Use this template' page with the name, description and visibility filled in (private by default), then the steps to name it in factory.yaml and install the factory's Apps. Creates nothing: the owner taps Create on GitHub. When the repo is ready, call start_product with the first-build spec.",
    inputSchema: {
      type: "object",
      properties: {
        name: { ...NAME_SCHEMA, description: "the repo and product name: lowercase, digits, single hyphens" },
        profile: { type: "string", enum: [...NEW_PRODUCT_PROFILES] },
        private: { type: "boolean", description: "default true" },
        description: { type: "string", maxLength: 350, description: "one line, shown on GitHub" },
      },
      required: ["name", "profile"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "start_product",
    title: "Start a new product's first build",
    description:
      "For a repo the owner created with new_product's link, named in factory.yaml and installed: open its first issue with the spec from this conversation and add factory:plan, as the owner. Only for a new repo with no issues yet.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", pattern: "^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$", description: "owner/name of the new repo" },
        spec: { type: "string", minLength: 1, maxLength: 8000, description: "what the first build makes, from this conversation" },
      },
      required: ["repo", "spec"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
] as const;

export interface NewProductLinks {
  create: string;
  editFactoryYaml: string;
  installOwnerApp: string;
  installFactoryApp: string;
}

/** The links new_product returns. Every argument is URL-encoded by URL itself, so nothing can break out of a link. */
export function newProductLinks(
  cfg: { newProductOwner: string; ownerAppSlug: string; botLogin: string },
  a: { name: string; profile: string; private?: boolean; description?: string },
): NewProductLinks {
  const create = new URL("https://github.com/new");
  create.searchParams.set("template_owner", cfg.newProductOwner);
  create.searchParams.set("template_name", templateRepoName(a.profile));
  create.searchParams.set("owner", cfg.newProductOwner);
  create.searchParams.set("name", a.name);
  if (a.description?.trim()) create.searchParams.set("description", a.description.trim());
  create.searchParams.set("visibility", a.private === false ? "public" : "private");
  const factoryApp = cfg.botLogin.replace(/\[bot\]$/, "");
  return {
    create: create.toString(),
    editFactoryYaml: `https://github.com/${cfg.newProductOwner}/${a.name}/edit/main/factory.yaml`,
    installOwnerApp: `https://github.com/apps/${cfg.ownerAppSlug}/installations/new`,
    installFactoryApp: `https://github.com/apps/${factoryApp}/installations/new`,
  };
}

export function runNewProduct(ctx: Ctx, a: z.infer<typeof NEW_PRODUCT_ARGS>): string {
  const problem = nameProblem(a.name);
  if (problem) throw new WriteRefused("bad_name", `${problem} Nothing was created.`);
  if (!NEW_PRODUCT_PROFILES.includes(a.profile)) {
    const known = PROFILES_WITHOUT_TEMPLATE.has(a.profile);
    throw new WriteRefused(
      known ? "no_template" : "bad_profile",
      `${known ? "That profile has no template repo yet." : "That isn't a profile."} Templates exist for: ${NEW_PRODUCT_PROFILES.join(", ")}. Nothing was created.`,
    );
  }
  const links = newProductLinks(ctx.cfg, a);
  const owner = ctx.cfg.newProductOwner;
  const repo = `${owner}/${a.name}`;
  const visibility = a.private === false ? "public" : "private";
  return [
    `New ${a.profile} product ${repo} (${visibility}). The factory holds no administration credential (ADR-0023), so you create the repo; nothing has been created yet.`,
    "",
    `1. Create it: ${links.create}`,
    `   Check the owner (${owner}), the name and "${visibility}", then tap "Create repository".`,
    `2. Name the product: ${links.editFactoryYaml}`,
    `   Change \`product: ${TEMPLATE_PLACEHOLDER}\` to \`product: ${a.name}\` and commit to main. Until then the factory ignores the repo.`,
    `3. Add ${repo} to both factory Apps ("Only select repositories"; keep the repos already there):`,
    `   - ${ctx.cfg.ownerAppSlug}, so this server can open its first issue: ${links.installOwnerApp}`,
    `   - the factory's builder App: ${links.installFactoryApp}`,
    a.private === false
      ? `4. Protect it (rulesets aren't copied from a template): https://github.com/${repo}/settings/rules — add the factory ruleset on the default branch (ADR-0006: require a PR, require the \`verify\` check, block force-push and deletion, restrict pushes, the owner as the only bypass), then turn on secret scanning and push protection at https://github.com/${repo}/settings/security_analysis. Until then main is unprotected and CODEOWNERS has no effect.`
      : "4. Protection: a free private repo doesn't enforce rulesets (ADR-0006), so main relies on the App's limits and owner-only merges. If it becomes public, add the factory ruleset and turn on secret scanning and push protection first.",
    "5. Factory setup, not from the phone yet: the repo in infra/factory dispatchRepos (a Pulumi PR), then its globalhost environment and repo variables (packages/dispatch README, \"Product-repo setup\"). A dev project, previews and DNS are a separate Pulumi PR (ADR-0023 §4).",
    `6. Then call start_product with repo ${repo} and the first-build spec from this conversation. It checks the repo came from the template, is installed and named, opens the first issue and adds factory:plan.`,
  ].join("\n");
}

const LOCK_S = 3600;

/** Gives back the per-repo lock. Best effort: if the Durable Object fails, the lock just lasts its hour. */
async function releaseLock(ctx: Ctx, lock: string): Promise<void> {
  try {
    await ctx.state.releaseLock(lock, LOCK_S);
  } catch {
    ctx.deps.log({ event: "tool", tool: "start_product", outcome: "error", reason: "lock_release_failed" });
  }
}

const RepoInfo = z.object({
  full_name: z.string(),
  private: z.boolean(),
  archived: z.boolean().optional(),
  template_repository: z.object({ full_name: z.string() }).nullable().optional(),
});

export async function runStartProduct(ctx: Ctx, gh: GitHubReader, a: z.infer<typeof START_PRODUCT_ARGS>): Promise<string> {
  const owner = ctx.cfg.newProductOwner;
  const [repoOwner, name] = a.repo.split("/") as [string, string];
  if (repoOwner.toLowerCase() !== owner.toLowerCase()) {
    throw new WriteRefused("not_new_product_owner", `New products are made under ${owner}, and that repo isn't. Nothing was changed.`);
  }
  if (nameProblem(name)) throw new WriteRefused("bad_name", "That repo's name isn't a product name (new_product's rules). Nothing was changed.");
  const repo = `${owner}/${name}`;
  const links = newProductLinks(ctx.cfg, { name, profile: NEW_PRODUCT_PROFILES[0]! });

  const info = await gh.getOptional(`/repos/${repo}`, RepoInfo);
  if (!info) {
    throw new WriteRefused(
      "not_found",
      `${repo} wasn't found: it doesn't exist yet, or ${ctx.cfg.ownerAppSlug} isn't installed on it (new_product steps 1 and 3: ${links.installOwnerApp}). Nothing was changed.`,
    );
  }
  // A renamed or transferred repo answers under its new name; act only on the one asked for.
  if (info.full_name.toLowerCase() !== repo.toLowerCase()) throw new WriteRefused("renamed", `${repo} now redirects to another repo. Nothing was changed.`);
  if (info.archived) throw new WriteRefused("archived", `${repo} is archived. Nothing was changed.`);
  const template = info.template_repository?.full_name.toLowerCase();
  const profile = NEW_PRODUCT_PROFILES.find((p) => template === `${owner}/${templateRepoName(p)}`.toLowerCase());
  if (!profile) {
    throw new WriteRefused("not_from_template", `${repo} wasn't created from a globalhost template, so start_product won't act on it. Use file_idea and plan for an existing product. Nothing was changed.`);
  }
  // A public repo is readable without the installation; issues must only be opened where the owner installed the App.
  if (!(await isInstalled(gh, repo))) {
    throw new WriteRefused("not_installed", `${ctx.cfg.ownerAppSlug} isn't installed on ${repo} yet: add it at ${links.installOwnerApp} (new_product step 3). Nothing was changed.`);
  }
  const yaml = await gh.getText(`/repos/${repo}/contents/factory.yaml`, 64 * 1024);
  if (yaml === undefined) throw new WriteRefused("no_factory_yaml", `${repo} has no factory.yaml on its default branch. Nothing was changed.`);
  if (yaml.includes(TEMPLATE_PLACEHOLDER)) {
    throw new WriteRefused(
      "unnamed",
      `${repo}'s factory.yaml still has the template's placeholder. Set \`product: ${name}\` at ${links.editFactoryYaml} (new_product step 2), then call start_product again. Nothing was changed.`,
    );
  }
  const product = readFactoryYaml(yaml);
  if (!product) throw new WriteRefused("not_a_product", `${repo}'s factory.yaml isn't valid. Fix it on GitHub, then try again. Nothing was changed.`);
  if (product.product !== name) {
    throw new WriteRefused("product_mismatch", `${repo}'s factory.yaml names a different product. It must be \`product: ${name}\`, the repo's name. Nothing was changed.`);
  }
  // Only a brand-new repo: one issue or PR already there means it has started (or isn't new).
  const existing = await gh.get(`/repos/${repo}/issues?state=all&per_page=1`, z.array(z.object({ number: z.number().int() })));
  if (existing.length > 0) {
    throw new WriteRefused("not_new", `${repo} already has issues or PRs, so it has started. Use file_idea and plan there. Nothing was changed.`);
  }

  // Once an hour per repo, so two calls racing past the checks above can't open two first issues. Taken before
  // the write budget, so a call that loses the race spends nothing. Released below if the issue isn't opened.
  const lock = `start_product:${repo.toLowerCase()}`;
  if (!(await ctx.state.rateLimit(lock, 1, LOCK_S))) {
    throw new WriteRefused(
      "already_started",
      `start_product is already running or ran for ${repo} in the last hour. Check its issues on GitHub; if no issue was opened, try again after an hour. Nothing was changed.`,
    );
  }
  try {
    // Two writes: the issue, then its label. Both must fit, so one left over isn't spent on a call that can't finish.
    if (!(await ctx.state.underLimit("writes:all", WRITES_PER_HOUR - 1, 3600))) {
      throw new WriteRefused("rate_limited", `start_product needs two writes and the write limit (${WRITES_PER_HOUR} an hour) doesn't have them. Nothing was changed; try again later.`);
    }
    await spendWrite(ctx);
    await spendWrite(ctx);
  } catch (err) {
    await releaseLock(ctx, lock);
    throw err;
  }

  const body = [
    defang(a.spec),
    "",
    "---",
    "",
    `<sub>The first issue of a new ${profile} product, made from the template \`${owner}/${templateRepoName(profile)}\` and opened with start_product from the owner's chat (ADR-0023). The spec above is the owner's. \`factory.yaml\`, \`.github/**\` and \`CODEOWNERS\` came from the template and are owner-only.</sub>`,
  ].join("\n");
  let created: z.infer<typeof Created>;
  try {
    created = await gh.send("POST", `/repos/${repo}/issues`, { title: `First build: ${name}`, body }, Created);
  } catch (err) {
    // No issue was opened (an expired sign-in, a GitHub error): let the owner retry now rather than in an hour.
    // A response that was lost after GitHub created the issue is caught on retry by the "no issues yet" check.
    await releaseLock(ctx, lock);
    throw err;
  }
  const url = `https://github.com/${repo}/issues/${created.number}`;
  try {
    await gh.send("POST", `/repos/${repo}/issues/${created.number}/labels`, { labels: ["factory:plan"] }, z.array(Ok));
  } catch (err) {
    if (err instanceof GitHubError || err instanceof z.ZodError) {
      ctx.deps.log({ event: "tool", tool: "start_product", repo, number: created.number, outcome: "error", reason: "label_failed", status: err instanceof GitHubError ? err.status : undefined });
      return `Opened ${repo}#${created.number} (${url}), but factory:plan couldn't be added. Call plan on ${repo}#${created.number} to start planning. ${TAINT_NOTE}`;
    }
    throw err;
  }
  return `Opened ${repo}#${created.number} (${url}) with the first-build spec and added factory:plan. The planner starts if the factory accepts it, which needs the repo's factory setup (new_product step 5). ${TAINT_NOTE}`;
}
