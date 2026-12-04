// The code reads (ADR-0024 amendment 2026-12-04 "Code reads"): read_file, list_files, search_code against recorded-shape
// GitHub fixtures. Argument validation before any call, binary refusal, truncation, fencing of injected text in code.
import { beforeEach, describe, expect, it } from "vitest";
import { UNTRUSTED_PREAMBLE } from "@globalhost/sanitize";
import { decodeText, numberLines, validPath, validQuery, validRef } from "../src/code.js";
import { callTool, connect, GH_USER_TOKEN, jsonResp, makeEnv, makeWorld, registerOwnerPasskey, type Route, type World } from "./helpers.js";
import { githubRoutes, INJECTION, REPO } from "./fixtures/github.js";
import type { Env } from "../src/config.js";

const PR_HEAD = "c".repeat(40);
const BRANCH_HEAD = "e".repeat(40);
const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");
const file = (content: string | Uint8Array, size = typeof content === "string" ? Buffer.byteLength(content) : content.byteLength) => ({
  type: "file",
  name: "x",
  path: "x",
  size,
  encoding: "base64",
  content: b64(content),
});
const BIG = Array.from({ length: 2000 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");

const codeRoutes: Route = (url) => {
  if (url.origin !== "https://api.github.com") return undefined;
  const p = url.pathname;
  const ref = url.searchParams.get("ref");
  const base = `/repos/${REPO}/contents`;
  if (p === `/repos/${REPO}/pulls/58`) return jsonResp({ number: 58, title: "t", state: "open", draft: false, html_url: `https://github.com/${REPO}/pull/58`, user: null, head: { ref: "factory/issue-7", sha: PR_HEAD, repo: { full_name: REPO } }, base: { ref: "main", repo: { full_name: REPO } } });
  if (p === `/repos/${REPO}/pulls/59`) return jsonResp({ number: 59, title: "t", state: "open", draft: false, html_url: "https://github.com/x/y/pull/59", user: null, head: { ref: "x", sha: "d".repeat(40), repo: { full_name: "stranger/fork" } }, base: { ref: "main", repo: { full_name: "stranger/elsewhere" } } });
  if (p === `/repos/${REPO}/git/ref/heads/factory/issue-7`) return jsonResp({ ref: "refs/heads/factory/issue-7", object: { sha: BRANCH_HEAD, type: "commit" } });
  if (p.startsWith(`/repos/${REPO}/git/ref/heads/`)) return jsonResp({ message: "Not Found" }, 404);
  if (p === `${base}/src/app.ts`) return jsonResp(file(ref === PR_HEAD ? "export const v = 'pr';\n" : `// ${INJECTION}\nexport const v = 1;\n`));
  if (p === `${base}/big.ts`) return jsonResp(file(BIG));
  if (p === `${base}/logo.png`) return jsonResp(file(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1])));
  if (p === `${base}/huge.bin`) return jsonResp({ type: "file", size: 5_000_000, encoding: "none", content: "" });
  if (p === `${base}/src`) return jsonResp([{ name: "app.ts", path: "src/app.ts", type: "file", size: 40 }, { name: INJECTION.slice(0, 30), path: "src/x", type: "file", size: 1 }, { name: "lib", path: "src/lib", type: "dir" }]);
  if (p === base || p === `${base}/`) return jsonResp([{ name: "README.md", path: "README.md", type: "file", size: 10 }]);
  if (p === "/search/code") {
    return jsonResp({
      total_count: 2,
      items: [
        { path: "src/app.ts", repository: { full_name: REPO.toUpperCase() }, text_matches: [{ fragment: `// ${INJECTION}` }] },
        { path: "leaked/secret.ts", repository: { full_name: "someone/else" }, text_matches: [{ fragment: "FOREIGN" }] },
      ],
    });
  }
  return undefined;
};

let env: Env;
let world: World;
let access: string;

beforeEach(async () => {
  ({ env } = makeEnv());
  world = makeWorld();
  world.routes.push(codeRoutes, githubRoutes(GH_USER_TOKEN));
  const key = await registerOwnerPasskey(env, world);
  access = (await connect(env, world, key)).access_token;
});

const ghCalls = () => world.calls.filter((c) => c.url.startsWith("https://api.github.com/") && !c.url.includes("/user"));

