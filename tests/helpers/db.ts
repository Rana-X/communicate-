import { openDb } from "../../src/db/db.js";

/** Fresh in-memory database with schema v3 applied. */
export const testDb = () => openDb(":memory:");

/** Fixed test instant. */
export const T0 = "2026-12-01T18:00:00.000Z"; // 10:00 PST
