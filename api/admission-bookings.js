import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { admissionsDatabase } from "../lib/admissions-db.js";

const COOKIE = "kv_admissions_founder";
const VALID_CLASSES = new Set(["Playway", "Nursery", "LKG", "UKG"]);
const VALID_PURPOSES = new Set(["school_tour", "parent_counselling", "child_interaction"]);
const VALID_STATUSES = new Set(["pending", "contacted", "confirmed", "visited", "cancelled"]);
const MORNING_TIMES = ["10:00", "10:30", "11:00", "11:30", "12:00", "12:30"];
const EVENING_TIMES = ["16:00", "16:30", "17:00", "17:30"];
const ALL_TIMES = new Set([...MORNING_TIMES, ...EVENING_TIMES]);

class PublicError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const insist = (condition, message, status = 400) => {
  if (!condition) throw new PublicError(message, status);
};
const clean = (value, limit = 300) => String(value || "").trim().slice(0, limit);
const digest = (value) => createHash("sha256").update(String(value)).digest("hex");
const sameSecret = (a, b) => {
  const left = Buffer.from(digest(a), "hex");
  const right = Buffer.from(digest(b), "hex");
  return timingSafeEqual(left, right);
};

function allowedOrigin(req) {
  if (!req.headers.origin) return true;
  const configured = clean(process.env.ADMISSIONS_ALLOWED_ORIGINS, 2000)
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const origin = new URL(req.headers.origin);
  if (configured.length) return configured.includes(origin.origin);
  return origin.host === req.headers.host;
}

function getIp(req) {
  const forwarded = clean(req.headers["x-forwarded-for"], 200);
  return forwarded ? forwarded.split(",")[0].trim() : clean(req.socket?.remoteAddress, 80) || null;
}

function cookieToken(req) {
  return String(req.headers.cookie || "")
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1) || "";
}

