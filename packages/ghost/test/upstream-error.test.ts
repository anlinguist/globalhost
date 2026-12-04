import { describe, expect, it } from "vitest";
import { upstreamErrorFields } from "../src/harness.js";

describe("upstreamErrorFields", () => {
  it("keeps class, status, type, request id and a bounded message", () => {
    const e = Object.assign(new Error("permission_error: rule did not match\n" + "x".repeat(500)), {
      name: "PermissionDeniedError",
      status: 403,
      request_id: "req_123",
      error: { error: { type: "permission_error" } },
    });
    const f = upstreamErrorFields(e);
    expect(f).toMatchObject({ error: "PermissionDeniedError", status: 403, type: "permission_error", requestId: "req_123" });
    expect(String(f.detail).length).toBeLessThanOrEqual(300);
    expect(String(f.detail)).not.toContain("\n");
  });
  it("redacts JWTs and long base64 strings before slicing", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVlLWhlcmU";
    const f = upstreamErrorFields(new Error(`invalid assertion ${jwt} key ${"A".repeat(64)}`));
    expect(String(f.detail)).not.toContain("eyJ");
    expect(String(f.detail)).not.toContain("A".repeat(40));
    expect(String(f.detail)).toContain("[REDACTED:jwt]");
  });
  it("handles non-errors", () => {
    expect(upstreamErrorFields("boom")).toEqual({ error: "string" });
  });
});
