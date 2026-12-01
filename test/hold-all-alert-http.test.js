// The mail to the team when "Nicht ich" presses hold every confirmation
// mail: it waits while no mail profile works and goes out once one does,
// once per hold-all.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminServer } from "./fixtures/admin-server.js";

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
async function until(read, what, ms = 30_000) {
  for (let waited = 0; waited < ms; waited += 100) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

let server;
let token;
let notMeToken;
beforeAll(async () => {
  // No mail profile: the fixture leaves every provider setting empty.
  server = await startAdminServer({
    env: { REQUIRE_API_TOKEN: "false", MAIL_FIXTURE_DIR: mail },
    preload: ["./test/fixtures/mail-outage.js"],
  });
  token = await server.login();
  ({ notMeToken } = await import("../server/not-me.js"));
}, 120_000);
afterAll(async () => {
  await server?.stop();
  rmSync(mail, { recursive: true, force: true });
});

const call = (path, options = {}) =>
  server.request(path, { token, ...options });
// The link's token, signed with the server's key. The key is set only while
// signing, because every test file shares this process's environment.
function serverLink(email) {
  const before = process.env.DATABASE_ENCRYPTION_KEY;
  process.env.DATABASE_ENCRYPTION_KEY = "http-fixture-db-key";
  try {
    return `/api/nicht-ich/${notMeToken(email)}`;
  } finally {
    if (before === undefined) delete process.env.DATABASE_ENCRYPTION_KEY;
    else process.env.DATABASE_ENCRYPTION_KEY = before;
  }
}
const press = (email) => server.request(serverLink(email), { method: "POST" });
const alertJobs = () =>
  server.sql((db) =>
    db
      .query(
        `SELECT state, run_at - unixepoch() AS wait,
                expires_at - created_at AS lifetime FROM _honker_live
         WHERE queue = 'maintenance' AND payload LIKE '%hold-all-alert%'`,
      )
      .all(),
  );
// The retry the worker scheduled, run now instead of minutes later.
const retryNow = () =>
  server.sql((db) =>
    db
      .query(
        `UPDATE _honker_live SET run_at = unixepoch()
         WHERE queue = 'maintenance' AND payload LIKE '%hold-all-alert%'
           AND state != 'processing'`,
      )
      .run(),
  );

async function activateResend() {
  const email = async (body) => {
    const response = await call("/api/admin/email", { method: "POST", body });
    expect(response.status).toBe(200);
    return response.json();
  };
  const { revision } = await (await call("/api/admin/email")).json();
  await email({ action: "takeover", expectedRevision: revision });
  const saved = await email({
    action: "save",
    expectedRevision: revision + 1,
    profile: {
      provider: "resend",
      from: "Fixture <fixture@example.invalid>",
      region: "EU",
      secret: "re_fixture_only",
    },
  });
  const tested = await email({
    action: "test",
    expectedRevision: saved.revision,
    recipient: "admin@verein.example",
  });
  await email({
    action: "receipt",
    expectedRevision: saved.revision,
    testId: tested.validation.id,
  });
  expect(
    (await email({ action: "activate", expectedRevision: saved.revision }))
      .ready,
  ).toBe(true);
}

test("presses while no mail profile works hold the alert until one does, then it goes out once", async () => {
  expect(
    (
      await call("/api/admin/abuse-settings", {
        method: "POST",
        body: { alertTo: ALERT_TO },
      })
    ).status,
  ).toBe(200);
  for (const email of ["rosa@verein.de", "karl@partei.de", "clara@gmx.de"])
    expect((await press(email)).status).toBe(200);
  expect((await (await call("/api/admin/held")).json()).holdAll).toMatchObject({
    events: 3,
  });

  // A provider error that a later try can fix only delays the alert: the
  // job keeps trying for as long as a quiet hold-all lasts.
  expect(await alertJobs()).toEqual([
    expect.objectContaining({ lifetime: 24 * 60 * 60 }),
  ]);

  // The worker took the alert job and found no mail profile.
  await until(async () => {
    const jobs = await alertJobs();
    return !jobs.length || jobs.every((job) => job.wait > 0);
  }, "the alert job's first run");
  expect(alerts()).toEqual([]);

  await activateResend();
  await retryNow();
  const [alert] = await until(() => alerts().length && alerts(), "the alert");
  expect(alert.html).toContain("jede neue Bestätigungsmail zurück");

  // Its job is done, and a further press during the hold-all sends nothing.
  await until(async () => !(await alertJobs()).length, "the job to finish");
  expect((await press("luise@verein.de")).status).toBe(200);
  await Bun.sleep(1000);
  expect(alerts()).toHaveLength(1);
  expect((await (await call("/api/admin/held")).json()).holdAll).toMatchObject({
    alerted: true,
  });
}, 90_000);

// The scheduled hourly task, run now instead of on the hour.
async function runHourlyTask() {
  const [{ id }] = await server.sql((db) =>
    db
      .query(
        `INSERT INTO _honker_live (queue, payload)
         VALUES ('maintenance', '{"task":"held-alert"}') RETURNING id`,
      )
      .all(),
  );
  await until(
    async () =>
      !(
        await server.sql((db) =>
          db.query("SELECT 1 FROM _honker_live WHERE id = ?").all(id),
        )
      ).length,
    "the hourly task",
  );
}

test("a hold-all whose own alert job is gone gets its alert from the hourly task, once", async () => {
  expect(
    (await call("/api/admin/held/end-hold-all", { method: "POST" })).status,
  ).toBe(200);
  // No recipient while the new hold-all starts: its own alert job finds
  // nobody to mail and finishes, as an expired job would leave it.
  await call("/api/admin/abuse-settings", {
    method: "POST",
    body: { alertTo: "" },
  });
  for (const email of ["anna@verein.de", "ben@partei.de", "cem@gmx.de"])
    expect((await press(email)).status).toBe(200);
  await until(async () => !(await alertJobs()).length, "the job to finish");
  expect(alerts()).toHaveLength(1);

  await call("/api/admin/abuse-settings", {
    method: "POST",
    body: { alertTo: ALERT_TO },
  });
  await runHourlyTask();
  expect(alerts()).toHaveLength(2);
  expect(alerts()[1].html).toContain("jede neue Bestätigungsmail zurück");

  // The hold-all now counts as alerted, so the next hour sends nothing.
  await runHourlyTask();
  expect(alerts()).toHaveLength(2);
}, 90_000);