function setCookie(res, token, maxAge) {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`
  );
}

function dateParts(value) {
  insist(/^\d{4}-\d{2}-\d{2}$/.test(value), "Choose a valid visit date.");
  const date = new Date(`${value}T12:00:00Z`);
  insist(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value, "Choose a valid visit date.");
  return { date, weekday: date.getUTCDay(), ordinal: Math.ceil(date.getUTCDate() / 7) };
}

function indiaDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function validateAvailability(purpose, day, time, now = new Date()) {
  insist(VALID_PURPOSES.has(purpose), "Choose a valid visit purpose.");
  insist(ALL_TIMES.has(time), "Choose an available visit time.");
  const parts = dateParts(day);
  const today = indiaDate(now);
  insist(day > today, "Choose a visit date from tomorrow onwards.");
  insist(day <= "2027-06-30", "Advance slots are currently available through 30 June 2027.");

  if (purpose === "school_tour") {
    insist(parts.weekday === 6 && [1, 2, 4, 5].includes(parts.ordinal), "School tours are available only on the 1st, 2nd, 4th and 5th Saturdays.");
    return;
  }

  insist(parts.weekday !== 0, "Parent counselling and child interaction are unavailable on Sundays.");
  insist(!(parts.weekday === 6 && parts.ordinal === 2), "Parent counselling and child interaction are unavailable on the 2nd Saturday.");
}

async function rateLimit(db, bucket, maximum, windowText) {
  const { rows } = await db.query(
    `insert into kv_admissions.login_limits(bucket, attempts) values($1, 1)
     on conflict(bucket) do update set
       attempts = case when kv_admissions.login_limits.window_start < now() - $2::interval then 1 else kv_admissions.login_limits.attempts + 1 end,
       window_start = case when kv_admissions.login_limits.window_start < now() - $2::interval then now() else kv_admissions.login_limits.window_start end
     returning attempts`,
    [bucket, windowText]
  );
  insist(rows[0].attempts <= maximum, "Too many requests. Please try again later.", 429);
}

async function founderSession(db, req) {
  const token = cookieToken(req);
  if (!token) return null;
  const result = await db.query(
    "select token_hash from kv_admissions.founder_sessions where token_hash=$1 and expires_at > now()",
    [digest(token)]
  );
  return result.rows[0] ? token : null;
}

function referenceCode() {
  return `KV27-${randomBytes(3).toString("hex").toUpperCase()}`;
}

export function createHandler({ getDatabase = admissionsDatabase, clock = () => new Date() } = {}) {
  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "Method not allowed." });
    }

    try {
      insist(allowedOrigin(req), "Request origin is not allowed.", 403);
      insist(String(req.headers["content-type"] || "").startsWith("application/json"), "JSON request required.", 415);
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      insist(body && typeof body.action === "string", "Action required.");
      const db = getDatabase();
      const now = clock();

      if (body.action === "create") {
        await rateLimit(db, digest(`booking:${getIp(req) || "shared"}`), 12, "1 hour");
        const parentName = clean(body.parentName, 120);
        const mobileNumber = clean(body.mobileNumber, 20).replace(/[^0-9+]/g, "");
        const childName = clean(body.childName, 120);
        const className = clean(body.className, 30);
        const visitPurpose = clean(body.visitPurpose, 40);
        const visitDate = clean(body.visitDate, 10);
        const visitTime = clean(body.visitTime, 5);
        const parentNote = clean(body.parentNote, 500) || null;

        insist(parentName.length >= 2, "Enter the parent name.");
        insist(/^\+?[0-9]{10,15}$/.test(mobileNumber), "Enter a valid mobile number.");
        insist(childName.length >= 2, "Enter the child name.");
        insist(VALID_CLASSES.has(className), "Choose Playway, Nursery, LKG or UKG.");
        validateAvailability(visitPurpose, visitDate, visitTime, now);

        try {
          const { rows } = await db.query(
            `insert into kv_admissions.requests(
              id, reference_code, parent_name, mobile_number, child_name, class_name,
              visit_purpose, visit_date, visit_time, parent_note, ip_address, user_agent
            ) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
            returning id, reference_code, academic_session, parent_name, mobile_number, child_name,
              class_name, visit_purpose, visit_date::text, visit_time::text, status, created_at`,
            [
              randomUUID(), referenceCode(), parentName, mobileNumber, childName, className,
              visitPurpose, visitDate, visitTime, parentNote, getIp(req), clean(req.headers["user-agent"], 1000) || null,
            ]
          );
          return res.status(201).json({ ok: true, request: rows[0] });
        } catch (error) {
          if (error?.code === "23505") throw new PublicError("That time has just been reserved. Please choose another available slot.", 409);
          throw error;
        }
      }

      if (body.action === "founderLogin") {
        const password = process.env.ADMISSIONS_FOUNDER_PASSWORD;
        insist(password && password.length >= 12, "Founder login is not configured.", 503);
        await rateLimit(db, digest(`founder:${getIp(req) || "shared"}`), 12, "15 minutes");
        insist(typeof body.password === "string" && body.password.length <= 200, "Enter the founder password.");
        insist(sameSecret(body.password, password), "Incorrect password.", 401);
        const token = randomBytes(32).toString("hex");
        await db.query(
          "insert into kv_admissions.founder_sessions(token_hash, expires_at) values($1, now() + interval '12 hours')",
          [digest(token)]
        );
        setCookie(res, token, 43200);
        return res.status(200).json({ ok: true });
      }

      const session = await founderSession(db, req);
      insist(session, "Please sign in to continue.", 401);

      if (body.action === "founderMe") return res.status(200).json({ ok: true });
      if (body.action === "founderLogout") {
        await db.query("delete from kv_admissions.founder_sessions where token_hash=$1", [digest(session)]);
        setCookie(res, "", 0);
        return res.status(200).json({ ok: true });
      }
      if (body.action === "list") {
        const status = clean(body.status, 20);
        const className = clean(body.className, 30);
        const query = [];
        const values = [];
        if (status && status !== "all") { insist(VALID_STATUSES.has(status), "Invalid status filter."); values.push(status); query.push(`status=$${values.length}`); }
        if (className && className !== "all") { insist(VALID_CLASSES.has(className), "Invalid class filter."); values.push(className); query.push(`class_name=$${values.length}`); }
        const { rows } = await db.query(
          `select id, reference_code, academic_session, parent_name, mobile_number, child_name, class_name,
            visit_purpose, visit_date::text, to_char(visit_time, 'HH24:MI') as visit_time,
            parent_note, status, created_at, updated_at
           from kv_admissions.requests ${query.length ? `where ${query.join(" and ")}` : ""}
           order by visit_date asc, visit_time asc, created_at desc limit 500`,
          values
        );
        return res.status(200).json({ requests: rows });
      }
      if (body.action === "updateStatus") {
        const id = clean(body.id, 50);
        const status = clean(body.status, 20);
        insist(/^[0-9a-f-]{36}$/i.test(id), "Invalid request.");
        insist(VALID_STATUSES.has(status), "Choose a valid status.");
        const { rows } = await db.query(
          "update kv_admissions.requests set status=$1, updated_at=now() where id=$2 returning id, reference_code, status",
          [status, id]
        );
        insist(rows[0], "Request not found.", 404);
        await db.query("insert into kv_admissions.audit(action, request_id, details) values('status_updated',$1,$2)", [id, JSON.stringify({ status })]);
        return res.status(200).json({ request: rows[0] });
      }

      throw new PublicError("Unknown action.", 400);
    } catch (error) {
      const status = error instanceof PublicError ? error.status : 500;
      if (status === 500) console.error("Admissions API error:", error);
      return res.status(status).json({ error: status === 500 ? "The booking service is temporarily unavailable." : error.message });
    }
  };
}

export default createHandler();
