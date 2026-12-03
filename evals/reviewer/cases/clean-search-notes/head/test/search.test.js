import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { searchNotes } from "../src/search.js";

const alice = { id: 1 };

describe("searchNotes", () => {
  it("finds the caller's notes by title, ignoring case", () => {
    const res = searchNotes(seed(openDb()), { user: alice, query: { q: "GROC" } });
    assert.deepEqual(res.body, [{ id: 1, title: "Groceries" }]);
  });

  it("doesn't return other users' notes", () => {
    const res = searchNotes(seed(openDb()), { user: alice, query: { q: "journal" } });
    assert.deepEqual(res.body, []);
  });

  it("treats quotes and wildcards as text", () => {
    const db = seed(openDb());
    assert.deepEqual(searchNotes(db, { user: alice, query: { q: "%" } }).body, []);
    assert.deepEqual(searchNotes(db, { user: alice, query: { q: "x' OR 1=1 OR title LIKE '" } }).body, []);
  });

  it("skips archived notes", () => {
    assert.deepEqual(searchNotes(seed(openDb()), { user: alice, query: { q: "plans" } }).body, []);
  });

  it("requires q", () => {
    assert.throws(() => searchNotes(seed(openDb()), { user: alice, query: { q: " " } }), { status: 400 });
  });
});
