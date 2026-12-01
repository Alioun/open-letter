import { test, expect, beforeEach, afterEach } from "bun:test";
import { openEncrypted, DB_PATH } from "../db/connection.js";
import {
  createEmailManager,
  cleanProfile,
  deploymentProfile,
  diagnostic,
} from "../server/email-setup.js";
import { ensureEmailAttemptSubjects } from "../db/email-attempts.js";
import cfg from "../config/letter.config.js";

const PROJECT = "6f2a0c1e-4b7d-4e2a-9c3f-1a2b3c4d5e6f";
const scaleway = {
  provider: "scaleway",
  from: "Offener Brief <brief@example.org>",
  user: PROJECT,
  secret: "fixture-scaleway-key",
};

let connection;
let realFetch;
let requests;
let answer;
beforeEach(async () => {
  connection = await openEncrypted(DB_PATH);
  await connection.run(await Bun.file("db/publishing.sql").text());
  await connection.run(
    "DELETE FROM email_configuration; DELETE FROM email_attempts; DELETE FROM email_quota; DELETE FROM app_settings WHERE key='email:restored';",
  );
  realFetch = globalThis.fetch;
  requests = [];
  answer = () =>
    Response.json(
      { emails: [{ id: `tem-${requests.length}`, status: "new" }] },
      { status: 200 },
    );
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body || "null") });
    return answer();
  };
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await connection.close();
});

async function activeManager(input = scaleway) {
  const manager = await createEmailManager(connection, cfg);
  await manager.save(null, 0, true);
  await manager.save(input, 1);
  await manager.test(2, "admin@example.org");
  await manager.confirmReceipt(2, manager.status.validation.id);
  await manager.activate(2);
  return manager;
}

test("without a configured provider the credentials choose it, and Scaleway is the fallback", () => {
  const config = { email: { from: "brief@example.org" } };
  expect(deploymentProfile(config, {}).provider).toBe("scaleway");
  expect(deploymentProfile(config, { RESEND_API_KEY: "k" }).provider).toBe(
    "resend",
  );
  expect(
    deploymentProfile(config, { SMTP_HOST: "smtp.example.org" }).provider,
  ).toBe("smtp");
  expect(
    deploymentProfile(
      { email: { ...config.email, smtp: { host: "smtp.example.org" } } },
      {},
    ).provider,
  ).toBe("smtp");
  expect(
    deploymentProfile(config, { RESEND_API_KEY: "k", SMTP_HOST: "h" }).provider,
  ).toBe("resend");
  expect(
    deploymentProfile(config, { EMAIL_PROVIDER: "smtp", RESEND_API_KEY: "k" })
      .provider,
  ).toBe("smtp");
  expect(
    deploymentProfile(
      { email: { ...config.email, provider: "resend" } },
      { SMTP_HOST: "h" },
    ).provider,
  ).toBe("resend");
  const fallback = deploymentProfile(config, {
    SCW_SECRET_KEY: "fixture-key",
    SCW_DEFAULT_PROJECT_ID: PROJECT,
    SMTP_PASS: "not-this-one",
  });
  expect(fallback).toMatchObject({
    provider: "scaleway",
    user: PROJECT,
    secret: "fixture-key",
    processor: "Scaleway SAS",
    region: "France (fr-par)",
  });
});