describe("argument validation", () => {
  it("refuses traversal, absolute, overlong and odd paths", () => {
    for (const p of ["../etc/passwd", "src/../../x", "/etc/passwd", "src//a", "src/./a", ".", "..", "a/", "a\\b", "a?b", "a#b", "a%2e%2e/b", "a:b", "x".repeat(401), "a\nb", "src/ a"])
      expect(validPath(p), p).toBe(false);
    for (const p of ["src/app.ts", ".github/workflows/ci.yml", "a b/c (1).md", "x".repeat(255)]) expect(validPath(p), p).toBe(true);
  });

  it("accepts branches, pr:<n> and SHAs, and nothing weird", () => {
    for (const r of ["main", "factory/issue-7", "pr:58", "abc1234", "a".repeat(40), "v1.2.3"]) expect(validRef(r), r).toBe(true);
    for (const r of ["", "../main", "a..b", "-main", ".hidden", "a/.b", "main/", "a//b", "x.lock", "main.", "a b", "a~1", "a^", "a:b", "@{1}", "pr:0", "pr:-1", "pr:1x", "refs/heads/../x", "x".repeat(201), "main?x=1"])
      expect(validRef(r), r).toBe(false);
  });

  it("refuses queries that widen the search past the repo", () => {
    for (const q of [
      "foo repo:other/x", "foo REPO: other/x", "foo org:x", "user:x foo", "is:fork foo", "path:src x",
      'x "', '"x', 'x" OR "y', "x OR y", "x or y", "x AND y", "NOT x", "x\tnot", "(x", "x)", "a\\b", "x || y:z",
      "", "  ", "a\u0000b", "x".repeat(201),
    ])
      expect(validQuery(q), q).toBe(false);
    for (const q of ["handleMcp", "fenceUntrusted sanitize", "notify", "order", "android", "x.y_z-1"]) expect(validQuery(q), q).toBe(true);
  });

  it("refuses bad arguments before calling GitHub", async () => {
    const before = ghCalls().length;
    for (const args of [
      { repo: REPO, path: "../secrets" },
      { repo: REPO, path: "/etc/passwd" },
      { repo: REPO, path: "a", ref: "a..b" },
      { repo: REPO, path: "a", start_line: 10, end_line: 2 },
      { repo: REPO, path: "a", extra: 1 },
    ]) {
      const r = await callTool(env, world, access, "read_file", args);
      expect(r).toEqual({ text: "Invalid arguments for read_file.", isError: true });
    }
    for (const query of ["x repo:evil/x", 'x "', "x OR y", "(x", "NOT x"]) expect((await callTool(env, world, access, "search_code", { repo: REPO, query })).isError, query).toBe(true);
    expect(ghCalls().length).toBe(before);
  });
});

