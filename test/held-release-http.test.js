// Released mails as the mail worker sends them: paced per domain when many
// are due at once, and each one starts its address's day when it goes out.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

const HOUR = 3600_000;
const mail = mkdtempSync(join(tmpdir(), "open-letter-mail-"));
const lines = (name) =>
  existsSync(join(mail, name))
    ? readFileSync(join(mail, name), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
async function until(read, what) {
  for (let waited = 0; waited < 30_000; waited += 250) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

let server;
let token;
beforeAll(async () => {
  server = await startAdminServer({
    env: {
      REQUIRE_API_TOKEN: "false",
      TRUST_PROXY: "true",
      MAIL_FIXTURE_DIR: mail,
      EMAIL_PROVIDER: "resend",
      EMAIL_FROM: "Fixture <fixture@example.invalid>",
      RESEND_API_KEY: "re_fixture_only",
    },
    preload: ["./test/fixtures/mail-outage.js"],
  });
  token = await server.login();
}, 120_000);
afterAll(async () => {
  await server?.stop();
  rmSync(mail, { recursive: true, force: true });
});

let addresses = 0;
const sign = async (email) =>
  server.request("/api/sign", {
    method: "POST",
    headers: { "X-Forwarded-For": `198.18.${++addresses}.1` },
    body: {
      name: "Rosa Beispiel",
      email,
      agree: true,
      ...(await solvedForServer()),
    },
  });
const call = (path, options = {}) =>
  server.request(path, { token, ...options });
const post = (path, body) => call(path, { method: "POST", body });
const query = (sql, ...params) =>
  server.sql((db) => db.query(sql).all(...params));
const mailsTo = (emails) =>
  lines("messages.jsonl").filter((message) => emails.includes(message.to));
const refusalsTo = (email) =>
  lines("refused.jsonl").filter((line) => line.to === email).length;
const dueNow = () =>
  query(
    "UPDATE _honker_live SET run_at = unixepoch() WHERE queue = 'emails' AND state != 'processing'",
  );
const limitDomains = (domainPerHour) =>
  post("/api/admin/abuse-settings", { domainPerHour });

// One mail goes out to `domain`, the next `count` are held, and the team
// releases them.
async function release(domain, count) {
  await limitDomains(1);
  expect((await sign(`first@${domain}`)).status).toBe(200);
  const held = Array.from({ length: count }, (_, n) => `held${n}@${domain}`);
  for (const email of held) expect((await sign(email)).status).toBe(200);
  const queue = await (await call("/api/admin/held")).json();
  const group = queue.groups.find((entry) => entry.key === `domain:${domain}`);
  expect(group.count).toBe(count);
  const released = await post("/api/admin/held/release", {
    group: group.key,
    through: group.through,
  });
  expect(released.status).toBe(200);
  return held;
}

test("released mails due at once still go out one per gap to a domain", async () => {
  const held = await release("landtag.de", 3);
  // The worker was down: every released mail is overdue.
  await dueNow();

  await until(() => mailsTo(held).length, "the first released mail");
  await Bun.sleep(3000);
  expect(mailsTo(held)).toHaveLength(1);
  const waiting = await query(
    `SELECT run_at - unixepoch() AS wait FROM _honker_live
     WHERE queue = 'emails' AND payload LIKE '%"released":true%'`,
  );
  expect(waiting).toHaveLength(2);
  for (const job of waiting) expect(job.wait).toBeGreaterThan(20);
  const log = await query(
    "SELECT domain FROM signup_log WHERE event = 'release-sent'",
  );
  expect(log).toEqual([{ domain: "landtag.de" }]);
}, 60_000);

test("a released mail whose acceptance was not recorded still holds the domain's gap", async () => {
  await limitDomains(1);
  expect((await sign("first@kreistag.de")).status).toBe(200);
  // The first mail's link has started, so the fixture's failure hits the
  // released mail.
  await until(async () => {
    const [row] = await query(
      "SELECT token_expires_at FROM signers WHERE email = 'first@kreistag.de'",
    );
    return row.token_expires_at;
  }, "the first mail's link");
  const held = ["a@kreistag.de", "b@kreistag.de", "c@kreistag.de"];
  for (const email of held) expect((await sign(email)).status).toBe(200);
  const queue = await (await call("/api/admin/held")).json();
  const group = queue.groups.find(
    (entry) => entry.key === "domain:kreistag.de",
  );
  // The service takes the first released mail, but recording it fails.
  writeFileSync(join(mail, "fail-window"), "");
  expect(
    (
      await post("/api/admin/held/release", {
        group: group.key,
        through: group.through,
      })
    ).status,
  ).toBe(200);
  await dueNow();

  await until(() => mailsTo(held).length, "the first released mail");
  await Bun.sleep(3000);
  expect(existsSync(join(mail, "fail-window"))).toBe(false);
  expect(mailsTo(held)).toHaveLength(1);
}, 60_000);

test("a released mail sent late starts the address's day when it goes out", async () => {
  writeFileSync(join(mail, "down"), "");
  const [email] = await release("verein.de", 1);
  await until(() => refusalsTo(email) > 0, "a refused mail");
  // Planned and refused 25 hours ago, the mail goes out only now.
  await query(
    `UPDATE signers SET
       last_signup_mail_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours'),
       mail_wait_until = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour')
     WHERE email = ?`,
    email,
  );
  await query(
    `UPDATE release_pacing
     SET sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours')`,
  );
  rmSync(join(mail, "down"));
  await dueNow();
  await until(() => mailsTo([email]).length, "the released mail");
  const [{ lastMail }] = await until(async () => {
    const rows = await query(
      "SELECT last_signup_mail_at AS lastMail FROM signers WHERE email = ?",
      email,
    );
    return Date.now() - Date.parse(rows[0].lastMail) < HOUR ? rows : null;
  }, "the day to start");
  expect(Date.now() - Date.parse(lastMail)).toBeLessThan(60_000);

  // Signing again within the day gets no second mail.
  await limitDomains(5);
  expect((await sign(email)).status).toBe(200);
  const [last] = await query(
    "SELECT event FROM signup_log WHERE domain = 'verein.de' ORDER BY id DESC LIMIT 1",
  );
  expect(last.event).toBe("address-limit");
}, 60_000);
