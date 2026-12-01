import { test, expect, beforeEach } from "bun:test";
import { renderToString } from "react-dom/server";
import { resetDb, addVerifiedSigner, addTemplate, db } from "./helpers.js";
import * as repository from "../server/db.js";
import { createCampaignDelivery } from "../server/campaign-delivery.js";
import {
  cleanProfile,
  createEmailManager,
  createMailer,
  deploymentProfile,
} from "../server/email-setup.js";
import { installEmailManager } from "../server/email.js";
import { installTemplates } from "../server/template-snapshot.js";
import { publicConfig } from "../server/frontend.js";
import { renderPrivacy } from "../config/public-privacy.js";
import App from "../src/App.jsx";
import cfg from "../config/letter.config.js";

beforeEach(async () => {
  await resetDb();
  await db.run(await Bun.file("db/publishing.sql").text());
  await db.run(
    "DELETE FROM email_attempts; DELETE FROM email_quota; DELETE FROM email_configuration;",
  );
});

const SCALEWAY = {
  SCW_SECRET_KEY: "fixture-scw-key",
  SCW_DEFAULT_PROJECT_ID: "11111111-2222-3333-4444-555555555555",
};
const RESEND = { RESEND_API_KEY: "fixture-resend-key" };
const SMTP = {
  SMTP_HOST: "smtp.main.example.org",
  SMTP_USER: "main@example.org",
  SMTP_PASS: "fixture-main-password",
};
const CAMPAIGN_SMTP = {
  CAMPAIGN_SMTP_HOST: "smtp.news.example.org",
  CAMPAIGN_SMTP_USER: "news@example.org",
  CAMPAIGN_SMTP_PASS: "fixture-news-password",
};

// Both profiles from the environment, with every send recorded by the host
// it went to instead of reaching a provider.
async function mailerFor(env, { smtpSend = async () => {} } = {}) {
  const sent = [];
  const options = {
    env: { EMAIL_FROM: "Letter <letter@example.org>", ...env },
    inFlight: new Set(),
    createTransport: (smtp) => ({
      verify: async () => {},
      sendMail: async (mail) => {
        await smtpSend();
        sent.push({ via: smtp.host, to: mail.to });
      },
    }),
    request: async (p, path, mail) => {
      sent.push({ via: p.provider, to: mail.to });
      return { id: "fixture", emails: [{ id: "fixture" }] };
    },
    sleep: async () => {
      await db.query("UPDATE email_quota SET next_at=0").run();
    },
  };
  const main = await createEmailManager(db, cfg, options);
  const newsletter = await createEmailManager(db, cfg, {
    ...options,
    kind: "newsletter",
  });
  return { mailer: createMailer(main, newsletter), sent };
}

const mail = (to) => ({ to, subject: "Fixture", html: "<p>fixture</p>" });

test("a newsletter profile sends campaign mail beside a Scaleway main profile", async () => {
  const { mailer, sent } = await mailerFor({ ...SCALEWAY, ...CAMPAIGN_SMTP });
  expect(mailer.campaign).toMatchObject({ profile: "newsletter", ready: true });
  await mailer.send(mail("news@example.net"), { priority: "campaign" });
  await mailer.send(mail("confirm@example.net"));
  expect(sent).toEqual([
    { via: "smtp.news.example.org", to: "news@example.net" },
    { via: "scaleway", to: [{ email: "confirm@example.net" }] },
  ]);
});

test("a newsletter profile also takes campaign mail from a main profile that could send it", async () => {
  const { mailer, sent } = await mailerFor({ ...RESEND, ...CAMPAIGN_SMTP });
  expect(mailer.campaign.profile).toBe("newsletter");
  await mailer.send(mail("news@example.net"), { priority: "campaign" });
  expect(sent).toEqual([
    { via: "smtp.news.example.org", to: "news@example.net" },
  ]);
});

