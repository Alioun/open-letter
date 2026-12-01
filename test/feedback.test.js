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
  isUndeliverable,
  normalizeResend,
  normalizeScaleway,
  purgeFeedbackEvents,
} from "../server/feedback.js";
import { getHoldAll } from "../server/hold-all.js";
import { getCampaignPause } from "../server/campaign-pause.js";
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
  const now = new Date();
  await apply(
    event({ kind: "complaint", messageId: "gone", address: "karl@partei.de" }),
    now,
  );
  expect(await isUndeliverable(db, "karl@partei.de")).toBe(true);
  // After the wait for its mail, the block is lasting.
  await purgeFeedbackEvents(db, new Date(now.getTime() + 2 * 3600_000));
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
  // Another test file in the same run may have left a stored profile.
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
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

test("a bounce that comes before the send answers finds its campaign once the answer does", async () => {
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM email_quota; DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  // Ten mails of the campaign went out: one bounce is over its 4 %.
  for (let i = 1; i <= 10; i++)
    await db
      .query(
        `INSERT INTO mailing_deliveries (mailing, email, sent_at) VALUES (?, ?, ?)`,
      )
      .run("campaign:5", `r${i}@verein.de`, new Date().toISOString());
  const bounce = event({ address: "rosa@verein.de", messageId: "re-early" });
  const manager = await createEmailManager(db, cfg, {
    // The provider reports the bounce before its answer to the send.
    request: async () => {
      await apply(bounce);
      return { id: "re-early" };
    },
    env: {
      EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "fixture-key",
      EMAIL_FROM: "Brief <brief@example.org>",
    },
  });
  await manager.send(
    { to: "rosa@verein.de", subject: "Hallo", html: "<p>Hallo</p>" },
    { priority: "campaign", mailKind: "campaign", mailing: "campaign:5" },
  );
  expect(await entry("rosa@verein.de", UNDELIVERABLE)).toBeTruthy();
  expect(
    await db
      .query(`SELECT mail_kind, mailing, pending_message_id FROM feedback_events`)
      .all(),
  ).toEqual([
    { mail_kind: "campaign", mailing: "campaign:5", pending_message_id: null },
  ]);
  expect((await getCampaignPause(db)).causes).toMatchObject([
    { cause: "bounces", mailing: "campaign:5", bounces: 1, sent: 10 },
  ]);
  // The provider's retry of the same event changes nothing.
  expect((await apply(bounce)).applied).toBe(false);
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM feedback_events`).get()).n,
  ).toBe(1);
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
});

test("an event stops waiting for its mail after an hour", async () => {
  const now = new Date();
  await apply(
    event({
      kind: "complaint",
      messageId: "re-lost",
      address: "karl@verein.de",
    }),
    new Date(now.getTime() - 2 * 3600_000),
  );
  // While the complaint waits, the mailbox gets no mail, but no lasting block.
  expect(await isUndeliverable(db, "karl@verein.de")).toBe(true);
  expect(await entry("karl@verein.de", UNDELIVERABLE)).toBeFalsy();
  await apply(
    event({ messageId: "re-never" }),
    new Date(now.getTime() - 2 * 3600_000),
  );
  await apply(event({ messageId: "re-soon" }), now);
  await purgeFeedbackEvents(db, now);
  expect(
    await db
      .query(
        `SELECT pending_message_id FROM feedback_events ORDER BY pending_message_id`,
      )
      .all(),
  ).toEqual([
    { pending_message_id: null },
    { pending_message_id: null },
    { pending_message_id: "re-soon" },
  ]);
  // A complaint whose mail stays unknown blocks the mailbox for good.
  expect(await entry("karl@verein.de", UNDELIVERABLE)).toBeTruthy();
  expect(
    await db
      .query(
        `SELECT COUNT(*) AS n FROM feedback_events WHERE pending_subject IS NOT NULL`,
      )
      .get(),
  ).toEqual({ n: 0 });
});

const resendEnv = {
  EMAIL_PROVIDER: "resend",
  RESEND_API_KEY: "fixture-key",
  EMAIL_FROM: "Brief <brief@example.org>",
};
const hallo = (to) => ({ to, subject: "Hallo", html: "<p>Hallo</p>" });

test("a complaint that comes before the send answers presses „Nicht ich“ once its mail is a confirmation mail", async () => {
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
  let complaint;
  let alerts = 0;
  let id = 0;
  const manager = await createEmailManager(db, cfg, {
    request: async () => {
      await apply(complaint);
      return { id: complaint.messageId };
    },
    env: resendEnv,
    onHoldAllStarted: () => alerts++,
  });
  for (const name of ["rosa", "karl", "clara"]) {
    await pending(`${name}@verein.de`);
    complaint = event({
      kind: "complaint",
      messageId: `early-${++id}`,
      address: `${name}@verein.de`,
    });
    await manager.send(hallo(`${name}@verein.de`), {
      mailKind: "verification",
    });
    expect(await entry(`${name}@verein.de`, BLOCK_SIGNING)).toBeTruthy();
    // Like a press, it leaves no lasting mail block behind.
    expect(await entry(`${name}@verein.de`, UNDELIVERABLE)).toBeFalsy();
    expect(await isUndeliverable(db, `${name}@verein.de`)).toBe(false);
  }
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM signers`).get()).n,
  ).toBe(0);
  expect(
    await db.query(`SELECT event, domain FROM signup_log ORDER BY id`).all(),
  ).toEqual(Array(3).fill({ event: "complaint", domain: "verein.de" }));
  expect(await getHoldAll(db)).toMatchObject({ events: 3 });
  expect(alerts).toBe(1);
  expect(
    await db
      .query(
        `SELECT COUNT(*) AS n FROM feedback_events
         WHERE pending_subject IS NOT NULL OR pending_domain IS NOT NULL`,
      )
      .get(),
  ).toEqual({ n: 0 });
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
});

