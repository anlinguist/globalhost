// The header's connection state (client status.ts): a lapsed grant is a Reconnect button, never dead text, and a screen
// loaded before it lapsed is marked as possibly out of date.
import { describe, expect, it } from "vitest";
import { headerStatus, needsStaleNote } from "../src/client/status.js";

describe("headerStatus", () => {
  it("asks to reconnect when the app holds no live grant", () => {
    expect(headerStatus({ connected: false })).toEqual({ kind: "reconnect" });
  });

  it("is quiet while connected, on a failed read, and when Access ended (a reload, not a reconnect)", () => {
    expect(headerStatus({ connected: true, connectedAt: 1, endsAt: 2 })).toEqual({ kind: "ok" });
    expect(headerStatus("error")).toEqual({ kind: "ok" });
    expect(headerStatus("access_expired")).toEqual({ kind: "ok" });
  });

  it("says offline when offline", () => {
    expect(headerStatus("offline")).toEqual({ kind: "offline" });
  });
});

describe("needsStaleNote", () => {
  it("marks a screen of factory data once the grant has lapsed under it, and only then", () => {
    expect(needsStaleNote(true, { kind: "reconnect" })).toBe(true);
    expect(needsStaleNote(true, { kind: "ok" })).toBe(false);
    expect(needsStaleNote(true, { kind: "offline" })).toBe(false);
    expect(needsStaleNote(false, { kind: "reconnect" })).toBe(false);
  });
});
