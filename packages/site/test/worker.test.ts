// The site Worker's routing and headers: one canonical origin, the strict headers on everything, the Markdown copy for
// clients that ask for it, and nothing that would keep the page out of an index.
import { describe, expect, it } from "vitest";
import { CSP, SECURITY_HEADERS } from "../src/headers.js";
import { handle, wantsMarkdown } from "../src/index.js";
import { world } from "./helpers.js";

const get = (url: string, headers: Record<string, string> = {}) => {
  const w = world();
  return handle(new Request(url, { headers }), w.env, w.deps);
};
const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

describe("canonical origin", () => {
  it("redirects www to the apex, keeping path and query", async () => {
    const r = await get("https://www.globalhost.ai/index.md?x=1");
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe("https://globalhost.ai/index.md?x=1");
  });

  it("redirects http to https", async () => {
    const r = await get("http://globalhost.ai/");
    expect(r.status).toBe(301);
    expect(r.headers.get("location")).toBe("https://globalhost.ai/");
  });

  it("never redirects to another origin, whatever the path says", async () => {
    for (const path of ["//evil.example/", "/\\evil.example", "/%2F%2Fevil.example", "/@evil.example"]) {
      const r = await get(`https://www.globalhost.ai${path}`);
      expect(new URL(r.headers.get("location") as string).origin).toBe("https://globalhost.ai");
    }
  });

  it("doesn't take a contact POST on www", async () => {
    const w = world();
    const r = await handle(new Request("https://www.globalhost.ai/api/contact", { method: "POST", body: "{}" }), w.env, w.deps);
    expect(r.status).toBe(301);
    expect(w.sent).toHaveLength(0);
  });
});

