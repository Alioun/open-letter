// The hourly alert mail about held sign-ups: its recipient setting, its
// preview in the settings, and the mail itself, once per hour.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADMIN_PATH, startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

const mail = mkdtempSync(join(tmpdir(), "open-letter-mail-"));
const ALERT_TO = "team@verein.example";
const alerts = () =>
  existsSync(join(mail, "messages.jsonl"))
    ? readFileSync(join(mail, "messages.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((message) => message.to === ALERT_TO)
    : [];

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

const call = (path, options = {}) =>
  server.request(path, { token, ...options });
const settings = async () => (await call("/api/admin/abuse-settings")).json();
const save = (body) =>
  call("/api/admin/abuse-settings", { method: "POST", body });

// The scheduled task, run now instead of on the hour.
async function runAlertTask() {
  const [{ id }] = await server.sql((db) =>
    db
      .query(
        `INSERT INTO _honker_live (queue, payload)
         VALUES ('maintenance', '{"task":"held-alert"}') RETURNING id`,
      )
      .all(),
  );
  for (let waited = 0; waited < 30_000; waited += 100) {
    const left = await server.sql((db) =>
      db.query("SELECT 1 FROM _honker_live WHERE id = ?").all(id),
    );
    if (!left.length) return;
    await Bun.sleep(100);
  }
  throw new Error("The alert task did not run");
}

test("the alert goes to the letter's contact address until the admin names another", async () => {
  const before = await settings();
  expect(before.settings.alertTo).toBe("contact@example.org");
  expect(before.alertPreview).toMatchObject({
    example: true,
    subject: "12 Bestätigungsmails zurückgehalten",
  });

  expect((await save({ alertTo: "kein Postfach" })).status).toBe(400);
  const saved = await save({ alertTo: ALERT_TO });
  expect(saved.status).toBe(200);
  expect((await saved.json()).overrides).toEqual({ alertTo: ALERT_TO });
});

test("nothing held, no alert", async () => {
  await runAlertTask();
  expect(alerts()).toEqual([]);
});

test("while a mail is held, the hourly alert names the held total, the group and the review, once per hour", async () => {
  for (let n = 1; n <= 6; n++)
    await server.request("/api/sign", {
      method: "POST",
      headers: { "X-Forwarded-For": `198.18.${n}.1` },
      body: {
        name: "Rosa Beispiel",
        email: `mdb${n}@landtag.de`,
        agree: true,
        ...(await solvedForServer()),
      },
    });
  expect((await (await call("/api/admin/held")).json()).total).toBe(1);

  await runAlertTask();
  const [alert, ...more] = alerts();
  expect(more).toEqual([]);
  expect(alert.html).toContain(
    "1 Bestätigungsmail wartet auf deine Entscheidung: landtag.de (1).",
  );
  expect(alert.html).toContain(
    "In den nächsten 12 Stunden läuft keine Anmeldung ab.",
  );
  expect(alert.html).toContain(`${server.origin}/${ADMIN_PATH}#overview`);
  expect(alert.html).not.toContain("mdb6");

  await runAlertTask();
  expect(alerts()).toHaveLength(1);

  expect((await settings()).alertPreview).toMatchObject({
    example: false,
    subject: "1 Bestätigungsmail zurückgehalten",
  });
});
