// "Nicht ich": the link in every confirmation mail, what a press blocks and
// deletes, what the sign-up log keeps of it, and the hold on every new
// confirmation mail that enough presses within an hour start.
import { beforeEach, expect, test } from "bun:test";
import { addVerifiedSigner, db, resetDb } from "./helpers.js";
import { isSigningBlocked } from "../server/db.js";
import { guardSignup } from "../server/signup-guard.js";
import { saveAbuseSettings } from "../server/abuse-settings.js";
import {
  NOT_ME_LINK_MS,
  notMeToken,
  pressNotMe,
  readNotMeToken,
} from "../server/not-me.js";
import {
  HOLD_ALL_QUIET_MS,
  endHoldAll,
  getHoldAll,
  holdAllStillOn,
  noteHoldAllAlerted,
  noteHoldAllEvent,
} from "../server/hold-all.js";
import { renderEmailHtml, serverStrings } from "../server/email.js";
import { fillText } from "../config/ui.js";

import { prepareQueuedEmail } from "../server/queued-email.js";
import { countSignupEventsPerDay } from "../db/signup-log.js";
import { enqueue, initJobs } from "../db/jobs.js";

const HOUR = 3600_000;

beforeEach(resetDb);

let networks = 0;
const sign = (email, now = new Date()) => {
  const mails = [];
  const n = ++networks;
  return guardSignup(
    {
      fields: { name: "Rosa Beispiel", newsletter: false, showPublicly: true },
      email,
      honeypot: false,
      bot: { outcome: "pass", issuedAt: new Date(now.getTime() - 60_000) },
      ip: `203.0.${Math.floor(n / 250)}.${n % 250}`,
      userAgent: "Mozilla/5.0 (Test)",
      baseUrl: "https://letter.example",
      now,
    },
    { queueEmail: async (kind, args) => mails.push({ kind, ...args }) },
  ).then((verdict) => ({ verdict, mails }));
};
const press = (email, now = new Date()) =>
  db.transaction(
    () => pressNotMe(readNotMeToken(notMeToken(email, now), now), now),
    { immediate: true },
  );
const notMeRows = () =>
  db.query(`SELECT * FROM signup_log WHERE event = 'not-me'`).all();

test("the token names the mailbox without its address and runs out after 30 days", () => {
  const now = Date.now();
  const token = notMeToken("Rosa.Beispiel+brief@googlemail.com", now);
  expect(token).not.toMatch(/rosa|beispiel|google|gmail/i);
  expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  // Every spelling of one mailbox gets the same subject.
  expect(readNotMeToken(token, now)).toBe(
    readNotMeToken(notMeToken("rosabeispiel@gmail.com", now), now),
  );
  expect(readNotMeToken(token, now + NOT_ME_LINK_MS - 1000)).not.toBeNull();
  expect(readNotMeToken(token, now + NOT_ME_LINK_MS + 1000)).toBeNull();
});

test("a changed token is refused", () => {
  const token = notMeToken("rosa@verein.de");
  const [body, mac] = token.split(".");
  const other = notMeToken("karl@verein.de").split(".")[0];
  expect(readNotMeToken(`${other}.${mac}`)).toBeNull();
  expect(readNotMeToken(`${body}.${mac.slice(0, -2)}AA`)).toBeNull();
  expect(readNotMeToken(`${body}`)).toBeNull();
  expect(readNotMeToken("")).toBeNull();
  expect(readNotMeToken("not a token")).toBeNull();
});

