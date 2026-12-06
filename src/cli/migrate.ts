import { migrate } from "../db/migrate.js";
import { createPool } from "../db/pool.js";

const url = process.env.DATABASE_URL ?? "postgres://rollbook@localhost:54331/rollbook";
const db = createPool(url);
const applied = await migrate(db);
console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
await db.end();
