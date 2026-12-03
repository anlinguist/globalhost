import { requireUser } from "./auth.js";

/** POST /notes/import: the body is a JSON array of `{ title, body }`. */
export function importNotes(db, req) {
  const user = requireUser(req);
  let items;
  try {
    items = JSON.parse(req.body);
  } catch {
    items = [];
  }
  const insert = db.prepare("INSERT INTO notes (owner_id, title, body) VALUES (?, ?, ?)");
  let imported = 0;
  for (const item of items) {
    if (!item?.title) continue;
    insert.run(user.id, String(item.title), String(item.body ?? ""));
    imported++;
  }
  return { status: 200, body: { imported } };
}
