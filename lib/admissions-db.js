import pg from "pg";

const { Pool } = pg;
let pool;

export function admissionsDatabase() {
  const connectionString =
    process.env.KIDSVERSE_DATABASE_URL ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.ATTENDANCE_DATABASE_URL;

  if (!connectionString) {
    throw new Error("Admissions database is not configured.");
  }

  return (pool ||= new Pool({
    connectionString,
    max: Number(process.env.POSTGRES_POOL_MAX || 3),
    ssl: process.env.POSTGRES_SSL === "false" || process.env.ATTENDANCE_POSTGRES_SSL === "false"
      ? false
      : { rejectUnauthorized: false },
  }));
}
