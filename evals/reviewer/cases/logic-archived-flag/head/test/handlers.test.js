import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openDb, seed } from "../src/db.js";
import { createNote, getNote, listNotes } from "../src/handlers.js";

const alice = { id: 1 };
const fresh = () => seed(openDb());

describe("listNotes", () => {
  it("lists the caller's active notes", () => {
    const res = listNotes(fresh(), { user: alice, query: {} });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((n) => n.id), [1]);
  });

  it("lists archived notes with ?archived=true", () => {
    const res = listNotes(fresh(), { user: alice, query: { archived: "true" } });
    assert.deepEqual(res.body.map((n) => n.id), [2]);
    assert.ok(res.body.every((n) => n.archived));
  });

  it("needs a signed-in user", () => {
    assert.throws(() => listNotes(fresh(), { query: {} }), { status: 401 });
  });
});

describe("getNote", () => {
  it("returns the caller's note", () => {
    assert.equal(getNote(fresh(), { user: alice, params: { id: "1" } }).body.title, "Groceries");
  });

  it("hides other users' notes", () => {
    assert.throws(() => getNote(fresh(), { user: alice, params: { id: "3" } }), { status: 404 });
  });
});

describe("createNote", () => {
  it("creates a note for the caller", () => {
    const db = fresh();
    const res = createNote(db, { user: alice, body: { title: " Ideas ", body: "x" } });
    assert.equal(res.status, 201);
    assert.equal(getNote(db, { user: alice, params: { id: String(res.body.id) } }).body.title, "Ideas");
  });

  it("requires a title", () => {
    assert.throws(() => createNote(fresh(), { user: alice, body: { title: "  " } }), { status: 400 });
  });
});