test("a press deletes the pending sign-up and its queued mail, blocks the mailbox and logs its domain", async () => {
  await initJobs();
  await sign("rosa@mail.verein.de");
  const { id } = await db
    .query(`SELECT id FROM signers WHERE email = 'rosa@mail.verein.de'`)
    .get();
  await enqueue("emails", { kind: "verification", signerId: id });
  // Jobs queued before mails named the sign-up carry only the address.
  await enqueue("emails", {
    kind: "verification",
    to: "Rosa+brief@mail.verein.de",
    token: "legacy-token",
  });
  await enqueue("emails", {
    kind: "verification",
    to: "karl@partei.de",
    token: "other-token",
  });

  const result = await press("rosa@mail.verein.de");

  expect(result).toEqual({ blocked: true, holdAllStarted: false });
  expect(
    await db.query(`SELECT 1 FROM signers WHERE id = ?`).get(id),
  ).toBeFalsy();
  expect(
    await db
      .query(
        `SELECT 1 FROM _honker_live WHERE queue = 'emails'
         AND json_extract(payload, '$.signerId') = ?`,
      )
      .get(id),
  ).toBeFalsy();
  expect(
    (
      await db
        .query(
          `SELECT payload ->> '$.to' AS "to" FROM _honker_live
           WHERE queue = 'emails'`,
        )
        .all()
    ).map((job) => job.to),
  ).toEqual(["karl@partei.de"]);
  expect(await isSigningBlocked("rosa@mail.verein.de")).toBe(true);
  expect(await isSigningBlocked("Rosa+wieder@mail.verein.de")).toBe(true);
  const [row] = await notMeRows();
  expect(row).toMatchObject({
    event: "not-me",
    domain: "verein.de",
    freemail: 0,
    ip_hash: null,
    net_hash: null,
    ua_hash: null,
  });

  // A later sign-up gets the usual answer and sends nothing.
  const again = await sign("rosa@mail.verein.de");
  expect(again.verdict).toEqual({ kind: "drop", reason: "blocked" });
  expect(again.mails).toEqual([]);
});

test("a press keeps a confirmed signature and logs no domain once the sign-up is gone", async () => {
  await addVerifiedSigner({ email: "karl@verein.de" });
  expect(await press("karl@verein.de")).toEqual({
    blocked: true,
    holdAllStarted: false,
  });
  expect(
    await db
      .query(`SELECT verified FROM signers WHERE email = 'karl@verein.de'`)
      .get(),
  ).toEqual({ verified: 1 });
  expect(await isSigningBlocked("karl@verein.de")).toBe(true);
  expect((await notMeRows())[0].domain).toBeNull();
});

test("a second press of the same mailbox counts once", async () => {
  await press("rosa@verein.de");
  expect(await press("rosa@verein.de")).toEqual({
    blocked: false,
    holdAllStarted: false,
  });
  expect(await notMeRows()).toHaveLength(1);
});

test("three presses within an hour hold every new confirmation mail", async () => {
  const start = new Date();
  await press("a@verein.de", start);
  await press("b@gmx.de", new Date(start.getTime() + 10 * 60_000));
  expect(await getHoldAll(db, new Date(start.getTime() + 20 * 60_000))).toBe(
    null,
  );
  const third = new Date(start.getTime() + 30 * 60_000);
  expect((await press("c@verein.de", third)).holdAllStarted).toBe(true);

  const holdAll = await getHoldAll(db, third);
  expect(holdAll).toEqual({
    since: third.toISOString(),
    lastEventAt: third.toISOString(),
    alerted: false,
    endsAt: new Date(third.getTime() + HOLD_ALL_QUIET_MS).toISOString(),
    events: 3,
  });

  const held = await sign("neu@andere.org", new Date(third.getTime() + 1000));
  expect(held.verdict).toEqual({
    kind: "hold",
    reason: "hold-all",
    group: "hold-all",
  });
  expect(held.mails).toEqual([]);
  const row = await db
    .query(`SELECT held_group FROM signers WHERE email = 'neu@andere.org'`)
    .get();
  expect(row.held_group).toBe("hold-all");
});

test("presses spread over more than an hour start nothing", async () => {
  const start = Date.now() - 3 * HOUR;
  await press("a@verein.de", new Date(start));
  await press("b@verein.de", new Date(start + 40 * 60_000));
  await press("c@verein.de", new Date(start + 70 * 60_000));
  expect(await getHoldAll(db, new Date(start + 70 * 60_000))).toBeNull();
});

