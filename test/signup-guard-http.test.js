// The sign-up limits as a caller of /api/sign sees them: the answer for a
// busy network, a held mail, and the hidden field, and what the server keeps.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

let server;
beforeAll(async () => {
  // Behind a proxy, so each test signs from an address of its own.
  server = await startAdminServer({
    env: { REQUIRE_API_TOKEN: "false", TRUST_PROXY: "true" },
  });
}, 120_000);
afterAll(() => server?.stop());

const sign = async (ip, email, extra = {}) =>
  server.request("/api/sign", {
    method: "POST",
    headers: { "X-Forwarded-For": ip },
    body: {
      name: "Rosa Beispiel",
      email,
      agree: true,
      ...(await solvedForServer()),
      ...extra,
    },
  });
const query = (sql, ...params) =>
  server.sql((db) => db.query(sql).all(...params));

test("the 11th accepted sign-up from one network in an hour is refused with the wait and stores nothing", async () => {
  const answers = [];
  for (let n = 1; n <= 10; n++)
    answers.push(await sign("203.0.113.10", `person${n}@verein${n}.de`));
  for (const answer of answers) expect(answer.status).toBe(200);

  const refused = await sign("203.0.113.10", "person11@verein11.de");
  expect(refused.status).toBe(429);
  const retryAfter = Number(refused.headers.get("Retry-After"));
  expect(retryAfter).toBeGreaterThan(3500);
  expect(retryAfter).toBeLessThanOrEqual(3600);
  const { error } = await refused.json();
  expect(error).toMatch(/mobile/i);
  expect(error).toContain(`${Math.ceil(retryAfter / 60)} `);
  expect(error).not.toContain("{minutes}");
  expect(
    await query(
      "SELECT 1 FROM signers WHERE email = ?",
      "person11@verein11.de",
    ),
  ).toEqual([]);
  expect(
    await query("SELECT event FROM signup_log WHERE domain = 'verein11.de'"),
  ).toEqual([{ event: "ip-limit" }]);

  // Another network signs as before.
  expect((await sign("203.0.113.11", "person11@verein11.de")).status).toBe(200);
});

test("the 6th sign-up in an hour to one domain is stored and held, and answered as any other", async () => {
  const answers = [];
  for (let n = 1; n <= 6; n++) {
    const response = await sign(`203.0.113.${20 + n}`, `mdb${n}@landtag.de`);
    answers.push({ status: response.status, body: await response.json() });
  }
  expect(answers[5]).toEqual(answers[0]);
  expect(answers[0].status).toBe(200);
  expect(answers[0].body.ok).toBe(true);

  const rows = await query(
    `SELECT email, held_reason, held_group, held_at IS NOT NULL AS held,
            mail_wait_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+71 hours') AS waits
     FROM signers WHERE email LIKE '%@landtag.de' ORDER BY id`,
  );
  expect(rows).toHaveLength(6);
  expect(rows.slice(0, 5).every((row) => !row.held)).toBe(true);
  expect(rows[5]).toEqual({
    email: "mdb6@landtag.de",
    held_reason: "domain",
    held_group: "domain:landtag.de",
    held: 1,
    waits: 1,
  });
  const jobs = await query(
    "SELECT COUNT(*) AS n FROM _honker_live WHERE queue = 'emails'",
  );
  expect(jobs[0].n).toBeGreaterThanOrEqual(5);
  expect(
    (
      await query(
        "SELECT event FROM signup_log WHERE domain = 'landtag.de' ORDER BY id",
      )
    ).map((row) => row.event),
  ).toEqual(["mailed", "mailed", "mailed", "mailed", "mailed", "held"]);
});

test("a filled-in hidden field is answered with success and stores nothing", async () => {
  const usual = await sign("203.0.113.40", "echt@kirche.de");
  const trapped = await sign("203.0.113.40", "falle@kirche.de", {
    remarks: "https://spam.example",
  });
  expect(trapped.status).toBe(200);
  expect(await trapped.json()).toEqual(await usual.json());
  expect(
    await query("SELECT 1 FROM signers WHERE email = ?", "falle@kirche.de"),
  ).toEqual([]);
  expect(
    await query(
      "SELECT event, ip_hash IS NOT NULL AS hashed FROM signup_log WHERE domain = 'kirche.de' ORDER BY id",
    ),
  ).toEqual([
    { event: "mailed", hashed: 1 },
    { event: "honeypot", hashed: 1 },
  ]);
  const logged = JSON.stringify(await query("SELECT * FROM signup_log"));
  expect(logged).not.toContain("@");
  expect(logged).not.toContain("203.0.113");
});

test("a sign-up address in any spelling but the one its mail goes to is refused, so one mailbox cannot pass as many", async () => {
  for (const email of [
    "victim@bundestag.de(tag0)",
    "victim(tag1)@bundestag.de",
    '"victim"@bundestag.de',
    "<victim@bundestag.de>",
    "victim@bundestag.de,other@bundestag.de",
    "victim@ｂundestag.de",
    "ｖictim@bundestag.de",
    "victim@bundestag.de.",
    "victim@xn--bundestg-5za.de",
    "vic\u0001tim@bundestag.de",
    "vic\u007ftim@bundestag.de",
    "vic\u200btim@bundestag.de",
    "vic\u00adtim@bundestag.de",
  ]) {
    const answer = await sign("203.0.113.50", email);
    expect(answer.status).toBe(400);
  }
  expect(
    await query("SELECT 1 FROM signers WHERE email LIKE '%ictim%'"),
  ).toEqual([]);
  expect((await sign("203.0.113.50", "victim+tag@bundestag.de")).status).toBe(
    200,
  );
  expect((await sign("203.0.113.50", "rosa@münchen.de")).status).toBe(200);
});

test("an address stored before the stricter sign-up check can still be looked up, as deletion and test mails use the same check", async () => {
  await server.sql((db) =>
    db
      .query("INSERT INTO signers (name, email, verified) VALUES ('Alt', ?, 1)")
      .run('"legacy"@example.org'),
  );
  const token = await server.login();
  const found = await server.request("/api/admin/signers/lookup", {
    method: "POST",
    token,
    body: { email: '"legacy"@example.org' },
  });
  expect(found.status).toBe(200);
});

test("the team reads and changes the limits, and each change is in the admin log", async () => {
  const token = await server.login();
  const read = await server.request("/api/admin/abuse-settings", { token });
  expect(read.status).toBe(200);
  const before = await read.json();
  expect(before.settings.domainPerHour).toBe(5);
  expect(before.overrides).toEqual({});

  const saved = await server.request("/api/admin/abuse-settings", {
    method: "POST",
    token,
    body: { domainPerHour: 8, freemail: ["Riseup.net", "gmx.de"] },
  });
  expect(saved.status).toBe(200);
  const after = await saved.json();
  expect(after.settings.domainPerHour).toBe(8);
  expect(after.settings.freemail).toEqual(["riseup.net", "gmx.de"]);
  expect(after.changed).toBe(2);
  expect(
    await query(
      "SELECT count FROM admin_actions WHERE action = 'settings.abuse'",
    ),
  ).toEqual([{ count: 2 }]);

  const refused = await server.request("/api/admin/abuse-settings", {
    method: "POST",
    token,
    body: { domainPerHour: 0 },
  });
  expect(refused.status).toBe(400);
  expect((await server.request("/api/admin/abuse-settings")).status).toBe(401);
});
