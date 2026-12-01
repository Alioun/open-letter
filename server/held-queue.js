// The held queue: sign-ups whose confirmation mail a limit held
// (server/signup-guard.js), in the groups the guard put them in. The team
// reviews one group at a time and releases or discards it. A group nobody
// decides on runs out with its sign-ups (deleteExpiredUnverifiedSigners).
//
// Release queues the group's mails paced per recipient domain and skips the
// limits. Each released sign-up keeps its token and waits for its mail until
// the planned send time plus privacy.emailJobRetentionHours. The planned time
// counts as its last sign-up mail until the mail goes out, and the time it
// goes out from then on, so a repeated sign-up within that day gets no
// second mail. Discard deletes the sign-ups and sends nothing.
//
// A released mail waits with its planned send time in release_planned_at.
// Before it is sent, the worker claims its domain's slot in release_pacing,
// so mails that fall due at once, after downtime or from two releases, still
// go out RELEASE_GAP_MS apart. Release plans new mails after the domain's
// last claim and after every released mail still waiting, overdue ones too.
// Each released mail that goes out is logged as `release-sent`.
import cfg from "../config/letter.config.js";
import { ABUSE_LIMITS } from "../config/abuse.js";
import { heldGroupLabel } from "../config/held-groups.js";
import { resolvePrivacy } from "../config/privacy.js";
import { MAILED_EVENTS } from "../config/signup-events.js";
import { db } from "../db/connection.js";
import { recordSignupEvent } from "../db/signup-log.js";
import { getAbuseSettings, registrableDomain } from "./abuse-settings.js";
import { DeliveryDeferred } from "./email-setup.js";
import { getHoldAll } from "./hold-all.js";

const HOUR = 60 * 60 * 1000;
const privacy = resolvePrivacy(cfg);

// Released mails per recipient domain and hour, spaced evenly. Mails a gap
// apart never put more than RELEASE_PER_DOMAIN_HOUR into one rolling hour.
export const RELEASE_PER_DOMAIN_HOUR = 100;
const RELEASE_GAP_MS = HOUR / RELEASE_PER_DOMAIN_HOUR;
// While a released mail is with the mail service, its claim lies this far
// ahead, so no other mail of the domain goes out before it finishes. A
// process that dies mid-send blocks the domain no longer than this.
const IN_FLIGHT_MS = 15 * 60 * 1000;
// The review and the alert warn about sign-ups that run out this soon.
export const EXPIRY_WARNING_MS = 12 * HOUR;
const SAMPLE_NAMES = 8;

const domainOf = (email) =>
  registrableDomain(email.slice(email.lastIndexOf("@") + 1));

// The held sign-ups that have not run out, oldest first. A decision's
// `group` and `through` narrow them to one group as the admin saw it:
// sign-ups held after `through` are not part of the decision.
async function heldSignups(now, decision) {
  const narrow = decision ? "AND held_group = ? AND held_at <= ?" : "";
  const rows = await db
    .query(
      `SELECT id, name, email, held_reason, held_group, held_at, mail_wait_until
       FROM signers
       WHERE held_at IS NOT NULL AND verified = 0 AND mail_wait_until > ?
         ${narrow}
       ORDER BY held_at, id`,
    )
    .all(
      now.toISOString(),
      ...(decision ? [decision.group, decision.through.toISOString()] : []),
    );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    domain: domainOf(row.email),
    reason: row.held_reason,
    group: row.held_group,
    heldAt: new Date(row.held_at),
    endsAt: new Date(row.mail_wait_until),
  }));
}

// When the last released mail to each domain goes out: after the domain's
// last claim of the hour, its mails still waiting follow a gap apart, the
// overdue ones from now. A mail waits until it goes out, its sign-up is
// confirmed or deleted, or it runs out.
async function plannedSends(now) {
  const claimed = await db
    .query(`SELECT domain, sent_at FROM release_pacing WHERE sent_at > ?`)
    .all(new Date(now.getTime() - HOUR).toISOString());
  const waiting = await db
    .query(
      `SELECT email, release_planned_at AS at FROM signers
       WHERE release_planned_at IS NOT NULL AND verified = 0
         AND mail_wait_until > ?
       ORDER BY release_planned_at`,
    )
    .all(now.toISOString());
  // A claim ahead of now is a mail with the mail service right now.
  const latest = new Map(
    claimed.map((row) => [
      row.domain,
      Math.min(Date.parse(row.sent_at), now.getTime()),
    ]),
  );
  for (const row of waiting) {
    const domain = domainOf(row.email);
    const after = latest.get(domain);
    latest.set(
      domain,
      Math.max(
        Date.parse(row.at),
        now.getTime(),
        after == null ? -Infinity : after + RELEASE_GAP_MS,
      ),
    );
  }
  return latest;
}

