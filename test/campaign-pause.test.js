// The campaign pause (server/campaign-pause.js): campaigns and meeting
// mailings stop when complaints or one mailing's hard bounces pass their
// limit, start again 24 hours after the last such event or when an admin
// ends the pause, and List-Unsubscribe clicks count as complaints where the
// provider reports none.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { db, resetDb } from "./helpers.js";
import { ensureEmailAttemptSubjects } from "../db/email-attempts.js";
import {
  endCampaignPause,
  getCampaignPause,
  recordListUnsubscribe,
} from "../server/campaign-pause.js";
import { applyFeedback } from "../server/feedback.js";
import { createEmailManager, createMailer } from "../server/email-setup.js";
import cfg from "../config/letter.config.js";

const HOUR = 3600_000;
const T0 = new Date("2026-12-01T10:00:00Z");
const at = (hours) => new Date(T0.getTime() + hours * HOUR);

beforeAll(async () => {
  await db.run(await Bun.file("db/publishing.sql").text());
  await ensureEmailAttemptSubjects(db);
});
const clear = async () => {
  await resetDb();
  await db.run(
    "DELETE FROM email_attempts; DELETE FROM feedback_events; DELETE FROM mailing_deliveries",
  );
};
beforeEach(clear);
afterAll(clear);

// `count` mails of `mailing` went out at `when`, with provider ids
// `${mailing}#1` and up.
async function delivered(mailing, count, when = at(-1), mailKind = "campaign") {
  await db.transaction(async () => {
    for (let i = 1; i <= count; i++) {
      await db
        .query(
          `INSERT INTO mailing_deliveries (mailing, email, sent_at) VALUES (?, ?, ?)`,
        )
        .run(
          mailing,
          `r${i}@${mailing.replace(/\W/g, "")}.example`,
          when.toISOString(),
        );
      await db
        .query(
          `INSERT INTO email_attempts (scope, profile_revision, provider, status,
           correlation_id, updated_at, created_at, provider_message_id,
           mail_kind, mailing)
         VALUES (?, 1, 'resend', 'delivered', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `${mailing}:${i}`,
          `${mailing}:${i}`,
          when.toISOString(),
          when.toISOString(),
          `${mailing}#${i}`,
          mailKind,
          mailing,
        );
    }
  });
}

let events = 0;
const report = (kind, messageId, now) =>
  db.transaction(
    () =>
      applyFeedback(
        db,
        {
          eventId: `resend:msg_${++events}`,
          provider: "resend",
          kind,
          messageId,
          address: `r${events}@example.net`,
          at: now,
        },
        now,
      ),
    { immediate: true },
  );
const pause = (now) => getCampaignPause(db, now);

test("three complaints that reach 0.1 % of the week's campaign mails pause campaigns", async () => {
  await delivered("campaign:1", 4000);
  for (const i of [1, 2, 3]) {
    const result = await report("complaint", `campaign:1#${i}`, at(i));
    expect(result.pauseStarted).toBe(false);
  }
  // Three complaints are 0.075 % of 4000 mails.
  expect(await pause(at(3))).toBeNull();
  const fourth = await report("complaint", "campaign:1#4", at(4));
  expect(fourth.pauseStarted).toBe(true);
  expect(await pause(at(4))).toMatchObject({
    since: at(4).toISOString(),
    endsAt: at(28).toISOString(),
    causes: [
      {
        cause: "complaints",
        since: at(4).toISOString(),
        complaints: 4,
        sent: 4000,
        endsAt: at(28).toISOString(),
      },
    ],
  });
});

test("fewer than three complaints never pause, however few mails went out", async () => {
  await delivered("campaign:1", 10);
  await report("complaint", "campaign:1#1", at(1));
  await report("complaint", "campaign:1#2", at(2));
  expect(await pause(at(2))).toBeNull();
});

test("complaints and mails older than seven days do not count", async () => {
  await delivered("campaign:1", 1000, at(-8 * 24));
  await delivered("campaign:2", 3500, at(-1));
  await report("complaint", "campaign:1#1", at(-7 * 24 - 1));
  await report("complaint", "campaign:2#1", at(1));
  await report("complaint", "campaign:2#2", at(2));
  expect(await pause(at(2))).toBeNull();
  expect((await report("complaint", "campaign:2#3", at(3))).pauseStarted).toBe(
    false,
  );
  // 3 of 3500 is under 0.1 %, 4 of 3500 is over it.
  expect((await report("complaint", "campaign:2#4", at(4))).pauseStarted).toBe(
    true,
  );
});

test("complaints about confirmation mails go to the hold-all, not the pause", async () => {
  await delivered("confirm", 3, at(-1), "verification");
  for (const i of [1, 2, 3]) await report("complaint", `confirm#${i}`, at(i));
  expect(await pause(at(3))).toBeNull();
});

test("one campaign's hard bounces at 4 % of its mails pause campaigns", async () => {
  await delivered("campaign:7", 50);
  await delivered("zoom:3:link", 1000, at(-1), "meeting");
  expect(
    (await report("hard-bounce", "campaign:7#1", at(1))).pauseStarted,
  ).toBe(false);
  // A bounce of another mailing counts for that mailing only.
  await report("hard-bounce", "zoom:3:link#1", at(1.5));
  expect(await pause(at(1.5))).toBeNull();
  expect(
    (await report("hard-bounce", "campaign:7#2", at(2))).pauseStarted,
  ).toBe(true);
  expect((await pause(at(2))).causes).toEqual([
    {
      cause: "bounces",
      since: at(2).toISOString(),
      lastEventAt: at(2).toISOString(),
      endsAt: at(26).toISOString(),
      mailing: "campaign:7",
      bounces: 2,
      sent: 50,
    },
  ]);
});

