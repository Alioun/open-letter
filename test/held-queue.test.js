// The held queue: what the review shows of each group, and what release,
// discard and the purge do with its sign-ups.
import { beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { db, resetDb } from "./helpers.js";
import {
  deleteExpiredUnverifiedSigners,
  getExpiredUnmailedSignups,
} from "../server/db.js";
import { guardSignup } from "../server/signup-guard.js";
import { saveAbuseSettings } from "../server/abuse-settings.js";
import {
  discardHeldGroup,
  listHeldGroups,
  noteReleasedMail,
  planRelease,
  releaseHeldGroup,
  sendReleasedMail,
} from "../server/held-queue.js";
import { countMailedSince } from "../db/signup-log.js";

const HOUR = 3600_000;
const GAP = 36_000;

beforeEach(resetDb);

// Every sign-up from a /24 of its own, so no network limit applies.
let networks = 0;
const freshIp = () => `10.${++networks >> 8}.${networks & 255}.1`;

const sign = (email, { name = "Rosa Beispiel", ip = freshIp() } = {}) =>
  guardSignup(
    {
      fields: { name, newsletter: false, showPublicly: true },
      email,
      honeypot: false,
      bot: { outcome: "pass", issuedAt: new Date(Date.now() - 60_000) },
      ip,
      userAgent: "Mozilla/5.0 (Test)",
      baseUrl: "https://letter.example",
    },
    { queueEmail: async () => {} },
  );

// Holds `count` sign-ups to `domain` behind one that went out.
async function holdDomain(domain, count, names = []) {
  await sign(`first@${domain}`);
  for (let n = 0; n < count; n++)
    expect(
      (await sign(`person${n}@${domain}`, { name: names[n] ?? `Person ${n}` }))
        .kind,
    ).toBe("hold");
}

const queued = () => {
  const mails = [];
  return {
    mails,
    queueEmail: async (kind, args, options) =>
      mails.push({ kind, ...args, at: options?.at }),
  };
};

const signerRow = async (email) =>
  (await db
    .query(
      `SELECT held_reason, held_group, held_at, mail_wait_until,
              last_signup_mail_at
       FROM signers WHERE email = ?`,
    )
    .get(email)) ?? null;
const signerId = async (email) =>
  (await db.query(`SELECT id FROM signers WHERE email = ?`).get(email)).id;
const logEvents = async (event) =>
  db.query(`SELECT * FROM signup_log WHERE event = ? ORDER BY id`).all(event);

test("the review shows each held group with its count, reason, evidence and sample names, oldest first", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 3, ["Jana Albrecht", "Tobias Kern"]);
  await holdDomain("verein.de", 1);

  const queue = await listHeldGroups();
  expect(queue.total).toBe(4);
  expect(queue.expiringSoon).toBe(0);
  expect(queue.groups.map((group) => [group.key, group.count])).toEqual([
    ["domain:landtag.de", 3],
    ["domain:verein.de", 1],
  ]);
  const [landtag] = queue.groups;
  expect(landtag).toMatchObject({
    label: "landtag.de",
    reason: "domain",
    sent: 1,
    networks: 3,
    notMe: 0,
    domains: null,
    names: ["Jana Albrecht", "Tobias Kern", "Person 2"],
  });
  expect(landtag.hourly.reduce((sum, hour) => sum + hour.count, 0)).toBe(3);
  expect(Date.parse(landtag.firstEndsAt) - Date.parse(landtag.from)).toBe(
    72 * HOUR,
  );
  // Released now, the third mail would go out two gaps after the first.
  expect(Date.parse(landtag.releaseEndsAt) - Date.now()).toBeGreaterThan(
    2 * GAP - 5000,
  );
  expect(queue.limits.domainPerHour).toBe(1);
  // The review sees names, never addresses.
  expect(JSON.stringify(queue)).not.toContain("@");
});

test("a freemail group shows how its held sign-ups split by domain", async () => {
  await saveAbuseSettings(db, { freemailPerHour: 1 });
  await sign("first@gmail.com");
  for (const email of ["a@gmx.de", "b@gmx.de", "c@web.de"])
    expect((await sign(email)).kind).toBe("hold");

  const [group] = (await listHeldGroups()).groups;
  expect(group).toMatchObject({
    key: "freemail",
    label: "Freemail zusammen",
    reason: "freemail-total",
    count: 3,
    sent: 1,
    domains: [
      ["gmx.de", 2],
      ["web.de", 1],
    ],
  });
});

