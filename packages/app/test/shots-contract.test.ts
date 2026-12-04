// Screenshots in briefings against the real MCP server's structured item (not a hand fixture): the head commit the
// backend keys the bucket path on is the one `item` actually sends (its first 12 hex), so a briefing finds the shots.
import { describe, expect, it } from "vitest";
import { PreviewShots } from "../../ghost/src/shots.js";
import { endTurn, say, setup, type Brain } from "../../ghost/test/fakes.js";
import { parseChatEvent } from "../src/client/chat-model.js";

describe("a briefing's screenshots, from the MCP server's real item", async () => {
  const { connect, GH_USER_TOKEN, makeEnv, makeWorld, mcp, registerOwnerPasskey } = await import("../../mcp/test/helpers.js");
  const { githubRoutes, HEAD_SHA, REPO } = await import("../../mcp/test/fixtures/github.js");

  it("finds results.json at pr-<n>/<sha12>/ and shows the shots", async () => {
    const { env } = makeEnv();
    const world = makeWorld();
    world.routes.push(githubRoutes(GH_USER_TOKEN));
    const access = (await connect(env, world, await registerOwnerPasskey(env, world))).access_token;
    const res = (await (await mcp(env, world, access, "tools/call", { name: "item", arguments: { repo: REPO, number: 12, structured: true } })).json()) as {
      result: { content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
    };
    const structured = res.result.structuredContent;

    const sha12 = HEAD_SHA.slice(0, 12);
    const base = `https://storage.googleapis.com/pub-app-dev-previews/pr-12/${sha12}/`;
    const png = new Uint8Array(64);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 0x86, 0, 0, 3, 0x4c]);
    const objects: Record<string, Uint8Array | string> = {
      [`${base}results.json`]: JSON.stringify([{ route: "/", vp: "mobile", status: 200, file: "mobile-home.png", targeted: false }]),
      [`${base}mobile-home.png`]: png,
    };
    const asked: string[] = [];
    const fetchImpl = async (url: string) => {
      asked.push(url);
      const o = objects[url];
      return o === undefined ? new Response("", { status: 404 }) : new Response(typeof o === "string" ? o : new Uint8Array(o));
    };
    const brain: Brain = (input) => (input.kind === "message" ? [say("Looks right."), endTurn()] : [endTurn()]);
    // The backend's repo "owner/pub-app" (id 101) answers with the MCP server's real item for PR 12.
    const s = setup(brain, {
      answer: (name) => (name === "item" ? { kind: "ok", text: res.result.content[0]!.text, isError: false, structured } : { kind: "ok", text: "ok", isError: false }),
      shots: new PreviewShots(new Map([["101", "pub-app-dev-previews"]]), fetchImpl),
    });
    await s.harness.brief("owner/pub-app", 12, s.sink);

    expect(asked[0]).toBe(`${base}results.json`);
    const shots = s.events.find((e) => e.type === "shots");
    expect(shots).toMatchObject({ repoId: "101", pr: 12, sha12 });
    // And the app takes the event as sent.
    expect(parseChatEvent(JSON.parse(JSON.stringify(shots)))).toEqual(shots);
    const sent = s.api.sessions[0]!.inputs[0]!;
    expect(sent.kind === "message" ? sent.blocks!.filter((b) => b.type === "image") : []).toHaveLength(1);
  });
});
