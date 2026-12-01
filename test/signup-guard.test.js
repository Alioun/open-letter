// The sign-up guard: which sign-ups get their mail, which wait for the team,
// which are refused or dropped, and what the sign-up log keeps of them.
import { beforeEach, expect, test } from "bun:test";
import { addVerifiedSigner, db, resetDb } from "./helpers.js";
import { deleteExpiredUnverifiedSigners } from "../server/db.js";
import { guardResend, guardSignup } from "../server/signup-guard.js";
import { saveAbuseSettings } from "../server/abuse-settings.js";
import { purgeSignupLog, signupLogHash } from "../db/signup-log.js";
import { recordErasure, BLOCK_SIGNING } from "../db/erasure-log.js";
import { canonicalMailbox } from "../db/email-identity.js";

const HOUR = 3600_000;

beforeEach(resetDb);

// Each test signs from networks of its own: the hourly count per network
// lives in memory for the whole file.
let networks = 0;
const freshIp = () =>
  `198.51.${Math.floor(++networks / 250)}.${networks % 250}`;

function harness() {
  const mails = [];
  const ip = freshIp();
  const sign = (email, extra = {}) =>
    guardSignup(
      {
        fields: {
          name: "Rosa Beispiel",
          newsletter: false,
          showPublicly: true,
        },
        email,
        honeypot: false,
        bot: { outcome: "pass", issuedAt: new Date(Date.now() - 60_000) },
        ip,
        userAgent: "Mozilla/5.0 (Test)",
        baseUrl: "https://letter.example",
        ...extra,
      },
      { queueEmail: async (kind, args) => mails.push({ kind, ...args }) },
    );
  const resend = (email, extra = {}) =>
    guardResend(
      { email, ip, userAgent: "Mozilla/5.0 (Test)", ...extra },
      { queueEmail: async (kind, args) => mails.push({ kind, ...args }) },
    );
  return { mails, ip, sign, resend };
}

const signer = async (email) =>
  (await db
    .query(
      `SELECT name, verified, held_reason, held_group, held_at, mail_wait_until,
              last_signup_mail_at
       FROM signers WHERE email = ?`,
    )
    .get(email)) ?? null;
const log = () => db.query(`SELECT * FROM signup_log ORDER BY id`).all();
const events = async () => (await log()).map((row) => row.event);

test("a new address is stored and mailed, and the log keeps its domain and hashes only", async () => {
  const { sign, mails, ip } = harness();
  const verdict = await sign("rosa.beispiel@mail.verein.de");

  expect(verdict).toEqual({ kind: "send", mail: "verification" });
  expect(mails.map((mail) => mail.kind)).toEqual(["verification"]);
  const row = await signer("rosa.beispiel@mail.verein.de");
  expect(row.held_reason).toBeNull();
  expect(row.last_signup_mail_at).not.toBeNull();

  const [entry] = await log();
  expect(entry).toMatchObject({
    event: "mailed",
    reason: null,
    domain: "verein.de",
    freemail: 0,
    ip_hash: signupLogHash(ip),
    net_hash: signupLogHash(`${ip.split(".").slice(0, 3).join(".")}.0/24`),
    ua_hash: signupLogHash("Mozilla/5.0 (Test)"),
  });
  expect(entry.ip_hash).toMatch(/^[0-9a-f]{16}$/);
  // Nothing in the row names the person, the address or the client.
  const text = JSON.stringify(await log());
  for (const part of ["rosa", "beispiel", "Rosa", ip, "Mozilla"])
    expect(text).not.toContain(part);
});

test("a filled-in hidden field stores, sends and counts nothing, and is logged", async () => {
  const { sign, mails } = harness();
  await saveAbuseSettings(db, { ipPerHour: 2 });

  expect(await sign("bot@verein.de", { honeypot: true })).toEqual({
    kind: "drop",
    reason: "honeypot",
  });
  expect(await signer("bot@verein.de")).toBeNull();
  expect(mails).toEqual([]);
  expect(await log()).toMatchObject([{ event: "honeypot", reason: null }]);

  // The drop took no place in the network's hourly count.
  expect((await sign("one@verein.de")).kind).toBe("send");
  expect((await sign("two@verein.de")).kind).toBe("send");
});

