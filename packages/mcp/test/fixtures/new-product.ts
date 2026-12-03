// Recorded-shape GitHub fixtures for a product repo the owner just created from the web-app template (ADR-0023):
// GET /repos/{repo} with `template_repository`, the globalhost-owner installation's repository list, factory.yaml
// (the template's own file, read from templates/new-product/), and the repo's issue list. Each test can change one
// fact to see start_product refuse.
import { readFileSync } from "node:fs";
import { jsonResp, type Route } from "../helpers.js";

export const NEW_REPO = "anlinguist/tide-log";
export const TEMPLATE_FACTORY_YAML = readFileSync(new URL("../../../../templates/new-product/web-app/factory.yaml", import.meta.url), "utf8");
export const NAMED_FACTORY_YAML = TEMPLATE_FACTORY_YAML.replace("product: SET-ME-TO-THE-REPO-NAME", "product: tide-log");

export interface NewRepoWorld {
  /** GET /repos/{NEW_REPO}; undefined answers 404 (not created, or private and not installed). */
  repo: Record<string, unknown> | undefined;
  /** Whether the globalhost-owner installation lists the repo. */
  installed: boolean;
  /** factory.yaml on the default branch; undefined answers 404. */
  factoryYaml: string | undefined;
  /** GET /repos/{NEW_REPO}/issues?state=all. */
  issues: Array<Record<string, unknown>>;
}

/** GitHub's GET /repos/{owner}/{repo} for a repo made from a template, trimmed to what matters plus a few extras. */
export function createdFromTemplate(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1111,
    name: "tide-log",
    full_name: NEW_REPO,
    private: true,
    html_url: `https://github.com/${NEW_REPO}`,
    archived: false,
    is_template: false,
    default_branch: "main",
    template_repository: {
      id: 2222,
      name: "globalhost-template-web-app",
      full_name: "anlinguist/globalhost-template-web-app",
      private: false,
      is_template: true,
      html_url: "https://github.com/anlinguist/globalhost-template-web-app",
    },
    ...over,
  };
}

export function newRepoWorld(): NewRepoWorld {
  return { repo: createdFromTemplate(), installed: true, factoryYaml: NAMED_FACTORY_YAML, issues: [] };
}

/** Answers the owner's GETs about NEW_REPO (and the installation list, which then includes it); other paths fall through. */
export function newRepoRoutes(w: NewRepoWorld): Route {
  return (url, init) => {
    if (url.origin !== "https://api.github.com" || (init.method ?? "GET") !== "GET") return undefined;
    const p = url.pathname;
    if (p === "/user/installations/555/repositories") {
      return jsonResp({
        total_count: w.installed ? 2 : 1,
        repositories: [
          { full_name: "anlinguist/numu-know", private: false, html_url: "https://github.com/anlinguist/numu-know" },
          ...(w.installed ? [{ full_name: NEW_REPO, private: true, html_url: `https://github.com/${NEW_REPO}` }] : []),
        ],
      });
    }
    if (p === `/repos/${NEW_REPO}`) return w.repo ? jsonResp(w.repo) : jsonResp({ message: "Not Found" }, 404);
    if (p === `/repos/${NEW_REPO}/contents/factory.yaml`) return w.factoryYaml === undefined ? jsonResp({ message: "Not Found" }, 404) : new Response(w.factoryYaml);
    if (p === `/repos/${NEW_REPO}/issues` && url.searchParams.get("state") === "all") return jsonResp(w.issues.slice(0, Number(url.searchParams.get("per_page") ?? 30)));
    return undefined;
  };
}
