// The sign-up guard: decides for one sign-up whether its mail goes out, so
// the form cannot be used to mail people in bulk who never signed. It returns
// one verdict from a closed set, applies it and logs it (db/signup-log.js):
//
//   send       store the sign-up and queue its mail (`mail`: "verification"
//              or "already-signed")
//   hold       store the sign-up and hold its mail for the team (`reason`,
//              `group`); it waits privacy.heldSignupHours
//   skip-mail  keep what is stored and send nothing: the address already got
//              its mail for the day
//   refuse     store nothing; too many sign-ups from this network
//              (`error`, `retryAfter` in seconds)
//   retry      store nothing; the bot check's answer was wrong, expired or
//              used before, so the person tries again (`error`, `reason`)
//   drop       store and send nothing, and answer like any sign-up: the
//              hidden field was filled in, or the address is blocked
//
// The route maps each verdict to its answer (server/index.js). Every call
// runs inside durableWork.run, one transaction at a time, so two sign-ups
// cannot both pass a limit with the last free place.
import crypto from "node:crypto";
import cfg from "../config/letter.config.js";
import { resolvePrivacy } from "../config/privacy.js";
import { db } from "../db/connection.js";
import { countMailedSince, recordSignupEvent } from "../db/signup-log.js";
import { getAbuseSettings, registrableDomain } from "./abuse-settings.js";
import { ipNetworks } from "./client-ip.js";
import { getHoldAll } from "./hold-all.js";
import {
  getSignerIdByEmail,
  getSignupState,
  holdSignup,
  insertSigner,
  noteSignupMail,
  refreshVerificationToken,
} from "./db.js";
import { checkRateLimit, releaseRateLimit } from "./ratelimit.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// A form sent sooner than this after its bot check was issued is held.
export const FAST_FORM_MS = 3000;
const privacy = resolvePrivacy(cfg);

// Hourly limits on the mails to a recipient's domain. Each counts the mails
// of the rolling hour in the sign-up log, so a restart forgets nothing. Over
// any of them a sign-up is stored and its mail held in `group`.
export const MAIL_LIMITS = [
  {
    key: "domain",
    windowMs: HOUR,
    max: (limits) => limits.domainPerHour,
    applies: (signup) => !signup.freemail,
    count: (signup, since) =>
      countMailedSince(db, since, { domain: signup.domain }),
    group: (signup) => `domain:${signup.domain}`,
  },
  {
    key: "freemail-domain",
    windowMs: HOUR,
    max: (limits) => limits.freemailDomainPerHour,
    applies: (signup) => signup.freemail,
    count: (signup, since) =>
      countMailedSince(db, since, { domain: signup.domain }),
    group: (signup) => `domain:${signup.domain}`,
  },
  {
    key: "freemail-total",
    windowMs: HOUR,
    max: (limits) => limits.freemailPerHour,
    applies: (signup) => signup.freemail,
    count: (signup, since) => countMailedSince(db, since, { freemail: true }),
    group: () => "freemail",
  },
];

// The hold for this sign-up's confirmation mail, or null: every one while
// the hold-all is on (server/hold-all.js), else the first mail limit it
// would go over.
async function confirmationHold(signup, limits) {
  if (await getHoldAll(db, signup.now))
    return { kind: "hold", reason: "hold-all", group: "hold-all" };
  for (const limit of MAIL_LIMITS) {
    if (!limit.applies(signup)) continue;
    const since = new Date(signup.now.getTime() - limit.windowMs);
    if ((await limit.count(signup, since)) >= limit.max(limits))
      return { kind: "hold", reason: limit.key, group: limit.group(signup) };
  }
  return null;
}

// Mails per address are spaced a day divided by the limit apart, so no 24
// hours hold more of them than the limit.
const addressMayGetMail = (state, limits, now) =>
  !state.lastMailAt ||
  now - state.lastMailAt >= DAY / limits.mailsPerAddressPerDay;

// Why the bot check's answer holds the mail: no answer came, or the form
// was sent too soon after the check was issued. Null when it holds nothing.
function botHold({ bot, now }) {
  if (bot.outcome === "no-answer") return "bot-noanswer";
  if (bot.issuedAt && now - bot.issuedAt < FAST_FORM_MS) return "fast-form";
  return null;
}

async function decide(signup, limits) {
  if (signup.honeypot) return { kind: "drop", reason: "honeypot" };
  if (signup.bot.outcome === "fail")
    return {
      kind: "retry",
      error: "botCheckFailed",
      reason: signup.bot.reason,
    };
  const network = checkRateLimit(
    signup.network,
    "signup",
    limits.ipPerHour,
    HOUR,
  );
  if (!network.allowed)
    return {
      kind: "refuse",
      error: "networkBusy",
      retryAfter: network.retryAfter,
    };
  const state = await getSignupState(signup.email);
  if (state.blocked) return { kind: "drop", reason: "blocked" };
  if (state.held) return { kind: "hold", ...state.held };
  if (!addressMayGetMail(state, limits, signup.now))
    return { kind: "skip-mail" };
  if (state.verified) return { kind: "send", mail: "already-signed" };
  const bot = botHold(signup);
  if (bot) return { kind: "hold", reason: bot, group: "bot" };
  return (
    (await confirmationHold(signup, limits)) ?? {
      kind: "send",
      mail: "verification",
    }
  );
}