test("hard bounces of transactional mail never pause campaigns", async () => {
  await delivered("receipts", 10, at(-1), "signed");
  for (const i of [1, 2, 3, 4])
    await report("hard-bounce", `receipts#${i}`, at(i));
  expect(await pause(at(4))).toBeNull();
});

test("a pause ends 24 hours after the last event of its cause", async () => {
  await delivered("campaign:1", 100);
  for (const i of [1, 2, 3])
    await report("complaint", `campaign:1#${i}`, at(i));
  expect(await pause(at(3))).not.toBeNull();
  // A complaint 20 hours later moves the end.
  await report("complaint", "campaign:1#4", at(23));
  expect((await pause(at(46.9))).endsAt).toBe(at(47).toISOString());
  expect(await pause(at(47))).toBeNull();
});

test("each cause ends on its own", async () => {
  await delivered("campaign:1", 50);
  for (const i of [1, 2, 3])
    await report("complaint", `campaign:1#${i}`, at(i));
  // Two hard bounces are 4 % of the campaign's 50 mails.
  await report("hard-bounce", "campaign:1#10", at(10));
  await report("hard-bounce", "campaign:1#11", at(11));
  expect((await pause(at(11))).causes.map((c) => c.cause)).toEqual([
    "complaints",
    "bounces",
  ]);
  expect((await pause(at(27))).causes.map((c) => c.cause)).toEqual(["bounces"]);
  expect(await pause(at(35))).toBeNull();
});

test("an admin ends the pause, and the events before it cannot start it again", async () => {
  await delivered("campaign:1", 100);
  for (const i of [1, 2, 3])
    await report("complaint", `campaign:1#${i}`, at(i));
  expect(await endCampaignPause(db, at(4))).toBe(true);
  expect(await pause(at(4))).toBeNull();
  expect(await endCampaignPause(db, at(4))).toBe(false);
  await report("complaint", "campaign:1#4", at(5));
  await report("complaint", "campaign:1#5", at(6));
  expect(await pause(at(6))).toBeNull();
  expect((await report("complaint", "campaign:1#6", at(7))).pauseStarted).toBe(
    true,
  );
});

test("List-Unsubscribe clicks count as complaints where the provider reports none", async () => {
  await delivered("campaign:1", 100);
  const click = (provider, now) =>
    db.transaction(
      () => recordListUnsubscribe(db, { provider, mailKind: "campaign" }, now),
      { immediate: true },
    );
  // Resend reports complaints itself: the click is an ordinary opt-out.
  for (const i of [1, 2, 3]) expect(await click("resend", at(i))).toBe(false);
  expect(await pause(at(3))).toBeNull();
  for (const i of [4, 5]) expect(await click("scaleway", at(i))).toBe(false);
  expect(await click("smtp", at(6))).toBe(true);
  expect((await pause(at(6))).causes[0]).toMatchObject({
    cause: "complaints",
    complaints: 3,
  });
});

test("the mailer defers campaign and meeting mailings while campaigns pause, and nothing else", async () => {
  const sent = [];
  const manager = {
    status: { active: { provider: "resend" } },
    facts: { ready: true },
    send: async (payload, options) =>
      sent.push(options.mailing ?? options.priority ?? "transactional"),
  };
  let paused = true;
  const mailer = createMailer(
    manager,
    { status: {}, facts: {} },
    {
      campaignsPaused: async () => paused,
    },
  );
  for (const mailing of ["campaign:1", "zoom:2:link"]) {
    const error = await mailer
      .send({}, { priority: "campaign", mailing })
      .catch((e) => e);
    expect(error).toMatchObject({ message: "campaigns-paused", defer: true });
  }
  // A test mail of a campaign belongs to no mailing.
  await mailer.send({}, { priority: "campaign" });
  await mailer.send({}, {});
  paused = false;
  await mailer.send({}, { priority: "campaign", mailing: "campaign:1" });
  expect(sent).toEqual(["campaign", "transactional", "campaign:1"]);
});

test("a pause that starts while a mailing waits for its quota stops that mail", async () => {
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
  let paused = false;
  const mailer = createMailer(
    manager,
    { status: {}, facts: {} },
    { campaignsPaused: async () => paused },
  );
  const mail = (to) => ({ to, subject: "Hallo", html: "<p>Hallo</p>" });
  await mailer.send(mail("clara@verein.de"));
  for (const mailing of ["campaign:1", "zoom:2:link"]) {
    paused = false;
    // The account may send its next mail only in a second.
    await db
      .query(`UPDATE email_quota SET next_at = ?`)
      .run(Date.now() + 1000);
    const sending = mailer
      .send(mail(`rosa@${mailing.replace(/\W/g, "")}.example`), {
        priority: "campaign",
        mailing,
        scope: mailing,
      })
      .catch((e) => e);
    await Bun.sleep(200);
    paused = true;
    expect(await sending).toMatchObject({
      message: "campaigns-paused",
      defer: true,
    });
    expect(requests).toHaveLength(1);
  }
  // The deferred mail goes out once the pause ends, with nothing to settle.
  paused = false;
  await mailer.send(mail("rosa@campaign1.example"), {
    priority: "campaign",
    mailing: "campaign:1",
    scope: "campaign:1",
  });
  expect(requests).toEqual(["clara@verein.de", "rosa@campaign1.example"]);
  await db.run("DELETE FROM email_configuration; DELETE FROM email_quota");
});
