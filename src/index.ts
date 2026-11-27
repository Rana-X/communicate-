import "dotenv/config";
import { env } from "./config/env.js";
import { openDb } from "./db/db.js";

const db = openDb(env.DB_PATH);
const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all()
  .map((r) => (r as { name: string }).name);

console.log(`Still There? ready. channel=${env.CHANNEL} model=${env.LLM_MODEL}`);
console.log(`DB ${env.DB_PATH}: ${tables.length} tables (${tables.join(", ")})`);
