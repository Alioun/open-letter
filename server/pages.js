// Small server-rendered HTML pages (Treffen sign-up results, mail-link
// interstitials). These never load the analytics script, so a token in the URL
// stays on our server.
//
// Their copy comes from the letter config (`pages`), merged over the German
// defaults below. Copy strings are trusted HTML from the config; `{name}`
// placeholders are filled with values the caller has already escaped.

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// First word of a stored name, escaped for HTML text. Names pass sanitize() on
// the way in, but that strips only complete tags (`<svg/onload=…//` survives),
// so anything reflected into a page is escaped here, on output.
export function firstNameHtml(name) {
  return escapeHtml(String(name ?? "").split(/\s/)[0]);
}

export const DEFAULT_PAGE_COPY = {
  title: "{siteName}",
  error: {
    heading: "Fehler",
    text: "Etwas ist schiefgelaufen. Bitte versuche es später erneut.",
  },
  // {home} = link to the Treffen section of the site.
  expired: {
    heading: "Link abgelaufen",
    text: "Dieser Link ist leider nicht mehr gültig. Du kannst dich auf {home} erneut anmelden.",
  },
  confirmSignature: {
    heading: "Unterschrift bestätigen",
    intro: "Bitte prüfe deine Angaben und bestätige deine Unterschrift.",
    nameLabel: "Name",
    publicLabel: "Name öffentlich anzeigen",
    newsletterLabel: "Newsletter",
    inviteNameLabel: "Vorname auf deinem Einladungslink",
    yes: "ja",
    no: "nein",
    button: "Unterschrift bestätigen",
    note: "Stimmt etwas nicht? Dann bestätige nicht. Nicht bestätigte Eintragungen löschen wir automatisch.",
  },
  deleteData: {
    heading: "Daten löschen",
    text: "Mit dem Klick auf den Button löschen wir alle Daten, die wir zu deiner E-Mail-Adresse gespeichert haben: deine Unterschrift und, falls vorhanden, deine Anmeldung zum Treffen. Das lässt sich nicht rückgängig machen.",
    button: "Endgültig löschen",
    note: "Wenn du die Löschung nicht angefordert hast, schließe diese Seite einfach.",
  },
  // {firstName}, {when} (" am 12. Juli, 19 Uhr" or "").
  treffenConfirm: {
    heading: "Anmeldung bestätigen",
    intro: "Hallo <strong>{firstName}</strong>, bitte bestätige deine Anmeldung zum Treffen{when}.",
    nameLabel: "Name",
    delegate: "Du meldest dich als <strong>Delegierte*r</strong> an.",
    button: "Anmeldung bestätigen",
  },
  treffenInvite: {
    heading: "Zum Treffen anmelden",
    askNew: "Hallo <strong>{firstName}</strong>, möchtest du dich zum Treffen{when} anmelden?",
    askNewDelegate: "Hallo <strong>{firstName}</strong>, möchtest du dich zum Treffen{when} als <strong>Delegierte*r</strong> anmelden?",
    askToDelegate: "Hallo <strong>{firstName}</strong>, möchtest du deine Anmeldung auf <strong>Delegierte*r</strong> ändern?",
    askToRegular: "Hallo <strong>{firstName}</strong>, möchtest du deine Anmeldung auf <strong>einfache*r Teilnehmer*in</strong> ändern?",
    buttonNew: "Jetzt anmelden",
    buttonChange: "Anmeldung ändern",
  },
  // {status} = one of the status strings, or "" while the delegate field is off.
  treffenAlready: {
    heading: "Du bist bereits angemeldet",
    text: "Hallo <strong>{firstName}</strong>, du bist bereits{status} für das Treffen registriert.",
    statusDelegate: " als <strong>Delegierte*r</strong>",
    statusRegular: " als einfache*r Teilnehmer*in",
    toDelegate: "Als Delegierte*r anmelden",
    toRegular: "Nicht als Delegierte*r anmelden",
    unsubscribe: "Abmelden",
  },
  treffenDone: {
    heading: "Du bist dabei!",
    text: "Wir haben deine Anmeldung für das Treffen gespeichert, <strong>{firstName}</strong>.",
    delegate: "Du hast dich als <strong>Delegierte*r</strong> angemeldet.",
    updated: "Deine Anmeldung wurde aktualisiert.",
  },
};

