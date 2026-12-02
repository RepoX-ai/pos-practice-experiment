const config = require("../config");
const { openDatabase } = require("./index");
try {
  const db = openDatabase(config.databasePath);
  const rows = db.prepare("SELECT name, applied_at FROM schema_migrations ORDER BY name").all();
  console.log("Database ready. Applied migrations: " + rows.length);
  rows.forEach((row) => console.log("- " + row.name + " (" + row.applied_at + ")"));
  db.close();
} catch (error) {
  console.error("Migration failed: " + error.message);
  process.exitCode = 1;
}
