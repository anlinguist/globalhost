// The builder's `targetRoutes` (agent-written, so untrusted): plain paths only, at most six, all or nothing. The
// publisher writes them into the PR body and the preview workflow checks them again (packages/dispatch tests).
import { describe, expect, it } from "vitest";
import { AgentReportSchema, isTargetRoute, TargetRoutesSchema } from "../src/records.js";

const report = (targetRoutes: unknown) => AgentReportSchema.parse({ outcome: "done", summary: "s", targetRoutes });

/** Routes no reader may ever get: traversal, other hosts, encodings, markup and shell metacharacters, overlong. */
const HOSTILE_ROUTES = [
  "",
  "dictionary",
  "//evil.com",
  "/a//b",
  "/../etc/passwd",
  "/a/../b",
  "/..",
  "/%2e%2e/x",
  "/a%2Fb",
  "/a?b=1",
  "/a#frag",
  "/a b",
  "/a\nb",
  "/a\tb",
  "/$(id)",
  "/`id`",
  "/a;rm -rf /",
  "/a|b",
  "/a&b",
  "/a>b",
  "/a<b",
  "/a'b",
  '/a"b',
  "/a\\b",
  "/a,b",
  "/ä",
  "/--> <!-- x",
  "https://evil.com/",
  `/${"a".repeat(101)}`,
];

describe("target routes", () => {
  it.each(HOSTILE_ROUTES)("refuses %j", (r) => {
    expect(isTargetRoute(r)).toBe(false);
  });

  it.each(["/", "/dictionary", "/learn/lesson-1", "/a_b.c~d", `/${"a".repeat(100)}`])("accepts %j", (r) => {
    expect(isTargetRoute(r)).toBe(true);
  });

  it("keeps a good list, without duplicates, in order", () => {
    expect(report(["/learn", "/", "/learn"]).targetRoutes).toEqual(["/learn", "/"]);
  });

  it("drops the whole list (not the report) for one bad entry, a non-string, or more than six", () => {
    expect(report(["/learn", "//evil.com"]).targetRoutes).toBeUndefined();
    expect(report(["/learn", 7]).targetRoutes).toBeUndefined();
    expect(report("/learn").targetRoutes).toBeUndefined();
    expect(report(["/1", "/2", "/3", "/4", "/5", "/6", "/7"]).targetRoutes).toBeUndefined();
    expect(report(["/1", "/2", "/3", "/4", "/5", "/6"]).targetRoutes).toHaveLength(6);
    expect(report(undefined).targetRoutes).toBeUndefined();
  });

  it("is the same rule standalone", () => {
    expect(TargetRoutesSchema.safeParse(["/a/../b"]).success).toBe(false);
  });
});