// A send time for each sign-up: mails to one domain go out RELEASE_GAP_MS
// apart, after those sent or planned already.
export function planRelease(signups, planned, now) {
  const next = new Map();
  return signups.map((signup) => {
    const after = planned.get(signup.domain);
    const at =
      next.get(signup.domain) ??
      Math.max(
        now.getTime(),
        after == null ? -Infinity : after + RELEASE_GAP_MS,
      );
    next.set(signup.domain, at + RELEASE_GAP_MS);
    return { ...signup, sendAt: new Date(at) };
  });
}

const lastSendAt = (plan) =>
  plan.length
    ? new Date(Math.max(...plan.map((signup) => signup.sendAt.getTime())))
    : null;

// Which rows of the sign-up log speak about a group: its held sign-ups and
// the mails that went out to the same recipients.
function logScope(key) {
  if (key.startsWith("domain:"))
    return {
      held: ["domain = ?", key.slice(7)],
      sent: ["domain = ?", key.slice(7)],
    };
  if (key === "freemail")
    return { held: ["reason = 'freemail-total'"], sent: ["freemail = 1"] };
  // Held while every mail was held: what went out to anyone meanwhile.
  if (key === "hold-all")
    return { held: ["reason = 'hold-all'"], sent: ["1 = 1"] };
  return { held: ["reason = ?", key], sent: null };
}

const MAILED = MAILED_EVENTS.map(() => "?").join(", ");

// What the log says about a group since the hour before its first hold: how
// many mails went out before the limit held the rest, from how many networks
// the held sign-ups came, and how many recipients pressed "Nicht ich".
async function logEvidence(key, since) {
  const { held, sent } = logScope(key);
  const [heldWhere, ...heldArgs] = held;
  const { networks } = await db
    .query(
      `SELECT COUNT(DISTINCT net_hash) AS networks FROM signup_log
       WHERE event = 'held' AND at >= ? AND ${heldWhere}`,
    )
    .get(since.toISOString(), ...heldArgs);
  if (!sent) return { sent: null, networks, notMe: null };
  const [sentWhere, ...sentArgs] = sent;
  const row = await db
    .query(
      `SELECT COUNT(*) FILTER (WHERE event IN (${MAILED})) AS sent,
              COUNT(*) FILTER (WHERE event = 'not-me') AS "notMe"
       FROM signup_log WHERE at >= ? AND ${sentWhere}`,
    )
    .get(...MAILED_EVENTS, since.toISOString(), ...sentArgs);
  return { sent: row.sent, networks, notMe: row.notMe };
}

// Held sign-ups per hour, from the hour of the first to that of the last.
function hourly(signups) {
  const start = Math.floor(signups[0].heldAt.getTime() / HOUR) * HOUR;
  const counts = new Map();
  for (const signup of signups) {
    const hour = Math.floor(signup.heldAt.getTime() / HOUR) * HOUR;
    counts.set(hour, (counts.get(hour) ?? 0) + 1);
  }
  const end = Math.max(...counts.keys());
  const hours = [];
  for (let hour = start; hour <= end; hour += HOUR)
    hours.push({
      at: new Date(hour).toISOString(),
      count: counts.get(hour) ?? 0,
    });
  return hours;
}