// The same page copy in English: identical keys and {placeholders}.
const PAGE_COPY_EN = {
  title: "{siteName}",
  error: {
    heading: "Error",
    text: "Something went wrong. Please try again later.",
  },
  expired: {
    heading: "Link expired",
    text: "Sorry, this link is no longer valid. You can sign up again on {home}.",
  },
  confirmSignature: {
    heading: "Confirm your signature",
    intro: "Please check your details and confirm your signature.",
    nameLabel: "Name",
    publicLabel: "Show name publicly",
    newsletterLabel: "Newsletter",
    inviteNameLabel: "First name on your invite link",
    yes: "yes",
    no: "no",
    button: "Confirm signature",
    note: "Something wrong? Then don't confirm: we delete unconfirmed entries automatically.",
  },
  deleteData: {
    heading: "Delete data",
    text: "When you click the button, we delete all data stored for your email address: your signature and your meeting registration, if any. This cannot be undone.",
    button: "Delete for good",
    note: "If you didn't ask for the deletion, just close this page.",
  },
  treffenConfirm: {
    heading: "Confirm your registration",
    intro: "Hello <strong>{firstName}</strong>, please confirm your registration for the meeting{when}.",
    nameLabel: "Name",
    delegate: "You're signing up as a <strong>delegate</strong>.",
    button: "Confirm registration",
  },
  treffenInvite: {
    heading: "Sign up for the meeting",
    askNew: "Hello <strong>{firstName}</strong>, would you like to sign up for the meeting{when}?",
    askNewDelegate: "Hello <strong>{firstName}</strong>, would you like to sign up for the meeting{when} as a <strong>delegate</strong>?",
    askToDelegate: "Hello <strong>{firstName}</strong>, would you like to change your registration to <strong>delegate</strong>?",
    askToRegular: "Hello <strong>{firstName}</strong>, would you like to change your registration to <strong>regular participant</strong>?",
    buttonNew: "Sign up now",
    buttonChange: "Change registration",
  },
  treffenAlready: {
    heading: "You're already signed up",
    text: "Hello <strong>{firstName}</strong>, you're already registered{status} for the meeting.",
    statusDelegate: " as a <strong>delegate</strong>",
    statusRegular: " as a regular participant",
    toDelegate: "Sign up as a delegate",
    toRegular: "Don't sign up as a delegate",
    unsubscribe: "Unsubscribe",
  },
  treffenDone: {
    heading: "You're in!",
    text: "We've saved your registration for the meeting, <strong>{firstName}</strong>.",
    delegate: "You've signed up as a <strong>delegate</strong>.",
    updated: "Your registration has been updated.",
  },
};

const PAGE_COPY = { en: PAGE_COPY_EN };

// The page behind the link in the "Newsletter-Einwilligung" mail the team
// sends from the admin. Kept apart from the page copy above, which is part of
// the letter's published configuration and so of the public letter page.
const NEWSLETTER_OPT_IN_COPY = {
  de: {
    heading: "Newsletter abonnieren",
    intro: "Hallo <strong>{firstName}</strong>, möchtest du unsere Kampagnen-E-Mails erhalten?",
    button: "Ja, Newsletter abonnieren",
    note: "Du kannst dich jederzeit über den Link in jeder E-Mail wieder abmelden. Wenn du das nicht möchtest, schließe diese Seite einfach.",
    doneHeading: "Du bist angemeldet",
    doneText: "Danke! Du erhältst ab jetzt unsere Kampagnen-E-Mails. Abmelden kannst du dich jederzeit über den Link in jeder E-Mail.",
    expiredHeading: "Link abgelaufen",
    expiredText: "Dieser Link ist leider nicht mehr gültig. Schreib uns, dann schicken wir dir einen neuen.",
  },
  en: {
    heading: "Subscribe to the newsletter",
    intro: "Hello <strong>{firstName}</strong>, would you like to receive our campaign emails?",
    button: "Yes, subscribe",
    note: "You can unsubscribe at any time with the link in every email. If you don't want this, just close this page.",
    doneHeading: "You're subscribed",
    doneText: "Thank you! You'll receive our campaign emails from now on. You can unsubscribe at any time with the link in every email.",
    expiredHeading: "Link expired",
    expiredText: "Sorry, this link is no longer valid. Write to us and we'll send you a new one.",
  },
};

// German for any language without a text of its own.
export function newsletterOptInCopy(lang) {
  return NEWSLETTER_OPT_IN_COPY[lang] || NEWSLETTER_OPT_IN_COPY.de;
}

