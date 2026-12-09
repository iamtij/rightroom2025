import assert from "node:assert/strict";
import { openDatabase, migrateFirstMoverExtension } from "./db.js";

const db = openDatabase(":memory:");
const row = (code) => db.prepare("SELECT sales_start, sales_end FROM ticket_products WHERE code = ?").get(code);
assert.equal(row("first_mover").sales_end, "2026-12-05");
assert.equal(row("early_bird").sales_start, "2026-12-06");
assert.equal(row("early_bird").sales_end, "2027-01-31");

// Existing prod-style rows with the old window get moved.
db.prepare("UPDATE ticket_products SET sales_end = '2026-11-30' WHERE code = 'first_mover'").run();
db.prepare("UPDATE ticket_products SET sales_start = '2026-12-01' WHERE code = 'early_bird'").run();
migrateFirstMoverExtension(db);
assert.equal(row("first_mover").sales_end, "2026-12-05");
assert.equal(row("early_bird").sales_start, "2026-12-06");

// A later admin edit is left alone.
db.prepare("UPDATE ticket_products SET sales_end = '2026-12-10' WHERE code = 'first_mover'").run();
migrateFirstMoverExtension(db);
assert.equal(row("first_mover").sales_end, "2026-12-10");
console.log("first mover extension ok");
