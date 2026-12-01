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
// Complaints about other mail and hard bounces of campaign and meeting
// mailings count toward the campaign pause (server/campaign-pause.js).
//
// A provider may report a mail before its send call answers, so before
// email_attempts holds the mail's provider id. Such an event keeps the id in
// `pending_message_id`. A hard bounce takes its effects at once. A complaint
// ends the subscription at once, while the address is known, and keeps the
// mailbox's block key and domain: whether the mailbox gets the lasting
// "undeliverable" entry or a "Nicht ich" press depends on its mail. While it
// waits, the mail service sends the mailbox nothing (isUndeliverable). The
// mail service stores the id and calls matchEarlyFeedback in one
// transaction, which gives the event its mail's kind and mailing and its
// remaining effects. An event that finds no mail within EARLY_FEEDBACK_MS
// stays without a mail, and a complaint then gets the "undeliverable" entry.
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
import { CONFIRMATION_MAIL_KINDS } from "../config/signup-events.js";
import { MAILING_KINDS, noteCampaignFeedback } from "./campaign-pause.js";
import { mailboxDomain, pressNotMe } from "./not-me.js";

const DAY = 24 * 60 * 60 * 1000;
// Longer than the campaign pause's 7-day window and Resend's retries.
export const FEEDBACK_RETENTION_MS = 30 * DAY;
// How long an event waits for the provider id of the mail it names. The
// mail service stores the id seconds after the provider took the mail.
export const EARLY_FEEDBACK_MS = 60 * 60 * 1000;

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

// What an event about a mail of `mailKind` in `mailing` does to the campaign
// pause. Returns whether it started the pause.
function noteForCampaigns(db, kind, mailKind, mailing, now) {
  if (kind === "complaint" && CONFIRMATION_MAIL_KINDS.includes(mailKind))
    return false;
  return noteCampaignFeedback(
    db,
    { kind, mailing: MAILING_KINDS.has(mailKind) ? mailing : null },
    now,
  );
}

