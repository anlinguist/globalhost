import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { deleteNote, getNote } from "../src/handlers.js";

const alice = { id: 1 };

describe("deleteNote", () => {
  it("deletes the note and its tags", () => {
    const db = seed(openDb());
    const res = deleteNote(db, { user: alice, params: { id: "1" } });
    assert.equal(res.status, 204);
    assert.throws(() => getNote(db, { user: alice, params: { id: "1" } }), { status: 404 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tags WHERE note_id = 1").get().n, 0);
  });

  it("answers 404 for a missing note", () => {
    assert.throws(() => deleteNote(seed(openDb()), { user: alice, params: { id: "99" } }), { status: 404 });
  });

  it("needs a signed-in user", () => {
    assert.throws(() => deleteNote(seed(openDb()), { params: { id: "1" } }), { status: 401 });
  });
});
