// What the sign-up log (signup_log) can hold: every event the server may
// record, with the German line the admin shows for it. The server refuses an
// unknown event. A row's `reason` says which limit or check applied.
export const SIGNUP_EVENTS = {
  // The confirmation mail was queued.
  mailed: "Bestätigungs-E-Mail gesendet",
  // The mail saying the address has already signed was queued.
  "already-signed": "Hinweis „schon unterschrieben“ gesendet",
  // The sign-up is stored and its mail waits for the admin. `reason` is the
  // limit: domain, freemail-domain, freemail-total, hold-all, bot-noanswer or
  // fast-form.
  held: "E-Mail zurückgehalten",
  // No mail: the address already got its mail for the day.
  "address-limit": "Keine E-Mail: Adresse hat heute schon eine bekommen",
  // Refused: too many sign-ups from this network in the last hour.
  "ip-limit": "Abgelehnt: zu viele Unterschriften aus diesem Netz",
  // Refused: the bot check's answer was wrong. `reason` is invalid, expired,
  // reused or wrong-site (a Turnstile token for another host or action).
  "bot-fail": "Abgelehnt: Bot-Prüfung nicht bestanden",
  // Dropped without a word: the hidden form field was filled in.
  honeypot: "Verworfen: verstecktes Feld ausgefüllt",
  // Dropped without a word: the address is on the block list.
  blocked: "Verworfen: Adresse gesperrt",
  // A recipient pressed "Nicht ich" in a confirmation mail (server/not-me.js).
  "not-me": "„Nicht ich“ gemeldet",
  // A recipient marked a confirmation mail as spam, and the mail provider
  // reported it (server/feedback.js). It counts like "Nicht ich".
  complaint: "Bestätigungsmail als Spam gemeldet",
  released: "Zurückgehaltene E-Mail freigegeben",
  // A released mail went out. The limits for new sign-ups do not count it.
  "release-sent": "Freigegebene E-Mail gesendet",
  discarded: "Zurückgehaltene Anmeldung gelöscht",
  expired: "Zurückgehaltene Anmeldung abgelaufen",
};

// The events that sent a mail. The hourly limits per domain count these.
export const MAILED_EVENTS = ["mailed", "already-signed"];

// The events that count toward holding every confirmation mail
// (server/hold-all.js): recipients who say they never signed.
export const HOLD_ALL_EVENTS = ["not-me", "complaint"];

// The mail kinds (email_attempts.mail_kind) the sign-up form sends. A
// complaint about one counts like a "Nicht ich" press (server/feedback.js).
export const CONFIRMATION_MAIL_KINDS = ["verification", "already-signed"];
