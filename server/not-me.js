// "Nicht ich": the link at the end of every confirmation mail, for a person
// who got the mail without signing. A press deletes the pending sign-up and
// its queued mails (erasure_log, kind DISCARD_PENDING, so a restored backup
// loses them too) and blocks the mailbox from signing (kind BLOCK_SIGNING),
// so later sign-ups for it send nothing. A confirmed signature stays. Only
// the admin's "Sperre aufheben" lifts the block.
//
// The link carries a stateless token: the mailbox's block key, which is the
// keyed hash the block list stores (db/email-identity.js), and an expiry,
// both signed with a key derived from DATABASE_ENCRYPTION_KEY. It holds no
// address and still works after the pending sign-up was purged.
//
// Each press is logged as `not-me` with the recipient's domain, when the
// sign-up still shows it, and counts toward the hold-all (server/hold-all.js).
import { createHmac, timingSafeEqual } from "node:crypto";
import { langUrl } from "./email.js";
import {
  BLOCK_SIGNING,
  DISCARD_PENDING,
  recordErasureHmac,
} from "../db/erasure-log.js";
import { canonicalMailbox, emailHmac } from "../db/email-identity.js";
import { discardPendingSignups } from "../db/erasure.js";
import { recordSignupEvent } from "../db/signup-log.js";
import { db } from "../db/connection.js";
import { getAbuseSettings, registrableDomain } from "./abuse-settings.js";
import { noteHoldAllEvent } from "./hold-all.js";

export const NOT_ME_LINK_MS = 30 * 24 * 60 * 60 * 1000;
const SUBJECT_BYTES = 32;
const MAC_BYTES = 16;

function sign(body) {
  const secret = process.env.DATABASE_ENCRYPTION_KEY || "";
  if (!secret)
    throw new Error("DATABASE_ENCRYPTION_KEY is required for the not-me link");
  const key = createHmac("sha256", secret).update("not-me-link").digest();
  return createHmac("sha256", key).update(body).digest().subarray(0, MAC_BYTES);
}

export function notMeToken(email, now = Date.now()) {
  const expires = Buffer.alloc(4);
  expires.writeUInt32BE(Math.floor((Number(now) + NOT_ME_LINK_MS) / 1000));
  const body = Buffer.concat([
    Buffer.from(emailHmac(canonicalMailbox(email)), "hex"),
    expires,
  ]).toString("base64url");
  return `${body}.${sign(body).toString("base64url")}`;
}

// The block key a valid token names, or null.
export function readNotMeToken(token, now = Date.now()) {
  const [body, mac, extra] = String(token).split(".");
  if (!body || !mac || extra !== undefined) return null;
  const given = Buffer.from(mac, "base64url");
  if (given.length !== MAC_BYTES || !timingSafeEqual(given, sign(body)))
    return null;
  const bytes = Buffer.from(body, "base64url");
  if (bytes.length !== SUBJECT_BYTES + 4) return null;
  if (bytes.readUInt32BE(SUBJECT_BYTES) * 1000 <= Number(now)) return null;
  return bytes.subarray(0, SUBJECT_BYTES).toString("hex");
}

// The link in the mail and its List-Unsubscribe header: one URL, whose GET
// shows the page and whose POST blocks.
export function notMeLink(baseUrl, email, lang) {
  return langUrl(`${baseUrl}/api/nicht-ich/${notMeToken(email)}`, lang);
}

// A press for the mailbox whose block key is `subject`. Run inside
// durableWork.run. A mailbox blocked already logs and counts nothing.
// Returns whether this press blocked it and whether it started a hold-all.
// A provider's complaint about a confirmation mail (server/feedback.js) does
// the same and logs `complaint`, with the domain of the `address` it names,
// or the `domain` kept for it, on the caller's `connection`.
export async function pressNotMe(
  subject,
  now = new Date(),
  { event = "not-me", address = null, domain = null, connection = db } = {},
) {
  const pending = await discardPendingSignups(connection, subject);
  await recordErasureHmac(connection, subject, DISCARD_PENDING, now);
  const blocked = await connection
    .query(`SELECT 1 FROM erasure_log WHERE email_hmac = ? AND kind = ?`)
    .get(subject, BLOCK_SIGNING);
  if (blocked) return { blocked: false, holdAllStarted: false };
  await recordErasureHmac(connection, subject, BLOCK_SIGNING, now);
  const known = address || pending[0]?.email;
  domain ??= known ? mailboxDomain(known) : null;
  const { settings } = await getAbuseSettings(connection);
  await recordSignupEvent(connection, {
    event,
    domain,
    freemail: Boolean(domain) && settings.freemail.includes(domain),
    at: now,
  });
  return {
    blocked: true,
    holdAllStarted: (await noteHoldAllEvent(connection, now)) === "started",
  };
}

// The registrable domain of `address`, as the sign-up log keeps it.
export const mailboxDomain = (address) =>
  registrableDomain(address.slice(address.lastIndexOf("@") + 1));
