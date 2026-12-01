// Registers this server with the mail provider so it reports hard bounces
// and complaints (server/feedback.js) to /api/webhooks/<provider>. The
// email manager calls this when a Resend or Scaleway profile is activated,
// and when the admin asks again. The result, signing secret and Topics and
// Events credentials included, is stored with the profile in the encrypted
// database and never shown.
//
// - Resend: one webhook for email.bounced and email.complained. Its answer
//   carries the Svix signing secret.
// - Scaleway: TEM publishes only to a Topics and Events topic, which speaks
//   the SNS protocol. The server turns Topics and Events on for the project,
//   makes credentials that may manage topics, creates the topic, records its
//   ARN through `onTopic` so the confirmation that follows is trusted,
//   subscribes /api/webhooks/scaleway, and creates the TEM webhook for the
//   sending domain. The endpoint confirms the subscription when the
//   confirmation message arrives.
import { createHash, createHmac } from "node:crypto";

const SCW = "https://api.scaleway.com";
const MNQ = `${SCW}/mnq/v1beta1/regions/fr-par`;
const TEM = `${SCW}/transactional-email/v1alpha1/regions/fr-par`;
const NAME = "open-letter-feedback";
export const RESEND_EVENTS = ["email.bounced", "email.complained"];
export const TEM_EVENTS = [
  "email_dropped",
  "email_mailbox_not_found",
  "email_spam",
];

export class WebhookSetupError extends Error {
  constructor(step, status) {
    super(`webhook setup failed at ${step} (${status})`);
    this.name = "WebhookSetupError";
    this.step = step;
    this.status = status;
  }
}

async function call(fetchImpl, step, url, init = {}) {
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    ...init,
  });
  if (!response.ok) throw new WebhookSetupError(step, response.status);
  return response;
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();