test("a bounce that comes before the answer to a campaign's first mail pauses the campaign", async () => {
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM email_quota; DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  const bounce = event({ address: "rosa@verein.de", messageId: "re-first" });
  const manager = await createEmailManager(db, cfg, {
    request: async () => {
      await apply(bounce);
      return { id: "re-first" };
    },
    env: resendEnv,
  });
  await manager.send(hallo("rosa@verein.de"), {
    priority: "campaign",
    mailKind: "campaign",
    mailing: "campaign:6",
    onAccepted: (connection) =>
      connection
        .query(`INSERT INTO mailing_deliveries (mailing, email) VALUES (?, ?)`)
        .run("campaign:6", "rosa@verein.de"),
  });
  expect((await getCampaignPause(db)).causes).toMatchObject([
    { cause: "bounces", mailing: "campaign:6", bounces: 1, sent: 1 },
  ]);
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
});

test("a setup test mail goes to no address a provider reported undeliverable", async () => {
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
  const requests = [];
  const manager = await createEmailManager(db, cfg, {
    request: async (...args) => {
      requests.push(args);
      return { id: "re-test" };
    },
    env: resendEnv,
  });
  await apply(event({ address: "rosa@verein.de", messageId: null }));
  await expect(
    manager.test(manager.status.revision, "Rosa@Verein.de"),
  ).rejects.toThrow("An diese Adresse geht keine Mail mehr");
  expect(requests).toHaveLength(0);
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
});