test("a wrong bot-check answer stores, sends and counts nothing, and the person tries again", async () => {
  const { sign, mails } = harness();
  await saveAbuseSettings(db, { ipPerHour: 1 });

  const bot = { outcome: "fail", reason: "reused" };
  expect(await sign("rosa@verein.de", { bot })).toEqual({
    kind: "retry",
    error: "botCheckFailed",
    reason: "reused",
  });
  expect(await signer("rosa@verein.de")).toBeNull();
  expect(mails).toEqual([]);
  expect(await log()).toMatchObject([{ event: "bot-fail", reason: "reused" }]);
  // The hidden field still wins: a filled one is dropped without a word.
  expect((await sign("bot@verein.de", { bot, honeypot: true })).kind).toBe(
    "drop",
  );
  // Neither took the network's one place.
  expect((await sign("rosa@verein.de")).kind).toBe("send");
});

test("a sign-up without a bot-check answer, or sent within 3 seconds of it, is stored and its mail held", async () => {
  const { sign, mails } = harness();
  const noAnswer = await sign("ohne@verein.de", {
    bot: { outcome: "no-answer" },
  });
  const now = new Date();
  const fast = await sign("schnell@verein.de", {
    now,
    bot: { outcome: "pass", issuedAt: new Date(now - 2900) },
  });
  const slow = await sign("langsam@verein.de", {
    now,
    bot: { outcome: "pass", issuedAt: new Date(now - 3000) },
  });

  expect(noAnswer).toEqual({ kind: "hold", reason: "bot-noanswer", group: "bot" });
  expect(fast).toEqual({ kind: "hold", reason: "fast-form", group: "bot" });
  expect(slow).toEqual({ kind: "send", mail: "verification" });
  expect(mails.map((mail) => mail.kind)).toEqual(["verification"]);
  expect(await signer("ohne@verein.de")).toMatchObject({
    held_reason: "bot-noanswer",
    held_group: "bot",
  });
  expect(await signer("schnell@verein.de")).toMatchObject({
    held_reason: "fast-form",
  });
  expect(await log()).toMatchObject([
    { event: "held", reason: "bot-noanswer" },
    { event: "held", reason: "fast-form" },
    { event: "mailed", reason: null },
  ]);
});

test("a network gets its accepted sign-ups for the hour and is then refused with the wait", async () => {
  const { sign } = harness();
  for (let n = 1; n <= 10; n++)
    expect((await sign(`person${n}@org${n}.de`)).kind).toBe("send");

  const refused = await sign("eleven@org11.de");
  expect(refused.kind).toBe("refuse");
  expect(refused.error).toBe("networkBusy");
  expect(refused.retryAfter).toBeGreaterThan(3500);
  expect(refused.retryAfter).toBeLessThanOrEqual(3600);
  expect(await signer("eleven@org11.de")).toBeNull();
  expect((await events()).at(-1)).toBe("ip-limit");
});

test("a blocked address is dropped without a word and takes no place in the count", async () => {
  const { sign, mails } = harness();
  await saveAbuseSettings(db, { ipPerHour: 1 });
  await recordErasure(db, canonicalMailbox("blocked@verein.de"), BLOCK_SIGNING);

  for (let n = 0; n < 3; n++)
    expect(await sign("blocked@verein.de")).toEqual({
      kind: "drop",
      reason: "blocked",
    });
  expect(mails).toEqual([]);
  expect((await sign("open@verein.de")).kind).toBe("send");
  expect((await sign("next@verein.de")).kind).toBe("refuse");
});

test("IPv6 addresses of one /64 count as one network", async () => {
  const { sign } = harness();
  await saveAbuseSettings(db, { ipPerHour: 2 });
  const prefix = `2001:db8:${(++networks).toString(16)}`;
  const from = (email, ip) => sign(email, { ip });
  expect((await from("a@v6.de", `${prefix}:1::a`)).kind).toBe("send");
  expect((await from("b@v6.de", `${prefix}:1:0:0:0:b`)).kind).toBe("send");
  expect((await from("c@v6.de", `${prefix}:1::c`)).kind).toBe("refuse");
  expect((await from("c@v6.de", `${prefix}:2::a`)).kind).toBe("send");
});

