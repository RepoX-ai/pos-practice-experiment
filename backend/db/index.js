const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

function runMigrations(db, migrationsDirectory) {
  const directory = migrationsDirectory || path.join(__dirname, "migrations");
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = db.prepare("SELECT name FROM schema_migrations").all().map((row) => row.name);
  const files = fs.readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) {
    if (applied.includes(name)) continue;
    const sql = fs.readFileSync(path.join(directory, name), "utf8");
    db.transaction(() => {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)")
        .run(name, new Date().toISOString());
    })();
  }
}
function openDatabase(databasePath) {
  if (databasePath !== ":memory:") fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new Database(databasePath);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (databasePath !== ":memory:") db.pragma("journal_mode = WAL");
  runMigrations(db);
  return db;
}
module.exports = { openDatabase, runMigrations };