// AWS Signature Version 4 over the given headers. Topics and Events takes it
// with the region "fr-par" and the service "sns".
export function signV4({
  method,
  url,
  headers,
  body,
  accessKey,
  secretKey,
  region,
  service,
}) {
  const { pathname } = new URL(url);
  const lower = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]),
  );
  const names = Object.keys(lower).sort();
  const amzDate = lower["x-amz-date"];
  const day = amzDate.slice(0, 8);
  const signedHeaders = names.join(";");
  const canonical = [
    method,
    pathname || "/",
    "",
    names.map((name) => `${name}:${lower[name]}\n`).join(""),
    signedHeaders,
    sha256(body),
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join(
    "\n",
  );
  const key = hmac(
    hmac(hmac(hmac(`AWS4${secretKey}`, day), region), service),
    "aws4_request",
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

async function sns(fetchImpl, step, endpoint, credentials, params, now) {
  const body = new URLSearchParams({ ...params, Version: "2010-03-31" })
    .toString();
  const headers = {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    host: new URL(endpoint).host,
    "x-amz-content-sha256": sha256(body),
    "x-amz-date": now.toISOString().replace(/[-:]|\.\d{3}/g, ""),
  };
  const authorization = signV4({
    method: "POST",
    url: endpoint,
    headers,
    body,
    accessKey: credentials.access_key,
    secretKey: credentials.secret_key,
    region: "fr-par",
    service: "sns",
  });
  const { host: _host, ...sent } = headers;
  const response = await call(fetchImpl, step, endpoint, {
    method: "POST",
    headers: { ...sent, authorization },
    body,
  });
  return response.text();
}

const xmlValue = (xml, tag) =>
  new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml)?.[1] ?? null;

// A webhook registered before for the same account goes, so the provider
// does not keep posting with a secret this server forgot. Best effort: the
// old key may be gone with the old profile.
async function quietly(fetchImpl, url, headers) {
  try {
    await fetchImpl(url, {
      method: "DELETE",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    // The new registration does not depend on it.
  }
}

async function registerResend(profile, endpoint, fetchImpl, now, previous) {
  const headers = {
    Authorization: `Bearer ${profile.secret}`,
    "Content-Type": "application/json",
  };
  if (previous?.provider === "resend" && previous.id)
    await quietly(fetchImpl, `https://api.resend.com/webhooks/${previous.id}`, headers);
  const response = await call(fetchImpl, "resend-webhook", "https://api.resend.com/webhooks", {
    method: "POST",
    headers,
    body: JSON.stringify({ endpoint, events: RESEND_EVENTS }),
  });
  const created = await response.json();
  if (!created?.id || !String(created.signing_secret || "").startsWith("whsec_"))
    throw new WebhookSetupError("resend-webhook", "no-secret");
  return {
    provider: "resend",
    id: created.id,
    secret: created.signing_secret,
    registeredAt: now.toISOString(),
  };
}

async function registerScaleway(
  profile,
  endpoint,
  fetchImpl,
  now,
  onTopic,
  previous,
) {
  const project = profile.user;
  const json = { "X-Auth-Token": profile.secret, "Content-Type": "application/json" };
  // The Essential plan allows one TEM webhook per domain.
  if (previous?.provider === "scaleway") {
    if (previous.id) await quietly(fetchImpl, `${TEM}/webhooks/${previous.id}`, json);
    if (previous.snsCredentialsId)
      await quietly(
        fetchImpl,
        `${MNQ}/sns-credentials/${previous.snsCredentialsId}`,
        json,
      );
  }
  const scw = async (step, url, data) =>
    (
      await call(fetchImpl, step, url, {
        method: data ? "POST" : "GET",
        headers: json,
        ...(data && { body: JSON.stringify(data) }),
      })
    ).json();

  let info = await scw("sns-info", `${MNQ}/sns-info?project_id=${project}`);
  if (info.status !== "enabled")
    info = await scw("activate-sns", `${MNQ}/activate-sns`, {
      project_id: project,
    });
  if (!info.sns_endpoint_url)
    throw new WebhookSetupError("sns-info", "no-endpoint");
  const credentials = await scw("sns-credentials", `${MNQ}/sns-credentials`, {
    project_id: project,
    name: NAME,
    permissions: { can_publish: false, can_receive: false, can_manage: true },
  });
  const topicXml = await sns(fetchImpl, "create-topic", info.sns_endpoint_url, credentials, {
    Action: "CreateTopic",
    Name: NAME,
  }, now);
  const topicArn = xmlValue(topicXml, "TopicArn");
  if (!topicArn) throw new WebhookSetupError("create-topic", "no-arn");
  const record = {
    provider: "scaleway",
    topicArn,
    snsEndpoint: info.sns_endpoint_url,
    snsCredentialsId: credentials.id,
    snsAccessKey: credentials.access_key,
    snsSecretKey: credentials.secret_key,
    registeredAt: now.toISOString(),
  };
  await onTopic(record);
  await sns(fetchImpl, "subscribe", info.sns_endpoint_url, credentials, {
    Action: "Subscribe",
    TopicArn: topicArn,
    Protocol: "https",
    Endpoint: endpoint,
  }, now);
  const domainName = profile.from.slice(profile.from.lastIndexOf("@") + 1).replace(/>$/, "").trim();
  const domains = await scw(
    "domains",
    `${TEM}/domains?project_id=${project}&name=${encodeURIComponent(domainName)}`,
  );
  const domain = domains.domains?.find((d) => d.name === domainName);
  if (!domain) throw new WebhookSetupError("domains", "not-found");
  const webhook = await scw("tem-webhook", `${TEM}/webhooks`, {
    domain_id: domain.id,
    project_id: project,
    name: NAME,
    event_types: TEM_EVENTS,
    sns_arn: topicArn,
  });
  return { ...record, id: webhook.id };
}

// Registers the webhook for `profile` at `${baseUrl}/api/webhooks/...`,
// replacing `previous`, the record of an earlier registration. Returns the
// record to store, or null for a provider without webhooks.
export async function registerWebhook(
  profile,
  baseUrl,
  {
    fetch: fetchImpl = fetch,
    now = new Date(),
    onTopic = async () => {},
    previous = null,
  } = {},
) {
  if (profile.provider === "resend")
    return registerResend(
      profile,
      `${baseUrl}/api/webhooks/resend`,
      fetchImpl,
      now,
      previous,
    );
  if (profile.provider === "scaleway")
    return registerScaleway(
      profile,
      `${baseUrl}/api/webhooks/scaleway`,
      fetchImpl,
      now,
      onTopic,
      previous,
    );
  return null;
}

// Whether the provider reports complaints. TEM, SMTP servers and
// mailbox.org do not.
export const reportsComplaints = (provider) => provider === "resend";
