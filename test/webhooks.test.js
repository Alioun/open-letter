// The providers' webhooks: Resend's Svix signature, Scaleway's SNS
// signature against the pinned CA chain, the endpoints that act on them, and
// the registration through each provider's API.
import { beforeAll, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { db, resetDb } from "./helpers.js";
import { ensureEmailAttemptSubjects } from "../db/email-attempts.js";
import { applyFeedback } from "../server/feedback.js";
import {
  SCALEWAY_SNS_CHAIN,
  parseChain,
  verifySns,
  verifySvix,
} from "../server/webhooks.js";
import { createWebhookHandlers } from "../server/webhook-routes.js";
import {
  RESEND_EVENTS,
  TEM_EVENTS,
  registerWebhook,
  signV4,
} from "../server/webhook-setup.js";
import resendBounced from "./fixtures/feedback/resend-bounced.json";
import notification from "./fixtures/feedback/sns/notification.json";
import confirmation from "./fixtures/feedback/sns/subscription-confirmation.json";

const fixture = (name) =>
  Bun.file(`test/fixtures/feedback/sns/${name}`).text();
const TOPIC = notification.TopicArn;
// A throwaway Svix secret for these tests only.
const SECRET = `whsec_${Buffer.from("fixture-svix-secret-0123456789ab").toString("base64")}`;
const SENT = Date.parse(notification.Timestamp);

let chain;
let signingCert;
let foreignCert;
beforeAll(async () => {
  chain = parseChain(await fixture("test-ca.pem"));
  signingCert = await fixture("signing-cert.pem");
  foreignCert = await fixture("foreign-cert.pem");
  await db.run(await Bun.file("db/publishing.sql").text());
  await ensureEmailAttemptSubjects(db);
});
beforeEach(async () => {
  await resetDb();
  await db.run("DELETE FROM email_attempts; DELETE FROM feedback_events");
});

function svixHeaders(body, { id = "msg_1", at = Date.now(), secret = SECRET } = {}) {
  const timestamp = String(Math.floor(at / 1000));
  const signature = createHmac(
    "sha256",
    Buffer.from(secret.slice("whsec_".length), "base64"),
  )
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return new Headers({
    "svix-id": id,
    "svix-timestamp": timestamp,
    "svix-signature": `v1,${Buffer.alloc(32).toString("base64")} v1,${signature}`,
  });
}

const sns = (message, options = {}) =>
  verifySns(message, [TOPIC], {
    chain,
    fetchCertificate: async () => signingCert,
    now: SENT + 60_000,
    ...options,
  });

test("a Svix signature over the body with the endpoint's secret passes", () => {
  const body = JSON.stringify(resendBounced);
  expect(verifySvix(svixHeaders(body), body, [SECRET])).toBe(true);
  expect(verifySvix(svixHeaders(body), body, ["whsec_b3RoZXI=", SECRET])).toBe(
    true,
  );
});

test("a changed body, another secret or an old timestamp fails the Svix check", () => {
  const body = JSON.stringify(resendBounced);
  expect(verifySvix(svixHeaders(body), `${body} `, [SECRET])).toBe(false);
  expect(
    verifySvix(
      svixHeaders(body, { secret: "whsec_b3RoZXI=" }),
      body,
      [SECRET],
    ),
  ).toBe(false);
  const old = svixHeaders(body, { at: Date.now() - 6 * 60_000 });
  expect(verifySvix(old, body, [SECRET])).toBe(false);
  expect(verifySvix(new Headers(), body, [SECRET])).toBe(false);
  expect(verifySvix(svixHeaders(body), body, [])).toBe(false);
});

test("Scaleway's pinned chain is its MnQ root and intermediate", () => {
  expect(SCALEWAY_SNS_CHAIN.map((c) => c.subject)).toEqual([
    "CN=Scaleway MnQ Root",
    "CN=Scaleway MnQ",
  ]);
  expect(SCALEWAY_SNS_CHAIN.every((c) => c.ca)).toBe(true);
  expect(
    SCALEWAY_SNS_CHAIN[1].verify(SCALEWAY_SNS_CHAIN[0].publicKey),
  ).toBe(true);
});

test("an SNS message signed by a certificate the pinned chain issued passes", async () => {
  expect(await sns(notification)).toBe(true);
  expect(await sns(confirmation)).toBe(true);
});

test("an SNS message fails with a changed field, a foreign certificate, an unknown topic or no https", async () => {
  expect(await sns({ ...notification, Message: "{}" })).toBe(false);
  expect(
    await sns(notification, { fetchCertificate: async () => foreignCert }),
  ).toBe(false);
  // The fixture certificate is no Scaleway certificate.
  expect(await sns(notification, { chain: SCALEWAY_SNS_CHAIN })).toBe(false);
  expect(
    await verifySns(notification, ["arn:scw:sns:fr-par:project-x:other"], {
      chain,
      fetchCertificate: async () => signingCert,
      now: SENT,
    }),
  ).toBe(false);
  expect(
    await sns({
      ...notification,
      SigningCertURL: notification.SigningCertURL.replace("https:", "http:"),
    }),
  ).toBe(false);
  expect(await sns({ ...notification, SignatureVersion: "3" })).toBe(false);
  expect(await sns(notification, { now: SENT + 31 * 24 * 3600_000 })).toBe(
    false,
  );
});

test("a certificate URL off Scaleway's bucket is never fetched", async () => {
  const fetched = [];
  const fetchCertificate = async (url) => {
    fetched.push(url);
    return signingCert;
  };
  for (const SigningCertURL of [
    "https://127.0.0.1:8443/fr-par/sns/sns_certificate_1.crt",
    "https://messaging.s3.fr-par.scw.cloud:8443/fr-par/sns/sns_certificate_1.crt",
    "https://messaging.s3.fr-par.scw.cloud.evil.example/fr-par/sns/sns_certificate_1.crt",
    "https://messaging.s3.fr-par.scw.cloud/fr-par/other/sns_certificate_1.crt",
    "https://messaging.s3.fr-par.scw.cloud/fr-par/sns/sns_certificate_1.crt?x=1",
    "https://user@messaging.s3.fr-par.scw.cloud/fr-par/sns/sns_certificate_1.crt",
  ])
    expect(
      await sns({ ...notification, SigningCertURL }, { fetchCertificate }),
    ).toBe(false);
  // An unknown topic stops the check before any fetch.
  expect(
    await verifySns(notification, ["arn:scw:sns:fr-par:project-x:other"], {
      chain,
      fetchCertificate,
      now: SENT,
    }),
  ).toBe(false);
  expect(fetched).toEqual([]);
  expect(await sns(notification, { fetchCertificate })).toBe(true);
  expect(fetched).toEqual([notification.SigningCertURL]);
});

// The endpoints with one Resend and one Scaleway manager.
function handlers({ confirmed = [], snsValid } = {}) {
  const notes = [];
  const manager = (provider) => ({
    webhookSecrets: provider === "resend" ? [SECRET] : [],
    webhookTopics: provider === "scaleway" ? [TOPIC] : [],
    noteWebhook: async (change) => notes.push({ provider, ...change }),
  });
  const handle = createWebhookHandlers({
    managers: [manager("scaleway"), manager("resend")],
    apply: (event) =>
      db.transaction(() => applyFeedback(db, event), { immediate: true }),
    confirm: async (url) => {
      confirmed.push(url);
      return new Response("ok");
    },
    verify: {
      svix: verifySvix,
      sns: (message, topics, options) =>
        snsValid?.(message) ??
        verifySns(message, topics, {
          ...options,
          chain,
          fetchCertificate: async () => signingCert,
          now: SENT,
        }),
    },
  });
  return { handle, notes };
}
const post = (body, headers = {}) =>
  new Request("https://letter.example/api/webhooks/x", {
    method: "POST",
    headers,
    body,
  });
const undeliverable = async () =>
  (
    await db
      .query(`SELECT COUNT(*) AS n FROM erasure_log WHERE kind='undeliverable'`)
      .get()
  ).n;

test("the Resend endpoint applies a signed event once and refuses an unsigned one", async () => {
  const { handle, notes } = handlers();
  const body = JSON.stringify(resendBounced);
  expect((await handle.resend(post(body, { "svix-id": "x" }))).status).toBe(
    401,
  );
  expect(await undeliverable()).toBe(0);

  const first = await handle.resend(post(body, svixHeaders(body)));
  expect(first.status).toBe(200);
  expect(await undeliverable()).toBe(1);
  // Resend's retry keeps the Svix id: nothing happens twice.
  const again = await handle.resend(post(body, svixHeaders(body)));
  expect(again.status).toBe(200);
  expect(
    (await db.query(`SELECT COUNT(*) AS n FROM feedback_events`).get()).n,
  ).toBe(1);
  expect(notes.map((n) => n.provider)).toEqual(["resend", "resend"]);
  expect(notes[0].lastEventAt).toBeString();
});

test("the Scaleway endpoint confirms its subscription and applies a signed notification", async () => {
  const confirmed = [];
  const { handle, notes } = handlers({ confirmed });
  const forged = { ...notification, Message: '{"type":"email_dropped"}' };
  expect((await handle.scaleway(post(JSON.stringify(forged)))).status).toBe(
    401,
  );

  const subscribed = await handle.scaleway(post(JSON.stringify(confirmation)));
  expect(subscribed.status).toBe(200);
  expect(confirmed).toEqual([confirmation.SubscribeURL]);
  expect(notes[0]).toMatchObject({ provider: "scaleway" });
  expect(notes[0].confirmedAt).toBeString();

  const delivered = await handle.scaleway(post(JSON.stringify(notification)));
  expect(delivered.status).toBe(200);
  expect(await undeliverable()).toBe(1);
  expect(notes[1].lastEventAt).toBeString();
});

test("the Scaleway endpoint opens no confirmation URL off Scaleway's SNS endpoint", async () => {
  const confirmed = [];
  // Taken as signed, so only the URL check stands in the way.
  const { handle } = handlers({ confirmed, snsValid: () => true });
  for (const SubscribeURL of [
    "https://127.0.0.1:8443/?Action=ConfirmSubscription",
    "https://sns.mnq.fr-par.scaleway.com.evil.example/?Action=ConfirmSubscription",
    "https://sns.mnq.fr-par.scaleway.com/admin?Action=ConfirmSubscription",
    "https://sns.mnq.fr-par.scaleway.com/?Action=Unsubscribe",
    "http://sns.mnq.fr-par.scaleway.com/?Action=ConfirmSubscription",
  ]) {
    const response = await handle.scaleway(
      post(JSON.stringify({ ...confirmation, SubscribeURL })),
    );
    expect(response.status).toBe(400);
  }
  expect(confirmed).toEqual([]);
});

test("SigV4 signs the AWS test suite's form POST as AWS does", () => {
  const body = "Param1=value1";
  const authorization = signV4({
    method: "POST",
    url: "https://example.amazonaws.com/",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Host: "example.amazonaws.com",
      "Content-Length": "13",
      "X-Amz-Date": "20150830T123600Z",
      "x-amz-content-sha256":
        "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e",
    },
    body,
    accessKey: "AKIDEXAMPLE",
    secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
    service: "service",
  });
  expect(authorization).toBe(
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date, Signature=d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b",
  );
});

