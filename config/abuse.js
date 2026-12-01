// Limits on sign-ups, against mail sent in bulk to people who never signed.
// A letter sets its own defaults in its `abuse` block, and the admin can
// override each value (server/abuse-settings.js). Read by the server only.
import { FREEMAIL_DOMAINS } from "./freemail.js";

export const ABUSE_LIMIT_DEFAULTS = {
  // Accepted sign-ups per hour from one network: one IPv4 address or one
  // IPv6 /64. Over it the form asks the person to switch networks.
  ipPerHour: 10,
  // Mails per rolling hour to one domain that is not freemail. Later
  // sign-ups to it are stored and their mail is held.
  domainPerHour: 5,
  // Mails per rolling hour to one freemail domain.
  freemailDomainPerHour: 40,
  // Mails per rolling hour to all freemail domains together.
  freemailPerHour: 100,
  // Confirmation or "already signed" mails per address per 24 hours.
  mailsPerAddressPerDay: 1,
  // "Nicht ich" presses per hour before the admin gets an alert mail.
  notMePerHour: 3,
};

export const ABUSE_LIMITS = Object.keys(ABUSE_LIMIT_DEFAULTS);

export const isLimitValue = (value) => Number.isInteger(value) && value > 0;

// An address for the hourly alert mail, or "" for none.
export const isAlertAddress = (value) =>
  value === "" ||
  (typeof value === "string" &&
    /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value));

// The letter's defaults: every limit, the freemail list and the alert
// recipient, who is the letter's contact address unless `abuse.alertTo` names
// another.
export function resolveAbuse(cfg) {
  const merged = {
    ...ABUSE_LIMIT_DEFAULTS,
    freemail: FREEMAIL_DOMAINS,
    alertTo: cfg.legal?.contactEmail ?? "",
    ...cfg.abuse,
  };
  for (const key of ABUSE_LIMITS)
    if (!isLimitValue(merged[key]))
      throw new Error(
        `config abuse.${key} must be a positive whole number, got ${JSON.stringify(merged[key])}`,
      );
  if (
    !Array.isArray(merged.freemail) ||
    merged.freemail.some((domain) => typeof domain !== "string")
  )
    throw new Error("config abuse.freemail must be a list of domains");
  if (!isAlertAddress(merged.alertTo))
    throw new Error("config abuse.alertTo must be an email address or empty");
  return merged;
}
