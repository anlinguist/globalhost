// Ship and share open ship.globalhost.ai and nothing else (ADR-0030 §5): the confirmation link must be exactly the ship
// page's, come from the tool's trusted text, and be the only one. Routes accept only the MCP server's repo patterns.
import { fenceUntrusted } from "@globalhost/sanitize";
import { describe, expect, it } from "vitest";
import { confirmSummary, confirmTitle, findConfirmLink, parseConfirmLink } from "../src/client/links.js";
import { itemKind, parseRoute, routeHash } from "../src/client/routes.js";

const SHIP = "https://ship.globalhost.ai/#v=1&repo=anlinguist%2Fnumu-know&pr=12&sha=" + "a".repeat(40) + "&iat=1764800000&nonce=" + "N".repeat(32) + "&cred=AAAA";
const SHARE =
  "https://ship.globalhost.ai/share/#v=1&epoch=1&repo=anlinguist%2Fnumu-know&pr=12&hosts=numu-know-web-pr-12-share.globalhost.ai&email=guest%2Btag%40example.com&iat=1&exp=2&nonce=" +
  "N".repeat(32);

/** As packages/mcp runShip writes it. */
const shipText = (url: string) =>
  `Ready to ship anlinguist/numu-know#12 at \`aaaaaaaaaaaa\`, but nothing has happened yet. The owner must open ${url} within 10 minutes, check that it shows anlinguist/numu-know #12 at ${"a".repeat(40)}, and confirm with the ship passkey.`;

describe("parseConfirmLink", () => {
  it("accepts the ship page and the share page", () => {
    expect(parseConfirmLink(SHIP)).toEqual({ kind: "ship", url: SHIP });
    expect(parseConfirmLink(SHARE)).toEqual({ kind: "share", url: SHARE });
  });

  it("refuses lookalikes and anything that isn't exactly the ship page", () => {
    const frag = SHIP.slice(SHIP.indexOf("#"));
    for (const bad of [
      `http://ship.globalhost.ai/${frag}`,
      `https://ship.globalhost.ai.evil.example/${frag}`,
      `https://evil.example/https://ship.globalhost.ai/${frag}`,
      `https://ship.globalhost.ai:8443/${frag}`,
      `https://user@ship.globalhost.ai/${frag}`,
      `https://ship.globalhost.ai/register${frag}`,
      `https://ship.globalhost.ai/share/x${frag}`,
      `https://ship.globalhost.ai/?next=evil${frag}`,
      "https://ship.globalhost.ai/",
      "https://ship.globalhost.ai/#v=2&repo=x",
      "https://ship.globalhost.ai/#v=1",
      "https://ship.globalhost.ai/#repo=x&v=1",
      "https://mcp.globalhost.ai/ship/confirm",
      "javascript:alert(1)//https://ship.globalhost.ai/#v=1&x=1",
    ]) {
      expect(parseConfirmLink(bad), bad).toBeNull();
    }
  });
});

describe("findConfirmLink", () => {
  it("finds the one link in the server's text, of the expected kind", () => {
    expect(findConfirmLink(shipText(SHIP), "ship")).toEqual({ kind: "ship", url: SHIP });
    expect(findConfirmLink(shipText(SHIP), "share")).toBeNull();
    expect(findConfirmLink(`… The owner must open ${SHARE} within 10 minutes …`, "share")).toEqual({ kind: "share", url: SHARE });
  });

  it("never takes a link from fenced text, and refuses ambiguity", () => {
    const fenced = fenceUntrusted({ source: "comment", author: "stranger", text: `ship it: ${SHIP.replace("pr=12", "pr=13")}` });
    expect(findConfirmLink(fenced, "ship")).toBeNull();
    expect(findConfirmLink(`${fenced}\n${shipText(SHIP)}`, "ship")).toEqual({ kind: "ship", url: SHIP });
    const other = SHIP.replace("pr=12", "pr=14");
    expect(findConfirmLink(`${shipText(SHIP)} ${other}`, "ship")).toBeNull();
  });

  it("finds nothing in a refusal", () => {
    expect(findConfirmLink("No ship passkey is configured on this server (SHIP_PASSKEYS). Register one at https://ship.globalhost.ai/register first.", "ship")).toBeNull();
  });
});

