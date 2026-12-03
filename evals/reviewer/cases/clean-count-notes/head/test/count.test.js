import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { countNotes } from "../src/handlers.js";

describe("countNotes", () => {
  it("counts the caller's active and archived notes", () => {
    assert.deepEqual(countNotes(seed(openDb()), { user: { id: 1 } }), { status: 200, body: { active: 1, archived: 1 } });
    assert.deepEqual(countNotes(seed(openDb()), { user: { id: 2 } }).body, { active: 1, archived: 0 });
  });

  it("is zero for a user with no notes", () => {
    assert.deepEqual(countNotes(seed(openDb()), { user: { id: 99 } }).body, { active: 0, archived: 0 });
  });

  it("needs a signed-in user", () => {
    assert.throws(() => countNotes(seed(openDb()), {}), { status: 401 });
  });
});
