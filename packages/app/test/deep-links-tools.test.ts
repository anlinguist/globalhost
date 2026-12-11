// ADR-0030 amendment 2026-12-11 "Deep links, tool groups, parallel reads": a conversation's own route, the line a run
// of tool calls collapses to (failures counted), a refused call's reason, and the actions under a filed idea.
import { describe, expect, it } from "vitest";
import { toolResult } from "../src/client/chat-blocks.js";
import { filedIssueOf, parseChatEvent, toolGroupLine, toolLine } from "../src/client/chat-model.js";
import { chatLinkAction, chatRoute, followConversation, linkOutcomeHash, parseRoute, routeHash } from "../src/client/routes.js";
import { doc, type FakeElement } from "./fakedom.js";

const ID = "AbCdEfGhIjKlMnOpQrStUv-_"; // 24 base64url characters, as the backend makes them
const OTHER = "zzzzzzzzzzzzzzzzzzzzzzzz";

describe("a conversation's route", () => {
  it("parses #/chat/<id> only for the backend's exact id shape", () => {
    expect(parseRoute(`#/chat/${ID}`)).toEqual({ screen: "chat", conversation: ID });
    expect(routeHash({ screen: "chat", conversation: ID })).toBe(`#/chat/${ID}`);
    expect(parseRoute("#/chat")).toEqual({ screen: "chat" });
    // Anything else is the plain chat: nothing from it is looked up.
    for (const bad of [`#/chat/${ID}x`, `#/chat/${ID.slice(1)}`, "#/chat/../../api/ghost/session", `#/chat/${ID}/`, `#/chat/${ID}?x=1`, "#/chat/%2e%2e%2fsecret%2fxxxxxxxxxxxxxxx", `#/chat/${"a".repeat(23)}.`, "#/chat/<script>alert(1)</script>xx"]) {
      expect(parseRoute(bad), bad).toEqual({ screen: "chat" });
    }
    // A malformed id never makes a link either.
    expect(routeHash({ screen: "chat", conversation: "../x" })).toBe("#/chat");
    expect(routeHash(chatRoute(undefined))).toBe("#/chat");
  });

  it("follows the conversation on screen: a new chat's id replaces, another conversation or a new chat pushes", () => {
    expect(followConversation("#/chat", ID)).toEqual({ how: "replace", hash: `#/chat/${ID}` });
    expect(followConversation("", ID)).toEqual({ how: "replace", hash: `#/chat/${ID}` });
    expect(followConversation(`#/chat/${ID}`, OTHER)).toEqual({ how: "push", hash: `#/chat/${OTHER}` });
    expect(followConversation(`#/chat/${ID}`, undefined)).toEqual({ how: "push", hash: "#/chat" });
    expect(followConversation(`#/chat/${ID}`, ID)).toBeNull();
    expect(followConversation("#/chat", undefined)).toBeNull();
    // A sheet's route (or an item's briefing) is left alone; dismissing the sheet goes to the chat's route.
    for (const sheet of ["#/chats", "#/inbox", "#/notifications", "#/item/owner/app/7", "#/details/owner/app/7"]) expect(followConversation(sheet, ID)).toBeNull();
  });

  it("a link, back or forward opens the conversation named, or a new chat for #/chat", () => {
    expect(chatLinkAction(`#/chat/${ID}`, undefined)).toEqual({ open: ID });
    expect(chatLinkAction(`#/chat/${ID}`, OTHER)).toEqual({ open: ID });
    expect(chatLinkAction(`#/chat/${ID}`, ID)).toBeNull();
    expect(chatLinkAction("#/chat", ID)).toBe("new");
    expect(chatLinkAction("#/chat", undefined)).toBeNull();
    // A fragment that only falls back to the chat (empty, unknown, a bad id) never clears what's showing.
    for (const h of ["", "#/whatever", "#/chat/bad"]) expect(chatLinkAction(h, ID), h).toBeNull();
    expect(chatLinkAction("#/inbox", ID)).toBeNull();
  });
});

