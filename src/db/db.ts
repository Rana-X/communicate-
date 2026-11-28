import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Bump when schema.sql changes shape. schema.sql only uses CREATE ... IF NOT EXISTS, so an
 * older database would silently keep its old columns. We refuse to open it instead.
 * Before launch: delete the dev database. After launch: write a migration first.
 */
export const SCHEMA_VERSION = 3;

/** Open the local SQLite database and apply schema.sql (idempotent). */
export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);

  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  const tableCount = (
    db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as {
      n: number;
    }
  ).n;
  const isNew = tableCount === 0;
  if (!isNew && version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Database ${path} has schema version ${version}, code expects ${SCHEMA_VERSION}. ` +
        `Dev/demo data: delete the file and restart. Real data: back up, then migrate.`,
    );
  }

  db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  if (isNew) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return db;
}