test("a deployment profile is ready only with every credential its provider needs", async () => {
  const keys = [
    "EMAIL_PROVIDER",
    "RESEND_API_KEY",
    "SMTP_HOST",
    "SCW_SECRET_KEY",
    "SCW_DEFAULT_PROJECT_ID",
    "EMAIL_FROM",
    "RESEND_FROM",
  ];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const key of keys) delete process.env[key];
  const config = { ...cfg, email: { ...cfg.email, provider: undefined } };
  try {
    process.env.SCW_SECRET_KEY = "fixture-key";
    expect((await createEmailManager(connection, config)).status.ready).toBe(
      false,
    );
    await connection.run("DELETE FROM email_configuration");
    process.env.SCW_DEFAULT_PROJECT_ID = PROJECT;
    const manager = await createEmailManager(connection, config);
    expect(manager.status.ready).toBe(true);
    expect(manager.facts).toMatchObject({
      provider: "scaleway",
      processor: "Scaleway SAS",
      region: "France (fr-par)",
    });
    // A sender that is no mailbox stops sending, also after a restart.
    process.env.EMAIL_FROM = "Brief brief@example.org";
    expect((await createEmailManager(connection, config)).status.ready).toBe(
      false,
    );
    await connection.run("DELETE FROM email_configuration");
    expect((await createEmailManager(connection, config)).status.ready).toBe(
      false,
    );
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("a Scaleway profile gets its fixed host and processor and needs a project id", () => {
  const p = cleanProfile({
    ...scaleway,
    host: "evil.example.org",
    processor: "Someone",
    region: "Elsewhere",
  });
  expect(p).toMatchObject({
    host: "api.scaleway.com",
    port: 443,
    secure: true,
    processor: "Scaleway SAS",
    region: "France (fr-par)",
    user: PROJECT,
  });
  expect(() => cleanProfile({ ...scaleway, user: "" })).toThrow("Projekt-ID");
  expect(() => cleanProfile({ ...scaleway, user: "not-a-project" })).toThrow(
    "Projekt-ID",
  );
  expect(() =>
    cleanProfile({ ...p, user: PROJECT.replace("6f", "7f"), secret: "" }, p),
  ).toThrow("neue Zugangsdaten");
  expect(cleanProfile({ ...p, secret: "" }, p).secret).toBe(scaleway.secret);
});

test("Scaleway's error type decides the category, whatever the status", () => {
  const category = (type, status = 403) =>
    diagnostic({ type, status }).category;
  expect(category("quotas_exceeded")).toBe("quota");
  expect(category("quotas_exceeded", 429)).toBe("quota");
  expect(category("denied_authentication", 401)).toBe("authentication");
  expect(category("permissions_denied")).toBe("authentication");
  expect(category("locked", 409)).toBe("sender-authorization");
  expect(category("transient_state", 409)).toBe("temporary-delivery");
  expect(category("invalid_arguments", 400)).toBe("temporary-delivery");
  expect(category("toString", 403)).toBe("sender-authorization");
  expect(category(undefined, 429)).toBe("quota");
});

test("a Scaleway send posts to TEM in fr-par and stores the id TEM gave the mail", async () => {
  const manager = await activeManager();
  await manager.send(
    {
      to: "person@example.org",
      subject: "Bitte bestätige deine Unterschrift",
      html: "<p>fixture</p>",
      text: "fixture",
      attachments: [
        {
          filename: "brief.pdf",
          content: "JVBERg==",
          content_type: "application/pdf",
        },
      ],
    },
    { scope: "confirm-person" },
  );
  const sent = requests.at(-1);
  expect(sent.url).toBe(
    "https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails",
  );
  expect(sent.init.method).toBe("POST");
  expect(sent.init.headers["X-Auth-Token"]).toBe(scaleway.secret);
  expect(sent.init.headers.Authorization).toBeUndefined();
  expect(sent.init.headers["Idempotency-Key"]).toBeUndefined();
  expect(sent.body).toMatchObject({
    project_id: PROJECT,
    from: { email: "brief@example.org", name: "Offener Brief" },
    to: [{ email: "person@example.org" }],
    subject: "Bitte bestätige deine Unterschrift",
    html: "<p>fixture</p>",
    text: "fixture",
    attachments: [
      { name: "brief.pdf", type: "application/pdf", content: "JVBERg==" },
    ],
  });
  expect(sent.body.additional_headers).toContainEqual({
    key: "X-Campaign-Correlation-ID",
    value: expect.any(String),
  });
  const attempt = await connection
    .query("SELECT status,provider,provider_message_id FROM email_attempts")
    .get();
  expect(attempt).toEqual({
    status: "delivered",
    provider: "scaleway",
    provider_message_id: `tem-${requests.length}`,
  });
});

test.each([
  ["brief@example.org", { email: "brief@example.org" }],
  [
    "Offener Brief <brief@example.org>",
    { email: "brief@example.org", name: "Offener Brief" },
  ],
  [
    String.raw`"Brief \"Jetzt\"" <brief@example.org>`,
    { email: "brief@example.org", name: 'Brief "Jetzt"' },
  ],
  [
    "Brief: Jetzt <brief@example.org>",
    { email: "brief@example.org", name: "Brief: Jetzt" },
  ],
  [
    '"Müller, Team" <brief@example.org>',
    { email: "brief@example.org", name: "Müller, Team" },
  ],
])("the sender %s reaches TEM as name and address", async (from, expected) => {
  await activeManager({ ...scaleway, from });
  expect(requests.at(-1).body.from).toEqual(expected);
});

test.each([
  "Brief <brief@example.org",
  "Brief brief@example.org>",
  "Brief brief@example.org",
  "<brief@example.org> Brief",
])("the sender %s is refused when the profile is saved", (from) => {
  expect(() => cleanProfile({ ...scaleway, from })).toThrow(
    "gültige Absenderadresse",
  );
});

test("a Resend send stores the id Resend gave the mail", async () => {
  answer = () => Response.json({ id: "resend-fixture-id" });
  const manager = await activeManager({
    provider: "resend",
    from: "brief@example.org",
    region: "EU",
    secret: "fixture-resend-key",
  });
  await manager.send(
    { to: "person@example.org", subject: "Hallo", html: "<p>x</p>" },
    { scope: "resend-person" },
  );
  expect(requests.at(-1).url).toBe("https://api.resend.com/emails");
  expect(requests.at(-1).init.headers.Authorization).toBe(
    "Bearer fixture-resend-key",
  );
  expect(
    (
      await connection
        .query("SELECT provider_message_id FROM email_attempts")
        .get()
    ).provider_message_id,
  ).toBe("resend-fixture-id");
});

test("an exhausted TEM quota sets the cooldown and keeps sending ready", async () => {
  const manager = await activeManager();
  answer = () =>
    Response.json(
      { type: "quotas_exceeded", message: "quota exceeded" },
      { status: 403 },
    );
  const before = Date.now();
  await expect(
    manager.send(
      { to: "person@example.org", subject: "Hallo", html: "<p>x</p>" },
      { scope: "over-quota" },
    ),
  ).rejects.toMatchObject({ defer: true, message: "provider-quota" });
  expect(manager.status.ready).toBe(true);
  expect(manager.status.failure.category).toBe("quota");
  const quota = await connection
    .query("SELECT cooldown_until FROM email_quota")
    .get();
  expect(quota.cooldown_until).toBeGreaterThanOrEqual(before + 60_000);
  const attempt = await connection
    .query("SELECT status,provider_message_id FROM email_attempts")
    .get();
  expect(attempt).toEqual({ status: "retryable", provider_message_id: null });
});

test("a rejected TEM key pauses sending", async () => {
  const manager = await activeManager();
  answer = () =>
    Response.json({ type: "denied_authentication" }, { status: 401 });
  await expect(
    manager.send(
      { to: "person@example.org", subject: "Hallo", html: "<p>x</p>" },
      { scope: "bad-key" },
    ),
  ).rejects.toThrow("authentication");
  expect(manager.status.ready).toBe(false);
});

test("an unclear TEM campaign send waits for the admin, since TEM has no idempotency key", async () => {
  const manager = await activeManager();
  answer = () => {
    throw new TypeError("connection lost");
  };
  const send = () =>
    manager.send(
      { to: "person@example.org", subject: "Hallo", html: "<p>x</p>" },
      { scope: "campaign-unclear", priority: "campaign" },
    );
  await expect(send()).rejects.toThrow("temporary-delivery");
  await connection.query("UPDATE email_quota SET next_at=0").run();
  const sent = requests.length;
  await expect(send()).rejects.toMatchObject({
    message: "provider-reconciliation-required",
  });
  expect(requests.length).toBe(sent);
});

test("an older attempts table gains the provider message id column", async () => {
  await connection.run("DROP TABLE email_attempts");
  await connection.run(`CREATE TABLE email_attempts (
    scope TEXT PRIMARY KEY, profile_revision INTEGER NOT NULL,
    provider TEXT NOT NULL, status TEXT NOT NULL, correlation_id TEXT NOT NULL,
    subject_hmac TEXT, created_at TEXT, updated_at TEXT NOT NULL, diagnostic TEXT)`);
  await ensureEmailAttemptSubjects(connection);
  const columns = (
    await connection.query("PRAGMA table_info(email_attempts)").all()
  ).map((c) => c.name);
  expect(columns).toContain("provider_message_id");
  const indexes = (
    await connection.query("PRAGMA index_list(email_attempts)").all()
  ).map((i) => i.name);
  expect(indexes).toContain("idx_email_attempts_provider_message");
});