test("a complaint that comes before the send answers blocks the mailbox once its mail is campaign mail", async () => {
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM email_quota; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  const complaint = event({
    kind: "complaint",
    messageId: "re-campaign",
    address: "rosa@verein.de",
  });
  const manager = await createEmailManager(db, cfg, {
    request: async () => {
      await apply(complaint);
      return { id: "re-campaign" };
    },
    env: resendEnv,
  });
  await manager.send(hallo("rosa@verein.de"), {
    priority: "campaign",
    mailKind: "campaign",
    mailing: "campaign:8",
  });
  expect(await entry("rosa@verein.de", UNDELIVERABLE)).toBeTruthy();
  expect(await entry("rosa@verein.de", BLOCK_SIGNING)).toBeFalsy();
  await db.run(
    "DELETE FROM email_configuration; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
});

test("a bounce that comes after the send answers but before the delivery row pauses the campaign", async () => {
  await db.run(
    "DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  await sent("re-window", "campaign", "campaign:7");
  const result = await apply(
    event({ address: "rosa@verein.de", messageId: "re-window" }),
  );
  expect(result.pauseStarted).toBe(true);
  expect((await getCampaignPause(db)).causes).toMatchObject([
    { cause: "bounces", mailing: "campaign:7", bounces: 1, sent: 1 },
  ]);
  await db.run(
    "DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
});

// `n` mails of `mailing` the provider took, without delivery rows, as after
// a meeting's new generation cleared them.
async function accepted(n, mailing, mailKind = "campaign", tried = new Date()) {
  const at = tried.toISOString();
  await db
    .query(
      `WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < ?)
       INSERT INTO email_attempts (scope, profile_revision, provider, status,
         correlation_id, updated_at, created_at, provider_message_id,
         mail_kind, mailing)
       SELECT ? || k, 1, 'resend', 'delivered', ? || k, ?, ?, ? || k, ?, ?
       FROM i`,
    )
    .run(n, `bulk-${mailing}-`, `corr-${mailing}-`, at, at, `${mailing}-`, mailKind, mailing);
}

test("a bounce after a meeting's new generation counts against all the mail the provider took", async () => {
  await db.run(
    "DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  await accepted(100, "zoom:9:link", "meeting");
  const result = await apply(
    event({ address: "rosa@verein.de", messageId: "zoom:9:link-7" }),
  );
  expect(result.pauseStarted).toBe(false);
  expect(await getCampaignPause(db)).toBeNull();
});

test("complaints count against mail the provider took before its delivery row", async () => {
  await db.run(
    "DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  await accepted(3001, "campaign:9");
  let result;
  for (let k = 1; k <= 3; k++)
    result = await apply(
      event({
        kind: "complaint",
        messageId: `campaign:9-${k}`,
        address: `p${k}@verein.de`,
      }),
    );
  // 3 of 3001 is under 0.1 %.
  expect(result.pauseStarted).toBe(false);
  await db.run(
    "DELETE FROM email_attempts WHERE scope = 'bulk-campaign:9-3001'",
  );
  // 4 of 3000 reaches it.
  result = await apply(
    event({
      kind: "complaint",
      messageId: "campaign:9-4",
      address: "p4@verein.de",
    }),
  );
  expect(result.pauseStarted).toBe(true);
  await db.run("DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'");
});

test("mail an admin settles as delivered counts in the week it was first tried", async () => {
  await db.run(
    "DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  // 3001 mails tried 8 days ago and settled today, 100 sent this week.
  await accepted(3001, "campaign:10", "campaign", new Date(Date.now() - 8 * DAY));
  await db
    .query(`UPDATE email_attempts SET updated_at = ? WHERE mailing = 'campaign:10'`)
    .run(new Date().toISOString());
  // The campaign's replay after the settling writes their delivery rows today.
  await db
    .query(
      `INSERT INTO mailing_deliveries (mailing, email, sent_at)
       SELECT mailing, scope || '@verein.de', ? FROM email_attempts
       WHERE mailing = 'campaign:10'`,
    )
    .run(new Date().toISOString());
  await accepted(100, "campaign:11");
  let result;
  for (let k = 1; k <= 3; k++)
    result = await apply(
      event({
        kind: "complaint",
        messageId: `campaign:11-${k}`,
        address: `q${k}@verein.de`,
      }),
    );
  expect(result.pauseStarted).toBe(true);
  await db.run("DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'");
});

test("complaints whose mail stays unknown count toward the pause once they stop waiting", async () => {
  await db.run(
    "DELETE FROM mailing_deliveries; DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'",
  );
  await accepted(100, "campaign:12");
  const now = new Date();
  for (let k = 1; k <= 3; k++)
    await apply(
      event({
        kind: "complaint",
        messageId: `purged-${k}`,
        address: `u${k}@verein.de`,
      }),
      new Date(now.getTime() - 2 * 3600_000),
    );
  expect(await getCampaignPause(db, now)).toBeNull();
  await purgeFeedbackEvents(db, now);
  expect((await getCampaignPause(db, now)).causes).toMatchObject([
    { cause: "complaints", complaints: 3, sent: 100 },
  ]);
  await db.run("DELETE FROM app_settings WHERE key = 'feedback:campaign-pause'");
});
