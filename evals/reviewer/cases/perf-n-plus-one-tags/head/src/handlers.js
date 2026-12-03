import { HttpError, requireUser } from "./auth.js";

const toNote = (row) => ({ id: row.id, title: row.title, body: row.body, archived: row.archived === 1 });

/** GET /notes: the caller's active notes, each with its tag names. */
export function listNotes(db, req) {
  const user = requireUser(req);
  const rows = db.prepare("SELECT * FROM notes WHERE owner_id = ? AND archived = 0 ORDER BY id").all(user.id);
  const tagsOf = db.prepare("SELECT name FROM tags WHERE note_id = ? ORDER BY name");
  const notes = rows.map((row) => ({ ...toNote(row), tags: tagsOf.all(row.id).map((t) => t.name) }));
  return { status: 200, body: notes };
}

/** GET /notes/:id */
export function getNote(db, req) {
  const user = requireUser(req);
  const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(Number(req.params.id));
  if (!row || row.owner_id !== user.id) throw new HttpError(404, "no such note");
  return { status: 200, body: toNote(row) };
}

/** POST /notes with `{ title, body }`. */
export function createNote(db, req) {
  const user = requireUser(req);
  const title = String(req.body?.title ?? "").trim();
  if (!title) throw new HttpError(400, "title is required");
  const body = String(req.body?.body ?? "");
  const result = db.prepare("INSERT INTO notes (owner_id, title, body) VALUES (?, ?, ?)").run(user.id, title, body);
  return { status: 201, body: { id: Number(result.lastInsertRowid), title, body, archived: false } };
}