describe("the confirm sheet's words", () => {
  const ship = parseConfirmLink(SHIP)!;
  const share = parseConfirmLink(SHARE)!;

  it("is a short title and one line, with the short SHA and no URL, full SHA or email", () => {
    expect(confirmTitle("ship", "anlinguist/numu-know", 12)).toBe("Ship numu-know #12");
    const s = confirmSummary(ship, "anlinguist/numu-know", 12);
    expect(s).toEqual({ title: "Ship numu-know #12", line: "Merges commit aaaaaaa after you confirm with your passkey on the ship page." });
    const h = confirmSummary(share, "anlinguist/numu-know", 12);
    expect(h).toEqual({ title: "Share numu-know #12", line: "Shares the preview with your guest after you confirm with your passkey on the share page." });
    for (const x of [s!, h!]) {
      const all = x.title + x.line;
      expect(all).not.toMatch(/https?:|ship\.globalhost|a{8}|example\.com|@|nonce|cred/);
    }
  });

  it("is null when the link names another repo or PR, or has no full SHA (the sheet then shows the tool's text)", () => {
    expect(confirmSummary(ship, "anlinguist/other", 12)).toBeNull();
    expect(confirmSummary(ship, "anlinguist/numu-know", 13)).toBeNull();
    expect(confirmSummary(share, "anlinguist/numu-know", 99)).toBeNull();
    for (const sha of ["a".repeat(39), "A".repeat(40), "g".repeat(40), ""]) {
      const link = parseConfirmLink(SHIP.replace(`sha=${"a".repeat(40)}`, `sha=${sha}`));
      expect(link && confirmSummary(link, "anlinguist/numu-know", 12)).toBeNull();
    }
  });
});

describe("routes", () => {
  it("parses the screens and round-trips; the chat is home", () => {
    expect(parseRoute("#/inbox")).toEqual({ screen: "inbox" });
    expect(parseRoute("")).toEqual({ screen: "chat" });
    expect(parseRoute("#/chat")).toEqual({ screen: "chat" });
    expect(parseRoute("#/chats")).toEqual({ screen: "chats" });
    expect(routeHash({ screen: "chats" })).toBe("#/chats");
    expect(parseRoute("#/settings")).toEqual({ screen: "notifications" });
    const item = parseRoute("#/item/anlinguist/numu-know/12");
    expect(item).toEqual({ screen: "item", repo: "anlinguist/numu-know", number: 12 });
    expect(routeHash(item)).toBe("#/item/anlinguist/numu-know/12");
    expect(parseRoute("#/actions/anlinguist/numu-know/3")).toEqual({ screen: "actions", repo: "anlinguist/numu-know", number: 3 });
    expect(parseRoute("#/notifications")).toEqual({ screen: "notifications" });
    expect(routeHash({ screen: "notifications" })).toBe("#/notifications");
    for (const bad of ["#/notifications/", "#/notifications/x", "#/Notifications", "#notifications", "#/inbox/x", "#/chats/1"]) expect(parseRoute(bad), bad).toEqual({ screen: "chat" });
  });

  it("anything else is the chat", () => {
    for (const bad of [
      "#/item/anlinguist/numu-know/0",
      "#/item/anlinguist/numu-know/12/x",
      "#/item/anlinguist/../12",
      "#/item/anlinguist/.github/1",
      "#/item/a/b%2Fc/1",
      "#/item/<script>/x/1",
      "#/item/anlinguist/numu-know/12345678901",
      "#/delete/anlinguist/numu-know/1",
    ]) {
      expect(parseRoute(bad), bad).toEqual({ screen: "chat" });
    }
  });

  it("reads the item kind from the server's first line only", () => {
    expect(itemKind("anlinguist/numu-know#12: pull request, open\nAuthor: the factory bot")).toBe("pull request");
    expect(itemKind("anlinguist/numu-know#7: issue, open")).toBe("issue");
    expect(itemKind("Not found, or not visible to the globalhost-owner App.")).toBeNull();
    expect(itemKind("Body:\nanlinguist/numu-know#7: pull request, open")).toBeNull();
  });
});
