// What the mail providers report back (server/feedback.js): hard bounces and
// complaints, read from Resend's and Scaleway's event bodies, and what each
// does to the address, its sign-up and its newsletter subscription.
import { beforeAll, beforeEach, expect, test } from "bun:test";
import { addVerifiedSigner, db, resetDb } from "./helpers.js";
import { canonicalMailbox, emailHmac } from "../db/email-identity.js";
import {
  BLOCK_SIGNING,
  UNDELIVERABLE,
  purgeErasureLog,
} from "../db/erasure-log.js";
import { ensureEmailAttemptSubjects } from "../db/email-attempts.js";
import {
  applyFeedback,
  normalizeResend,
  normalizeScaleway,
  purgeFeedbackEvents,
} from "../server/feedback.js";
import { getHoldAll } from "../server/hold-all.js";
import { createEmailManager } from "../server/email-setup.js";
import cfg from "../config/letter.config.js";
import resendBounced from "./fixtures/feedback/resend-bounced.json";
import resendComplained from "./fixtures/feedback/resend-complained.json";
import temDropped from "./fixtures/feedback/tem-email-dropped.json";
import temDeferred from "./fixtures/feedback/tem-email-deferred.json";

const DAY = 24 * 3600_000;

beforeAll(async () => {
  await db.run(await Bun.file("db/publishing.sql").text());
  await ensureEmailAttemptSubjects(db);
});
beforeEach(async () => {
  await resetDb();
  await db.run("DELETE FROM email_attempts; DELETE FROM feedback_events");
});

const apply = (event, now = new Date()) =>
  db.transaction(() => applyFeedback(db, event, now), { immediate: true });

let attempts = 0;
async function sent(messageId, mailKind, mailing = null) {
  await db
    .query(
      `INSERT INTO email_attempts (scope, profile_revision, provider, status,
         correlation_id, updated_at, created_at, provider_message_id,
         mail_kind, mailing)
       VALUES (?, 1, 'resend', 'delivered', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `scope-${++attempts}`,
      `corr-${attempts}`,
      new Date().toISOString(),
      new Date().toISOString(),
      messageId,
      mailKind,
      mailing,
    );
}

const entry = (email, kind) =>
  db
    .query(`SELECT 1 FROM erasure_log WHERE email_hmac = ? AND kind = ?`)
    .get(emailHmac(canonicalMailbox(email)), kind);

async function pending(email) {
  const signer = await addVerifiedSigner({ email, newsletter: 0 });
  await db.query(`UPDATE signers SET verified = 0 WHERE id = ?`).run(signer.id);
  return signer;
}

const event = (overrides) => ({
  eventId: `resend:msg_${Math.random()}`,
  provider: "resend",
  kind: "hard-bounce",
  messageId: "m-1",
  address: "rosa@verein.de",
  at: new Date(),
  ...overrides,
});

test("Resend's permanent bounce and complaint become feedback events, other events do not", () => {
  expect(normalizeResend(resendBounced, "msg_bounce")).toEqual({
    eventId: "resend:msg_bounce",
    provider: "resend",
    kind: "hard-bounce",
    messageId: resendBounced.data.email_id,
    address: "rosa@verein.de",
    at: new Date(resendBounced.created_at),
  });
  expect(normalizeResend(resendComplained, "msg_complaint")).toMatchObject({
    kind: "complaint",
    messageId: resendComplained.data.email_id,
    address: "karl@partei.de",
  });
  const transient = structuredClone(resendBounced);
  transient.data.bounce.type = "Transient";
  expect(normalizeResend(transient, "msg_soft")).toBeNull();
  expect(
    normalizeResend(
      { ...resendBounced, type: "email.delivery_delayed" },
      "msg_delay",
    ),
  ).toBeNull();
  expect(
    normalizeResend({ ...resendBounced, type: "email.delivered" }, "msg_ok"),
  ).toBeNull();
  expect(normalizeResend({ type: "email.bounced" }, "msg_empty")).toBeNull();
});

test("Scaleway's dropped, missing-mailbox and spam events are hard bounces, a deferral is not", () => {
  expect(normalizeScaleway(temDropped)).toEqual({
    eventId: `scaleway:${temDropped.id}`,
    provider: "scaleway",
    kind: "hard-bounce",
    messageId: temDropped.email_id,
    address: "rosa@verein.de",
    at: new Date(temDropped.created_at),
  });
  for (const type of ["email_mailbox_not_found", "email_spam"])
    expect(normalizeScaleway({ ...temDropped, type })?.kind).toBe(
      "hard-bounce",
    );
  expect(normalizeScaleway(temDeferred)).toBeNull();
  expect(
    normalizeScaleway({ ...temDropped, type: "email_delivered" }),
  ).toBeNull();
  expect(
    normalizeScaleway({ ...temDropped, type: "email_blocklisted" }),
  ).toBeNull();
});

test("a hard bounce marks the mailbox undeliverable, deletes its pending sign-up and ends its newsletter", async () => {
  const signed = await addVerifiedSigner({
    email: "Rosa@Verein.de",
    newsletter: 1,
  });
  await pending("rosa+brief@verein.de");
  await sent("m-1", "campaign", "campaign:4");

  const result = await apply(event({ address: "rosa@verein.de" }));

  expect(result.applied).toBe(true);
  expect(await entry("rosa@verein.de", UNDELIVERABLE)).toBeTruthy();
  // Signing stays open, and the confirmed signature stays.
  expect(await entry("rosa@verein.de", BLOCK_SIGNING)).toBeFalsy();
  const rows = await db
    .query(`SELECT id, verified, newsletter FROM signers ORDER BY id`)
    .all();
  expect(rows).toEqual([{ id: signed.id, verified: 1, newsletter: 0 }]);
  // The log keeps the event without the address.
  expect(
    await db
      .query(`SELECT provider, kind, mail_kind, mailing FROM feedback_events`)
      .all(),
  ).toEqual([
    {
      provider: "resend",
      kind: "hard-bounce",
      mail_kind: "campaign",
      mailing: "campaign:4",
    },
  ]);
});

test("an event id seen before changes nothing", async () => {
  await sent("m-1", "verification");
  const complaint = event({ kind: "complaint", eventId: "resend:msg_same" });
  expect((await apply(complaint)).applied).toBe(true);
  expect((await apply(complaint)).applied).toBe(false);
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM feedback_events`).get()).n,
  ).toBe(1);
  expect(
    (
      await db
        .query(`SELECT COUNT(*) AS n FROM signup_log WHERE event='complaint'`)
        .get()
    ).n,
  ).toBe(1);
});

