// The sign-up limits and the alert recipient in effect: the letter's defaults
// (config/abuse.js) with the admin's overrides on top. The overrides are
// stored as one JSON object under the app_settings key "abuse:settings",
// holding only what the admin changed, so a letter's new default reaches every
// value the admin left alone.
import { getDomain } from "tldts";
import cfg from "../config/letter.config.js";
import {
  ABUSE_LIMITS,
  BOT_CHECKS,
  isAlertAddress,
  isLimitValue,
  resolveAbuse,
} from "../config/abuse.js";
import { ValidationError } from "../config/validation.js";

const KEY = "abuse:settings";

// Checked at startup: a letter with an invalid limit does not start.
const DEFAULTS = resolveAbuse(cfg, process.env);

// The part of a host name that one owner registers, from the public suffix
// list: `mail.bundestag.de` counts as `bundestag.de`. A host the list does
// not know, such as `localhost`, counts as itself.
export function registrableDomain(host) {
  const name = String(host).trim().toLowerCase().replace(/\.$/, "");
  return getDomain(name) || name;
}

// The freemail list as the guard compares against it: each entry once, as a
// registrable domain. An entry that is not a domain is refused.
function cleanFreemail(list) {
  if (!Array.isArray(list))
    throw new ValidationError("Übergib die Freemail-Domains als Liste.");
  const domains = list
    .map((entry) =>
      String(entry)
        .trim()
        .toLowerCase()
        .replace(/^[@*.]+/, ""),
    )
    .filter(Boolean);
  const wrong = domains.find(
    (domain) => !/^[a-z0-9.-]+$/.test(domain) || getDomain(domain) !== domain,
  );
  if (wrong)
    throw new ValidationError(
      `„${wrong}“ ist keine Domain. Trag jede Domain ohne Subdomain ein, etwa „gmx.de“.`,
    );
  return [...new Set(domains)];
}

function cleanOverride(key, value) {
  if (key === "freemail") return cleanFreemail(value);
  if (key === "alertTo") {
    const address = String(value).trim();
    if (!isAlertAddress(address))
      throw new ValidationError(
        "Trag für die Warnmail eine E-Mail-Adresse ein oder lass das Feld leer.",
      );
    return address;
  }
  if (key === "botCheck") {
    if (!BOT_CHECKS.includes(value))
      throw new ValidationError("Wähl Proof-of-Work oder Cloudflare Turnstile.");
    return value;
  }
  if (!ABUSE_LIMITS.includes(key))
    throw new ValidationError(`Unbekannte Einstellung: ${key}`);
  if (!isLimitValue(value))
    throw new ValidationError(`${key} muss eine ganze Zahl ab 1 sein.`);
  return value;
}

async function storedOverrides(db) {
  const row = await db
    .query(`SELECT value FROM app_settings WHERE key = ?`)
    .get(KEY);
  if (!row) return {};
  // A value this version no longer accepts falls back to the default.
  return Object.fromEntries(
    Object.entries(JSON.parse(row.value)).flatMap(([key, value]) => {
      try {
        return [[key, cleanOverride(key, value)]];
      } catch {
        return [];
      }
    }),
  );
}

// `settings` is what the limits use, `defaults` the letter's values and
// `overrides` what the admin changed.
export async function getAbuseSettings(db) {
  const overrides = await storedOverrides(db);
  return {
    settings: { ...DEFAULTS, ...overrides },
    defaults: DEFAULTS,
    overrides,
  };
}

// Applies `changes`, an object of settings to change. A value of null goes
// back to the letter's default. Returns the new state and how many settings
// changed.
export async function saveAbuseSettings(db, changes) {
  const before = await storedOverrides(db);
  const after = { ...before };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete after[key];
    else after[key] = cleanOverride(key, value);
    if (JSON.stringify(after[key]) === JSON.stringify(DEFAULTS[key]))
      delete after[key];
  }
  const changed = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  await db
    .query(
      `INSERT INTO app_settings /* public-neutral */ (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE
         SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(KEY, JSON.stringify(after), new Date().toISOString());
  return { ...(await getAbuseSettings(db)), changed: changed.length };
}
