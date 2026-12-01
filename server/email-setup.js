import { inDatabaseTransaction } from "../db/connection.js";
import { ValidationError } from "../config/validation.js";
import nodemailer from "nodemailer";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { RevisionConflict } from "./publications.js";
import { resolvePrivacy } from "../config/privacy.js";
import { ensureEmailAttemptSubjects } from "../db/email-attempts.js";
import { emailHmac } from "../db/erasure-log.js";
import { isUndeliverable, matchEarlyFeedback } from "./feedback.js";
import { registerWebhook, reportsComplaints } from "./webhook-setup.js";
import {
  EMAIL_TEST_SUBJECT,
  identifiedEmailTest,
} from "../config/email-test.js";

export class DeliveryDeferred extends Error {
  constructor(category, retryAfterS = 60) {
    super(category);
    this.name = "DeliveryDeferred";
    this.retryAfterS = retryAfterS;
    this.defer = true;
  }
}

export const deliveryContext = new AsyncLocalStorage();
const nonempty = (value) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const identity = (p) =>
  createHash("sha256")
    .update(JSON.stringify([p.provider, p.host, p.port, p.secure, p.user]))
    .digest("hex");
const accountKey = (p) =>
  createHash("sha256")
    .update(JSON.stringify([p.provider, p.host, p.user || p.from]))
    .digest("hex");

// A sender is "Name <a@b>" or a bare "a@b". `cleanProfile` accepts nothing
// else, and a deployment profile with another sender is not ready, so
// `mailbox` always finds the address.
const ADDRESS = "[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+";
const SENDER = new RegExp(
  `^(?:([^\\r\\n<>]*?)\\s*<(${ADDRESS})>|(${ADDRESS}))$`,
);

// The sender as the address object HTTP APIs take, the name without its
// outer quotes and escapes.
function mailbox(value) {
  const [, rawName = "", named, bare] = SENDER.exec(value.trim());
  const name = rawName.replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1");
  return { email: named || bare, ...(name && { name }) };
}