// A provider API that answers each request from `routes`, by method and
// path, and records it.
function fakeApi(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const { origin, pathname, search } = new URL(url);
    const method = init.method || "GET";
    calls.push({
      method,
      url: `${origin}${pathname}${search}`,
      headers: init.headers,
      body: init.body,
    });
    const route = routes[`${method} ${origin}${pathname}`];
    if (!route) return new Response("not found", { status: 404 });
    return route(init);
  };
  return { calls, fetchImpl };
}

test("activating Resend registers a webhook for bounces and complaints and keeps its secret", async () => {
  const { calls, fetchImpl } = fakeApi({
    "POST https://api.resend.com/webhooks": () =>
      Response.json({ object: "webhook", id: "wh_2", signing_secret: SECRET }),
    "DELETE https://api.resend.com/webhooks/wh_1": () => Response.json({}),
  });
  const record = await registerWebhook(
    { provider: "resend", secret: "re_fixture" },
    "https://letter.example",
    { fetch: fetchImpl, previous: { provider: "resend", id: "wh_1" } },
  );
  expect(record).toMatchObject({ provider: "resend", id: "wh_2", secret: SECRET });
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "DELETE https://api.resend.com/webhooks/wh_1",
    "POST https://api.resend.com/webhooks",
  ]);
  expect(JSON.parse(calls[1].body)).toEqual({
    endpoint: "https://letter.example/api/webhooks/resend",
    events: RESEND_EVENTS,
  });
});

