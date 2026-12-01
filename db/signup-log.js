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

// `address` and `prefix` come from ipNetworks (server/client-ip.js).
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
  },
) {
  if (!(event in SIGNUP_EVENTS))
    throw new Error(`Unknown sign-up event: ${event}`);
  await db
    .query(
      `INSERT INTO signup_log /* public-neutral */
         (at, event, reason, domain, freemail, ip_hash, net_hash, ua_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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

export async function purgeSignupLog(db, before) {
  const res = await db
    .query(`DELETE FROM signup_log /* public-neutral */ WHERE at < ?`)
    .run(before.toISOString());
  return res?.changes ?? 0;
}
