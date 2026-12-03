import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { listNotes } from "../src/handlers.js";

describe("listNotes tags", () => {
  it("includes each note's tags, sorted", () => {
    const res = listNotes(seed(openDb()), { user: { id: 1 }, query: {} });
    assert.deepEqual(res.body.map((n) => n.tags), [["home", "weekly"]]);
  });

  it("gives untagged notes an empty list", () => {
    const db = seed(openDb());
    db.prepare("INSERT INTO notes (owner_id, title) VALUES (?, ?)").run(1, "Untagged");
    const res = listNotes(db, { user: { id: 1 }, query: {} });
    assert.deepEqual(res.body.at(-1).tags, []);
  });
});