test("an address gets one mail a day: a second sign-up within it is kept and mails nothing", async () => {
  const { sign, mails } = harness();
  expect((await sign("twice@verein.de")).kind).toBe("send");
  const before = await signer("twice@verein.de");

  expect(
    await sign("twice@verein.de", { fields: { name: "Someone Else" } }),
  ).toEqual({ kind: "skip-mail" });
  expect(mails).toHaveLength(1);
  expect(await signer("twice@verein.de")).toEqual(before);
  expect(await events()).toEqual(["mailed", "address-limit"]);

  // A day later the address may get a mail again.
  const later = new Date(Date.now() + 24 * HOUR + 1000);
  expect(await sign("twice@verein.de", { now: later })).toEqual({
    kind: "send",
    mail: "verification",
  });
  expect(mails).toHaveLength(2);
});

test("an address that signed already gets one 'already signed' mail a day", async () => {
  const { sign, mails } = harness();
  const { email } = await addVerifiedSigner({ email: "done@verein.de" });

  expect(await sign(email)).toEqual({ kind: "send", mail: "already-signed" });
  expect(await sign(email)).toEqual({ kind: "skip-mail" });
  expect(mails.map((mail) => mail.kind)).toEqual(["already-signed"]);
  expect(await events()).toEqual(["already-signed", "address-limit"]);
});

test("the sixth mail within an hour to one domain is held for 72 hours, subdomains included", async () => {
  const { sign, mails } = harness();
  for (let n = 1; n <= 5; n++)
    expect((await sign(`mdb${n}@bundestag.de`)).kind).toBe("send");

  const now = new Date();
  const held = await sign("mdb6@wahlkreis.bundestag.de", { now });
  expect(held).toEqual({
    kind: "hold",
    reason: "domain",
    group: "domain:bundestag.de",
  });
  expect(mails).toHaveLength(5);
  expect(await signer("mdb6@wahlkreis.bundestag.de")).toMatchObject({
    name: "Rosa Beispiel",
    verified: 0,
    held_reason: "domain",
    held_group: "domain:bundestag.de",
    held_at: now.toISOString(),
    mail_wait_until: new Date(now.getTime() + 72 * HOUR).toISOString(),
    last_signup_mail_at: null,
  });
  expect((await log()).at(-1)).toMatchObject({
    event: "held",
    reason: "domain",
    domain: "bundestag.de",
  });

  // Another domain is not affected, and an hour later the domain sends again.
  expect((await sign("someone@verein.de")).kind).toBe("send");
  const later = new Date(Date.now() + HOUR + 1000);
  expect((await sign("mdb7@bundestag.de", { now: later })).kind).toBe("send");
});

test("signing again for a held address leaves its hold and its values as they are", async () => {
  const { sign, mails } = harness();
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await sign("first@parlament.de");
  await sign("held@parlament.de");
  const held = await signer("held@parlament.de");

  const later = new Date(Date.now() + 2 * HOUR);
  expect(
    await sign("held@parlament.de", {
      now: later,
      fields: { name: "Changed Name", newsletter: true, showPublicly: true },
    }),
  ).toEqual({ kind: "hold", reason: "domain", group: "domain:parlament.de" });
  expect(await signer("held@parlament.de")).toEqual(held);
  expect(mails).toHaveLength(1);
});

test("a held sign-up ends when its 72 hours are over", async () => {
  const { sign } = harness();
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await sign("first@landtag.de");
  const now = new Date();
  await sign("waiting@landtag.de", { now });

  await deleteExpiredUnverifiedSigners(new Date(now.getTime() + 71 * HOUR));
  expect(await signer("waiting@landtag.de")).not.toBeNull();
  await deleteExpiredUnverifiedSigners(new Date(now.getTime() + 73 * HOUR));
  expect(await signer("waiting@landtag.de")).toBeNull();
});

test("freemail domains have their own limit each and one for all of them together", async () => {
  const { sign } = harness();
  await saveAbuseSettings(db, {
    freemailDomainPerHour: 3,
    freemailPerHour: 5,
  });
  for (let n = 1; n <= 3; n++)
    expect((await sign(`g${n}@gmail.com`)).kind).toBe("send");
  expect(await sign("g4@gmail.com")).toEqual({
    kind: "hold",
    reason: "freemail-domain",
    group: "domain:gmail.com",
  });
  for (let n = 1; n <= 2; n++)
    expect((await sign(`w${n}@web.de`)).kind).toBe("send");
  expect(await sign("x@gmx.de")).toEqual({
    kind: "hold",
    reason: "freemail-total",
    group: "freemail",
  });
  expect((await log()).at(-1)).toMatchObject({
    event: "held",
    reason: "freemail-total",
    domain: "gmx.de",
    freemail: 1,
  });
});