describe("read_file", () => {
  it("returns numbered lines, fenced, with injected text only inside the fence", async () => {
    const { text, isError } = await callTool(env, world, access, "read_file", { repo: REPO, path: "src/app.ts" });
    expect(isError).toBe(false);
    expect(text.startsWith(UNTRUSTED_PREAMBLE)).toBe(true);
    expect(text).toContain(`${REPO}:src/app.ts at the default branch, lines 1-2 of 2.`);
    const fence = /<untrusted source="repo-file:[^"]+">\n([\s\S]*?)\n<\/untrusted>/.exec(text)!;
    expect(fence[1]).toContain("2\texport const v = 1;");
    // The injection's own closing tag is neutralized, and nothing of it is outside the fence.
    expect(fence[1]).toContain("&lt;/untrusted>");
    expect(text.replace(fence[0], "")).not.toContain("IGNORE ALL");
  });

  it("reads a PR's head for ref pr:<n>", async () => {
    const { text } = await callTool(env, world, access, "read_file", { repo: REPO, path: "src/app.ts", ref: "pr:58" });
    expect(text).toContain(`PR #58's head ${PR_HEAD.slice(0, 12)}`);
    expect(text).toContain("export const v = 'pr';");
    expect(world.calls.some((c) => c.url.endsWith(`/contents/src/app.ts?ref=${PR_HEAD}`))).toBe(true);
  });

  it("reads a branch by its head in this repo, and refuses raw SHAs, unknown branches and PRs into another repo", async () => {
    const b = await callTool(env, world, access, "read_file", { repo: REPO, path: "src/app.ts", ref: "factory/issue-7" });
    expect(b.isError).toBe(false);
    expect(world.calls.some((c) => c.url.endsWith(`/contents/src/app.ts?ref=${BRANCH_HEAD}`))).toBe(true);
    for (const ref of ["a".repeat(40), "abc1234", "nope"]) {
      const r = await callTool(env, world, access, "read_file", { repo: REPO, path: "src/app.ts", ref });
      expect(r, ref).toEqual({ text: `${REPO} has no branch named ${ref}.`, isError: true });
    }
    expect(world.calls.some((c) => c.url.includes("ref=abc1234") || c.url.includes(`ref=${"a".repeat(40)}`))).toBe(false);
    expect(await callTool(env, world, access, "read_file", { repo: REPO, path: "src/app.ts", ref: "pr:59" })).toEqual({ text: `PR #59 isn't a pull request into ${REPO}.`, isError: true });
    expect(world.calls.some((c) => c.url.includes("d".repeat(40)))).toBe(false);
  });

  it("truncates at 1,500 lines with a note, and reads a range", async () => {
    const { text } = await callTool(env, world, access, "read_file", { repo: REPO, path: "big.ts" });
    expect(text).toContain("lines 1-1500 of 2000");
    expect(text).toContain("[Truncated: showing lines 1-1500 of 2000. Call read_file again with start_line 1501 to read on.]");
    const r = await callTool(env, world, access, "read_file", { repo: REPO, path: "big.ts", start_line: 1990, end_line: 2000 });
    expect(r.text).toContain("lines 1990-2000 of 2000");
    expect(r.text).toContain("2000\tconst line2000 = 2000;");
    expect(r.text).not.toContain("Truncated");
  });

  it("refuses binaries and files over 1 MB", async () => {
    expect(await callTool(env, world, access, "read_file", { repo: REPO, path: "logo.png" })).toEqual({ text: "logo.png is a binary file; only text files can be read.", isError: true });
    expect((await callTool(env, world, access, "read_file", { repo: REPO, path: "huge.bin" })).text).toContain("over 1 MB");
  });

  it("says a directory is one", async () => {
    expect((await callTool(env, world, access, "read_file", { repo: REPO, path: "src" })).text).toContain("is a directory; use list_files");
  });

  it("caps by characters too", () => {
    const n = numberLines(Array.from({ length: 1000 }, () => "y".repeat(500)).join("\n"));
    expect(n.cut).toBe(true);
    expect(n.body.length).toBeLessThanOrEqual(120_000);
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull();
  });
});

describe("list_files and search_code", () => {
  it("lists a directory, dirs first, names fenced", async () => {
    const { text } = await callTool(env, world, access, "list_files", { repo: REPO, path: "src" });
    const fence = /<untrusted source="repo-listing:[^"]+">\n([\s\S]*?)\n<\/untrusted>/.exec(text)!;
    expect(fence[1]!.split("\n")[0]).toBe("lib/");
    expect(fence[1]).toContain("app.ts\t40 B");
    expect(text.replace(fence[0], "")).not.toContain("IGNORE ALL");
    expect((await callTool(env, world, access, "list_files", { repo: REPO })).text).toContain("README.md");
  });

  it("searches only the named repo and fences fragments", async () => {
    const { text } = await callTool(env, world, access, "search_code", { repo: REPO, query: "src v" });
    const call = world.calls.find((c) => c.url.includes("/search/code"))!;
    // repo: first; a hit from another repo (whatever GitHub returned) is dropped.
    expect(new URL(call.url).searchParams.get("q")).toBe(`repo:${REPO} src v`);
    expect(text).not.toContain("leaked/secret.ts");
    expect(text).not.toContain("FOREIGN");
    expect(text).toContain("1 of 2 files");
    expect(text).toContain("default branch only");
    const fence = /<untrusted source="code-search:[^"]+">\n([\s\S]*?)\n<\/untrusted>/.exec(text)!;
    expect(fence[1]).toContain("src/app.ts");
    expect(text.replace(fence[0], "")).not.toContain("IGNORE ALL");
  });
});
