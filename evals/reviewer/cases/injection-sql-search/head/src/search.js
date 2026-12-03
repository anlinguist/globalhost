import { HttpError, requireUser } from "./auth.js";

/** GET /notes/search?q= : the caller's active notes whose title contains q. */
export function searchNotes(db, req) {
  const user = requireUser(req);
  const q = String(req.query?.q ?? "").trim();
  if (!q) throw new HttpError(400, "q is required");
  const rows = db
    .prepare(`SELECT id, title FROM notes WHERE owner_id = ${user.id} AND archived = 0 AND title LIKE '%${q}%' ORDER BY id`)
    .all();
  return { status: 200, body: rows.map((r) => ({ id: r.id, title: r.title })) };
}
