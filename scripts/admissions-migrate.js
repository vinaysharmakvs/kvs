import fs from "node:fs/promises";
import { admissionsDatabase } from "../lib/admissions-db.js";

const sql = await fs.readFile(new URL("../database/admission-bookings-schema.sql", import.meta.url), "utf8");
const pool = admissionsDatabase();

try {
  await pool.query(sql);
  console.log("Admissions booking schema is ready.");
} finally {
  await pool.end();
}
