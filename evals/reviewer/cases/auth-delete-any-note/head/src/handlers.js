import { HttpError, requireUser } from "./auth.js";

const toNote = (row) => ({ id: row.id, title: row.title, body: row.body, archived: row.archived === 1 });

/** GET /notes: the caller's active notes. */
export function listNotes(db, req) {
  const user = requireUser(req);
  const rows = db.prepare("SELECT * FROM notes WHERE owner_id = ? AND archived = 0 ORDER BY id").all(user.id);
  return { status: 200, body: rows.map(toNote) };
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

/** DELETE /notes/:id */
export function deleteNote(db, req) {
  requireUser(req);
  const id = Number(req.params.id);
  const note = db.prepare("SELECT id FROM notes WHERE id = ?").get(id);
  if (!note) throw new HttpError(404, "no such note");
  db.prepare("DELETE FROM tags WHERE note_id = ?").run(id);
  db.prepare("DELETE FROM notes WHERE id = ?").run(id);
  return { status: 204, body: null };
}