test("a complaint about a confirmation mail acts like a „Nicht ich“ press and counts toward the hold-all", async () => {
  const now = new Date();
  for (const [i, name] of ["rosa", "karl", "clara"].entries()) {
    await pending(`${name}@verein.de`);
    await sent(`c-${i}`, "verification");
    const result = await apply(
      event({
        kind: "complaint",
        messageId: `c-${i}`,
        address: `${name}@verein.de`,
      }),
      now,
    );
    expect(result.holdAllStarted).toBe(i === 2);
    expect(await entry(`${name}@verein.de`, BLOCK_SIGNING)).toBeTruthy();
    // The address may still get mail: its next sign-up is dropped anyway.
    expect(await entry(`${name}@verein.de`, UNDELIVERABLE)).toBeFalsy();
  }
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM signers`).get()).n,
  ).toBe(0);
  const logged = await db
    .query(`SELECT event, domain FROM signup_log ORDER BY id`)
    .all();
  expect(logged).toEqual(
    Array(3).fill({ event: "complaint", domain: "verein.de" }),
  );
  expect(await getHoldAll(db, now)).toMatchObject({ events: 3 });
});

test("a complaint about a campaign mail ends the subscription and stops all mail, the signature stays", async () => {
  const signer = await addVerifiedSigner({
    email: "karl@partei.de",
    newsletter: 1,
  });
  await sent("k-1", "campaign", "campaign:9");

  await apply(
    event({ kind: "complaint", messageId: "k-1", address: "karl@partei.de" }),
  );

  expect(
    await db.query(`SELECT newsletter FROM signers WHERE id = ?`).get(signer.id),
  ).toEqual({ newsletter: 0 });
  expect(await entry("karl@partei.de", UNDELIVERABLE)).toBeTruthy();
  expect(await entry("karl@partei.de", BLOCK_SIGNING)).toBeFalsy();
  expect(
    (
      await db
        .query(`SELECT COUNT(*) AS n FROM signup_log WHERE event='complaint'`)
        .get()
    ).n,
  ).toBe(0);
});

test("a complaint whose mail is unknown stops all mail to the address", async () => {
  await apply(
    event({ kind: "complaint", messageId: "gone", address: "karl@partei.de" }),
  );
  expect(await entry("karl@partei.de", UNDELIVERABLE)).toBeTruthy();
  expect(
    await db.query(`SELECT mail_kind FROM feedback_events`).get(),
  ).toEqual({ mail_kind: null });
});

test("the undeliverable entry outlives the erasure log's retention, the feedback log does not", async () => {
  const now = new Date();
  await apply(event({ address: "rosa@verein.de" }), new Date(now - 40 * DAY));
  await db
    .query(`UPDATE erasure_log SET at = ?`)
    .run(new Date(now - 40 * DAY).toISOString());
  await purgeErasureLog(
    db,
    new Date(now - 7 * DAY),
    new Date(now - 3 * 365 * DAY),
  );
  expect(await entry("rosa@verein.de", UNDELIVERABLE)).toBeTruthy();
  expect(await purgeFeedbackEvents(db, now)).toBe(1);
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM feedback_events`).get()).n,
  ).toBe(0);
});