test("activating Scaleway creates the topic, trusts it before subscribing, and creates the TEM webhook", async () => {
  const PROJECT = "6f2a0c1e-4b7d-4e2a-9c3f-1a2b3c4d5e6f";
  const SCW = "https://api.scaleway.com";
  const SNS = "https://sns.mnq.fr-par.scaleway.com";
  const order = [];
  const { calls, fetchImpl } = fakeApi({
    [`GET ${SCW}/mnq/v1beta1/regions/fr-par/sns-info`]: () =>
      Response.json({ status: "disabled" }),
    [`POST ${SCW}/mnq/v1beta1/regions/fr-par/activate-sns`]: () =>
      Response.json({ status: "enabled", sns_endpoint_url: SNS }),
    [`POST ${SCW}/mnq/v1beta1/regions/fr-par/sns-credentials`]: () =>
      Response.json({
        id: "cred-1",
        access_key: "SCWFIXTUREACCESS",
        secret_key: "fixture-sns-secret",
      }),
    [`POST ${SNS}/`]: (init) => {
      const action = new URLSearchParams(init.body).get("Action");
      order.push(action);
      return new Response(
        action === "CreateTopic"
          ? `<CreateTopicResponse><CreateTopicResult><TopicArn>${TOPIC}</TopicArn></CreateTopicResult></CreateTopicResponse>`
          : "<SubscribeResponse><SubscribeResult><SubscriptionArn>pending confirmation</SubscriptionArn></SubscribeResult></SubscribeResponse>",
      );
    },
    [`GET ${SCW}/transactional-email/v1alpha1/regions/fr-par/domains`]: () =>
      Response.json({
        total_count: 1,
        domains: [{ id: "dom-1", name: "example.org" }],
      }),
    [`POST ${SCW}/transactional-email/v1alpha1/regions/fr-par/webhooks`]: () =>
      Response.json({ id: "tem-wh-1" }),
  });
  const record = await registerWebhook(
    {
      provider: "scaleway",
      user: PROJECT,
      secret: "fixture-scw-key",
      from: "Offener Brief <brief@example.org>",
    },
    "https://letter.example",
    {
      fetch: fetchImpl,
      onTopic: async (partial) => order.push(`trust ${partial.topicArn}`),
    },
  );
  expect(order).toEqual(["CreateTopic", `trust ${TOPIC}`, "Subscribe"]);
  expect(record).toMatchObject({
    provider: "scaleway",
    id: "tem-wh-1",
    topicArn: TOPIC,
    snsCredentialsId: "cred-1",
  });
  const subscribe = calls.find((c) => c.body?.includes?.("Action=Subscribe"));
  expect(new URLSearchParams(subscribe.body).get("Endpoint")).toBe(
    "https://letter.example/api/webhooks/scaleway",
  );
  expect(subscribe.headers.authorization).toStartWith(
    "AWS4-HMAC-SHA256 Credential=SCWFIXTUREACCESS/",
  );
  expect(subscribe.headers.authorization).toContain("/fr-par/sns/aws4_request");
  const webhook = calls.find((c) => c.url.endsWith("/webhooks"));
  expect(JSON.parse(webhook.body)).toEqual({
    domain_id: "dom-1",
    project_id: PROJECT,
    name: "open-letter-feedback",
    event_types: TEM_EVENTS,
    sns_arn: TOPIC,
  });
  // The API key never goes to the SNS endpoint.
  expect(
    calls
      .filter((c) => c.url.startsWith(SNS))
      .every((c) => !JSON.stringify(c.headers).includes("fixture-scw-key")),
  ).toBe(true);
});

test("a refused registration names the step that failed", async () => {
  const { fetchImpl } = fakeApi({
    "POST https://api.resend.com/webhooks": () =>
      new Response("{}", { status: 403 }),
  });
  await expect(
    registerWebhook({ provider: "resend", secret: "re_fixture" }, "https://x", {
      fetch: fetchImpl,
    }),
  ).rejects.toMatchObject({ step: "resend-webhook", status: 403 });
  expect(
    await registerWebhook({ provider: "smtp" }, "https://x", {
      fetch: fetchImpl,
    }),
  ).toBeNull();
});
