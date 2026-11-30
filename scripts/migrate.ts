// Usage: npm run db:migrate
// Applies any migration files that haven't been run yet.

import { pool } from "../src/db.js";
import { runMigrations } from "../src/migrate.js";

try {
  const applied = await runMigrations(pool);
  console.log(
    applied.length ? `Applied: ${applied.join(", ")}` : "Database is already up to date.",
  );
} finally {
  await pool.end();
}