const mailWaitUntil = (signup) =>
  new Date(signup.now.getTime() + privacy.emailJobRetentionS * 1000);
const heldUntil = (signup) =>
  new Date(signup.now.getTime() + privacy.heldSignupMs);

// A new sign-up, or a run-out one replaced. A pending one keeps what the
// person entered (insertSigner says why).
function store(signup, waitUntil) {
  return insertSigner({
    ...signup.fields,
    email: signup.email,
    token: crypto.randomUUID(),
    expiresAt: waitUntil,
  });
}

function hold(verdict, signup) {
  return holdSignup(signup.email, {
    reason: verdict.reason,
    group: verdict.group,
    at: signup.now,
    until: heldUntil(signup),
  });
}

async function queueMail(kind, signup, queueEmail) {
  await queueEmail(kind, {
    signerId: await getSignerIdByEmail(signup.email),
    baseUrl: signup.baseUrl,
  });
  await noteSignupMail(signup.email, signup.now);
}

// What each verdict of the form stores and sends, the event it logs with
// its reason, and whether it counts as an accepted sign-up for the network's
// hourly limit.
const VERDICTS = {
  send: {
    accepted: true,
    event: (verdict) =>
      verdict.mail === "verification" ? "mailed" : "already-signed",
    async apply(verdict, signup, queueEmail) {
      if (verdict.mail === "verification")
        await store(signup, mailWaitUntil(signup));
      await queueMail(verdict.mail, signup, queueEmail);
    },
  },
  hold: {
    accepted: true,
    event: () => "held",
    reason: (verdict) => verdict.reason,
    async apply(verdict, signup) {
      await store(signup, heldUntil(signup));
      await hold(verdict, signup);
    },
  },
  "skip-mail": {
    accepted: true,
    event: () => "address-limit",
    async apply() {},
  },
  refuse: { accepted: false, event: () => "ip-limit", async apply() {} },
  retry: {
    accepted: false,
    event: () => "bot-fail",
    reason: (verdict) => verdict.reason ?? null,
    async apply() {},
  },
  drop: {
    accepted: false,
    event: (verdict) => verdict.reason,
    async apply() {},
  },
};

// What the guard knows of a request: the recipient's registrable domain,
// whether it is freemail, and the client's network.
function describe({ email, ip, userAgent, now = new Date() }, limits) {
  const domain = registrableDomain(email.slice(email.lastIndexOf("@") + 1));
  return {
    ...ipNetworks(ip),
    email,
    domain,
    freemail: limits.freemail.includes(domain),
    userAgent: userAgent || null,
    now,
  };
}

function logVerdict(signup, verdict) {
  const outcome = VERDICTS[verdict.kind];
  return recordSignupEvent(db, {
    event: outcome.event(verdict),
    reason: outcome.reason?.(verdict) ?? null,
    domain: signup.domain,
    freemail: signup.freemail,
    address: signup.address,
    prefix: signup.prefix,
    userAgent: signup.userAgent,
    at: signup.now,
  });
}

// One sign-up from the form. `request` holds the checked form values as
// `fields` (insertSigner's, without email, token and expiry), `email`,
// `honeypot` (whether the hidden field was filled in), `bot` (the bot
// check's verify result, server/bot-check.js), `ip`, `userAgent`,
// `baseUrl` and `now`, when the request arrived.
// `queueEmail(kind, args)` queues a mail. Returns the verdict.
export async function guardSignup(request, { queueEmail }) {
  const { settings: limits } = await getAbuseSettings(db);
  const signup = { ...request, ...describe(request, limits) };
  const verdict = await decide(signup, limits);
  const outcome = VERDICTS[verdict.kind];
  // decide() took a place in the network's hourly count unless it stopped
  // at the hidden field, the bot check or the limit. Only an accepted
  // sign-up keeps it.
  const tookPlace =
    !signup.honeypot && !["retry", "refuse"].includes(verdict.kind);
  let accepted = false;
  try {
    await outcome.apply(verdict, signup, queueEmail);
    await logVerdict(signup, verdict);
    accepted = outcome.accepted;
  } finally {
    if (tookPlace && !accepted) releaseRateLimit(signup.network, "signup");
  }
  return verdict;
}

// "Send the mail again" for an unconfirmed sign-up. The same limits apply as
// to a sign-up, except the network's, which the route has its own of. A
// sent mail renews the sign-up, also one whose link ran out. An address with
// no unconfirmed sign-up, or one a limit held, gets nothing. Returns the
// verdict, or null when there was nothing to send.
export async function guardResend(request, { queueEmail }) {
  const { settings: limits } = await getAbuseSettings(db);
  const signup = { ...request, ...describe(request, limits) };
  const state = await getSignupState(signup.email);
  if (!state.unconfirmed || state.wasHeld) return null;
  let verdict;
  if (!addressMayGetMail(state, limits, signup.now))
    verdict = { kind: "skip-mail" };
  else
    verdict = (await confirmationHold(signup, limits)) ?? {
      kind: "send",
      mail: "verification",
    };
  if (verdict.kind === "send") {
    await refreshVerificationToken(
      signup.email,
      crypto.randomUUID(),
      mailWaitUntil(signup),
    );
    await queueMail("verification", signup, queueEmail);
  } else if (verdict.kind === "hold") await hold(verdict, signup);
  await logVerdict(signup, verdict);
  return verdict;
}