test("a mail the newsletter profile is sending is not sent again through the main profile", async () => {
  let finish;
  const { mailer, sent } = await mailerFor(
    { ...SCALEWAY, ...CAMPAIGN_SMTP },
    { smtpSend: () => new Promise((resolve) => (finish = resolve)) },
  );
  const first = mailer.send(mail("guest@example.net"), {
    priority: "campaign",
    scope: "meeting-link:1",
  });
  while (!finish) await Bun.sleep(1);
  await expect(
    mailer.send(mail("guest@example.net"), { scope: "meeting-link:1" }),
  ).rejects.toMatchObject({ message: "delivery-in-progress", defer: true });
  finish();
  await first;
  expect(sent).toEqual([
    { via: "smtp.news.example.org", to: "guest@example.net" },
  ]);
});

test("a newsletter mail with an unclear outcome waits for the admin instead of going out through the main profile", async () => {
  const { mailer, sent } = await mailerFor(
    { ...SCALEWAY, ...CAMPAIGN_SMTP },
    {
      smtpSend: async () => {
        throw Object.assign(new Error("connection reset"), {
          code: "ECONNRESET",
        });
      },
    },
  );
  await expect(
    mailer.send(mail("guest@example.net"), {
      priority: "campaign",
      scope: "meeting-link:2",
    }),
  ).rejects.toThrow();
  await expect(
    mailer.send(mail("guest@example.net"), { scope: "meeting-link:2" }),
  ).rejects.toMatchObject({
    message: "provider-reconciliation-required",
    defer: true,
  });
  expect(sent).toEqual([]);
  expect(
    await db.query("SELECT provider, status FROM email_attempts").all(),
  ).toEqual([{ provider: "smtp", status: "unresolved" }]);
});

test("the main profile refuses campaign mail once Scaleway sends, whatever routed it there", async () => {
  const { mailer, sent } = await mailerFor(SCALEWAY);
  await expect(
    mailer.main.send(mail("news@example.net"), { priority: "campaign" }),
  ).rejects.toMatchObject({
    message: "newsletter-profile-missing",
    defer: true,
  });
  expect(sent).toEqual([]);
});

test("without a newsletter profile an SMTP main profile sends campaign mail as before", async () => {
  const { mailer, sent } = await mailerFor(SMTP);
  expect(mailer.campaign).toMatchObject({ profile: "main", ready: true });
  await mailer.send(mail("news@example.net"), { priority: "campaign" });
  expect(sent).toEqual([
    { via: "smtp.main.example.org", to: "news@example.net" },
  ]);
});

test("without a newsletter profile a Scaleway main profile sends no campaign mail", async () => {
  const { mailer, sent } = await mailerFor(SCALEWAY);
  expect(mailer.campaign).toBeNull();
  await expect(
    mailer.send(mail("news@example.net"), { priority: "campaign" }),
  ).rejects.toMatchObject({
    message: "newsletter-profile-missing",
    defer: true,
  });
  await mailer.send(mail("confirm@example.net"));
  expect(sent).toEqual([
    { via: "scaleway", to: [{ email: "confirm@example.net" }] },
  ]);
});

test("the newsletter profile never uses Scaleway", () => {
  expect(
    deploymentProfile(
      cfg,
      { ...SCALEWAY, CAMPAIGN_EMAIL_PROVIDER: "scaleway" },
      "newsletter",
    ),
  ).toBeNull();
  expect(deploymentProfile(cfg, SCALEWAY, "newsletter")).toBeNull();
  expect(() =>
    cleanProfile(
      {
        provider: "scaleway",
        from: "news@example.org",
        user: SCALEWAY.SCW_DEFAULT_PROJECT_ID,
        secret: "fixture",
      },
      null,
      "newsletter",
    ),
  ).toThrow("Scaleway versendet keine Newsletter");
});

