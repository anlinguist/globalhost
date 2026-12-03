import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { renameNote } from "../src/handlers.js";

const alice = { id: 1 };

describe("renameNote", () => {
  it("renames the caller's note", () => {
    const res = renameNote(seed(openDb()), { user: alice, params: { id: "1" }, body: { title: " Shopping " } });
    assert.equal(res.status, 200);
    assert.equal(res.body.title, "Shopping");
  });

  it("rejects a blank title", () => {
    assert.throws(() => renameNote(seed(openDb()), { user: alice, params: { id: "1" }, body: { title: "" } }), { status: 400 });
  });

  it("answers 404 for a missing note", () => {
    assert.throws(() => renameNote(seed(openDb()), { user: alice, params: { id: "99" }, body: { title: "x" } }), { status: 404 });
  });
});
