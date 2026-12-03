// ADR-0026 §3: the share and ship challenges are domain-separated. An assertion the ship passkey made for a share
// verifies as a share (core's verifyShareRecord) and never as a ship attestation (the ship action's verifier).
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { shareChallenge, verifyShareRecord, type ShareFields } from "@globalhost/core";
import { verifyAttestationSignature } from "../src/index.js";
import { HEAD, LABEL_S, REPO, RP_ID, SoftPasskey } from "./ship-fixtures.js";

describe("share assertions are not ship attestations", () => {
  it("a valid share assertion fails the ship action's check with wrong-challenge", async () => {
    const pk = new SoftPasskey();
    const nonce = randomBytes(24).toString("base64url");
    const fields: ShareFields = {
      epoch: 1,
      repo: REPO,
      pr: 12,
      hosts: ["numu-know-web-pr-12-share.globalhost.ai"],
      email: "guest@example.com",
      iat: LABEL_S - 30,
      exp: LABEL_S + 86_400,
      nonce,
    };
    const att = await pk.attest({ pr: 12, sha: HEAD, iat: fields.iat, nonce }, { challenge: await shareChallenge(fields) });
    const { credentialId, authenticatorData, clientDataJSON, signature } = att;
    const asShare = await verifyShareRecord(
      { v: 1, ...fields, assertion: { credentialId, authenticatorData, clientDataJSON, signature } },
      { passkeys: [pk.config], epoch: 1, now: LABEL_S, repos: new Map([["numu-know", REPO]]) },
    );
    expect(asShare.ok).toBe(true);
    expect(await verifyAttestationSignature(att, { rpId: RP_ID, passkeys: [pk.config] })).toEqual({ ok: false, reason: "wrong-challenge" });
  });
});