// The page behind "Nicht ich" in a confirmation mail (server/not-me.js), kept
// apart like the one above. {contact} is the team's address as a link.
const NOT_ME_COPY = {
  de: {
    heading: "Nicht unterschrieben?",
    text: "Mit deiner E-Mail-Adresse hat sich jemand für diesen Brief eingetragen. Warst du das nicht, klick auf den Button. Dann löschen wir die Anmeldung und sperren deine Adresse. Danach kann niemand mehr mit ihr unterschreiben, und wir schicken dir keine Bestätigungsmail mehr.",
    button: "Nicht ich: Adresse sperren",
    note: "Warst du es doch? Dann schließ diese Seite einfach und bestätige deine Unterschrift mit dem Link aus der E-Mail.",
    doneHeading: "Deine Adresse ist gesperrt",
    doneText: "Wir haben die Anmeldung gelöscht. Mit deiner Adresse kann niemand mehr unterschreiben, und du bekommst keine Bestätigungsmail mehr von uns.",
    contact: "Möchtest du später doch unterschreiben? Schreib uns an {contact}, dann heben wir die Sperre auf.",
    expiredHeading: "Link abgelaufen",
    expiredText: "Dieser Link ist nicht mehr gültig. Bekommst du trotzdem weiter E-Mails von uns, schreib uns an {contact}.",
  },
  en: {
    heading: "Didn't sign?",
    text: "Someone used your email address to sign this letter. If that wasn't you, press the button. We'll delete the sign-up and block your address. Nobody can sign with it after that, and we won't send you another confirmation email.",
    button: "Not me: block my address",
    note: "Was it you after all? Then just close this page and confirm your signature with the link in the email.",
    doneHeading: "Your address is blocked",
    doneText: "We've deleted the sign-up. Nobody can sign with your address any more, and you won't get another confirmation email from us.",
    contact: "Want to sign after all? Write to us at {contact} and we'll lift the block.",
    expiredHeading: "Link expired",
    expiredText: "This link is no longer valid. If you still get emails from us, write to us at {contact}.",
  },
};

export function notMeCopy(lang) {
  return NOT_ME_COPY[lang] || NOT_ME_COPY.de;
}

// Default page copy for a language; German for "de" and anything unknown.
export function defaultPageCopy(lang) {
  return PAGE_COPY[lang] || DEFAULT_PAGE_COPY;
}

// The letter's page copy, section by section over the defaults (German, or
// those of `lang` when given).
export function pageCopy(cfg, lang) {
  const defaults = lang ? defaultPageCopy(lang) : DEFAULT_PAGE_COPY;
  const own = cfg?.pages || {};
  const out = { ...defaults, ...own };
  for (const [key, value] of Object.entries(defaults)) {
    if (value && typeof value === "object") out[key] = { ...value, ...(own[key] || {}) };
  }
  return out;
}

// Replace {name} placeholders with the (already HTML-safe) values.
export function fill(template, vars = {}) {
  return String(template).replace(/\{(\w+)\}/g, (m, key) =>
    key in vars ? String(vars[key]) : m,
  );
}

// `pageLang` (a further language of the letter) sets <html lang> and the
// title's copy; without it the page is in the letter's own language.
export function simplePage(inner, cfg, pageLang) {
  const c = cfg?.theme?.colors || {};
  const fonts = cfg?.theme?.fonts || {};
  const lang = escapeHtml(pageLang || cfg?.brand?.lang || "de");
  const title = fill(pageCopy(cfg, pageLang).title, {
    siteName: escapeHtml(cfg?.meta?.siteName || cfg?.brand?.name || ""),
  });
  // Theme values come from the config; strip anything that could end the
  // <style> block.
  const css = (v, fallback) => String(v ?? fallback).replace(/[<>{};]/g, "");
  const accent = css(c.akzent, "#0f172a");
  const red = css(c.rot, "#1d4ed8");
  const redText = css(c.rotText, "#1e40af");
  const style = cfg?.theme?.style || {};
  const cardRadius = css(style.cardRadius, "16px");
  const buttonRadius = css(style.buttonRadius, "10px");
  // Letters without offset shadows set style.shadowOffset to "none".
  const offset = css(style.shadowOffset, "10px 10px 0");
  const shadow = offset === "none" ? "none" : `${offset} ${red}`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${title}</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; background:${css(c.fond, "#f1f5f9")}; color:${accent}; font-family:${css(fonts.body, "Inter, Arial, sans-serif")}; padding:24px; }
  .card { max-width:520px; background:${css(c.weiss, "#fff")}; border:1px solid ${accent}; box-shadow:${shadow}; border-radius:${cardRadius}; padding:40px; }
  h1 { font-family:${css(fonts.display, "Arial, sans-serif")}; font-weight:900; font-size:28px; margin:0 0 16px; }
  p { font-size:16px; line-height:1.6; margin:0 0 16px; }
  button { font-family:${css(fonts.display, "Arial, sans-serif")}; font-weight:700; font-size:15px; color:${css(c.weiss, "#fff")}; background:${red}; border:none; border-radius:${buttonRadius}; padding:14px 22px; cursor:pointer; }
  button:hover { background:${redText}; }
</style></head><body><div class="card">${inner}</div></body></html>`;
}
