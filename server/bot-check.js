// The bot check on the sign form. The admin picks one of two (the abuse
// setting `botCheck`), each with
//
//   field              the body field of /api/sign that carries its answer
//   challenge(ctx)     what the form needs to ask it
//   verify(answer, ctx) -> {outcome: "pass" | "no-answer" | "fail", issuedAt,
//                          reason}
//
// `issuedAt` is when the check was put to the browser, from data the check
// signed, so the sign-up guard can tell a form sent too fast. `reason` says
// for the sign-up log why an answer failed. The guard (server/signup-guard.js)
// holds the mail on "no-answer" and asks the person to try again on "fail".
//
//   pow        ALTCHA proof-of-work: the browser derives PBKDF2 keys until it
//              finds the one the challenge names. Nothing leaves this server.
//   turnstile  Cloudflare Turnstile: the browser gets a token from Cloudflare,
//              this server checks it at Cloudflare's siteverify.
//
// Each answer counts once: its id goes into bot_check_used until the answer
// would have run out anyway, and a second use fails. A Turnstile token goes
// in before Cloudflare is asked, so a token used once fails again also while
// Cloudflare does not answer.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createChallenge, randomInt, verifySolution } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { ValidationError } from "../config/validation.js";

const HOUR = 60 * 60 * 1000;
// What the form sends with its answer, and what Turnstile names the action.
export const SIGN_ACTION = "sign";
// The action of the widget the admin page renders to check pasted keys.
export const KEY_CHECK_ACTION = "key-check";
// How long a proof-of-work challenge stays valid. Long enough to fill in the
// form, and the form fetches a new one when it runs out.
const POW_LIFETIME_MS = 30 * 60 * 1000;
// How many attempts a challenge asks for, picked at random in this range.
// With POW_COST_DEFAULT, about 1 second on a low-end Android phone.
export const POW_ATTEMPTS = [1000, 2200];
// The cost goes up this many times while mail was held for a wave.
export const POW_RAISED_FACTOR = 4;
// Holds that raise the cost: a domain over its limit, the freemail total
// over its limit, or every mail held.
const RAISING_HOLDS = ["domain", "freemail-total", "hold-all"];
// Turnstile tokens are valid for 300 seconds (Cloudflare's docs).
const TURNSTILE_LIFETIME_MS = 300 * 1000;
const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 5000;
// Cloudflare's errors that mean the token itself is wrong, expired or used.
// Any other error is Cloudflare's or ours, and counts as no answer.
const TURNSTILE_TOKEN_ERRORS = ["invalid-input-response", "timeout-or-duplicate"];
const TURNSTILE_KEYS = "bot-check:turnstile";

// The secret behind the HMACs that sign a challenge and its key:
// ALTCHA_HMAC_SECRET, or one derived from DATABASE_ENCRYPTION_KEY.
function powSecret() {
  const { ALTCHA_HMAC_SECRET, DATABASE_ENCRYPTION_KEY } = process.env;
  if (ALTCHA_HMAC_SECRET) return ALTCHA_HMAC_SECRET;
  if (!DATABASE_ENCRYPTION_KEY)
    throw new Error("ALTCHA_HMAC_SECRET or DATABASE_ENCRYPTION_KEY is required");
  return createHmac("sha256", DATABASE_ENCRYPTION_KEY)
    .update("altcha")
    .digest("hex");
}

const powSecrets = (secret) => {
  const derive = (label) =>
    createHmac("sha256", secret).update(label).digest("hex");
  return {
    hmacSignatureSecret: derive("challenge"),
    hmacKeySignatureSecret: derive("key"),
  };
};

// An ALTCHA challenge signed with `secret`, saying in its signed data when
// it was issued.
export function createPowChallenge({ now, cost, secret = powSecret() }) {
  return createChallenge({
    algorithm: "PBKDF2/SHA-256",
    cost,
    counter: randomInt(POW_ATTEMPTS[1], POW_ATTEMPTS[0]),
    deriveKey,
    expiresAt: new Date(now.getTime() + POW_LIFETIME_MS),
    data: { issuedAt: now.getTime() },
    ...powSecrets(secret),
  });
}

// Records an answer as used. False when it was used before.
async function useOnce(db, id, until) {
  const result = await db
    .query(
      `INSERT INTO bot_check_used /* public-neutral */ (id, expires_at)
       VALUES (?, ?) ON CONFLICT (id) DO NOTHING`,
    )
    .run(id, until.toISOString());
  return result.changes === 1;
}

export async function purgeUsedBotChecks(db, now = new Date()) {
  const result = await db
    .query(`DELETE FROM bot_check_used /* public-neutral */ WHERE expires_at < ?`)
    .run(now.toISOString());
  return result?.changes ?? 0;
}