// The mail services the server reaches over HTTP instead of SMTP. A profile
// of such a provider gets the fixed fields, its credentials come from the
// named environment variables, and `user` holds the account the API needs.
// `idempotent` says the API drops a repeated request with the same key, so an
// unclear send can be repeated without mailing twice.
const API = {
  resend: {
    base: "https://api.resend.com/",
    fixed: {
      host: "api.resend.com",
      port: 443,
      secure: true,
      processor: "Resend",
    },
    env: { secret: "RESEND_API_KEY" },
    idempotent: true,
    headers: (p, key) => ({
      Authorization: `Bearer ${p.secret}`,
      ...(key && { "Idempotency-Key": key }),
    }),
    mail: (p, payload) => ({
      from: p.from,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      ...(payload.text && { text: payload.text }),
      ...(payload.headers && { headers: payload.headers }),
      ...(payload.attachments && { attachments: payload.attachments }),
    }),
    messageId: (result) => result?.id,
  },
  // Scaleway Transactional Email, which runs in fr-par only. Its terms allow
  // no newsletters, so it never sends campaign mail.
  scaleway: {
    campaign: false,
    base: "https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/",
    fixed: {
      host: "api.scaleway.com",
      port: 443,
      secure: true,
      processor: "Scaleway SAS",
      region: "France (fr-par)",
    },
    env: { secret: "SCW_SECRET_KEY", user: "SCW_DEFAULT_PROJECT_ID" },
    idempotent: false,
    headers: (p) => ({ "X-Auth-Token": p.secret }),
    mail: (p, payload) => ({
      project_id: p.user,
      from: mailbox(p.from),
      to: [payload.to].flat().map((email) => ({ email })),
      subject: payload.subject,
      html: payload.html,
      ...(payload.text && { text: payload.text }),
      ...(payload.headers && {
        additional_headers: Object.entries(payload.headers).map(
          ([key, value]) => ({ key, value: String(value) }),
        ),
      }),
      ...(payload.attachments && {
        attachments: payload.attachments.map((a) => ({
          name: a.filename,
          type: a.content_type,
          content: a.content,
        })),
      }),
    }),
    messageId: (result) => result?.emails?.[0]?.id,
  },
};
const SMTP_ENV = { secret: "SMTP_PASS", user: "SMTP_USER" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The two sending profiles of a deployment, each kept in its own row of
// email_configuration. Scaleway's policy forbids newsletters, so the
// newsletter profile, which sends campaign mail, never uses Scaleway.
export const PROFILE_KINDS = {
  main: {
    row: 1,
    env: "",
    providers: ["smtp", "mailbox.org", "resend", "scaleway"],
    providerError:
      "Wähle SMTP, mailbox.org, Resend oder Scaleway als Anbieter.",
  },
  newsletter: {
    row: 2,
    env: "CAMPAIGN_",
    providers: ["smtp", "mailbox.org", "resend"],
    providerError:
      "Wähle SMTP, mailbox.org oder Resend als Anbieter. Scaleway versendet keine Newsletter.",
  },
};

// With no provider set, the credentials present choose one. The main
// profile falls back to Scaleway. The newsletter profile reads the same
// names with the prefix CAMPAIGN_, borrows only the sender address from the
// main profile, and is absent without credentials of its own.
export function deploymentProfile(config, env = process.env, kind = "main") {
  const main = kind === "main";
  const own = main ? config.email : {};
  const get = (name) => nonempty(env[`${PROFILE_KINDS[kind].env}${name}`]);
  const smtp = own.smtp || {};
  const host = get("SMTP_HOST") || smtp.host || "";
  const provider =
    get("EMAIL_PROVIDER") ||
    own.provider ||
    (get("RESEND_API_KEY")
      ? "resend"
      : host
        ? "smtp"
        : main
          ? "scaleway"
          : null);
  if (!main && !PROFILE_KINDS[kind].providers.includes(provider)) {
    if (provider)
      console.warn(
        `[email] CAMPAIGN_EMAIL_PROVIDER=${provider} is not allowed for the newsletter profile; it stays unset`,
      );
    return null;
  }
  const api = API[provider];
  const names = api?.env || SMTP_ENV;
  return {
    provider,
    from:
      get("EMAIL_FROM") ||
      get("RESEND_FROM") ||
      nonempty(env.EMAIL_FROM) ||
      nonempty(env.RESEND_FROM) ||
      config.email.from ||
      "",
    host,
    port: Number(get("SMTP_PORT") || smtp.port || 587),
    secure: get("SMTP_SECURE")
      ? ["true", "1"].includes(get("SMTP_SECURE"))
      : Boolean(smtp.secure),
    user: get(names.user) || "",
    secret: get(names.secret) || "",
    processor: own.processor || api?.fixed.processor || provider,
    region: own.region || api?.fixed.region || "",
    revision: 0,
  };
}

// Whether a profile has every field its provider needs to send, and a sender
// `mailbox` can read.
function complete(p) {
  const api = API[p.provider];
  return Boolean(
    p.secret &&
    SENDER.test(p.from.trim()) &&
    (api ? !api.env.user || p.user : p.host),
  );
}

export function cleanProfile(input, previous, kind = "main") {
  if (!input || typeof input !== "object")
    throw new ValidationError("Das Versandprofil ist ungültig.");
  const p = {
    provider: input.provider,
    from: String(input.from || "").trim(),
    host: String(input.host || "")
      .trim()
      .toLowerCase(),
    port: Number(input.port || 465),
    secure: input.secure !== false,
    user: String(input.user || "").trim(),
    processor: String(input.processor || "").trim(),
    region: String(input.region || "").trim(),
    secret: input.secret || "",
  };
  if (!PROFILE_KINDS[kind].providers.includes(p.provider))
    throw new ValidationError(PROFILE_KINDS[kind].providerError);
  if (!SENDER.test(p.from))
    throw new ValidationError("Gib eine gültige Absenderadresse ein.");
  if (p.provider === "mailbox.org") {
    p.host = "smtp.mailbox.org";
    if (![465, 587].includes(p.port))
      throw new ValidationError("Verwende für mailbox.org Port 465 oder 587.");
    p.secure = p.port === 465;
    p.processor = "mailbox.org / Heinlein Support GmbH";
    p.region = "Germany";
  }
  const api = API[p.provider];
  if (api) Object.assign(p, api.fixed);
  if (api && !p.region)
    throw new ValidationError(
      "Gib die beim Anbieter eingestellte Verarbeitungsregion ein.",
    );
  if (p.provider === "scaleway" && !UUID.test(p.user))
    throw new ValidationError(
      "Gib die Projekt-ID aus der Scaleway-Konsole ein.",
    );
  if (
    !api &&
    (!/^[a-z0-9.-]+$/.test(p.host) ||
      !Number.isInteger(p.port) ||
      p.port < 1 ||
      p.port > 65535 ||
      !p.user ||
      !p.processor ||
      !p.region)
  )
    throw new ValidationError(
      "Ergänze SMTP-Server, Hauptadresse, Betreiber und Verarbeitungsregion.",
    );
  if (!p.secret && previous && identity(previous) === identity(p))
    p.secret = previous.secret;
  if (!p.secret)
    throw new ValidationError(
      "Gib neue Zugangsdaten für diesen Anbieter, Server und dieses Konto ein.",
    );
  if (
    typeof p.secret !== "string" ||
    p.secret.length > 4096 ||
    /[\r\n]/.test(p.secret)
  )
    throw new ValidationError("Die Zugangsdaten sind ungültig.");
  return p;
}

export function smtpOptions(p) {
  return {
    host: p.host,
    port: p.port,
    secure: p.secure,
    requireTLS: !p.secure,
    opportunisticTLS: false,
    auth: { user: p.user, pass: p.secret },
    tls: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      servername: p.host,
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  };
}

async function failedMailDetail(connection, retryableS) {
  const byKind = await connection
    .query(
      `SELECT json_extract(payload, '$.kind') AS kind, COUNT(*) AS count
       FROM _honker_dead WHERE queue='emails' GROUP BY 1 ORDER BY 2 DESC`,
    )
    .all();
  const span = await connection
    .query(
      `SELECT MIN(died_at) AS first, MAX(died_at) AS last,
              SUM(created_at > unixepoch() - ?) AS retryable
       FROM _honker_dead WHERE queue='emails'`,
    )
    .get(retryableS);
  const iso = (seconds) =>
    seconds ? new Date(seconds * 1000).toISOString() : null;
  return {
    byKind: byKind.map((row) => ({
      kind: row.kind || "other",
      count: row.count,
    })),
    firstAt: iso(span?.first),
    lastAt: iso(span?.last),
    retryable: span?.retryable ?? 0,
    retryableHours: Math.round(retryableS / 3600),
  };
}

// Scaleway names the cause of a refused request in the body's `type`, and its
// docs leave the HTTP status of each open. The type decides where it is known.
const ERROR_TYPES = {
  quotas_exceeded: "quota",
  denied_authentication: "authentication",
  // The key is valid but lacks the Transactional Email permission set.
  permissions_denied: "authentication",
  // The sending domain is locked for its reputation or blocked.
  locked: "sender-authorization",
  transient_state: "temporary-delivery",
};

export function diagnostic(error) {
  const protocol = Number(error.responseCode || error.status || 0);
  const code = String(error.code || "");
  // An SMTP server that cannot check a login for the moment answers 4xx, for
  // example 454. That is a failed login to the mail library, like a wrong
  // password, but the same login works again once the server has recovered.
  // The server's code decides this, whatever the text of its answer mentions.
  const smtp = Number(error.responseCode || 0);
  const loginFailedForNow = code === "EAUTH" && smtp >= 400 && smtp < 500;
  const category = Object.hasOwn(ERROR_TYPES, error.type)
    ? ERROR_TYPES[error.type]
    : protocol === 429 || protocol === 452 || protocol === 421
      ? "quota"
      : loginFailedForNow
        ? "temporary-delivery"
        : protocol === 535 || protocol === 401 || code === "EAUTH"
          ? "authentication"
          : /CERT|TLS|SSL/.test(code) ||
              /certificate|self.signed|unable.to.verify/i.test(
                String(error.message || ""),
              )
            ? "encryption"
            : protocol === 403 ||
                (protocol === 550 && error.command === "MAIL FROM")
              ? "sender-authorization"
              : protocol >= 500 && error.command === "RCPT TO"
                ? "recipient-rejected"
                : ["ENOTFOUND", "EINVAL"].includes(code)
                  ? "configuration"
                  : "temporary-delivery";
  return {
    category,
    protocol: protocol || null,
    code: [
      "EAUTH",
      "EENVELOPE",
      "ETIMEDOUT",
      "ENOTFOUND",
      "ECONNECTION",
      "ESOCKET",
    ].includes(code)
      ? code
      : null,
    correlationId: randomUUID(),
  };
}

// Whether a later try can get a refused mail through: nothing answered at
// all, the API had a server error, or the SMTP server gave a 4xx. An API
// 4xx and an SMTP 5xx say the same request will be refused again.
function fixableLater(error) {
  const smtp = Number(error.responseCode || 0);
  if (smtp) return smtp < 500;
  const http = Number(error.status || 0);
  return !http || http >= 500 || http === 408;
}

async function apiRequest(p, path, data, key) {
  const api = API[p.provider];
  const r = await fetch(`${api.base}${path}`, {
    method: data ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: {
      ...api.headers(p, key),
      "Content-Type": "application/json",
    },
    ...(data && { body: JSON.stringify(data) }),
  });
  const result = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error("Provider request failed");
    e.status = r.status;
    if (typeof result?.type === "string") e.type = result.type;
    e.retryAfterS = Math.min(
      86400,
      Math.max(60, Number(r.headers.get("retry-after")) || 60),
    );
    throw e;
  }
  return result;
}

