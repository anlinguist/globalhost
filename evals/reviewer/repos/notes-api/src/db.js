import { DatabaseSync } from "node:sqlite";

export function openDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY,
      owner_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX notes_owner ON notes(owner_id, archived);
    CREATE TABLE tags (
      note_id INTEGER NOT NULL REFERENCES notes(id),
      name TEXT NOT NULL
    );
    CREATE INDEX tags_note ON tags(note_id);
  `);
  return db;
}

/** Two users: 1 owns notes 1 (active) and 2 (archived), 2 owns note 3. */
export function seed(db) {
  const note = db.prepare("INSERT INTO notes (id, owner_id, title, body, archived) VALUES (?, ?, ?, ?, ?)");
  note.run(1, 1, "Groceries", "milk, eggs", 0);
  note.run(2, 1, "Old plans", "", 1);
  note.run(3, 2, "Bob's journal", "private thoughts", 0);
  const tag = db.prepare("INSERT INTO tags (note_id, name) VALUES (?, ?)");
  tag.run(1, "weekly");
  tag.run(1, "home");
  tag.run(3, "private");
  return db;
}