// Applies one event inside the caller's transaction. Returns whether it was
// new and whether it started a hold-all or the campaign pause.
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
  const early = attempt ? null : event.messageId;
  const subject = emailHmac(canonicalMailbox(event.address));
  // An early complaint's lasting effect waits for its mail's kind.
  const keep = Boolean(early) && event.kind === "complaint";
  const inserted = await db
    .query(
      `INSERT INTO feedback_events /* public-neutral */
         (event_id, provider, kind, mail_kind, mailing, pending_message_id,
          pending_subject, pending_domain, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    )
    .run(
      event.eventId,
      event.provider,
      event.kind,
      mailKind,
      mailing,
      early,
      keep ? subject : null,
      keep ? mailboxDomain(event.address) : null,
      now.toISOString(),
    );
  if (!inserted.changes)
    return { applied: false, holdAllStarted: false, pauseStarted: false };

  let holdAllStarted = false;
  let pauseStarted = false;
  if (event.kind === "complaint" && CONFIRMATION_MAIL_KINDS.includes(mailKind)) {
    ({ holdAllStarted } = await pressNotMe(subject, now, {
      event: "complaint",
      address: event.address,
      connection: db,
    }));
  } else {
    if (event.kind === "hard-bounce") {
      await discardPendingSignups(db, subject);
      await recordErasureHmac(db, subject, DISCARD_PENDING, now);
    }
    await endSubscription(db, event.address);
    if (!keep) await recordErasureHmac(db, subject, UNDELIVERABLE, now);
    if (!early)
      pauseStarted = await noteForCampaigns(
        db,
        event.kind,
        mailKind,
        mailing,
        now,
      );
  }
  return { applied: true, holdAllStarted, pauseStarted };
}

// The mail service just stored `messageId` for a mail of `mailKind` in
// `mailing`. Events about it that came first get both. A complaint about a
// confirmation mail presses "Nicht ich" for its mailbox. Any other complaint
// gives the mailbox the "undeliverable" entry, and it and every bounce count
// toward the campaign pause. One statement takes each event off the wait, so it counts once. Runs in
// the transaction that stores the id, on `db`. Returns whether it started
// the campaign pause or a hold-all.
export async function matchEarlyFeedback(
  db,
  { messageId, mailKind, mailing },
  now = new Date(),
) {
  const started = { pauseStarted: false, holdAllStarted: false };
  if (!messageId) return started;
  const events = await db
    .query(
      `UPDATE feedback_events /* public-neutral */
       SET mail_kind = ?, mailing = ?, pending_message_id = NULL
       WHERE pending_message_id = ?
       RETURNING kind, pending_subject AS subject, pending_domain AS domain`,
    )
    .all(mailKind, mailing, messageId);
  // RETURNING gives the values after the update, so the kept key goes second.
  await db.run(
    `UPDATE feedback_events /* public-neutral */
     SET pending_subject = NULL, pending_domain = NULL
     WHERE pending_message_id IS NULL AND pending_subject IS NOT NULL`,
  );
  for (const { kind, subject, domain } of events) {
    if (kind === "complaint" && CONFIRMATION_MAIL_KINDS.includes(mailKind)) {
      if (!subject) continue;
      const pressed = await pressNotMe(subject, now, {
        event: "complaint",
        domain,
        connection: db,
      });
      if (pressed.holdAllStarted) started.holdAllStarted = true;
      continue;
    }
    if (subject) await recordErasureHmac(db, subject, UNDELIVERABLE, now);
    if (await noteForCampaigns(db, kind, mailKind, mailing, now))
      started.pauseStarted = true;
  }
  return started;
}

// Whether the mail service may not send to `address` any more, or not while
// a complaint about it waits for its mail.
export async function isUndeliverable(db, address) {
  const subject = emailHmac(canonicalMailbox(address));
  return Boolean(
    await db
      .query(
        `SELECT 1 FROM erasure_log WHERE email_hmac = ? AND kind = ?
         UNION ALL
         SELECT 1 FROM feedback_events WHERE pending_subject = ?`,
      )
      .get(subject, UNDELIVERABLE, subject),
  );
}

// Drops events past FEEDBACK_RETENTION_MS and stops the wait of events
// that found no mail within EARLY_FEEDBACK_MS. Such a complaint's mailbox
// gets the "undeliverable" entry, and the complaint counts toward the
// campaign pause from `now` on, as one about mail of no known kind. Runs
// every 5 minutes (the purge-unverified task in server/index.js).
export async function purgeFeedbackEvents(db, now = new Date()) {
  const expired = new Date(now.getTime() - EARLY_FEEDBACK_MS).toISOString();
  await db.transaction(
    async () => {
      const ended = await db
        .query(
          `UPDATE feedback_events /* public-neutral */
           SET pending_message_id = NULL
           WHERE pending_message_id IS NOT NULL AND at < ?
           RETURNING kind, pending_subject AS subject`,
        )
        .all(expired);
      let pauseStarted = false;
      for (const { kind, subject } of ended) {
        if (subject) await recordErasureHmac(db, subject, UNDELIVERABLE, now);
        if (await noteForCampaigns(db, kind, null, null, now))
          pauseStarted = true;
      }
      if (pauseStarted)
        console.warn("[feedback] campaign and meeting mailings paused");
      await db.run(
        `UPDATE feedback_events /* public-neutral */
         SET pending_subject = NULL, pending_domain = NULL
         WHERE pending_message_id IS NULL AND pending_subject IS NOT NULL`,
      );
    },
    { immediate: true },
  );
  const res = await db
    .query(`DELETE FROM feedback_events /* public-neutral */ WHERE at < ?`)
    .run(new Date(now.getTime() - FEEDBACK_RETENTION_MS).toISOString());
  return res?.changes ?? 0;
}