test("an admin's freemail list decides which domains count as freemail", async () => {
  const { sign } = harness();
  await saveAbuseSettings(db, { domainPerHour: 1, freemail: ["verein.de"] });
  expect((await sign("a@verein.de")).kind).toBe("send");
  expect((await sign("b@verein.de")).kind).toBe("send");
  expect((await sign("a@gmail.com")).kind).toBe("send");
  expect((await sign("b@gmail.com")).kind).toBe("hold");
});

test("sending the mail again keeps to the same limits, and never for a held sign-up", async () => {
  const { sign, resend, mails } = harness();
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await sign("asked@kanzlei.de");
  await sign("held@kanzlei.de");

  expect(await resend("held@kanzlei.de")).toBeNull();
  expect(await resend("asked@kanzlei.de")).toEqual({ kind: "skip-mail" });
  expect(await resend("nobody@kanzlei.de")).toBeNull();
  expect(mails).toHaveLength(1);
  expect((await events()).at(-1)).toBe("address-limit");
});

test("sending the mail again renews a sign-up whose link ran out, but not a held one", async () => {
  const { sign, resend, mails } = harness();
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await sign("late@stiftung.de");
  await sign("held@stiftung.de");
  // A day and more later both links have run out.
  await db
    .query(
      `UPDATE signers SET last_signup_mail_at = ?, mail_wait_until = ?,
              token_expires_at = ?, held_at = CASE WHEN held_at IS NULL THEN NULL ELSE ? END
       WHERE email LIKE '%@stiftung.de'`,
    )
    .run(
      new Date(Date.now() - 25 * HOUR).toISOString(),
      new Date(Date.now() - HOUR).toISOString(),
      new Date(Date.now() - HOUR).toISOString(),
      new Date(Date.now() - 73 * HOUR).toISOString(),
    );
  const later = new Date(Date.now() + 2 * HOUR);

  expect(await resend("late@stiftung.de", { now: later })).toEqual({
    kind: "send",
    mail: "verification",
  });
  expect(await resend("held@stiftung.de", { now: later })).toBeNull();
  expect(mails.map((mail) => mail.kind)).toEqual([
    "verification",
    "verification",
  ]);
  expect(
    new Date((await signer("late@stiftung.de")).mail_wait_until).getTime(),
  ).toBeGreaterThan(Date.now());
});

test("the sweep removes log rows older than the days it keeps them", async () => {
  const now = Date.now();
  const at = (days) => new Date(now - days * 24 * HOUR).toISOString();
  for (const days of [8, 6, 0])
    await db
      .query(`INSERT INTO signup_log (at, event) VALUES (?, 'mailed')`)
      .run(at(days));

  expect(await purgeSignupLog(db, new Date(now - 7 * 24 * HOUR))).toBe(1);
  expect((await log()).map((row) => row.at)).toEqual([at(6), at(0)]);
});

test("the admin's limits are checked before they are stored", async () => {
  await expect(saveAbuseSettings(db, { domainPerHour: 0 })).rejects.toThrow(
    "ganze Zahl",
  );
  await expect(
    saveAbuseSettings(db, { freemail: ["mail.gmx.de"] }),
  ).rejects.toThrow("keine Domain");
  await expect(saveAbuseSettings(db, { unknown: 1 })).rejects.toThrow(
    "Unbekannte Einstellung",
  );

  const saved = await saveAbuseSettings(db, {
    domainPerHour: 8,
    freemail: ["@Example.org", "gmx.de", "gmx.de"],
  });
  expect(saved.changed).toBe(2);
  expect(saved.settings.domainPerHour).toBe(8);
  expect(saved.settings.freemail).toEqual(["example.org", "gmx.de"]);
  expect(saved.defaults.domainPerHour).toBe(5);

  const reset = await saveAbuseSettings(db, { domainPerHour: null });
  expect(reset.changed).toBe(1);
  expect(reset.overrides).toEqual({ freemail: ["example.org", "gmx.de"] });
  expect(reset.settings.domainPerHour).toBe(5);
});