// Until when the proof-of-work cost stays raised: an hour after the last
// hold of a wave in the rolling hour. Null when it is not raised.
export async function powRaisedUntil(db, now = new Date()) {
  const marks = RAISING_HOLDS.map(() => "?").join(", ");
  const row = await db
    .query(
      `SELECT MAX(at) AS last FROM signup_log
       WHERE event = 'held' AND reason IN (${marks}) AND at > ?`,
    )
    .get(...RAISING_HOLDS, new Date(now.getTime() - HOUR).toISOString());
  return row?.last ? new Date(new Date(row.last).getTime() + HOUR) : null;
}

const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isHex = (value, max) =>
  typeof value === "string" &&
  value.length <= max &&
  /^(?:[0-9a-f]{2})+$/.test(value);
const isCount = (value) => Number.isSafeInteger(value) && value > 0;

// The widget's payload, base64 of {challenge: {parameters, signature},
// solution}, in the shape this server's challenges have. Null for anything
// else, so nothing malformed reaches ALTCHA's check.
function parsePowAnswer(answer) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(answer, "base64").toString("utf8"));
  } catch {
    return null;
  }
  const { challenge, solution } = isRecord(payload) ? payload : {};
  const parameters = challenge?.parameters;
  const valid =
    isRecord(challenge) &&
    isHex(challenge.signature, 64) &&
    isRecord(parameters) &&
    parameters.algorithm === "PBKDF2/SHA-256" &&
    isHex(parameters.nonce, 64) &&
    isHex(parameters.salt, 64) &&
    isHex(parameters.keyPrefix, 128) &&
    isHex(parameters.keySignature, 64) &&
    isCount(parameters.cost) &&
    isCount(parameters.keyLength) &&
    isCount(parameters.expiresAt) &&
    isRecord(parameters.data) &&
    isCount(parameters.data.issuedAt) &&
    isRecord(solution) &&
    Number.isSafeInteger(solution.counter) &&
    isHex(solution.derivedKey, 128);
  return valid ? { challenge, solution } : null;
}

// ALTCHA's check of a well-formed answer. Anything it throws on is an
// answer it cannot verify.
async function checkPowSolution({ challenge, solution }) {
  try {
    return await verifySolution({
      challenge: { parameters: challenge.parameters, signature: challenge.signature },
      solution,
      deriveKey,
      ...powSecrets(powSecret()),
    });
  } catch {
    return { verified: false };
  }
}

const pow = {
  field: "altcha",
  // `ctx`: {db, now, settings}.
  async challenge({ db, now, settings }) {
    const raised = await powRaisedUntil(db, now);
    return createPowChallenge({
      now,
      cost: settings.powCost * (raised ? POW_RAISED_FACTOR : 1),
    });
  },
  // `answer` is the widget's payload: base64 of {challenge, solution}.
  async verify(answer, { db }) {
    if (typeof answer !== "string" || !answer)
      return { outcome: "no-answer" };
    const payload = parsePowAnswer(answer);
    if (!payload) return { outcome: "fail", reason: "invalid" };
    const result = await checkPowSolution(payload);
    if (result.expired) return { outcome: "fail", reason: "expired" };
    if (!result.verified) return { outcome: "fail", reason: "invalid" };
    const { nonce, expiresAt, data } = payload.challenge.parameters;
    if (!(await useOnce(db, `pow:${nonce}`, new Date(expiresAt * 1000))))
      return { outcome: "fail", reason: "reused" };
    return { outcome: "pass", issuedAt: new Date(data.issuedAt) };
  },
};

// Asks Cloudflare about a token. Returns its answer, or null when Cloudflare
// did not answer in time or answered with something that is not one.
async function siteverify(secret, token, ip) {
  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret,
        response: token,
        ...(ip && { remoteip: ip }),
        idempotency_key: randomUUID(),
      }),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return typeof body?.success === "boolean" ? body : null;
  } catch {
    return null;
  }
}

const tokenId = (token) =>
  `turnstile:${createHash("sha256").update(token).digest("hex")}`;

const turnstile = {
  field: "turnstile",
  challenge: ({ turnstileKeys }) => ({
    siteKey: turnstileKeys.siteKey,
    action: SIGN_ACTION,
  }),
  // `ctx`: {db, now, turnstileKeys, hostname, ip}.
  async verify(token, { db, now, turnstileKeys, hostname, ip }) {
    if (typeof token !== "string" || !token) return { outcome: "no-answer" };
    if (token.length > 2048) return { outcome: "fail", reason: "invalid" };
    // Used from here on, whatever Cloudflare says: a first use Cloudflare
    // does not answer for holds, and the same token again fails.
    const until = new Date(now.getTime() + TURNSTILE_LIFETIME_MS);
    if (!(await useOnce(db, tokenId(token), until)))
      return { outcome: "fail", reason: "reused" };
    const answer = await siteverify(turnstileKeys.secret, token, ip);
    if (!answer) return { outcome: "no-answer", reason: "unreachable" };
    if (!answer.success) {
      const codes = answer["error-codes"] ?? [];
      return codes.some((code) => TURNSTILE_TOKEN_ERRORS.includes(code))
        ? { outcome: "fail", reason: "invalid" }
        : { outcome: "no-answer", reason: codes.join(" ") || "unknown" };
    }
    if (answer.hostname !== hostname || answer.action !== SIGN_ACTION)
      return { outcome: "fail", reason: "wrong-site" };
    const issuedAt = new Date(answer.challenge_ts);
    return {
      outcome: "pass",
      issuedAt: Number.isNaN(issuedAt.getTime()) ? null : issuedAt,
    };
  },
};

