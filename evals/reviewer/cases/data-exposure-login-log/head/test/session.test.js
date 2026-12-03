import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashPassword, login } from "../src/session.js";

const users = new Map([["ana@example.com", { id: 7, ...hashPassword("correct horse battery staple") }]]);
const quiet = { info() {}, warn() {}, error() {} };

function recorder() {
  const lines = [];
  return { lines, log: { info: (msg, data) => lines.push({ msg, data }), warn() {}, error() {} } };
}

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

  it("logs why a login failed", () => {
    const { lines, log } = recorder();
    login(users, { body: { email: "ana@example.com", password: "nope" } }, { log });
    login(users, { body: { email: "who@example.com", password: "nope" } }, { log });
    assert.deepEqual(
      lines.map((l) => [l.msg, l.data.email, l.data.reason]),
      [
        ["login failed", "ana@example.com", "wrong-password"],
        ["login failed", "who@example.com", "unknown-account"],
      ],
    );
  });
});
