// Hold-all: while recipients report that they never signed, by "Nicht ich"
// or by marking the confirmation mail as spam, the sign-up
// guard holds every new confirmation mail in the group "hold-all"
// (server/signup-guard.js). It starts once the events in HOLD_ALL_EVENTS
// reach the "Nicht ich" alert limit (notMePerHour) within a rolling hour,
// and ends by itself HOLD_ALL_QUIET_MS after the last such event, or when an
// admin ends it. Mails held during it stay held until the team decides.
//
// The events are counted in the sign-up log, so a restart forgets nothing.
// The state lives under the app_settings key "abuse:hold-all": while on,
// `{startedAt, lastEventAt, alertedAt}`, and after an admin ended it,
// `{endedAt}`, so the events before the end cannot start it again.
// `alertedAt` is set once the mail service took the hold-all's alert.
//
// Every function takes the connection and runs inside the caller's
// transaction.
import { HOLD_ALL_EVENTS } from "../config/signup-events.js";
import { DISPLAY_TIME_ZONE } from "../config/time-zone.js";
import { getAbuseSettings } from "./abuse-settings.js";

const KEY = "abuse:hold-all";
const HOUR = 60 * 60 * 1000;
export const HOLD_ALL_QUIET_MS = 24 * HOUR;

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

const isOn = (state, now) =>
  Boolean(state.startedAt) &&
  now.getTime() < Date.parse(state.lastEventAt) + HOLD_ALL_QUIET_MS;

async function countEvents(db, since) {
  const kinds = HOLD_ALL_EVENTS.map(() => "?").join(", ");
  const row = await db
    .query(
      `SELECT COUNT(*) AS n FROM signup_log
       WHERE event IN (${kinds}) AND at > ?`,
    )
    .get(...HOLD_ALL_EVENTS, since.toISOString());
  return row.n;
}

// The hold-all in effect at `now`, or null: since when, the last event,
// whether its alert went out, when it ends by itself and how many events led
// to it and came since.
export async function getHoldAll(db, now = new Date()) {
  const state = await readState(db);
  if (!isOn(state, now)) return null;
  return {
    since: state.startedAt,
    lastEventAt: state.lastEventAt,
    alerted: Boolean(state.alertedAt),
    endsAt: new Date(
      Date.parse(state.lastEventAt) + HOLD_ALL_QUIET_MS,
    ).toISOString(),
    events: await countEvents(db, new Date(Date.parse(state.startedAt) - HOUR)),
  };
}

// An event of HOLD_ALL_EVENTS was just logged at `now`. While the hold-all
// is on, it moves the end; otherwise it may start it. Returns "started" when
// it did, else null.
export async function noteHoldAllEvent(db, now = new Date()) {
  const state = await readState(db);
  if (isOn(state, now)) {
    await writeState(db, { ...state, lastEventAt: now.toISOString() }, now);
    return null;
  }
  const since = Math.max(
    now.getTime() - HOUR,
    state.endedAt ? Date.parse(state.endedAt) : 0,
  );
  const { settings } = await getAbuseSettings(db);
  if ((await countEvents(db, new Date(since))) < settings.notMePerHour)
    return null;
  await writeState(
    db,
    { startedAt: now.toISOString(), lastEventAt: now.toISOString() },
    now,
  );
  return "started";
}

// "Stopp beenden" in the admin. Returns whether a hold-all was on.
export async function endHoldAll(db, now = new Date()) {
  if (!isOn(await readState(db), now)) return false;
  await writeState(db, { endedAt: now.toISOString() }, now);
  return true;
}

// The alert for the hold-all that started at `since` goes out only while
// that hold-all is on. The mail service asks again right before it sends, so
// an alert that waited for its turn does not announce a hold already ended.
export async function holdAllStillOn(db, since, now = new Date()) {
  return (await getHoldAll(db, now))?.since === since;
}

// The mail service took the alert for the hold-all that started at `since`
// at `at`. Recorded in the state, so no later run sends it again, however
// long the hold-all lasts. One statement that sets only `alertedAt`, so an
// admin's end or a press running at the same time keeps its own write.
export async function noteHoldAllAlerted(db, since, at) {
  const now = new Date(at).toISOString();
  await db
    .query(
      `UPDATE app_settings /* public-neutral */
       SET value = json_set(value, '$.alertedAt', ?), updated_at = ?
       WHERE key = ? AND value ->> '$.startedAt' = ?
         AND value ->> '$.alertedAt' IS NULL`,
    )
    .run(now, now, KEY, since);
}

// How long the alert job keeps trying. A failure a later try can fix, such
// as a provider error, only delays it until then. A hold-all that lasts
// longer gets its alert from the hourly held-alert task.
export const HOLD_ALL_ALERT_EXPIRES_S = HOLD_ALL_QUIET_MS / 1000;

const time = (value) =>
  new Date(value).toLocaleString("de-DE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: DISPLAY_TIME_ZONE,
  });

// The mail to the alert recipient when a hold-all starts.
export function holdAllAlertMail(holdAll, reviewUrl) {
  return {
    subject: "Alle Bestätigungsmails angehalten",
    paragraphs: [
      `${holdAll.events.toLocaleString("de-DE")} Empfänger haben innerhalb einer Stunde „Nicht ich“ gemeldet oder eine Bestätigungsmail als Spam markiert. Deshalb hält der Server seit ${time(holdAll.since)} Uhr jede neue Bestätigungsmail zurück.`,
      `Der Stopp endet von selbst 24 Stunden nach der letzten Meldung, frühestens am ${time(holdAll.endsAt)} Uhr. Du kannst ihn im Admin auch früher beenden. Zurückgehaltene Mails bleiben liegen, bis du sie freigibst oder löschst.`,
      `Prüfen und entscheiden: ${reviewUrl}`,
    ],
  };
}