export const BOT_CHECKS = { pow, turnstile };

// The Turnstile keys in effect: what the admin saved, else env. `source` is
// "admin", "env" or null for none.
export async function getTurnstileKeys(db) {
  const row = await db
    .query(`SELECT value FROM app_settings WHERE key = ?`)
    .get(TURNSTILE_KEYS);
  if (row) return { ...JSON.parse(row.value), source: "admin" };
  const siteKey = process.env.TURNSTILE_SITE_KEY || "";
  const secret = process.env.TURNSTILE_SECRET_KEY || "";
  return siteKey && secret
    ? { siteKey, secret, source: "env" }
    : { siteKey: "", secret: "", source: null };
}

const TOKEN_MISSING =
  "Warte, bis die Cloudflare-Prüfung unter den Schlüsseln durch ist, und speichere dann noch einmal.";

// Checks a key pair the admin pasted before it is saved, and returns it
// cleaned. The admin page renders a widget with the pasted site key, and
// `token` is what that widget got in the admin's browser. It passes at
// siteverify with the pasted secret only when both keys belong to one
// widget, and its hostname shows the widget accepts this site. A secret left
// out keeps the saved one. `ctx`: {hostname}. Call outside a transaction:
// it waits for Cloudflare.
export async function checkTurnstileKeys(db, input, { hostname }) {
  const siteKey = String(input?.siteKey ?? "").trim();
  const secret =
    String(input?.secret ?? "").trim() || (await getTurnstileKeys(db)).secret;
  const token = String(input?.token ?? "");
  if (!/^[\w-]{8,100}$/.test(siteKey))
    throw new ValidationError(
      "Trag den Websiteschlüssel aus dem Cloudflare-Dashboard ein.",
    );
  if (!/^[\w-]{8,200}$/.test(secret))
    throw new ValidationError(
      "Trag den geheimen Schlüssel aus dem Cloudflare-Dashboard ein.",
    );
  if (!token || token.length > 2048) throw new ValidationError(TOKEN_MISSING);
  const answer = await siteverify(secret, token);
  if (!answer)
    throw new ValidationError(
      "Cloudflare hat nicht geantwortet. Die Schlüssel sind nicht gespeichert. Versuch es gleich noch einmal.",
    );
  const codes = answer["error-codes"] ?? [];
  if (codes.includes("invalid-input-secret"))
    throw new ValidationError(
      "Cloudflare kennt diesen geheimen Schlüssel nicht. Kopier ihn noch einmal aus dem Dashboard.",
    );
  if (!answer.success)
    throw new ValidationError(
      "Websiteschlüssel und geheimer Schlüssel gehören nicht zusammen. Kopier beide aus demselben Widget im Cloudflare-Dashboard.",
    );
  if (answer.action !== KEY_CHECK_ACTION)
    throw new ValidationError(TOKEN_MISSING);
  if (answer.hostname !== hostname)
    throw new ValidationError(
      `Das Widget lässt ${hostname} nicht zu. Trag ${hostname} im Cloudflare-Dashboard bei den Hostnamen des Widgets ein.`,
    );
  return { siteKey, secret };
}

export async function saveTurnstileKeys(db, keys) {
  await db
    .query(
      `INSERT INTO app_settings /* public-neutral */ (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE
         SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(TURNSTILE_KEYS, JSON.stringify(keys), new Date().toISOString());
}

// What the public form needs to know: the check in use and, for Turnstile,
// the site key. The page carries it in its config.
export async function botCheckFacts(db, kind) {
  if (kind !== "turnstile") return { kind };
  return { kind, siteKey: (await getTurnstileKeys(db)).siteKey };
}

// The answer of the check in use, from the body of /api/sign. An answer to
// the other check, as from a page loaded before the admin switched, counts
// as none. `ctx`: {db, settings, hostname, ip, now}.
export async function verifyBotCheck(body, ctx) {
  const check = BOT_CHECKS[ctx.settings.botCheck];
  return check.verify(body?.[check.field], {
    ...ctx,
    turnstileKeys:
      ctx.settings.botCheck === "turnstile"
        ? await getTurnstileKeys(ctx.db)
        : null,
  });
}
