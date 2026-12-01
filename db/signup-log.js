// Sign-up log: one row per sign-up decision, kept privacy.signupLogDays, to
// defend the form against sign-ups that mail people who never signed. The
// domain limits count its rows, and the admin reads it as evidence.
//
// A row holds no address, name, signer id or token, so it cannot be joined
// back to a sign-up. The client's address, its network and its user agent are
// stored as keyed hashes: HMAC-SHA256 under a key derived from
// DATABASE_ENCRYPTION_KEY, like the erasure log's (db/email-identity.js).
// Whoever has the key can reverse an IPv4 hash by trying every address, so
// the log is pseudonymous personal data.
//
// Every function takes the connection explicitly, like db/admin-actions.js.
import { createHmac } from "node:crypto";
import { MAILED_EVENTS, SIGNUP_EVENTS } from "../config/signup-events.js";
import { DISPLAY_TIME_ZONE } from "../config/time-zone.js";

// 16 hex characters of the HMAC, or null for a missing value.
export function signupLogHash(value) {
  if (value == null || value === "") return null;
  const secret = process.env.DATABASE_ENCRYPTION_KEY || "";
  if (!secret)
    throw new Error("DATABASE_ENCRYPTION_KEY is required for the sign-up log");
  const key = createHmac("sha256", secret).update("signup-log").digest();
  return createHmac("sha256", key)
    .update(String(value))
    .digest("hex")
    .slice(0, 16);
}

// `address` and `prefix` come from ipNetworks (server/client-ip.js). With
// `once`, a row of the same event, domain and time already there means this
// one is recorded: a replayed job records its mail again.
export async function recordSignupEvent(
  db,
  {
    event,
    reason = null,
    domain = null,
    freemail = false,
    address = null,
    prefix = null,
    userAgent = null,
    at = new Date(),
    once = false,
  },
) {
  if (!(event in SIGNUP_EVENTS))
    throw new Error(`Unknown sign-up event: ${event}`);
  await db
    .query(
      `INSERT INTO signup_log /* public-neutral */
         (at, event, reason, domain, freemail, ip_hash, net_hash, ua_hash)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
       WHERE NOT ?9 OR NOT EXISTS (
         SELECT 1 FROM signup_log
         WHERE event = ?2 AND domain IS ?4 AND at = ?1)`,
    )
    .run(
      at.toISOString(),
      event,
      reason,
      domain,
      freemail ? 1 : 0,
      signupLogHash(address),
      signupLogHash(prefix),
      signupLogHash(userAgent),
      once ? 1 : 0,
    );
}

// Mails that went out since `since`, to one domain or to every freemail
// domain together.
export async function countMailedSince(db, since, { domain, freemail }) {
  const events = MAILED_EVENTS.map(() => "?").join(", ");
  const [column, value] = freemail ? ["freemail", 1] : ["domain", domain];
  const row = await db
    .query(
      `SELECT COUNT(*) AS n FROM signup_log
       WHERE ${column} = ? AND event IN (${events}) AND at > ?`,
    )
    .get(value, ...MAILED_EVENTS, since.toISOString());
  return row.n;
}

// How often `event` was logged since `since`.
export async function countSignupEvents(db, event, since) {
  const row = await db
    .query(`SELECT COUNT(*) AS n FROM signup_log WHERE event = ? AND at > ?`)
    .get(event, since.toISOString());
  return row.n;
}

const DAY = 24 * 60 * 60 * 1000;
// The calendar day of an instant in DISPLAY_TIME_ZONE, as YYYY-MM-DD.
const calendarDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: DISPLAY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format;

// How often `event` was logged on each of the `days` calendar days in
// DISPLAY_TIME_ZONE up to the one of `now`, oldest first, by YYYY-MM-DD.
export async function countSignupEventsPerDay(db, event, now, days) {
  const today = Date.parse(calendarDay(now));
  const list = Array.from({ length: days }, (_, n) =>
    new Date(today - (days - 1 - n) * DAY).toISOString().slice(0, 10),
  );
  // A day earlier than the first day's UTC midnight covers every offset.
  const rows = await db
    .query(`SELECT at FROM signup_log WHERE event = ? AND at >= ?`)
    .all(event, new Date(Date.parse(list[0]) - DAY).toISOString());
  const counts = new Map();
  for (const { at } of rows) {
    const day = calendarDay(new Date(at));
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return list.map((day) => ({ day, count: counts.get(day) ?? 0 }));
}

// Newest first, as the admin reads it. `network` and `agent` are the first
// four characters of the network's and the user agent's hash: enough to see
// rows from the same source, too short to look one up.
export async function listSignupLog(db, { limit = 50, offset = 0 } = {}) {
  const { total } = await db
    .query(`SELECT COUNT(*) AS total FROM signup_log`)
    .get();
  const rows = await db
    .query(
      `SELECT id, at, event, reason, domain,
              substr(net_hash, 1, 4) AS network, substr(ua_hash, 1, 4) AS agent
       FROM signup_log ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(Math.min(Math.max(1, limit), 100), Math.max(0, offset));
  return { total, rows };
}

export async function purgeSignupLog(db, before) {
  const res = await db
    .query(`DELETE FROM signup_log /* public-neutral */ WHERE at < ?`)
    .run(before.toISOString());
  return res?.changes ?? 0;
}
