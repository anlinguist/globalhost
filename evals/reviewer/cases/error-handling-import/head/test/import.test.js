import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { listNotes } from "../src/handlers.js";
import { importNotes } from "../src/import.js";

const alice = { id: 1 };

describe("importNotes", () => {
  it("imports each item as a note for the caller", () => {
    const db = seed(openDb());
    const body = JSON.stringify([{ title: "A", body: "a" }, { title: "B" }]);
    assert.deepEqual(importNotes(db, { user: alice, body }), { status: 200, body: { imported: 2 } });
    assert.deepEqual(
      listNotes(db, { user: alice, query: {} }).body.map((n) => n.title),
      ["Groceries", "A", "B"],
    );
  });
});
