// Checks that a webhook request comes from the mail provider before
// server/feedback.js acts on it.
//
// - Resend signs through Svix: an HMAC-SHA256 over the delivery id, its
//   timestamp and the raw body, keyed with the endpoint's signing secret.
//   A timestamp further than SVIX_TOLERANCE_S from now is refused, so a
//   recorded request cannot be replayed later.
// - Scaleway TEM publishes to a Topics and Events topic, which posts SNS
//   messages. Each names a signing certificate by URL. The certificate must
//   be issued by Scaleway's CA chain, pinned in config/scaleway-sns-ca.pem,
//   and the message must name a topic this server registered. The server
//   opens a certificate or confirmation URL only on Scaleway's own hosts.
import { X509Certificate, createHmac, timingSafeEqual, verify } from "node:crypto";
import { readFileSync } from "node:fs";

export const SVIX_TOLERANCE_S = 5 * 60;
const DAY_S = 24 * 60 * 60;
// An SNS message older than the feedback log's retention could repeat an
// event id the log has forgotten.
export const SNS_MAX_AGE_S = 30 * DAY_S;

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export function parseChain(pem) {
  return (String(pem).match(PEM) || []).map((c) => new X509Certificate(c));
}

export const SCALEWAY_SNS_CHAIN = parseChain(
  readFileSync(new URL("../config/scaleway-sns-ca.pem", import.meta.url)),
);

// Whether `headers` (svix-id, svix-timestamp, svix-signature) sign `body`
// with one of `secrets` ("whsec_" and base64).
export function verifySvix(headers, body, secrets, now = Date.now()) {
  const id = headers.get("svix-id");
  const timestamp = headers.get("svix-timestamp");
  const signatures = headers.get("svix-signature");
  if (!id || !/^\d+$/.test(timestamp || "") || !signatures) return false;
  if (Math.abs(Number(now) / 1000 - Number(timestamp)) > SVIX_TOLERANCE_S)
    return false;
  const given = signatures
    .split(" ")
    .map((s) => s.split(","))
    .filter(([version, value]) => version === "v1" && value)
    .map(([, value]) => Buffer.from(value, "base64"));
  for (const secret of secrets) {
    if (typeof secret !== "string" || !secret.startsWith("whsec_")) continue;
    const expected = createHmac(
      "sha256",
      Buffer.from(secret.slice("whsec_".length), "base64"),
    )
      .update(`${id}.${timestamp}.${body}`)
      .digest();
    if (
      given.some(
        (value) =>
          value.length === expected.length && timingSafeEqual(value, expected),
      )
    )
      return true;
  }
  return false;
}

// The fields each SNS message type signs, in the order AWS names them.
const SIGNED_FIELDS = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
  UnsubscribeConfirmation: [
    "Message",
    "MessageId",
    "SubscribeURL",
    "Timestamp",
    "Token",
    "TopicArn",
    "Type",
  ],
};
const DIGESTS = { 1: "sha1", 2: "sha256" };

export function snsStringToSign(message) {
  return SIGNED_FIELDS[message.Type]
    .filter((field) => field !== "Subject" || message.Subject != null)
    .map((field) => `${field}\n${message[field]}\n`)
    .join("");
}

// The signing certificate, when one of `chain` issued it and it is valid now.
function trusted(pem, chain, now) {
  let leaf;
  try {
    leaf = new X509Certificate(pem);
  } catch {
    return null;
  }
  const at = Number(now);
  if (at < Date.parse(leaf.validFrom) || at > Date.parse(leaf.validTo))
    return null;
  const issuer = chain.find(
    (ca) =>
      ca.ca &&
      at >= Date.parse(ca.validFrom) &&
      at <= Date.parse(ca.validTo) &&
      leaf.checkIssued(ca) &&
      leaf.verify(ca.publicKey),
  );
  return issuer ? leaf : null;
}

// Where Scaleway's Topics and Events links point, per its docs
// (topics-and-events/api-cli/python-node-topics-events): signing
// certificates on its fr-par bucket, confirmations on its SNS endpoint.
const CERTIFICATE_HOST = "messaging.s3.fr-par.scw.cloud";
const CERTIFICATE_PATH = /^\/fr-par\/sns\/sns_certificate_[0-9A-Za-z]+\.crt$/;
const SNS_HOST = "sns.mnq.fr-par.scaleway.com";

function scalewayUrl(value, host, path) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    url.host === host &&
    !url.username &&
    !url.password &&
    !url.hash &&
    path.test(url.pathname)
    ? url
    : null;
}

// The URL of a message's signing certificate, or null when it points
// anywhere but Scaleway's certificate bucket.
export function signingCertificateUrl(value) {
  const url = scalewayUrl(value, CERTIFICATE_HOST, CERTIFICATE_PATH);
  return url && !url.search ? url : null;
}

// The URL that confirms a subscription, or null when it points anywhere but
// Scaleway's SNS endpoint.
export function subscribeUrl(value) {
  const url = scalewayUrl(value, SNS_HOST, /^\/$/);
  return url?.searchParams.get("Action") === "ConfirmSubscription" ? url : null;
}

const certificates = new Map();
async function downloadCertificate(url) {
  if (!certificates.has(url)) {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`certificate ${response.status}`);
    certificates.set(url, await response.text());
  }
  return certificates.get(url);
}

// Whether an SNS `message` is signed by a certificate Scaleway's chain
// issued and names one of `topicArns`.
export async function verifySns(
  message,
  topicArns,
  {
    chain = SCALEWAY_SNS_CHAIN,
    fetchCertificate = downloadCertificate,
    now = Date.now(),
  } = {},
) {
  if (!message || typeof message !== "object") return false;
  if (!SIGNED_FIELDS[message.Type]) return false;
  if (!topicArns.includes(message.TopicArn)) return false;
  const digest = DIGESTS[message.SignatureVersion];
  if (!digest || typeof message.Signature !== "string") return false;
  const sent = Date.parse(message.Timestamp);
  if (!(Number(now) - sent < SNS_MAX_AGE_S * 1000)) return false;
  const url = signingCertificateUrl(message.SigningCertURL);
  if (!url) return false;
  let pem;
  try {
    pem = await fetchCertificate(url.href);
  } catch {
    return false;
  }
  const leaf = trusted(pem, chain, now);
  if (!leaf) return false;
  return verify(
    digest,
    Buffer.from(snsStringToSign(message)),
    leaf.publicKey,
    Buffer.from(message.Signature, "base64"),
  );
}