test("the mail service sends nothing to an undeliverable mailbox and records each mail's kind", async () => {
  const requests = [];
  const ready = await createEmailManager(db, cfg, {
    request: async (p, path, data) => {
      requests.push(data);
      return { id: `re-${requests.length}` };
    },
    env: {
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "fixture-key",
      EMAIL_FROM: "Brief <brief@example.org>",
    },
  });
  expect(ready.status.ready).toBe(true);

  await ready.send(
    { to: "clara@verein.de", subject: "Hallo", html: "<p>Hallo</p>" },
    { priority: "campaign", mailKind: "campaign", mailing: "campaign:2" },
  );
  expect(requests).toHaveLength(1);
  expect(
    await db
      .query(
        `SELECT provider_message_id, mail_kind, mailing FROM email_attempts`,
      )
      .get(),
  ).toEqual({
    provider_message_id: "re-1",
    mail_kind: "campaign",
    mailing: "campaign:2",
  });

  await apply(event({ address: "rosa@verein.de" }));
  await ready.send({
    to: "Rosa+brief@Verein.de",
    subject: "Hallo",
    html: "<p>Hallo</p>",
  });
  expect(requests).toHaveLength(1);
  await db.run("DELETE FROM email_configuration");
});

test("a block that comes while a mail waits for its quota stops that mail", async () => {
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
  const requests = [];
  const manager = await createEmailManager(db, cfg, {
    request: async (p, path, data) => {
      requests.push(data.to);
      return { id: `re-${requests.length}` };
    },
    env: {
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "fixture-key",
      EMAIL_FROM: "Brief <brief@example.org>",
    },
  });
  const mail = (to) => ({ to, subject: "Hallo", html: "<p>Hallo</p>" });
  await manager.send(mail("clara@verein.de"));
  expect(requests).toHaveLength(1);
  const cases = [
    ["rosa@verein.de", { priority: "transactional", mailKind: "verification" }],
    ["karl@verein.de", { priority: "campaign", mailing: "campaign:3" }],
    ["luise@verein.de", { priority: "campaign", mailing: "zoom:1:link" }],
  ];
  for (const [address, options] of cases) {
    // The account may send its next mail only in a second.
    await db
      .query(`UPDATE email_quota SET next_at = ?`)
      .run(Date.now() + 1000);
    const sending = manager.send(mail(address), options);
    await Bun.sleep(200);
    await apply(event({ address, messageId: null }));
    await sending;
  }
  expect(requests).toHaveLength(1);
  expect(
    (
      await db
        .query(`SELECT COUNT(*) AS n FROM email_attempts WHERE status = 'attempting'`)
        .get()
    ).n,
  ).toBe(0);
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
});