test("the alert limit from the settings sets how many presses start it", async () => {
  await saveAbuseSettings(db, { notMePerHour: 1 });
  expect((await press("a@verein.de")).holdAllStarted).toBe(true);
});

test("the hold-all ends by itself a day after the last press, and each press moves that end", async () => {
  await saveAbuseSettings(db, { notMePerHour: 1 });
  const start = Date.now() - 30 * HOUR;
  await press("a@verein.de", new Date(start));
  const later = new Date(start + 10 * HOUR);
  expect((await press("b@verein.de", later)).holdAllStarted).toBe(false);
  expect(
    await getHoldAll(db, new Date(later.getTime() + HOLD_ALL_QUIET_MS - 1000)),
  ).toMatchObject({ since: new Date(start).toISOString() });
  expect(
    await getHoldAll(db, new Date(later.getTime() + HOLD_ALL_QUIET_MS + 1000)),
  ).toBeNull();

  const after = new Date(later.getTime() + HOLD_ALL_QUIET_MS + 2000);
  expect((await sign("neu@andere.org", after)).verdict).toEqual({
    kind: "send",
    mail: "verification",
  });
});

test("an admin ends it, and only presses after that can start it again", async () => {
  const now = Date.now();
  for (const [n, name] of ["a", "b", "c"].entries())
    await press(`${name}@verein.de`, new Date(now + n * 1000));
  expect(await getHoldAll(db, new Date(now + 3000))).not.toBeNull();

  expect(await endHoldAll(db, new Date(now + 4000))).toBe(true);
  expect(await endHoldAll(db, new Date(now + 4000))).toBe(false);
  expect(await getHoldAll(db, new Date(now + 5000))).toBeNull();
  expect(
    (await sign("neu@andere.org", new Date(now + 6000))).verdict.kind,
  ).toBe("send");

  // The three presses before the end no longer count.
  await press("d@verein.de", new Date(now + 7000));
  expect(await getHoldAll(db, new Date(now + 7000))).toBeNull();
  await press("e@verein.de", new Date(now + 8000));
  expect(
    (await press("f@verein.de", new Date(now + 9000))).holdAllStarted,
  ).toBe(true);
});

test("the alert for a hold-all may go out only while that same hold-all is on", async () => {
  const now = Date.now();
  for (const [n, name] of ["a", "b", "c"].entries())
    await press(`${name}@verein.de`, new Date(now + n * 1000));
  const { since } = await getHoldAll(db, new Date(now + 3000));
  expect(await holdAllStillOn(db, since, new Date(now + 3000))).toBe(true);

  await endHoldAll(db, new Date(now + 4000));
  expect(await holdAllStillOn(db, since, new Date(now + 5000))).toBe(false);

  // A later hold-all is not the one the waiting alert announces.
  for (const [n, name] of ["d", "e", "f"].entries())
    await press(`${name}@verein.de`, new Date(now + 6000 + n * 1000));
  expect(await getHoldAll(db, new Date(now + 9000))).not.toBeNull();
  expect(await holdAllStillOn(db, since, new Date(now + 9000))).toBe(false);
});

test("a hold-all remembers that its alert went out, also while later presses extend it", async () => {
  const now = Date.now();
  for (const [n, name] of ["a", "b", "c"].entries())
    await press(`${name}@verein.de`, new Date(now + n * 1000));
  const { since, alerted } = await getHoldAll(db, new Date(now + 3000));
  expect(alerted).toBe(false);

  await noteHoldAllAlerted(db, since, new Date(now + 4000));
  await press("d@verein.de", new Date(now + 5000));
  expect(await getHoldAll(db, new Date(now + 6000))).toMatchObject({
    since,
    alerted: true,
  });

  // The record of an earlier hold-all's alert does not cover a new one.
  await endHoldAll(db, new Date(now + 7000));
  for (const [n, name] of ["e", "f", "g"].entries())
    await press(`${name}@verein.de`, new Date(now + 8000 + n * 1000));
  await noteHoldAllAlerted(db, since, new Date(now + 11_000));
  expect(await getHoldAll(db, new Date(now + 12_000))).toMatchObject({
    alerted: false,
  });
});