test("release queues each mail at most 100 an hour per domain, after the mails planned already", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const signups = [
    ...Array.from({ length: 250 }, (_, n) => ({ id: n, domain: "gmx.de" })),
    ...Array.from({ length: 3 }, (_, n) => ({ id: 300 + n, domain: "web.de" })),
  ];
  const planned = new Map([["web.de", now.getTime() + 10 * GAP]]);
  const plan = planRelease(signups, planned, now);
  const at = (domain) =>
    plan
      .filter((signup) => signup.domain === domain)
      .map((signup) => signup.sendAt.getTime() - now.getTime());

  const gmx = at("gmx.de");
  expect(gmx[0]).toBe(0);
  expect(gmx.at(-1)).toBe(249 * GAP);
  // No hour holds more than 100 of them.
  for (const start of gmx)
    expect(gmx.filter((t) => t >= start && t < start + HOUR).length).toBe(
      Math.min(100, gmx.filter((t) => t >= start).length),
    );
  expect(at("web.de")).toEqual([11 * GAP, 12 * GAP, 13 * GAP]);
});

test("release queues the group's mails paced, skips the limits and holds none again", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 3);
  const [group] = (await listHeldGroups()).groups;
  const { mails, queueEmail } = queued();
  const now = new Date();

  const result = await releaseHeldGroup(
    {
      group: group.key,
      through: new Date(group.through),
      baseUrl: "https://x",
      now,
    },
    { queueEmail },
  );

  expect(result.count).toBe(3);
  expect(mails.map((mail) => mail.kind)).toEqual(Array(3).fill("verification"));
  expect(mails.map((mail) => mail.at.getTime() - now.getTime())).toEqual([
    0,
    GAP,
    2 * GAP,
  ]);
  expect(Date.parse(result.lastSendAt)).toBe(now.getTime() + 2 * GAP);
  const row = await signerRow("person2@landtag.de");
  expect(row).toMatchObject({
    held_reason: null,
    held_group: null,
    held_at: null,
  });
  expect(Date.parse(row.last_signup_mail_at)).toBe(now.getTime() + 2 * GAP);
  expect(Date.parse(row.mail_wait_until)).toBe(
    now.getTime() + 2 * GAP + 24 * HOUR,
  );
  expect((await listHeldGroups()).total).toBe(0);

  // Logged as released, and not counted against the domain's limit.
  expect((await logEvents("released")).map((entry) => entry.domain)).toEqual(
    Array(3).fill("landtag.de"),
  );
  expect(
    await countMailedSince(db, new Date(Date.now() - HOUR), {
      domain: "landtag.de",
    }),
  ).toBe(1);

  // A repeated sign-up before the released mail went out gets no second one.
  expect((await sign("person2@landtag.de")).kind).toBe("skip-mail");
});

test("release covers the group only as far as the admin saw it", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 1);
  const [seen] = (await listHeldGroups()).groups;
  await Bun.sleep(5);
  expect((await sign("late@landtag.de")).kind).toBe("hold");

  const { queueEmail } = queued();
  const result = await releaseHeldGroup(
    { group: seen.key, through: new Date(seen.through), baseUrl: "https://x" },
    { queueEmail },
  );
  expect(result.count).toBe(1);
  expect((await signerRow("late@landtag.de")).held_group).toBe(
    "domain:landtag.de",
  );
});

test("a second release to the same domain queues after the first one's mails", async () => {
  await saveAbuseSettings(db, { freemailPerHour: 2 });
  await sign("first@gmx.de");
  await sign("second@web.de");
  expect((await sign("a@gmx.de")).kind).toBe("hold");
  expect((await sign("b@gmx.de")).kind).toBe("hold");
  await saveAbuseSettings(db, {
    freemailPerHour: 100,
    freemailDomainPerHour: 1,
  });
  expect((await sign("c@gmx.de")).kind).toBe("hold");
  const groups = (await listHeldGroups()).groups;
  expect(groups.map((group) => group.key)).toEqual([
    "freemail",
    "domain:gmx.de",
  ]);
  const now = new Date();
  const { mails, queueEmail } = queued();
  for (const group of groups)
    await releaseHeldGroup(
      {
        group: group.key,
        through: new Date(group.through),
        baseUrl: "https://x",
        now,
      },
      { queueEmail },
    );
  expect(mails.map((mail) => mail.at.getTime() - now.getTime())).toEqual([
    0,
    GAP,
    2 * GAP,
  ]);
});

