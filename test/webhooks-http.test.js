// The webhook endpoints on the real server: the admin registers the Resend
// webhook, a signed complaint about a confirmation mail blocks the address,
// and an unsigned request changes nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

const dir = mkdtempSync(join(tmpdir(), "open-letter-webhook-"));
// A throwaway Svix secret for this test only.
const SECRET = `whsec_${Buffer.from("http-fixture-svix-secret-0123456").toString("base64")}`;
const lines = (file) =>
  existsSync(join(dir, file))
    ? readFileSync(join(dir, file), "utf8")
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
      WEBHOOK_FIXTURE_DIR: dir,
      WEBHOOK_FIXTURE_SECRET: SECRET,
      EMAIL_PROVIDER: "resend",
      EMAIL_FROM: "Fixture <fixture@example.invalid>",
      RESEND_API_KEY: "re_fixture_only",
    },
    preload: ["./test/fixtures/webhook-provider.js"],
  });
  token = await server.login();
}, 120_000);
afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const emailStatus = async () =>
  (await server.request("/api/admin/email", { token })).json();
function signed(body, id) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac(
    "sha256",
    Buffer.from(SECRET.slice("whsec_".length), "base64"),
  )
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "svix-id": id,
    "svix-timestamp": timestamp,
    "svix-signature": `v1,${signature}`,
  };
}
const count = async (sql) => (await server.sql((db) => db.query(sql).get())).n;

test("a signed complaint about a confirmation mail blocks the address, an unsigned one does nothing", async () => {
  const before = await emailStatus();
  expect(before.feedback).toEqual({
    complaints: true,
    webhook: null,
    failure: null,
  });
  const registered = await server.request("/api/admin/email", {
    token,
    method: "POST",
    body: { action: "webhook", expectedRevision: before.revision },
  });
  expect(registered.status).toBe(200);
  expect(lines("webhooks.jsonl")).toEqual([
    {
      endpoint: `${server.origin}/api/webhooks/resend`,
      events: ["email.bounced", "email.complained"],
    },
  ]);
  const status = await emailStatus();
  expect(status.feedback.webhook).toMatchObject({
    provider: "resend",
    lastEventAt: null,
  });
  // The secret stays on the server.
  expect(JSON.stringify(status)).not.toContain(SECRET);

  const signedUp = await server.request("/api/sign", {
    method: "POST",
    headers: { "X-Forwarded-For": "198.18.7.1" },
    body: {
      name: "Rosa Beispiel",
      email: "rosa@verein.example",
      agree: true,
      ...(await solvedForServer()),
    },
  });
  expect(signedUp.status).toBe(200);
  const mail = await until(
    () => lines("messages.jsonl").find((m) => m.to === "rosa@verein.example"),
    "the confirmation mail",
  );
  const body = JSON.stringify({
    type: "email.complained",
    created_at: new Date().toISOString(),
    data: { email_id: mail.id, to: ["rosa@verein.example"] },
  });

  const unsigned = await server.request("/api/webhooks/resend", {
    method: "POST",
    headers: { "svix-id": "msg_forged" },
    body,
  });
  expect(unsigned.status).toBe(401);
  expect(
    await count("SELECT COUNT(*) AS n FROM signers WHERE verified = 0"),
  ).toBe(1);

  const accepted = await server.request("/api/webhooks/resend", {
    method: "POST",
    headers: signed(body, "msg_complaint"),
    body,
  });
  expect(accepted.status).toBe(200);
  expect(
    await count("SELECT COUNT(*) AS n FROM signers WHERE verified = 0"),
  ).toBe(0);
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM erasure_log WHERE kind = 'block-signing'",
    ),
  ).toBe(1);
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM signup_log WHERE event = 'complaint'",
    ),
  ).toBe(1);
  expect((await emailStatus()).feedback.webhook.lastEventAt).toBeString();
}, 120_000);

test("the admin sees the campaign pause and can end only one that is on", async () => {
  expect((await emailStatus()).campaignPause).toBeNull();
  expect((await emailStatus()).campaign.provider).toBe("resend");
  const notOn = await server.request("/api/admin/email/end-campaign-pause", {
    token,
    method: "POST",
    body: {},
  });
  expect(notOn.status).toBe(409);
  await server.sql((db) =>
    db
      .query(
        `INSERT INTO app_settings (key, value) VALUES ('feedback:campaign-pause', ?)`,
      )
      .run(
        JSON.stringify({
          complaints: {
            startedAt: new Date().toISOString(),
            lastEventAt: new Date().toISOString(),
            complaints: 3,
            sent: 120,
          },
        }),
      ),
  );
  expect((await emailStatus()).campaignPause.causes).toMatchObject([
    { cause: "complaints", complaints: 3, sent: 120 },
  ]);
  const ended = await server.request("/api/admin/email/end-campaign-pause", {
    token,
    method: "POST",
    body: {},
  });
  expect(ended.status).toBe(200);
  expect((await emailStatus()).campaignPause).toBeNull();
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM admin_actions WHERE action = 'email.end-campaign-pause'",
    ),
  ).toBe(1);
}, 60_000);