// Databases from before the newsletter profile allow the main profile's row
// only. SQLite cannot change a CHECK in place, so the table is copied.
async function allowNewsletterRow(connection) {
  const table = await connection
    .query(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='email_configuration'",
    )
    .get();
  if (!table.sql.includes("CHECK (id = 1)")) return;
  await connection.transaction(
    async () => {
      await connection.run(`
        CREATE TABLE email_configuration_next (
          id INTEGER PRIMARY KEY CHECK (id IN (1, 2)),
          revision INTEGER NOT NULL,
          source TEXT NOT NULL,
          active TEXT,
          candidate TEXT,
          state TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO email_configuration_next SELECT id,revision,source,active,candidate,state FROM email_configuration;
        DROP TABLE email_configuration;
        ALTER TABLE email_configuration_next RENAME TO email_configuration;
      `);
    },
    { immediate: true },
  );
}

function safeProfile(p) {
  if (!p) return null;
  const { secret, ...rest } = p;
  return { ...rest, hasCredential: Boolean(secret) };
}

export async function createEmailManager(
  connection,
  config,
  {
    createTransport = nodemailer.createTransport,
    request = apiRequest,
    onActivate = () => {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    kind = "main",
    env = process.env,
    // The delivery scopes being sent right now. Both profiles share one set,
    // so a mail that one profile is sending is not sent again by the other.
    inFlight = new Set(),
    // Where the provider reports bounces and complaints
    // (server/webhook-setup.js). Without it, no webhook is registered.
    webhookBase = null,
    register = registerWebhook,
    // Called after a complaint that came before its mail's provider id
    // started a hold-all (server/feedback.js), so its alert goes out.
    onHoldAllStarted = () => {},
  } = {},
) {
  await connection.run(
    readFileSync(new URL("../db/publishing.sql", import.meta.url), "utf8"),
  );
  await allowNewsletterRow(connection);
  const { row: id } = PROFILE_KINDS[kind];
  const legacyAttempts = await ensureEmailAttemptSubjects(connection);
  if (legacyAttempts.unmatched)
    console.warn(
      `[email] ${legacyAttempts.unmatched} legacy attempts have no recoverable subject; retained until their original retention deadline`,
    );
  const deployment = deploymentProfile(config, env, kind);
  const row = await connection
    .query("SELECT * FROM email_configuration WHERE id=?")
    .get(id);
  let state = row
    ? {
        revision: row.revision,
        source: row.source,
        active: JSON.parse(row.active || "null"),
        candidate: JSON.parse(row.candidate || "null"),
        ...JSON.parse(row.state),
      }
    : {
        revision: 0,
        source: deployment ? "deployment" : "admin",
        active: deployment,
        candidate: null,
        ready: Boolean(deployment && complete(deployment)),
        retired: [],
      };
  // A newsletter profile whose environment names were removed is gone, and
  // a deployment profile that lost a field stops sending.
  if (state.source === "deployment")
    state = deployment
      ? {
          ...state,
          active: deployment,
          ready: state.ready && complete(deployment),
        }
      : { ...state, source: "admin", active: null, ready: false };
  const restored = await connection
    .query("SELECT value FROM app_settings WHERE key='email:restored'")
    .get();
  if (restored && state.restoreMarker !== restored.value) {
    state = {
      ...state,
      revision: state.revision + 1,
      ready: false,
      validation: null,
      restoreMarker: restored.value,
      failure: {
        category: "restore-revalidation",
        correlationId: randomUUID(),
        protocol: null,
        code: null,
      },
    };
  }
  let serial = Promise.resolve();
  const transports = new Map();
  let waitingTransactional = 0;
  const locked = (fn) => {
    const next = serial.then(fn);
    serial = next.catch(() => {});
    return next;
  };
  const check = (expected) => {
    if (!Number.isInteger(expected) || expected !== state.revision)
      throw new RevisionConflict(state.revision);
  };
  const jobTables = async () =>
    Boolean(
      await connection
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_honker_live'",
        )
        .get(),
    );
  // Mail held back for reconciliation waits up to an hour before its next try.
  async function wakeWaitingEmails() {
    if (!(await jobTables())) return;
    await connection
      .query(
        "UPDATE _honker_live /* public-neutral */ SET run_at = unixepoch() WHERE queue='emails' AND state IN ('pending','scheduled') AND run_at > unixepoch()",
      )
      .run();
  }
  async function persist(next) {
    const changed =
      next.ready !== state.ready ||
      next.active?.revision !== state.active?.revision;
    const { revision, source, active, candidate, ...details } = next;
    await connection
      .query(
        "INSERT INTO email_configuration /* public-neutral */ (id,revision,source,active,candidate,state) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,source=excluded.source,active=excluded.active,candidate=excluded.candidate,state=excluded.state",
      )
      .run(
        id,
        revision,
        source,
        JSON.stringify(active),
        JSON.stringify(candidate),
        JSON.stringify(details),
      );
    const recovered = next.ready && !state.ready;
    state = next;
    // Mail held while sending was down goes out now, not at its next retry.
    if (recovered) await wakeWaitingEmails();
    if (changed) onActivate(manager.facts);
  }
  function transport(p) {
    const key = `${identity(p)}:${p.revision}`;
    if (!transports.has(key))
      transports.set(key, createTransport(smtpOptions(p)));
    return transports.get(key);
  }
  const publicState = () => ({
    revision: state.revision,
    source: state.source,
    active: safeProfile(state.active),
    candidate: safeProfile(state.candidate),
    ready: Boolean(state.ready),
    validation: state.validation || null,
    failure: state.failure || null,
    setupFailure: state.setupFailure || null,
    lastSuccess: state.lastSuccess || null,
    activatedAt: state.activatedAt || null,
    // The provider's reports of bounces and complaints. The record's secret
    // and credentials stay here.
    feedback: {
      complaints: reportsComplaints(state.active?.provider),
      webhook: state.webhook
        ? {
            provider: state.webhook.provider,
            registeredAt: state.webhook.registeredAt,
            confirmedAt: state.webhook.confirmedAt || null,
            lastEventAt: state.webhook.lastEventAt || null,
          }
        : null,
      failure: state.webhookFailure || null,
    },
  });
  // Registers the webhook of the active profile, when its provider has one.
  // The network calls run outside the lock, so mail keeps going meanwhile.
  async function setUpWebhook() {
    const profile = structuredClone(state.active);
    if (!webhookBase || !profile || !["resend", "scaleway"].includes(profile.provider))
      return;
    const previous = state.webhook || null;
    try {
      const record = await register(profile, webhookBase, {
        previous,
        // Stored before the subscription, so its confirmation is trusted.
        onTopic: (partial) =>
          locked(() =>
            persist({ ...state, webhook: { ...partial, pending: true } }),
          ),
      });
      await locked(() =>
        persist({ ...state, webhook: record, webhookFailure: null }),
      );
    } catch (e) {
      await locked(() =>
        persist({
          ...state,
          webhookFailure: {
            step: e.step || "network",
            status: e.status ?? null,
            at: new Date().toISOString(),
          },
        }),
      );
    }
  }
  // An API key may be allowed to send and nothing else, so the test mail
  // checks an API profile instead of a request of its own.
  async function verify(p) {
    if (!API[p.provider]) await transport(p).verify();
  }
  // What the provider took, with the id it gave the mail when it gave one.
  async function deliver(p, payload, scope) {
    const api = API[p.provider];
    if (api) {
      const result = await request(p, "emails", api.mail(p, payload), scope);
      return { ...result, providerMessageId: api.messageId(result) || null };
    }
    return transport(p).sendMail({
      ...payload,
      from: p.from,
      attachments: payload.attachments?.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.content, "base64"),
        contentType: a.content_type,
      })),
    });
  }
  const manager = {
    get status() {
      return publicState();
    },
    get facts() {
      return {
        provider:
          state.active?.provider === "mailbox.org"
            ? "smtp"
            : state.active?.provider,
        processor: state.active?.processor || state.active?.provider,
        region: state.active?.region || "",
        ready: Boolean(state.ready),
      };
    },
    save(input, expected, takeOver = false) {
      return locked(async () => {
        check(expected);
        if (state.source === "deployment" && !takeOver)
          throw new ValidationError(
            "Übernimm zuerst die Verwaltung des Versandprofils in den Einstellungen.",
          );
        const candidate = takeOver
          ? { ...deployment }
          : cleanProfile(input, state.candidate || state.active, kind);
        candidate.revision = state.revision + 1;
        await persist({
          ...state,
          revision: candidate.revision,
          source: "admin",
          candidate,
          validation: null,
          setupFailure: null,
        });
        return publicState();
      });
    },
    async test(expected, recipient) {
      const p = await locked(async () => {
        check(expected);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))
          throw new ValidationError("Gib eine gültige Testadresse ein.");
        if (!state.candidate && !state.active)
          throw new ValidationError("Speichere zuerst ein Versandprofil.");
        return structuredClone(state.candidate || state.active);
      });
      // A provider reported the address undeliverable, or its owner
      // complained: the test sends it nothing either.
      if (await isUndeliverable(connection, recipient))
        throw new ValidationError(
          "An diese Adresse geht keine Mail mehr. Der Anbieter hat sie als unzustellbar gemeldet, oder ihr Postfach hat sich beschwert. Nimm eine andere Testadresse.",
        );
      let failure = null;
      try {
        await verify(p);
        await deliver(
          p,
          {
            to: recipient,
            subject: EMAIL_TEST_SUBJECT,
            html: "<p>Diese Testnachricht prüft den E-Mail-Versand. Bestätige ihren Empfang in der Verwaltung.</p>",
          },
          `setup-${p.revision}-${randomUUID()}`,
        );
      } catch (e) {
        failure = diagnostic(e);
      }
      return locked(async () => {
        check(expected);
        await persist({
          ...state,
          validation: failure
            ? null
            : {
                id: randomUUID(),
                recipient,
                revision: expected,
                profileRevision: p.revision,
                accepted: true,
                received: false,
                checkedAt: new Date().toISOString(),
              },
          setupFailure: failure,
          // A working test of the active profile ends its current failure.
          ...(!failure && state.active && identity(p) === identity(state.active)
            ? { failure: null }
            : {}),
        });
        return publicState();
      });
    },
    confirmReceipt(expected, testId) {
      return locked(async () => {
        check(expected);
        if (
          !identifiedEmailTest(state.validation) ||
          state.validation.revision !== state.revision ||
          state.validation.id !== testId
        )
          throw new ValidationError(
            "Diese Testnachricht ist veraltet oder nicht eindeutig zugeordnet. Lade den aktuellen Stand und prüfe Adresse und Zeitpunkt. Sende bei fehlenden Angaben einen neuen Test.",
          );
        await persist({
          ...state,
          validation: { ...state.validation, received: true },
        });
        return publicState();
      });
    },
    activate(expected) {
      return locked(async () => {
        check(expected);
        if (
          !identifiedEmailTest(state.validation) ||
          !state.validation.received ||
          state.validation.revision !== state.revision
        )
          throw new ValidationError(
            "Bestätige vor der Aktivierung den Empfang der Testnachricht für dieses Profil.",
          );
        const next = {
          ...state,
          active: state.candidate || state.active,
          candidate: null,
          ready: true,
          activatedAt: new Date().toISOString(),
          failure: null,
          setupFailure: null,
          validation: null,
          retired: [
            ...(state.retired || []),
            ...(state.candidate &&
            state.active &&
            state.candidate.revision !== state.active.revision
              ? [state.active]
              : []),
          ],
        };
        await persist(next);
      }).then(async () => {
        await setUpWebhook();
        return publicState();
      });
    },
    // "Rückmeldungen einrichten" in the email settings: registers the webhook
    // again, for a deployment profile that was never activated here or after
    // a failed try.
    async registerWebhook() {
      await setUpWebhook();
      return publicState();
    },
    // Signing secrets of the Resend webhook, and the Topics and Events topic
    // the Scaleway webhook posts from, for server/webhooks.js.
    get webhookSecrets() {
      return state.webhook?.provider === "resend" ? [state.webhook.secret] : [];
    },
    get webhookTopics() {
      return state.webhook?.provider === "scaleway"
        ? [state.webhook.topicArn]
        : [];
    },
    // A signed event arrived, or the subscription was confirmed.
    noteWebhook(change) {
      return locked(async () => {
        if (!state.webhook) return;
        await persist({ ...state, webhook: { ...state.webhook, ...change } });
      });
    },
    // When the mail service took the mail of this scope, or null while it
    // has not.
    async acceptedAt(scope) {
      const key = createHash("sha256").update(scope).digest("hex");
      const attempt = await connection
        .query("SELECT status,updated_at FROM email_attempts WHERE scope=?")
        .get(key);
      return attempt?.status === "delivered" ? attempt.updated_at : null;
    },
    // `onAccepted(connection, acceptedAt)` runs once the mail service has
    // taken the mail, with the time it did. A call for a mail that went out
    // on an earlier call gets that earlier time, so what it writes has to
    // depend on the time alone. `mailKind` and `mailing` say what the mail
    // is, so a provider's later bounce or complaint finds it
    // (server/feedback.js).
    async send(
      payload,
      {
        priority = "transactional",
        scope,
        eligible = async () => true,
        onAccepted,
        mailKind = null,
        mailing = null,
      } = {},
    ) {
      if (inDatabaseTransaction())
        throw new Error("Dispatch mail after committing durable work");
      scope ||= deliveryContext.getStore()?.scope || `message-${randomUUID()}`;
      scope = createHash("sha256").update(scope).digest("hex");
      let profile;
      let attempt;
      let createdAttempt = false;
      const waitingSince = Date.now();
      const previous = await connection
        .query("SELECT * FROM email_attempts WHERE scope=?")
        .get(scope);
      if (previous?.status === "delivered") {
        if (onAccepted) await onAccepted(connection, previous.updated_at);
        return;
      }
      if (typeof payload === "function") payload = await payload();
      if (!payload) return;
      // Whether the mail may still go out. Checked after each wait for the
      // quota and again right before the mail leaves, so a block or a pause
      // that comes during the wait stops it. A provider reported the mailbox
      // undeliverable, or its owner complained: no mail goes to it.
      // `eligible` may also defer the mail by throwing DeliveryDeferred.
      const mayDeliver = async (c) => {
        for (const to of [payload.to].flat())
          if (await isUndeliverable(c, to)) return false;
        return eligible(c);
      };
      if (priority === "transactional") waitingTransactional++;
      try {
        for (;;) {
          const waitMs = await locked(() =>
            connection.transaction(
              async () => {
                if (!state.ready)
                  throw new DeliveryDeferred("email-unavailable", 300);
                attempt = await connection
                  .query("SELECT * FROM email_attempts WHERE scope=?")
                  .get(scope);
                if (attempt?.status === "delivered") return 0;
                if (inFlight.has(scope))
                  throw new DeliveryDeferred("delivery-in-progress", 5);
                // An unclear attempt of the other profile is that profile's
                // to settle: sending it here would reach a second provider.
                // Attempts from before the newsletter profile are the main's.
                const own =
                  attempt && (attempt.profile_kind ?? "main") === kind;
                if (
                  attempt &&
                  !own &&
                  ["attempting", "unresolved"].includes(attempt.status)
                )
                  throw new DeliveryDeferred(
                    "provider-reconciliation-required",
                    3600,
                  );
                // A dropped connection leaves it open whether the provider took
                // the message. A transactional mail is sent again: a second
                // confirmation mail is harmless, a missing one loses the
                // signature once its link expires. Campaign mail waits for the
                // admin, since a second newsletter reaches many people.
                const retryUnclear = priority === "transactional";
                if (
                  !retryUnclear &&
                  (attempt?.status === "attempting" ||
                    (attempt?.status === "unresolved" &&
                      !API[attempt.provider]?.idempotent))
                )
                  throw new DeliveryDeferred(
                    "provider-reconciliation-required",
                    3600,
                  );
                profile = own
                  ? [state.active, ...(state.retired || [])].find(
                      (p) =>
                        p?.revision === attempt.profile_revision &&
                        p.provider === attempt.provider,
                    ) || (retryUnclear ? state.active : undefined)
                  : state.active;
                if (!profile)
                  throw new DeliveryDeferred(
                    "provider-reconciliation-required",
                    3600,
                  );
                // Checked on the profile that sends, under the lock, so an
                // admin who activates Scaleway meanwhile cannot route a
                // campaign mail through it.
                if (
                  priority === "campaign" &&
                  API[profile.provider]?.campaign === false
                )
                  throw new DeliveryDeferred("newsletter-profile-missing", 300);
                const now = Date.now();
                const account = accountKey(profile);
                const quota = await connection
                  .query("SELECT * FROM email_quota WHERE account=?")
                  .get(account);
                if (quota?.cooldown_until > now)
                  throw new DeliveryDeferred(
                    "account-cooldown",
                    Math.max(1, Math.ceil((quota.cooldown_until - now) / 1000)),
                  );
                if (priority === "campaign" && waitingTransactional > 0)
                  return 100;
                if (quota?.next_at > now)
                  return Math.min(1500, quota.next_at - now);
                if (!(await mayDeliver(connection))) return -1;
                await connection
                  .query(
                    "INSERT INTO email_quota /* public-neutral */ (account,next_at,cooldown_until) VALUES (?,?,0) ON CONFLICT(account) DO UPDATE SET next_at=excluded.next_at",
                  )
                  .run(
                    account,
                    now + (priority === "transactional" ? 550 : 1500),
                  );
                if (!attempt) {
                  createdAttempt = true;
                  attempt = {
                    correlation_id: randomUUID(),
                    status: "attempting",
                  };
                  const at = new Date().toISOString();
                  await connection
                    .query(
                      "INSERT INTO email_attempts /* public-neutral */ (scope,profile_revision,provider,profile_kind,status,correlation_id,updated_at,subject_hmac,created_at,mail_kind,mailing) VALUES (?,?,?,?,'attempting',?,?,?,?,?,?)",
                    )
                    .run(
                      scope,
                      profile.revision,
                      profile.provider,
                      kind,
                      attempt.correlation_id,
                      at,
                      emailHmac(payload.to),
                      at,
                      mailKind,
                      mailing,
                    );
                } else {
                  await connection
                    .query(
                      "UPDATE email_attempts /* public-neutral */ SET status='attempting',profile_revision=?,provider=?,profile_kind=?,updated_at=?,mail_kind=COALESCE(?,mail_kind),mailing=COALESCE(?,mailing) WHERE scope=?",
                    )
                    .run(
                      profile.revision,
                      profile.provider,
                      kind,
                      new Date().toISOString(),
                      mailKind,
                      mailing,
                      scope,
                    );
                }
                inFlight.add(scope);
                return 0;
              },
              { immediate: true },
            ),
          );
          if (waitMs < 0) return;
          if (!waitMs) break;
          if (Date.now() - waitingSince > 30000)
            throw new DeliveryDeferred("transactional-priority", 5);
          await sleep(waitMs);
        }
      } finally {
        if (priority === "transactional") waitingTransactional--;
      }
      if (attempt?.status === "delivered") {
        if (onAccepted) await onAccepted(connection, attempt.updated_at);
        return;
      }
      let go = false;
      try {
        go = await mayDeliver(connection);
      } finally {
        if (!go) {
          inFlight.delete(scope);
          if (createdAttempt)
            await connection
              .query(
                "DELETE FROM email_attempts /* public-neutral */ WHERE scope=? AND status='attempting'",
              )
              .run(scope);
          else
            await connection
              .query(
                "UPDATE email_attempts /* public-neutral */ SET status=? WHERE scope=? AND status='attempting'",
              )
              .run(previous?.status || "retryable", scope);
        }
      }
      if (!go) return;
      let result;
      let acceptedAt;
      try {
        result = await deliver(
          profile,
          {
            ...payload,
            headers: {
              ...payload.headers,
              "X-Campaign-Correlation-ID": attempt.correlation_id,
            },
            messageId: `<${attempt.correlation_id}@campaign.invalid>`,
          },
          scope,
        );
        await locked(async () => {
          acceptedAt = new Date().toISOString();
          const messageId = result?.providerMessageId || null;
          // A bounce or complaint that came before this answer finds its
          // mail now (server/feedback.js).
          const { pauseStarted, holdAllStarted } = await connection.transaction(
            async () => {
              const stored = await connection
                .query(
                  "UPDATE email_attempts /* public-neutral */ SET status='delivered',updated_at=?,provider_message_id=? WHERE scope=? RETURNING mail_kind, mailing",
                )
                .get(acceptedAt, messageId, scope);
              return matchEarlyFeedback(connection, {
                messageId,
                mailKind: stored?.mail_kind ?? null,
                mailing: stored?.mailing ?? null,
              });
            },
            { immediate: true },
          );
          if (pauseStarted)
            console.warn("[feedback] campaign and meeting mailings paused");
          // The hourly held-alert task sends a missed hold-all alert.
          if (holdAllStarted)
            await Promise.resolve(onHoldAllStarted()).catch((e) =>
              console.error("[feedback] hold-all alert not queued:", e),
            );
          // A mail went out, so whatever stopped the last one is over.
          await persist({ ...state, lastSuccess: acceptedAt, failure: null });
        });
      } catch (e) {
        const d = { ...diagnostic(e), correlationId: attempt.correlation_id };
        await locked(async () => {
          await connection
            .query(
              "UPDATE email_attempts /* public-neutral */ SET status=?,diagnostic=?,updated_at=? WHERE scope=?",
            )
            .run(
              d.category === "quota" ||
                Number(e.responseCode || e.status) >= 400 ||
                priority === "transactional"
                ? "retryable"
                : "unresolved",
              JSON.stringify(d),
              new Date().toISOString(),
              scope,
            );
          if (d.category === "quota")
            await connection
              .query(
                "UPDATE email_quota /* public-neutral */ SET cooldown_until=? WHERE account=?",
              )
              .run(
                Date.now() + (e.retryAfterS || 60) * 1000,
                accountKey(profile),
              );
          await persist({
            ...state,
            ...(identity(profile) === identity(state.active) &&
            [
              "authentication",
              "configuration",
              "encryption",
              "sender-authorization",
            ].includes(d.category)
              ? { ready: false }
              : {}),
            failure: { ...d, at: new Date().toISOString() },
          });
        });
        if (d.category === "quota")
          throw new DeliveryDeferred("provider-quota", e.retryAfterS || 60);
        const error = new Error(`${d.category} (${d.correlationId})`);
        error.diagnostic = d;
        // For the job worker: this mail waits for its next try instead of
        // using up one of its attempts.
        error.transient =
          d.category === "temporary-delivery" && fixableLater(e);
        throw error;
      } finally {
        inFlight.delete(scope);
      }
      if (onAccepted) await onAccepted(connection, acceptedAt);
      return result;
    },
    reconcile(scope, resolution, expected) {
      return locked(async () => {
        check(expected);
        if (!["delivered", "retryable"].includes(resolution))
          throw new ValidationError(
            "Wähle eine bestätigte Annahme oder die Freigabe für einen erneuten Versuch.",
          );
        if (inFlight.has(scope))
          throw new ValidationError(
            "Der Versand läuft noch. Warte auf das Ergebnis, bevor du ihn abgleichst.",
          );
        await connection
          .query(
            "UPDATE email_attempts /* public-neutral */ SET status=?,updated_at=? WHERE scope=? AND status IN ('unresolved','attempting')",
          )
          .run(resolution, new Date().toISOString(), scope);
        return manager.diagnostics();
      });
    },
    // One decision for every unclear delivery, instead of one per message.
    reconcileAll(resolution, expected) {
      return locked(async () => {
        check(expected);
        if (!["delivered", "retryable"].includes(resolution))
          throw new ValidationError(
            "Wähle, ob alle als zugestellt gelten oder erneut gesendet werden.",
          );
        const open = await connection
          .query(
            "SELECT scope FROM email_attempts WHERE status IN ('unresolved','attempting')",
          )
          .all();
        const at = new Date().toISOString();
        for (const { scope } of open) {
          if (inFlight.has(scope)) continue;
          await connection
            .query(
              "UPDATE email_attempts /* public-neutral */ SET status=?,updated_at=? WHERE scope=? AND status IN ('unresolved','attempting')",
            )
            .run(resolution, at, scope);
        }
        if (resolution === "retryable") await wakeWaitingEmails();
        return manager.diagnostics();
      });
    },
    async diagnostics() {
      const jobs = await connection
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='_honker_live'",
        )
        .get();
      const queue = jobs
        ? {
            available: true,
            queued: (
              await connection
                .query(
                  "SELECT COUNT(*) AS n FROM _honker_live WHERE queue='emails'",
                )
                .get()
            ).n,
            failed: (
              await connection
                .query(
                  "SELECT COUNT(*) AS n FROM _honker_dead WHERE queue='emails'",
                )
                .get()
            ).n,
            // What the failed mails were, when they failed, and how many are
            // still young enough to send again. Kinds and counts only.
            failedDetail: await failedMailDetail(
              connection,
              resolvePrivacy(config).emailJobRetentionS,
            ),
          }
        : { available: false, queued: null, failed: null };
      return {
        ...publicState(),
        queue,
        messages: await connection
          .query(
            "SELECT status,COUNT(*) AS count FROM email_attempts GROUP BY status",
          )
          .all(),
        unresolved: await connection
          .query(
            "SELECT scope,provider,profile_revision,status,correlation_id FROM email_attempts WHERE status IN ('unresolved','attempting') ORDER BY updated_at LIMIT 100",
          )
          .all(),
      };
    },
    async purge() {
      return locked(async () => {
        const cutoff = new Date(
          Date.now() - resolvePrivacy(config).deliveryLogMs,
        ).toISOString();
        await connection
          .query(
            "DELETE FROM email_attempts /* public-neutral */ WHERE updated_at < ? OR (subject_hmac IS NULL AND created_at < ?)",
          )
          .run(cutoff, cutoff);
        const needed = await connection
          .query(
            "SELECT DISTINCT profile_revision,provider FROM email_attempts WHERE status != 'delivered'",
          )
          .all();
        await persist({
          ...state,
          retired: (state.retired || []).filter((p) =>
            needed.some(
              (n) =>
                n.profile_revision === p.revision && n.provider === p.provider,
            ),
          ),
        });
      });
    },
  };
  if (restored && state.restoreMarker === restored.value) await persist(state);
  if (state.ready) await wakeWaitingEmails();
  return manager;
}