test("recording the alert while an admin ends the hold-all keeps it ended", async () => {
  const now = Date.now();
  for (const [n, name] of ["a", "b", "c"].entries())
    await press(`${name}@verein.de`, new Date(now + n * 1000));
  const { since } = await getHoldAll(db, new Date(now + 3000));

  const at = new Date(now + 4000);
  const [, ended] = await Promise.all([
    noteHoldAllAlerted(db, since, at),
    db.transaction(() => endHoldAll(db, at)),
  ]);
  expect(ended).toBe(true);
  expect(await getHoldAll(db, new Date(now + 5000))).toBeNull();
});

test("the counter reads the sign-up log, so every logged event of its kinds counts", async () => {
  // Complaints from the mail service will be logged and counted the same way.
  await saveAbuseSettings(db, { notMePerHour: 2 });
  const now = new Date();
  await press("a@verein.de", now);
  await db
    .query(
      `INSERT INTO signup_log (at, event, domain) VALUES (?, 'not-me', 'gmx.de')`,
    )
    .run(now.toISOString());
  expect(await noteHoldAllEvent(db, now)).toBe("started");
});

test("presses count per calendar day in Berlin, across the end of summer time", async () => {
  // 25 October 2026 has 25 hours in Berlin.
  for (const at of [
    "2026-10-24T23:30:00+02:00",
    "2026-10-25T00:30:00+02:00",
    "2026-10-25T23:30:00+01:00",
  ])
    await db
      .query(`INSERT INTO signup_log (at, event) VALUES (?, 'not-me')`)
      .run(new Date(at).toISOString());
  const days = await countSignupEventsPerDay(
    db,
    "not-me",
    new Date("2026-10-26T00:00:00+01:00"),
    4,
  );
  expect(days).toEqual([
    { day: "2026-10-23", count: 0 },
    { day: "2026-10-24", count: 1 },
    { day: "2026-10-25", count: 2 },
    { day: "2026-10-26", count: 0 },
  ]);
});

test("every confirmation mail ends with the 'Nicht ich' line in the person's language, edited templates too", () => {
  const url = "https://letter.example/api/nicht-ich/abc.def";
  const text = (html) => html.replace(/<[^>]+>/g, "");
  for (const lang of ["de", "en"]) {
    const line = text(fillText(serverStrings(lang).notMeFooter, { url }));
    const mail = renderEmailHtml(
      "<p>Hallo</p><footer>Unser eigener Fuß</footer>",
      { notMeUrl: url, unsubscribeUrl: "https://letter.example/abmelden/x" },
      lang,
    );
    expect(text(mail)).toContain("Unser eigener Fuß");
    expect(text(mail)).toContain(line);
    expect(mail).toContain(`href="${url}"`);
    // A mail without the link gets no such line.
    expect(text(renderEmailHtml("<p>Hallo</p>", {}, lang))).not.toContain(line);
  }
});

test("the queued confirmation mail carries the link and the one-click header for the same block", async () => {
  await sign("rosa@verein.de");
  const signer = await db
    .query(
      `SELECT id, verification_token FROM signers WHERE email = 'rosa@verein.de'`,
    )
    .get();
  const args = await prepareQueuedEmail({
    kind: "verification",
    signerId: signer.id,
    baseUrl: "https://letter.example",
  });
  const header = args.headers["List-Unsubscribe"];
  const link = header.slice(1, -1);
  expect(link).toStartWith("https://letter.example/api/nicht-ich/");
  expect(args.headers["List-Unsubscribe-Post"]).toBe(
    "List-Unsubscribe=One-Click",
  );
  expect(args.notMeUrl.split("?")[0]).toBe(link);
  const token = link.slice(link.lastIndexOf("/") + 1);
  expect(readNotMeToken(token)).toBe(
    readNotMeToken(notMeToken("rosa@verein.de")),
  );
});
