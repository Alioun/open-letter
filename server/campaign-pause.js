// The campaign pause: while recipients complain about mail or a campaign's
// addresses bounce, the mailer defers every campaign and meeting mailing
// (createMailer in server/email-setup.js). Two causes start it, each counted
// in feedback_events, so a restart forgets nothing:
//
// - complaints: in the last 7 days, at least COMPLAINTS_MIN complaints about
//   mail other than confirmation mails, and at least COMPLAINT_RATE of the
//   campaign and meeting mails sent in that window (mailing_deliveries).
// - bounces: one mailing's hard bounces reach BOUNCE_RATE of its mails.
//
// Each cause ends by itself PAUSE_QUIET_MS after its last event, or when an
// admin ends the pause. The state lives under the app_settings key
// "feedback:campaign-pause": `{complaints, bounces}` for the causes on, each
// with `startedAt` and `lastEventAt`, and `endedAt` once an admin ended it,
// so the events before the end cannot start it again.
//
// Every function takes the connection and runs inside the caller's
// transaction.
import { CONFIRMATION_MAIL_KINDS } from "../config/signup-events.js";
import { reportsComplaints } from "./webhook-setup.js";

const KEY = "feedback:campaign-pause";
const HOUR = 60 * 60 * 1000;
export const PAUSE_QUIET_MS = 24 * HOUR;
export const COMPLAINT_WINDOW_MS = 7 * 24 * HOUR;
export const COMPLAINTS_MIN = 3;
export const COMPLAINT_RATE = 0.001;
export const BOUNCE_RATE = 0.04;
// The mail kinds whose hard bounces count toward their mailing's rate.
export const MAILING_KINDS = new Set(["campaign", "meeting"]);
const CAUSES = ["complaints", "bounces"];

async function readState(db) {
  const row = await db
    .query(`SELECT value FROM app_settings WHERE key = ?`)
    .get(KEY);
  return row ? JSON.parse(row.value) : {};
}