// Every mail goes out through this. It decides which profile sends campaign
// mail: the newsletter profile once one is active, else the main profile
// unless that is Scaleway, else none, and then campaign mail waits. A
// campaign or meeting mailing also waits while `campaignsPaused(connection)`
// (server/campaign-pause.js), checked before the send and again after the
// manager's wait for its quota, right before the mail leaves.
export function createMailer(
  main,
  newsletter,
  { campaignsPaused = async () => false } = {},
) {
  async function deferWhilePaused(connection) {
    if (await campaignsPaused(connection))
      throw new DeliveryDeferred("campaigns-paused", 300);
  }
  function campaignManager() {
    if (newsletter.status.active) return newsletter;
    if (API[main.status.active?.provider]?.campaign === false) return null;
    return main;
  }
  return {
    main,
    newsletter,
    // Which profile sends campaign mail, and whether it can send now.
    get campaign() {
      const manager = campaignManager();
      if (!manager) return null;
      const { processor, region, ready } = manager.facts;
      return {
        profile: manager === newsletter ? "newsletter" : "main",
        provider: manager.status.active?.provider ?? null,
        processor,
        region,
        ready,
      };
    },
    get facts() {
      return { ...main.facts, campaign: this.campaign };
    },
    async send(payload, options = {}) {
      if (options.priority !== "campaign") return main.send(payload, options);
      const manager = campaignManager();
      if (!manager)
        throw new DeliveryDeferred("newsletter-profile-missing", 300);
      // A test mail belongs to no mailing and goes out during a pause.
      if (!options.mailing) return manager.send(payload, options);
      await deferWhilePaused();
      const { eligible = async () => true } = options;
      return manager.send(payload, {
        ...options,
        eligible: async (connection) => {
          await deferWhilePaused(connection);
          return eligible(connection);
        },
      });
    },
  };
}
