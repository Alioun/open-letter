// What the mail providers report about mail already sent: hard bounces and
// complaints. Resend's and Scaleway's webhook bodies (server/webhooks.js
// checks their signatures) become one event shape,
//
//   {eventId, provider, kind: "hard-bounce" | "complaint", messageId,
//    address, at}
//
// and applyFeedback applies each. `messageId` is the id the provider gave the
// mail when it took it, which email_attempts keeps with the mail's kind and
// mailing. Soft bounces and deferrals are no events: the providers retry and
// report a lasting failure as a hard bounce.
//
// - Hard bounce: the mailbox gets an "undeliverable" entry in the erasure
//   log, keyed like the signing block list, and the mail service sends it
//   nothing more. Its pending sign-up goes, its newsletter subscription ends.
//   A confirmed signature stays, and signing stays open.
// - Complaint about a confirmation mail: counts as a "Nicht ich" press
//   (server/not-me.js), logged as `complaint`, toward the hold-all.
// - Complaint about any other mail: the subscription ends and the mailbox
//   gets the "undeliverable" entry. A confirmed signature stays.
//
// Every event is logged in feedback_events, without the address, so a
// repeated delivery changes nothing and the campaign pause can count.
import { canonicalMailbox, emailHmac } from "../db/email-identity.js";
import {
  DISCARD_PENDING,
  NEWSLETTER_OPT_OUT,
  UNDELIVERABLE,
  recordErasure,
  recordErasureHmac,
} from "../db/erasure-log.js";
import { discardPendingSignups } from "../db/erasure.js";
import { pressNotMe } from "./not-me.js";

const DAY = 24 * 60 * 60 * 1000;
// Longer than the campaign pause's 7-day window and Resend's retries.
export const FEEDBACK_RETENTION_MS = 30 * DAY;

// The mail kinds a "Nicht ich" press could have come from: the mails the
// sign-up form sends.
const CONFIRMATION_KINDS = new Set(["verification", "already-signed"]);

const TEM_HARD_BOUNCES = new Set([
  "email_dropped",
  "email_mailbox_not_found",
  "email_spam",
]);

const text = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function shape(eventId, provider, kind, messageId, address, at) {
  const when = new Date(at);
  if (!text(address) || Number.isNaN(when.getTime())) return null;
  return {
    eventId,
    provider,
    kind,
    messageId: text(messageId),
    address: text(address),
    at: when,
  };
}

// A Resend event, delivered under the Svix id `deliveryId`, or null.
// `email.bounced` is a permanent bounce by definition. A bounce of another
// type is taken as soft.
export function normalizeResend(body, deliveryId) {
  const data = body?.data;
  const kind =
    body?.type === "email.complained"
      ? "complaint"
      : body?.type === "email.bounced" &&
          (data?.bounce?.type ?? "Permanent") === "Permanent"
        ? "hard-bounce"
        : null;
  if (!kind || !text(deliveryId)) return null;
  return shape(
    `resend:${deliveryId}`,
    "resend",
    kind,
    data?.email_id,
    Array.isArray(data?.to) ? data.to[0] : data?.to,
    body.created_at,
  );
}

// A Scaleway TEM event, the JSON inside a Topics and Events message, or null.
// TEM reports no complaints.
export function normalizeScaleway(body) {
  if (!TEM_HARD_BOUNCES.has(body?.type) || !text(body.id)) return null;
  return shape(
    `scaleway:${body.id}`,
    "scaleway",
    "hard-bounce",
    body.email_id,
    body.email_to,
    body.created_at,
  );
}

async function endSubscription(db, address) {
  const rows = await db
    .query(
      `UPDATE signers SET newsletter = 0
       WHERE lower(trim(email)) = lower(trim(?)) AND newsletter = 1
       RETURNING email`,
    )
    .all(address);
  for (const row of rows) await recordErasure(db, row.email, NEWSLETTER_OPT_OUT);
}

// Applies one event inside the caller's transaction. Returns whether it was
// new and whether it started a hold-all.
export async function applyFeedback(db, event, now = new Date()) {
  const attempt = event.messageId
    ? await db
        .query(
          `SELECT mail_kind, mailing FROM email_attempts
           WHERE provider_message_id = ? LIMIT 1`,
        )
        .get(event.messageId)
    : null;
  const mailKind = attempt?.mail_kind ?? null;
  const mailing = attempt?.mailing ?? null;
  const inserted = await db
    .query(
      `INSERT INTO feedback_events /* public-neutral */
         (event_id, provider, kind, mail_kind, mailing, at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    )
    .run(
      event.eventId,
      event.provider,
      event.kind,
      mailKind,
      mailing,
      now.toISOString(),
    );
  if (!inserted.changes)
    return { applied: false, holdAllStarted: false };

  const subject = emailHmac(canonicalMailbox(event.address));
  let holdAllStarted = false;
  if (event.kind === "complaint" && CONFIRMATION_KINDS.has(mailKind)) {
    ({ holdAllStarted } = await pressNotMe(subject, now, {
      event: "complaint",
      address: event.address,
    }));
  } else {
    if (event.kind === "hard-bounce") {
      await discardPendingSignups(db, subject);
      await recordErasureHmac(db, subject, DISCARD_PENDING, now);
    }
    await endSubscription(db, event.address);
    await recordErasureHmac(db, subject, UNDELIVERABLE, now);
  }
  return { applied: true, holdAllStarted };
}

// Whether the mail service may not send to `address` any more.
export async function isUndeliverable(db, address) {
  return Boolean(
    await db
      .query(`SELECT 1 FROM erasure_log WHERE email_hmac = ? AND kind = ?`)
      .get(emailHmac(canonicalMailbox(address)), UNDELIVERABLE),
  );
}

export async function purgeFeedbackEvents(db, now = new Date()) {
  const res = await db
    .query(`DELETE FROM feedback_events /* public-neutral */ WHERE at < ?`)
    .run(new Date(now.getTime() - FEEDBACK_RETENTION_MS).toISOString());
  return res?.changes ?? 0;
}