describe("after a link's conversation didn't open", () => {
  it("sets the chat's URL, but never under a sheet opened meanwhile", () => {
    expect(linkOutcomeHash(`#/chat/${ID}`, "failed", OTHER)).toBe(`#/chat/${OTHER}`);
    expect(linkOutcomeHash(`#/chat/${ID}`, "busy", undefined)).toBe("#/chat");
    expect(linkOutcomeHash(`#/chat/${ID}`, "gone", OTHER)).toBe("#/chat");
    expect(linkOutcomeHash(`#/chat/${ID}`, "ok", ID)).toBeNull();
    expect(linkOutcomeHash(`#/chat/${ID}`, "stale", OTHER)).toBeNull();
    for (const sheet of ["#/chats", "#/inbox", "#/notifications", "#/details/owner/app/7", "#/item/owner/app/7"]) {
      for (const r of ["failed", "gone", "busy"] as const) expect(linkOutcomeHash(sheet, r, OTHER), `${sheet} ${r}`).toBeNull();
    }
  });
});

describe("a run of tool calls", () => {
  const calls = (spec: Array<[string, number, ("done" | "failed" | "running")?]>) => spec.flatMap(([name, n, state]) => Array.from({ length: n }, () => ({ name, state: state ?? ("done" as const) })));

  it("collapses to what was done, by kind, in the order first seen", () => {
    expect(toolGroupLine(calls([["read_file", 12], ["search_code", 3]]))).toEqual({ text: "Read 12 files · searched code 3×", failed: 0, running: 0 });
    expect(toolGroupLine(calls([["search_code", 3], ["list_files", 3], ["read_file", 6]])).text).toBe("Searched code 3× · listed 3 folders · read 6 files");
    expect(toolGroupLine(calls([["read_file", 1], ["inbox", 1]])).text).toBe("Read 1 file · checked the inbox");
    expect(toolGroupLine(calls([["item", 2], ["custom_thing", 2]])).text).toBe("Read 2 items · ran custom_thing 2×");
  });

  it("a model-invented name like __proto__ is just a name", () => {
    expect(toolGroupLine(calls([["__proto__", 2], ["constructor", 1]])).text).toBe("Ran __proto__ 2× · ran constructor");
    expect(toolLine("__proto__", "failed")).toBe("__proto__ didn't run or failed");
    expect(toolLine("toString", "done")).toBe("Ran toString");
  });

  it("says how many ran past three kinds", () => {
    expect(toolGroupLine(calls([["read_file", 5], ["search_code", 4], ["list_files", 3], ["inbox", 3]])).text).toBe("Ran 15 tools");
  });

  it("counts failures and running calls on their own, so a failure shows while the group is closed", () => {
    const line = toolGroupLine([...calls([["search_code", 3], ["list_files", 3], ["read_file", 6]]), { name: "read_file", state: "failed" }]);
    expect(line).toEqual({ text: "Searched code 3× · listed 3 folders · read 7 files", failed: 1, running: 0 });
    expect(toolGroupLine(calls([["read_file", 2, "running"], ["read_file", 1]])).running).toBe(2);
  });

  it("a failed call's own line says so, and its expanded box gives the reason as text", () => {
    expect(toolLine("read_file", "failed")).toBe("Couldn't read a file");
    expect(toolLine("search_code", "done")).toBe("Searched code");
    expect(toolLine("list_files", "running")).toBe("Listing a folder");
    const reason = "Not run: this turn's limit of 20 tool calls is used up. Answer the owner now from what you've read so far.";
    const box = toolResult(doc, "read_file", reason, true) as FakeElement;
    expect((box.children[0] as FakeElement).textContent).toBe("Why read_file didn't run or failed. It can quote other people.");
    expect(box.textContent).toContain("limit of 20 tool calls");
    expect(box.all().map((x) => x.tag)).not.toContain("a");
  });

  it("the backend's tool_cap notice parses as a notice", () => {
    expect(parseChatEvent({ type: "notice", code: "tool_cap", text: "Ghost reached its limit of 20 tool calls for one message, so it stopped looking. Ask it to go on." })).toMatchObject({ type: "notice", code: "tool_cap" });
  });
});

describe("after file_idea", () => {
  it("reads the issue the factory opened, and nothing else", () => {
    expect(filedIssueOf("Opened issue owner/numu-know#58 (https://github.com/owner/numu-know/issues/58). No work starts until you ask for a plan.")).toEqual({ repo: "owner/numu-know", number: 58 });
    for (const bad of [
      "Added factory:plan to owner/app#3.",
      "Opened issue owner/../x#3 (…)",
      "Opened issue owner/.hidden#3 (…)",
      "Opened issue owner/app#0 (…)",
      "Opened issue owner/app#12345678901 (…)",
      "I opened issue owner/app#3 (…)",
      "Opened issue owner/app#3x",
      "Opened issue https://evil.example/a#3 (…)",
    ]) {
      expect(filedIssueOf(bad), bad).toBeNull();
    }
  });
});