describe("the page", () => {
  it("serves index.html at / with the security headers and no noindex", async () => {
    const r = await get("https://globalhost.ai/", { accept: BROWSER });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/html");
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(r.headers.get(k)).toBe(v);
    expect(r.headers.get("x-robots-tag")).toBeNull();
    expect(r.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(r.headers.get("vary")).toBe("Accept");
    expect(r.headers.get("link")).toBe('</index.md>; rel="alternate"; type="text/markdown"');
    expect(await r.text()).toContain("<h1>");
  });

  it("the CSP allows no inline script or style and only Turnstile from elsewhere", () => {
    expect(CSP).not.toContain("unsafe-inline");
    expect(CSP).not.toContain("unsafe-eval");
    expect(CSP).toContain("default-src 'none'");
    expect(CSP.match(/https:\/\/[^\s;]+/g)?.every((o) => o === "https://challenges.cloudflare.com")).toBe(true);
  });

  it("serves the Markdown copy at / to a client that asks for Markdown, naming the page as canonical", async () => {
    const r = await get("https://globalhost.ai/", { accept: "text/markdown, text/plain;q=0.5" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/markdown");
    expect(r.headers.get("vary")).toBe("Accept");
    expect(r.headers.get("link")).toBe('<https://globalhost.ai/>; rel="canonical"');
    expect(await r.text()).toMatch(/^# globalhost/);
  });

  it("a browser's Accept header gets HTML even if it lists Markdown too", () => {
    expect(wantsMarkdown(BROWSER)).toBe(false);
    expect(wantsMarkdown("text/markdown, text/html")).toBe(false);
    expect(wantsMarkdown("text/markdown")).toBe(true);
    expect(wantsMarkdown("TEXT/Markdown;q=0.9")).toBe(true);
    expect(wantsMarkdown(null)).toBe(false);
    expect(wantsMarkdown("*/*")).toBe(false);
    expect(wantsMarkdown("text/markdown;q=0, */*")).toBe(false);
    expect(wantsMarkdown("text/markdown;q=0.0, text/plain")).toBe(false);
    expect(wantsMarkdown("text/markdown, text/html;q=0")).toBe(true);
  });

  it("the text copies name the page as their canonical URL", async () => {
    for (const path of ["/index.md", "/llms.txt"]) {
      const r = await get(`https://globalhost.ai${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("link")).toBe('<https://globalhost.ai/>; rel="canonical"');
    }
  });

  it("a 304 for the page still says revalidate, though it carries no content type", async () => {
    const w = world();
    const env = { ...w.env, ASSETS: { fetch: () => Promise.resolve(new Response(null, { status: 304, headers: { etag: '"x"' } })) } };
    for (const path of ["/", "/404.html", "/some-page"]) {
      const r = await handle(new Request(`https://globalhost.ai${path}`, { headers: { "if-none-match": '"x"' } }), env, w.deps);
      expect(r.status).toBe(304);
      expect(r.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    }
    const css = await handle(new Request("https://globalhost.ai/styles.css"), env, w.deps);
    expect(css.headers.get("cache-control")).toBe("public, max-age=3600");
  });

  it("HSTS covers this host only: the apex makes no promise for the rest of the zone", async () => {
    const r = await get("https://globalhost.ai/");
    expect(r.headers.get("strict-transport-security")).toBe("max-age=31536000");
    expect((await get("https://www.globalhost.ai/")).headers.get("strict-transport-security")).not.toContain("includeSubDomains");
  });

  it("answers HEAD like GET, without sending a message or a body of its own", async () => {
    const w = world();
    const r = await handle(new Request("https://globalhost.ai/", { method: "HEAD" }), w.env, w.deps);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(CSP);
    const api = await handle(new Request("https://globalhost.ai/api/contact", { method: "HEAD" }), w.env, w.deps);
    expect(api.status).toBe(200);
    expect(w.sent).toHaveLength(0);
  });

  it("other files are cached for an hour", async () => {
    const r = await get("https://globalhost.ai/styles.css");
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(r.headers.get("content-security-policy")).toBe(CSP);
  });

  it("a missing path is a real 404 with the headers", async () => {
    const r = await get("https://globalhost.ai/nope");
    expect(r.status).toBe(404);
    expect(r.headers.get("content-security-policy")).toBe(CSP);
    expect(await r.text()).toContain('name="robots" content="noindex"');
  });

  it("refuses writes to pages and unknown API paths", async () => {
    const w = world();
    const post = await handle(new Request("https://globalhost.ai/", { method: "POST", body: "x" }), w.env, w.deps);
    expect(post.status).toBe(405);
    const api = await handle(new Request("https://globalhost.ai/api/other"), w.env, w.deps);
    expect(api.status).toBe(404);
    expect(api.headers.get("x-robots-tag")).toBe("noindex");
  });
});

describe("health", () => {
  const SHA = "a".repeat(40);
  const get = (env: Record<string, unknown>, method = "GET") => {
    const w = world({ env });
    return handle(new Request("https://globalhost.ai/api/health", { method }), w.env, w.deps);
  };

  it("reports the commit the release job deployed, and nothing else", async () => {
    const res = await get({ GLOBALHOST_RELEASE_COMMIT: SHA });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(await res.text()).toBe(JSON.stringify({ commit: SHA }));
  });

  it.each([
    ["no commit (a hand deploy)", {}],
    ["a branch name", { GLOBALHOST_RELEASE_COMMIT: "main" }],
    ["a short sha", { GLOBALHOST_RELEASE_COMMIT: SHA.slice(0, 7) }],
    ["markup", { GLOBALHOST_RELEASE_COMMIT: `${SHA}<script>` }],
  ])("answers 503 with %s, never a commit", async (_name, env) => {
    const res = await get(env);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(JSON.stringify({ error: "unknown" }));
  });

  it("answers HEAD with the same status and no cached copy", async () => {
    const res = await get({ GLOBALHOST_RELEASE_COMMIT: SHA }, "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("isn't served to other methods", async () => {
    expect((await get({ GLOBALHOST_RELEASE_COMMIT: SHA }, "POST")).status).toBe(404);
  });
});