test("a release plans after the domain's released mail of the last hour", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 1);
  const [group] = (await listHeldGroups()).groups;
  const now = new Date();
  // An earlier release's last mail to the domain went out 30 seconds ago.
  await noteReleasedMail(
    await signerId("first@landtag.de"),
    new Date(now.getTime() - 30_000),
  );

  const { mails, queueEmail } = queued();
  await releaseHeldGroup(
    {
      group: group.key,
      through: new Date(group.through),
      baseUrl: "https://x",
      now,
    },
    { queueEmail },
  );
  expect(mails.map((mail) => mail.at.getTime() - now.getTime())).toEqual([
    GAP - 30_000,
  ]);
  expect(mails[0].released).toBe(true);
});

test("a release plans after the domain's released mails still waiting, overdue ones too", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 3);
  const [earlier] = (await listHeldGroups()).groups;
  // Released two hours ago, its mails waited through downtime and are
  // overdue now.
  await releaseHeldGroup(
    {
      group: earlier.key,
      through: new Date(earlier.through),
      baseUrl: "https://x",
      now: new Date(Date.now() - 2 * HOUR),
    },
    queued(),
  );
  expect((await sign("late@landtag.de")).kind).toBe("hold");
  const now = new Date();
  const [group] = (await listHeldGroups(now)).groups;
  expect(Date.parse(group.releaseEndsAt)).toBe(now.getTime() + 3 * GAP);

  // A confirmed sign-up's mail no longer waits.
  await db
    .query(`UPDATE signers SET verified = 1 WHERE email = 'person0@landtag.de'`)
    .run();
  const { mails, queueEmail } = queued();
  await releaseHeldGroup(
    {
      group: group.key,
      through: new Date(group.through),
      baseUrl: "https://x",
      now,
    },
    { queueEmail },
  );
  expect(mails.map((mail) => mail.at.getTime() - now.getTime())).toEqual([
    2 * GAP,
  ]);
});

test("released mails to one domain go out a gap apart, also from concurrent workers", async () => {
  const emails = ["a@landtag.de", "b@landtag.de", "a@verein.de"];
  for (const email of emails) expect((await sign(email)).kind).toBe("send");
  const sent = [];
  const send = async (email) =>
    sendReleasedMail(email, async () => {
      await Bun.sleep(5);
      sent.push(email);
      await noteReleasedMail(await signerId(email), new Date());
    });

  const results = await Promise.allSettled(emails.map(send));

  expect(sent.toSorted()).toEqual(["a@landtag.de", "a@verein.de"]);
  expect(results[1].status).toBe("rejected");
  expect(results[1].reason).toMatchObject({ defer: true });
  expect(results[1].reason.retryAfterS).toBeGreaterThan(30);
  expect(results[1].reason.retryAfterS).toBeLessThanOrEqual(36);
  expect(
    (await logEvents("release-sent")).map((entry) => entry.domain).toSorted(),
  ).toEqual(["landtag.de", "verein.de"]);
  // Released mails do not count against the domain's limit for new sign-ups.
  expect(
    await countMailedSince(db, new Date(Date.now() - HOUR), {
      domain: "landtag.de",
    }),
  ).toBe(2);
});

test("a released mail whose send failed after its claim still holds the domain's gap", async () => {
  for (const email of ["a@landtag.de", "b@landtag.de"])
    expect((await sign(email)).kind).toBe("send");
  await expect(
    sendReleasedMail("a@landtag.de", async () => {
      throw new Error("disk I/O error");
    }),
  ).rejects.toThrow("disk I/O error");

  const sent = [];
  await expect(
    sendReleasedMail("b@landtag.de", async () => sent.push("b")),
  ).rejects.toMatchObject({ defer: true });
  expect(sent).toEqual([]);
  // The log shows no mail that did not go out.
  expect(await logEvents("release-sent")).toEqual([]);
});

test("a released mail still in flight holds its domain, and the gap counts from when it finished", async () => {
  for (const email of ["a@landtag.de", "b@landtag.de"])
    expect((await sign(email)).kind).toBe("send");
  const start = Date.now();
  const sent = [];
  const sendB = () =>
    sendReleasedMail("b@landtag.de", async () => sent.push("b"));
  try {
    await sendReleasedMail("a@landtag.de", async () => {
      // The mail service takes 40 seconds over the first mail.
      setSystemTime(new Date(start + 40_000));
      await expect(sendB()).rejects.toMatchObject({ defer: true });
      sent.push("a");
      await noteReleasedMail(await signerId("a@landtag.de"), new Date());
    });
    setSystemTime(new Date(start + 70_000));
    await expect(sendB()).rejects.toMatchObject({ defer: true });
    setSystemTime(new Date(start + 77_000));
    await sendB();
  } finally {
    setSystemTime();
  }
  expect(sent).toEqual(["a", "b"]);
});

