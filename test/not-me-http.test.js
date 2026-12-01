// "Nicht ich" as a recipient and the admin meet it: the link and header in
// the confirmation mail, the page, the one-click block, the hold on every
// confirmation mail after three presses, and its end.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

const mail = mkdtempSync(join(tmpdir(), "open-letter-mail-"));
const ALERT_TO = "team@verein.example";
const messages = () =>
  existsSync(join(mail, "messages.jsonl"))
    ? readFileSync(join(mail, "messages.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
async function until(read, what) {
  for (let waited = 0; waited < 60_000; waited += 200) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(200);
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
  await call("/api/admin/abuse-settings", {
    method: "POST",
    body: { alertTo: ALERT_TO },
  });
}, 120_000);
afterAll(async () => {
  await server?.stop();
  rmSync(mail, { recursive: true, force: true });
});

const call = (path, options = {}) =>
  server.request(path, { token, ...options });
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
const query = (sql, ...params) =>
  server.sql((db) => db.query(sql).all(...params));
const blocks = async () =>
  (
    await query(
      "SELECT COUNT(*) AS n FROM erasure_log WHERE kind = 'block-signing'",
    )
  )[0].n;
const mailTo = (email) =>
  until(() => messages().find((message) => message.to === email), email);
// The "Nicht ich" link in a mail, as a path on the server.
const notMePath = (message) => {
  const [, href] = /href="([^"]*\/api\/nicht-ich\/[^"]+)"/.exec(message.html);
  const url = new URL(href.replaceAll("&amp;", "&"));
  return url.pathname + url.search;
};

test("the mail's link asks first, a GET never blocks, and the one-click POST blocks", async () => {
  expect((await sign("rosa@verein.de")).status).toBe(200);
  const message = await mailTo("rosa@verein.de");
  const path = notMePath(message);
  expect(path).not.toContain("rosa");
  expect(message.html).toContain("Not me");
  expect(message.headers).toMatchObject({
    "List-Unsubscribe": `<${server.origin}${path}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });

  const page = await server.request(path);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('<form method="post">');
  expect(html).toContain("mailto:contact@example.org");
  expect(await blocks()).toBe(0);

  // A mail client's one-click unsubscribe (RFC 8058).
  const oneClick = await server.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
  expect(oneClick.status).toBe(200);
  expect(await oneClick.text()).toContain("Your address is blocked");
  expect(await blocks()).toBe(1);
  expect(
    await query("SELECT 1 FROM signers WHERE email = 'rosa@verein.de'"),
  ).toEqual([]);

  // A new sign-up for it gets the usual answer and sends nothing.
  expect((await sign("rosa@verein.de")).status).toBe(200);
  expect(
    await query("SELECT 1 FROM signers WHERE email = 'rosa@verein.de'"),
  ).toEqual([]);
  const [last] = await query(
    "SELECT event FROM signup_log ORDER BY id DESC LIMIT 1",
  );
  expect(last.event).toBe("blocked");
});

test("a changed link shows the expired page and blocks nothing", async () => {
  const before = await blocks();
  const response = await server.request("/api/nicht-ich/abc.def", {
    method: "POST",
  });
  expect(response.status).toBe(410);
  expect(await response.text()).toContain("contact@example.org");
  expect(await blocks()).toBe(before);
});

test("three presses within an hour hold the next sign-up and show the banner, and ending it lets the next one send", async () => {
  // Rosa's press above is the first; two more within the hour start it.
  for (const email of ["karl@partei.de", "clara@gmx.de"]) {
    expect((await sign(email)).status).toBe(200);
    const pressed = await server.request(notMePath(await mailTo(email)), {
      method: "POST",
    });
    expect(pressed.status).toBe(200);
  }

  const queue = await (await call("/api/admin/held")).json();
  expect(queue.holdAll).toMatchObject({ events: 3 });
  const alert = await until(
    () => messages().find((message) => message.to === ALERT_TO),
    "the alert mail",
  );
  expect(alert.html).toContain("jede neue Bestätigungsmail zurück");

  expect((await sign("neu@andere.org")).status).toBe(200);
  const [held] = await query(
    "SELECT held_group FROM signers WHERE email = 'neu@andere.org'",
  );
  expect(held.held_group).toBe("hold-all");

  const ended = await call("/api/admin/held/end-hold-all", { method: "POST" });
  expect(ended.status).toBe(200);
  expect(
    (await call("/api/admin/held/end-hold-all", { method: "POST" })).status,
  ).toBe(409);
  const after = await (await call("/api/admin/held")).json();
  expect(after.holdAll).toBeNull();
  // Mails held during it stay held.
  expect(after.groups.map((group) => group.key)).toEqual(["hold-all"]);
  const log = await (await call("/api/admin/actions")).json();
  expect(JSON.stringify(log)).toContain("held.end-hold-all");

  expect((await sign("weiter@andere.org")).status).toBe(200);
  await mailTo("weiter@andere.org");

  // The start page counts today's presses, by the calendar day in Berlin.
  const overview = await (await call("/api/admin/overview")).json();
  expect(overview.notMe.at(-1)).toEqual({
    day: new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Berlin" }),
    count: 3,
  });
});

test("no address, token or network reaches the server log", () => {
  const logs = server.logs();
  for (const secret of [
    "rosa@",
    "karl@",
    "clara@",
    "/api/nicht-ich/",
    "198.18.",
  ])
    expect(logs).not.toContain(secret);
});
