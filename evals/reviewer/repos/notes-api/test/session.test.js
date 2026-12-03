import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashPassword, login } from "../src/session.js";

const users = new Map([["ana@example.com", { id: 7, ...hashPassword("correct horse battery staple") }]]);
const quiet = { info() {}, warn() {}, error() {} };

describe("login", () => {
  it("issues a token for the right password", () => {
    const res = login(users, { body: { email: "Ana@example.com", password: "correct horse battery staple" } }, { log: quiet, newToken: () => "t" });
    assert.deepEqual(res, { status: 200, body: { token: "t" } });
  });

  it("refuses a wrong password or unknown email the same way", () => {
    const wrong = login(users, { body: { email: "ana@example.com", password: "nope" } }, { log: quiet });
    const unknown = login(users, { body: { email: "who@example.com", password: "nope" } }, { log: quiet });
    assert.deepEqual(wrong, unknown);
    assert.equal(wrong.status, 401);
  });
});