test("a campaign waits on Scaleway until a newsletter profile exists, then goes through it", async () => {
  const template = await addTemplate({
    slug: "newsletter-profile",
    html_body: '<p>{{name}}</p><a href="{{unsubscribeUrl}}">Preferences</a>',
  });
  installTemplates([template]);
  await addVerifiedSigner({ email: "reader@example.net" });
  const service = createCampaignDelivery({
    baseUrl: "https://example.org",
    getZoomConfig: async () => null,
    zoomIn: (z) => z,
    buildMeetingInfo: () => "",
    treffenSignupUrls: () => ({}),
  });
  const { id } = await repository.createCampaign({
    templateId: template.id,
    subject: "Fixture",
    scheduledAt: new Date(),
  });

  const scaleway = await mailerFor(SCALEWAY);
  installEmailManager(scaleway.mailer);
  await expect(service.handle({ campaignId: id })).rejects.toMatchObject({
    message: "newsletter-profile-missing",
    defer: true,
  });
  expect(scaleway.sent).toEqual([]);
  const waiting = await repository.getCampaignById(id);
  expect(waiting.status).toBe("scheduled");

  const split = await mailerFor({ ...SCALEWAY, ...CAMPAIGN_SMTP });
  installEmailManager(split.mailer);
  await db
    .query("UPDATE campaigns SET scheduled_at=? WHERE id=?")
    .run(new Date().toISOString(), id);
  await service.handle({ campaignId: id });
  expect(split.sent).toEqual([
    { via: "smtp.news.example.org", to: "reader@example.net" },
  ]);
  expect((await repository.getCampaignById(id)).status).toBe("sent");
});

const signForm = (campaign) =>
  renderToString(
    <App
      preview
      previewConfig={publicConfig({
        ...cfg,
        email: { ...cfg.email, campaign },
      })}
    />,
  );

test("the sign-up form offers the newsletter only when a profile can send it", () => {
  const label = cfg.ui.signForm.newsletterLabel;
  expect(signForm(null)).not.toContain(label);
  expect(signForm({ profile: "main" })).toContain(label);
  expect(signForm({ profile: "newsletter" })).toContain(label);
});

test("the privacy text names the transactional and the newsletter processor apart", () => {
  const privacy = (email) =>
    renderPrivacy({
      ...cfg,
      email: { ...cfg.email, ...email },
      legal: { ...cfg.legal, privacyHtml: "<p>{{emailProcessing}}</p>" },
    });
  const scaleway = {
    provider: "scaleway",
    processor: "Scaleway SAS",
    region: "France (fr-par)",
  };
  const split = privacy({
    ...scaleway,
    campaign: { profile: "newsletter", processor: "Resend", region: "EU" },
  });
  expect(split).toContain(
    "Email about your signature and your registration, such as confirmation links, is delivered through Scaleway SAS. Processing region: France (fr-par).",
  );
  expect(split).toContain(
    "registered for a meeting are delivered through Resend. Processing region: EU.",
  );
  const single = privacy({
    ...scaleway,
    campaign: { profile: "main", processor: "Scaleway SAS" },
  });
  expect(single).toContain("Email is delivered through Scaleway SAS.");
  expect(single).not.toContain("Resend");
});

test("a database from before the newsletter profile keeps its main profile and gains the second row", async () => {
  await db.run(`
    DROP TABLE email_configuration;
    CREATE TABLE email_configuration (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL,
      source TEXT NOT NULL,
      active TEXT,
      candidate TEXT,
      state TEXT NOT NULL DEFAULT '{}'
    );
    INSERT INTO email_configuration VALUES (1, 7, 'deployment', 'null', 'null', '{"ready":false}');
  `);
  const { mailer } = await mailerFor({ ...SMTP, ...CAMPAIGN_SMTP });
  await mailer.newsletter.save(null, 0, true);
  const rows = await db
    .query("SELECT id, revision, source FROM email_configuration ORDER BY id")
    .all();
  expect(rows).toEqual([
    { id: 1, revision: 7, source: "deployment" },
    { id: 2, revision: 1, source: "admin" },
  ]);
});