test("a released mail that sends for longer than its claim still holds its domain", async () => {
  for (const email of ["a@landtag.de", "b@landtag.de"])
    expect((await sign(email)).kind).toBe("send");
  const start = Date.now();
  const sent = [];
  let finish;
  jest.useFakeTimers();
  try {
    const first = sendReleasedMail(
      "a@landtag.de",
      () => new Promise((resolve) => (finish = resolve)),
    );
    // The mail service keeps the first mail for an hour.
    for (let minute = 5; minute <= 60; minute += 5) {
      setSystemTime(new Date(start + minute * 60_000));
      jest.advanceTimersByTime(5 * 60_000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      await expect(
        sendReleasedMail("b@landtag.de", async () => sent.push("b")),
      ).rejects.toMatchObject({ defer: true });
    }
    finish();
    await first;
  } finally {
    jest.useRealTimers();
    setSystemTime();
  }
  expect(sent).toEqual([]);
});

test("a released mail starts the address's day when it goes out, recorded once when replayed", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 1);
  const [group] = (await listHeldGroups()).groups;
  await releaseHeldGroup(
    {
      group: group.key,
      through: new Date(group.through),
      baseUrl: "https://x",
    },
    queued(),
  );
  // Planned for 25 hours ago, the mail goes out only now.
  const id = await signerId("person0@landtag.de");
  await db
    .query(`UPDATE signers SET last_signup_mail_at = ? WHERE id = ?`)
    .run(new Date(Date.now() - 25 * HOUR).toISOString(), id);
  const sentAt = new Date();
  await noteReleasedMail(id, sentAt);
  await noteReleasedMail(id, sentAt);

  expect(
    Date.parse((await signerRow("person0@landtag.de")).last_signup_mail_at),
  ).toBe(sentAt.getTime());
  expect((await logEvents("release-sent")).map((entry) => entry.at)).toEqual([
    sentAt.toISOString(),
  ]);
  expect((await sign("person0@landtag.de")).kind).toBe("skip-mail");
});

test("a decision with an empty group covers no sign-up", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 1);
  await holdDomain("verein.de", 1);
  const { mails, queueEmail } = queued();
  const through = new Date();

  expect(await discardHeldGroup({ group: "", through })).toEqual({
    count: 0,
  });
  expect(
    (
      await releaseHeldGroup(
        { group: "", through, baseUrl: "https://x" },
        { queueEmail },
      )
    ).count,
  ).toBe(0);
  expect(mails).toEqual([]);
  expect((await listHeldGroups()).total).toBe(2);
});

test("discard deletes the group's sign-ups, sends nothing and blocks no one", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 2);
  const [group] = (await listHeldGroups()).groups;

  const result = await discardHeldGroup({
    group: group.key,
    through: new Date(group.through),
  });

  expect(result).toEqual({ count: 2 });
  expect(await signerRow("person0@landtag.de")).toBeNull();
  expect(await signerRow("first@landtag.de")).not.toBeNull();
  expect((await logEvents("discarded")).length).toBe(2);
  expect((await listHeldGroups()).total).toBe(0);
  // The person can sign again; the domain's limit still applies.
  expect((await sign("person0@landtag.de")).kind).toBe("hold");
});

test("a held sign-up nobody decides on runs out after 72 hours and is logged apart from other lost ones", async () => {
  await saveAbuseSettings(db, { domainPerHour: 1 });
  await holdDomain("landtag.de", 2);
  const later = new Date(Date.now() + 71 * HOUR);
  expect((await listHeldGroups(later)).expiringSoon).toBe(2);
  expect((await listHeldGroups(later)).groups[0].expiringSoon).toBe(2);

  // The sign-up whose mail went out runs out too, as one whose mail never
  // went out: the test sends no mail.
  const after = new Date(Date.now() + 73 * HOUR);
  expect(await deleteExpiredUnverifiedSigners(after)).toBe(3);
  expect(await signerRow("person0@landtag.de")).toBeNull();
  expect(
    (await logEvents("expired")).map((entry) => [entry.domain, entry.reason]),
  ).toEqual([
    ["landtag.de", "domain"],
    ["landtag.de", "domain"],
  ]);
  expect((await getExpiredUnmailedSignups(after)).count).toBe(1);
});