async function writeState(db, state, now) {
  await db
    .query(
      `INSERT INTO app_settings /* public-neutral */ (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE
         SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(KEY, JSON.stringify(state), now.toISOString());
}

const endsAt = (cause) => Date.parse(cause.lastEventAt) + PAUSE_QUIET_MS;
const isOn = (cause, now) => Boolean(cause) && now.getTime() < endsAt(cause);
const iso = (ms) => new Date(ms).toISOString();

async function count(db, sql, ...args) {
  return (await db.query(sql).get(...args)).n;
}

// Mail of campaign and meeting mailings that the provider took, first
// tried after `since`. email_attempts marks it delivered in the transaction
// that stores its provider id, so before any event can name it. Its first
// try counts: an admin's settling of unclear mail moves `updated_at`, and the
// replay after it writes mailing_deliveries with the day of settling. Mail
// from before email_attempts kept the mailing does not count, so for a week
// after that version the complaint rule may pause sooner.
function sentSince(db, since) {
  return count(
    db,
    `SELECT COUNT(*) AS n FROM email_attempts
     WHERE status = 'delivered' AND mailing IS NOT NULL AND created_at > ?`,
    since,
  );
}

// Mail of `mailing` that the provider took. email_attempts keeps it when a
// meeting's new generation clears mailing_deliveries, and mailing_deliveries
// counts mail from before email_attempts kept the mailing. Both undercount,
// never overcount, so the larger is the better count.
async function sentOfMailing(db, mailing) {
  return Math.max(
    await count(
      db,
      `SELECT COUNT(*) AS n FROM email_attempts
       WHERE status = 'delivered' AND mailing = ?`,
      mailing,
    ),
    await count(
      db,
      `SELECT COUNT(*) AS n FROM mailing_deliveries WHERE mailing = ?`,
      mailing,
    ),
  );
}

async function complaintsRate(db, state, now) {
  const since = iso(
    Math.max(
      now.getTime() - COMPLAINT_WINDOW_MS,
      state.endedAt ? Date.parse(state.endedAt) : 0,
    ),
  );
  const kinds = CONFIRMATION_MAIL_KINDS.map(() => "?").join(", ");
  const complaints = await count(
    db,
    `SELECT COUNT(*) AS n FROM feedback_events
     WHERE kind = 'complaint' AND at > ? AND pending_message_id IS NULL
       AND (mail_kind IS NULL OR mail_kind NOT IN (${kinds}))`,
    since,
    ...CONFIRMATION_MAIL_KINDS,
  );
  const sent = await sentSince(db, since);
  const over =
    complaints >= COMPLAINTS_MIN && complaints >= COMPLAINT_RATE * sent;
  return over ? { complaints, sent } : null;
}

async function bounceRate(db, state, mailing) {
  const bounces = await count(
    db,
    `SELECT COUNT(*) AS n FROM feedback_events
     WHERE kind = 'hard-bounce' AND mailing = ? AND at > ?`,
    mailing,
    state.endedAt ?? "",
  );
  // Every bounced mail went out, also one whose attempt the delivery log
  // purge has dropped.
  const sent = Math.max(bounces, await sentOfMailing(db, mailing));
  return bounces > 0 && bounces >= BOUNCE_RATE * sent
    ? { mailing, bounces, sent }
    : null;
}

// A feedback event was just logged at `now`: a complaint about mail other
// than a confirmation mail, or a hard bounce of `mailing` (null when the
// mail belongs to no campaign or meeting mailing). While its cause is on, it
// moves that cause's end; otherwise it may start it. Returns whether it
// started the pause.
export async function noteCampaignFeedback(db, { kind, mailing }, now) {
  const cause = kind === "complaint" ? "complaints" : "bounces";
  if (cause === "bounces" && !mailing) return false;
  const state = await readState(db);
  const wasOn = CAUSES.some((c) => isOn(state[c], now));
  if (isOn(state[cause], now)) {
    state[cause].lastEventAt = now.toISOString();
    await writeState(db, state, now);
    return false;
  }
  const over =
    cause === "complaints"
      ? await complaintsRate(db, state, now)
      : await bounceRate(db, state, mailing);
  if (!over) return false;
  state[cause] = {
    startedAt: now.toISOString(),
    lastEventAt: now.toISOString(),
    ...over,
  };
  await writeState(db, state, now);
  return !wasOn;
}

// A List-Unsubscribe click on a mail of `mailKind` that `provider` sent.
// Where the provider reports no complaints, the click stands in for one: it
// is logged in feedback_events and counted like a complaint. Returns whether
// it started the pause.
export async function recordListUnsubscribe(db, { provider, mailKind }, now) {
  if (reportsComplaints(provider)) return false;
  await db
    .query(
      `INSERT INTO feedback_events /* public-neutral */
         (event_id, provider, kind, mail_kind, mailing, at)
       VALUES (?, ?, 'complaint', ?, NULL, ?)`,
    )
    .run(
      `list-unsubscribe:${crypto.randomUUID()}`,
      provider ?? "none",
      mailKind,
      now.toISOString(),
    );
  return noteCampaignFeedback(db, { kind: "complaint" }, now);
}

// The pause in effect at `now`, or null: since when, when it ends by itself
// and each cause on, with its counts at its start.
export async function getCampaignPause(db, now = new Date()) {
  const state = await readState(db);
  const causes = CAUSES.filter((c) => isOn(state[c], now)).map((c) => ({
    cause: c,
    since: state[c].startedAt,
    ...state[c],
    endsAt: iso(endsAt(state[c])),
  }));
  if (!causes.length) return null;
  for (const cause of causes) delete cause.startedAt;
  return {
    since: causes.map((c) => c.since).sort()[0],
    endsAt: causes.map((c) => c.endsAt).sort().at(-1),
    causes,
  };
}

export async function campaignsPaused(db, now = new Date()) {
  return Boolean(await getCampaignPause(db, now));
}

// "Pause beenden" in the admin. Returns whether a pause was on.
export async function endCampaignPause(db, now = new Date()) {
  const state = await readState(db);
  if (!CAUSES.some((c) => isOn(state[c], now))) return false;
  await writeState(db, { endedAt: now.toISOString() }, now);
  return true;
}