function byDomain(signups) {
  const counts = new Map();
  for (const { domain } of signups)
    counts.set(domain, (counts.get(domain) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

const mostCommon = (values) => {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
};

const groupBy = (signups) => {
  const groups = new Map();
  for (const signup of signups) {
    if (!groups.has(signup.group)) groups.set(signup.group, []);
    groups.get(signup.group).push(signup);
  }
  return groups;
};

// The queue as the review shows it: each group with its evidence, oldest
// first, the totals the banner and the alert mail name, and the hold-all
// while it is on (server/hold-all.js).
export async function listHeldGroups(now = new Date()) {
  const signups = await heldSignups(now);
  const planned = await plannedSends(now);
  const soon = now.getTime() + EXPIRY_WARNING_MS;
  const groups = [];
  for (const [key, members] of groupBy(signups)) {
    const first = members[0].heldAt;
    const domains = byDomain(members);
    groups.push({
      key,
      label: heldGroupLabel(key),
      reason: mostCommon(members.map((signup) => signup.reason)),
      count: members.length,
      from: first.toISOString(),
      // The last hold: the decision covers the group up to here.
      through: members.at(-1).heldAt.toISOString(),
      firstEndsAt: new Date(
        Math.min(...members.map((signup) => signup.endsAt.getTime())),
      ).toISOString(),
      expiringSoon: members.filter((signup) => signup.endsAt <= soon).length,
      hourly: hourly(members),
      domains: domains.length > 1 ? domains : null,
      names: members.slice(0, SAMPLE_NAMES).map((signup) => signup.name),
      releaseEndsAt: lastSendAt(
        planRelease(members, planned, now),
      ).toISOString(),
      ...(await logEvidence(key, new Date(first.getTime() - HOUR))),
    });
  }
  const { settings } = await getAbuseSettings(db);
  return {
    total: signups.length,
    expiringSoon: signups.filter((signup) => signup.endsAt <= soon).length,
    groups,
    // The limits the reasons name, without the freemail list and the alert
    // recipient.
    limits: Object.fromEntries(ABUSE_LIMITS.map((key) => [key, settings[key]])),
    holdAll: await getHoldAll(db, now),
  };
}

async function logDecision(event, signups, now) {
  const { settings } = await getAbuseSettings(db);
  for (const signup of signups)
    await recordSignupEvent(db, {
      event,
      reason: signup.reason,
      domain: signup.domain,
      freemail: settings.freemail.includes(signup.domain),
      at: now,
    });
}

// Releases the group as the admin saw it. `queueEmail(kind, args, {at})`
// queues a mail for later; call inside durableWork.run. Returns how many
// mails were queued and when the last goes out.
export async function releaseHeldGroup(
  { group, through, baseUrl, now = new Date() },
  { queueEmail },
) {
  const plan = planRelease(
    await heldSignups(now, { group, through }),
    await plannedSends(now),
    now,
  );
  for (const signup of plan) {
    await db
      .query(
        `UPDATE signers /* public-neutral */
         SET held_reason = NULL, held_group = NULL, held_at = NULL,
             mail_wait_until = ?1, last_signup_mail_at = ?2,
             release_planned_at = ?2
         WHERE id = ?3`,
      )
      .run(
        new Date(
          signup.sendAt.getTime() + privacy.emailJobRetentionS * 1000,
        ).toISOString(),
        signup.sendAt.toISOString(),
        signup.id,
      );
    await queueEmail(
      "verification",
      { signerId: signup.id, baseUrl, released: true },
      { at: signup.sendAt },
    );
  }
  await logDecision("released", plan, now);
  return { count: plan.length, lastSendAt: lastSendAt(plan)?.toISOString() };
}

// Deletes the group's sign-ups as the admin saw them. Nothing is sent and
// nothing blocked, so the people can sign again. Returns how many.
export async function discardHeldGroup({ group, through, now = new Date() }) {
  const signups = await heldSignups(now, { group, through });
  for (const signup of signups)
    await db
      .query(`DELETE FROM signers WHERE id = ? AND held_at IS NOT NULL`)
      .run(signup.id);
  await logDecision("discarded", signups, now);
  return { count: signups.length };
}

// Sends a released mail through `send`, which calls noteReleasedMail once
// the mail service takes it. The mail claims its domain's slot first, in
// one statement, so no two workers or processes take the same slot. The
// claim holds the domain while the mail is in flight, renewed for as long as
// the send lasts, and then counts from when the send finished. It stays when the send fails or its acceptance is
// not recorded, which only makes the next mail wait longer. While the last
// claim is younger than RELEASE_GAP_MS, the mail waits for its turn instead.
export async function sendReleasedMail(email, send) {
  const domain = domainOf(email);
  const now = Date.now();
  const claim = new Date(now + IN_FLIGHT_MS).toISOString();
  await db
    .query(`DELETE FROM release_pacing /* public-neutral */ WHERE sent_at < ?`)
    .run(new Date(now - HOUR).toISOString());
  const { changes } = await db
    .query(
      `INSERT INTO release_pacing /* public-neutral */ (domain, sent_at)
       VALUES (?1, ?2)
       ON CONFLICT (domain) DO UPDATE SET sent_at = excluded.sent_at
       WHERE sent_at <= ?3`,
    )
    .run(domain, claim, new Date(now - RELEASE_GAP_MS).toISOString());
  if (!changes) {
    const { sent_at } = await db
      .query(`SELECT sent_at FROM release_pacing WHERE domain = ?`)
      .get(domain);
    // A mail in flight usually finishes within seconds: look again after
    // one gap at most.
    const wait = Math.min(
      Date.parse(sent_at) + RELEASE_GAP_MS - Date.now(),
      RELEASE_GAP_MS,
    );
    throw new DeliveryDeferred(
      "release-pacing",
      Math.max(1, Math.ceil(wait / 1000)),
    );
  }
  // Moves this mail's claim to `at` while the row still holds it.
  let held = claim;
  const restamp = async (at) => {
    const { changes } = await db
      .query(
        `UPDATE release_pacing /* public-neutral */ SET sent_at = ?
         WHERE domain = ? AND sent_at = ?`,
      )
      .run(at, domain, held);
    if (changes) held = at;
  };
  // A send can outlast IN_FLIGHT_MS (an SMTP timeout counts only silence),
  // so the claim moves ahead while this process still waits on it.
  let renewing = Promise.resolve();
  const renewal = setInterval(() => {
    renewing = renewing
      .then(() => restamp(new Date(Date.now() + IN_FLIGHT_MS).toISOString()))
      .catch(() => {});
  }, IN_FLIGHT_MS / 3);
  renewal.unref?.();
  try {
    return await send();
  } finally {
    clearInterval(renewal);
    await renewing;
    await restamp(new Date().toISOString());
  }
}

// The mail service took a released sign-up's mail at `at`: log it, pace the
// domain's next mail from then, and start the address's day from then. The
// mail no longer waits. Recording the same mail again changes nothing.
export async function noteReleasedMail(signerId, at) {
  const signer = await db
    .query(`SELECT email FROM signers WHERE id = ?`)
    .get(signerId);
  if (!signer) return;
  const domain = domainOf(signer.email);
  const { settings } = await getAbuseSettings(db);
  await recordSignupEvent(db, {
    event: "release-sent",
    domain,
    freemail: settings.freemail.includes(domain),
    at,
    once: true,
  });
  await db
    .query(
      `INSERT INTO release_pacing /* public-neutral */ (domain, sent_at)
       VALUES (?1, ?2)
       ON CONFLICT (domain) DO UPDATE SET sent_at = MAX(sent_at, excluded.sent_at)`,
    )
    .run(domain, at.toISOString());
  await db
    .query(
      `UPDATE signers /* public-neutral */
       SET release_planned_at = NULL,
           last_signup_mail_at = MAX(COALESCE(last_signup_mail_at, ?1), ?1)
       WHERE id = ?2`,
    )
    .run(at.toISOString(), signerId);
}

const count = (n, one, many) =>
  `${n.toLocaleString("de-DE")} ${n === 1 ? one : many}`;

// The hourly alert mail while anything is held: how many mails wait, in
// which groups, and how many sign-ups run out within EXPIRY_WARNING_MS.
// `queue` is what listHeldGroups returns.
export function heldAlertMail(queue, reviewUrl) {
  const groups = queue.groups
    .map((group) => `${group.label} (${group.count.toLocaleString("de-DE")})`)
    .join(", ");
  return {
    subject: `${count(queue.total, "Bestätigungsmail", "Bestätigungsmails")} zurückgehalten`,
    paragraphs: [
      `${count(queue.total, "Bestätigungsmail wartet", "Bestätigungsmails warten")} auf deine Entscheidung: ${groups}.`,
      queue.expiringSoon
        ? `${count(queue.expiringSoon, "Anmeldung läuft", "Anmeldungen laufen")} in den nächsten 12 Stunden ab. Entscheidest du bis dahin nicht, werden sie gelöscht.`
        : "In den nächsten 12 Stunden läuft keine Anmeldung ab.",
      queue.holdAll &&
        "Alle neuen Bestätigungsmails werden angehalten, weil Empfänger „Nicht ich“ gemeldet oder Bestätigungsmails als Spam markiert haben.",
      `Prüfen und entscheiden: ${reviewUrl}`,
      "Diese Mail kommt jede Stunde, solange Bestätigungsmails zurückgehalten werden.",
    ].filter(Boolean),
  };
}
