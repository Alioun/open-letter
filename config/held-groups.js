// How the admin names the groups the sign-up guard holds mails in
// (server/signup-guard.js) and the limits behind a hold. Read by the server
// for the alert mail and by the admin page.

// A group key is `domain:<registrable domain>` or a name of its own.
const NAMED_GROUPS = {
  freemail: "Freemail zusammen",
  "hold-all": "Alle Anmeldungen angehalten",
  bot: "Bot-Prüfung",
};

export const heldGroupLabel = (key) =>
  key.startsWith("domain:") ? key.slice(7) : (NAMED_GROUPS[key] ?? key);

// Why a mail was held, from the sign-up log's `reason` and the limits in
// effect.
const REASONS = {
  domain: (limits) =>
    `Mehr als ${limits.domainPerHour} Mails pro Stunde an diese Domain`,
  "freemail-domain": (limits) =>
    `Mehr als ${limits.freemailDomainPerHour} Mails pro Stunde an diese Freemail-Domain`,
  "freemail-total": (limits) =>
    `Mehr als ${limits.freemailPerHour} Mails pro Stunde an alle Freemail-Domains zusammen`,
  "hold-all": (limits) =>
    `Alle Bestätigungsmails angehalten: ${limits.notMePerHour} oder mehr „Nicht ich“-Meldungen in einer Stunde`,
  "bot-noanswer": () => "Ohne Antwort der Bot-Prüfung abgeschickt",
  "fast-form": () => "Weniger als 3 Sekunden nach der Bot-Prüfung abgeschickt",
};

export const heldReasonText = (reason, limits) =>
  REASONS[reason]?.(limits) ?? "Zurückgehalten";
