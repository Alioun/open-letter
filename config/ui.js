// Interface texts that used to be hard-coded in the components. A letter can
// override any key in its `ui` block, and every key is editable at runtime in
// the admin panel ("Texte & Modus", config/editable.js). {placeholders} are
// filled with fillText(). UI_DEFAULTS is the German table; UI_TRANSLATIONS
// holds the other languages with the same keys (uiDefaults(lang) picks one).
export const UI_DEFAULTS = {
  privacy: {
    title: "Datenschutzerklärung",
    deletionSent:
      "Wenn deine E-Mail-Adresse bei uns hinterlegt ist, haben wir dir einen Löschlink geschickt. Bitte prüfe auch deinen Spam-Ordner.",
    deletionPlaceholder: "deine@email.de",
    deletionLabel: "E-Mail-Adresse für Löschanfrage",
    deletionSending: "Wird gesendet…",
    deletionSubmit: "Löschlink anfordern",
    emailProcessing:
      "E-Mails werden über {processor} versendet. Verarbeitungsregion: {region}. Die E-Mail-Adresse wird für die Zustellung an diesen Anbieter übermittelt.",
    transactionalProcessing:
      "E-Mails zu deiner Unterschrift und deiner Anmeldung, etwa Bestätigungslinks, werden über {processor} versendet. Verarbeitungsregion: {region}.",
    campaignProcessing:
      "Newsletter, Kampagnen-E-Mails und die E-Mails an alle Angemeldeten eines Treffens werden über {processor} versendet. Verarbeitungsregion: {region}. Die E-Mail-Adresse wird für die Zustellung an diese beiden Anbieter übermittelt.",
    unknownRegion: "Bitte beim Verantwortlichen erfragen",
    builtinProcessing:
      "Wir erfassen öffentliche Seitenaufrufe, ungefähre tägliche Besucher, verweisende Domains, Seite und Sprache mit Analytik auf unserem Server. Monatliche pseudonyme Kennungen und Datensätze werden nach 30 Tagen gelöscht. Wir speichern weder rohe IP-Adressen noch rohe User-Agent-Zeichenfolgen, Standort- oder Bildschirmdaten und verknüpfen die Daten nicht mit Unterschriften. DNT/GPC, private Links, Admin, Vorschauen, APIs, Assets und erkannte Bots werden ausgeschlossen. Die Verarbeitung ist nicht anonym; eine Befreiung von Einwilligungserfordernissen wird nicht zugesichert.",
    externalProcessing:
      "Ein externer Analysedienst ist eingerichtet. Auskunft zu Anbieter, Verarbeitung und Rechtsgrundlage erteilt der Verantwortliche.",
    analyticsDisabled: "Die Reichweitenmessung ist deaktiviert.",
    // Only while the form uses Cloudflare Turnstile. {addendum} becomes a
    // link labelled turnstileAddendum.
    turnstileProcessing:
      "Das Unterschriftenformular wehrt Bots mit Cloudflare Turnstile ab. Anbieter ist Cloudflare, Inc., der die Daten in unserem Auftrag verarbeitet. Das Prüfskript lädt erst, wenn du anfängst, das Formular auszufüllen. Dann erhält Cloudflare deine IP-Adresse, den TLS-Fingerabdruck deiner Verbindung und die Kennung deines Browsers (User-Agent). Cloudflare kann diese Daten in den USA verarbeiten. Die Übermittlung stützt sich auf das EU-US Data Privacy Framework, unter dem Cloudflare zertifiziert ist. Rechtsgrundlage ist Art. 6 Abs. 1 lit. f DS-GVO (berechtigtes Interesse daran, Missbrauch des Formulars abzuwehren). Mehr dazu steht im {addendum}.",
    turnstileAddendum: "Turnstile Privacy Addendum von Cloudflare",
  },
  // Topbar, navigation, footer.
  chrome: {
    skipLink: "Zum Inhalt springen",
    toTop: "Zum Seitenanfang",
    mainNav: "Hauptnavigation",
    mobileNav: "Mobilnavigation",
    menuOpen: "Menü öffnen",
    menuClose: "Menü schließen",
    close: "Schließen",
    footerContact: "Kontakt",
    footerLegal: "Rechtliches",
    impressum: "Impressum",
    datenschutz: "Datenschutz",
    // Language switch (features.multiLanguage only). {language} is a name
    // from languageNames, or the code when it has none.
    languageNav: "Sprache",
    languageLink: "Diese Seite auf {language}",
    languageNames: { de: "Deutsch", en: "Englisch" },
  },
  // Hero counter and the milestone "Störer".
  hero: {
    ariaCampaign: "Titelbild und Unterschriftenzähler",
    ariaSuccess: "Ankündigung",
    counterAria: "{total} von {goal} Unterschriften",
    progressAria: "Fortschritt zum Unterschriftenziel",
    reached: "{pct}% erreicht",
    updated: "Aktualisiert {time}",
    successCtaFallback: "Anmelden",
    successAntragFallback: "Mehr erfahren",
  },
  // Shown next to the counter once `showFrom` signatures are reached (Treffen
  // module only). 0 hides it.
  stoerer: {
    showFrom: 2000,
    aria: "Jetzt zum Treffen anmelden",
    head: "Wir sind {count}!",
    body: "Jetzt treffen wir uns und planen die nächsten Schritte.",
    cta: "Sei dabei!",
  },
  // Section aria labels.
  sections: {
    brief: "Der offene Brief",
    sign: "Unterschriftenformular",
    list: "Liste der Unterstützer*innen",
    faq: "FAQ",
    zoom: "Anmeldung zum Treffen",
  },
  // Signer list.
  list: {
    last24h: "in den letzten 24 Stunden",
    statTotal: "Gesamt verifiziert",
    statToday: "Heute",
    statWeek: "Diese Woche",
    filterAria: "Filter",
    filterAll: "Alle",
    filterNewest: "Neueste",
    filterMap: "Karte",
    filterOccupations: "Berufe",
    searchLabel: "Suche nach Name oder {region}",
    searchPlaceholder: "Suchen nach Name oder {region}…",
    // Without the region field (features.kreisverbandField).
    searchNameLabel: "Suche nach Name",
    searchNamePlaceholder: "Nach Name suchen…",
    loadingMap: "Karte wird geladen…",
    emptyRegions: "Noch keine {regions}.",
    emptyOccupations: "Noch keine Berufe angegeben.",
    loading: "Unterschriften werden geladen…",
    loadError: "Daten konnten nicht geladen werden.",
    shown: "{shown} von {total} angezeigt",
    loadMore: "Weitere laden",
    mapChipAria: "{name}: {count} Unterschriften, Details anzeigen",
    mapPopupAria: "{name}: {count} Unterschriften",
    // Under the name of a first signer, before the region.
    firstSigner: "Erstunterzeichnet",
  },
  // "vor …" on each signer row.
  time: {
    prefix: "vor",
    justNow: "gerade eben",
    minutes: "{n} Min",
    hours: "{n} Std",
    day: "{n} Tag",
    days: "{n} Tagen",
    weeks: "{n} Wo",
    months: "{n} Mon",
  },
  // Sign form.
  signForm: {
    emailDelayed:
      "Der E-Mail-Versand ist gerade eingeschränkt. Du kannst trotzdem unterschreiben: Deine Unterschrift wird gespeichert, und den Bestätigungslink bekommst du automatisch, sobald der Versand wieder läuft.",
    badge: "Mitzeichnen",
    nameLabel: "Name",
    nameHint: "wird öffentlich gezeigt",
    namePlaceholder: "z. B. Anna Berger",
    emailLabel: "E-Mail",
    emailHint: "nur zur Verifizierung, nicht öffentlich",
    emailPlaceholder: "anna@example.org",
    // {fields}: " (und ggf. Kreisverband/Beruf)" when those fields are on.
    publicLabel:
      "Mein Name{fields} darf öffentlich auf dieser Seite angezeigt werden.",
    publicFieldsExtra: " (und ggf. {fields})",
    visibilityLegend: "Was soll in der öffentlichen Liste stehen?",
    visibilityPrivate: "Meine Unterschrift privat halten",
    visibilityName: "Nur meinen Namen anzeigen",
    optional: "(optional)",
    newsletterLabel:
      "Haltet mich zur Initiative auf dem Laufenden (gelegentliche E-Mails, jederzeit abbestellbar).",
    submitting: "Wird gesendet…",
    legal:
      "Mit Klick auf „Mitzeichnen“ schicken wir dir einen Bestätigungslink an deine E-Mail-Adresse. Erst danach zählt deine Unterschrift.",
    errName: "Bitte gib deinen vollständigen Namen an.",
    errEmail: "Bitte gib eine gültige E-Mail-Adresse an.",
    pausedTitle: "Unterzeichnen pausiert",
    pausedMessage:
      "Im Moment nehmen wir keine neuen Unterschriften an. Bitte versuche es später erneut.",
  },
  // The proof-of-work box above the sign button. Turnstile brings its own
  // texts in the page's language.
  botCheck: {
    label: "Ich bin kein Roboter",
    loading: "Wird geladen…",
    verifying: "Wird geprüft…",
    verified: "Geprüft",
    waitAlert: "Wird geprüft. Einen Moment bitte.",
    verificationRequired: "Warte bitte, bis die Prüfung fertig ist.",
    expired: "Die Prüfung ist abgelaufen. Klick noch einmal auf das Kästchen.",
    error:
      "Die Prüfung hat nicht geklappt. Lad die Seite neu und versuch es noch einmal.",
    verify: "Prüfen",
    reload: "Neu laden",
  },
  // "Bitte E-Mail bestätigen" after submitting.
  emailModal: {
    title: "Bitte E-Mail bestätigen",
    sent: "Danke, {name}. Wir haben dir einen Bestätigungslink geschickt an:",
    explain:
      "Erst nach dem Klick auf den Link in dieser E-Mail wird deine Unterschrift gezählt und öffentlich gelistet.",
    spamHint: "Keine E-Mail erhalten? Schau in den Spam-Ordner.",
    delayHint:
      "E-Mails können manchmal ein paar Minuten auf sich warten lassen.",
    resendSent: "E-Mail gesendet ✓ nochmal in {seconds}s",
    resendWait: "Erneut senden in {seconds}s",
    resend: "Link erneut anfordern",
    ok: "Verstanden",
    delayedTitle: "Unterschrift gespeichert",
    delayedSent:
      "Danke, {name}. Der E-Mail-Versand ist gerade eingeschränkt. Der Bestätigungslink kommt etwas später an:",
    delayedHint:
      "Du musst nichts weiter tun. Die E-Mail kommt automatisch, sobald der Versand wieder läuft, und der Link ist ab dann {hours} Stunden gültig. Klappt der Versand nicht innerhalb von {waitHours} Stunden, verfällt deine Unterschrift. Trag dich dann bitte noch einmal ein.",
  },
  // After confirming.
  successModal: {
    title: "Unterschrift gezählt",
    heading: "",
    body: "Deine Unterschrift ist jetzt Teil des offenen Briefes. Teile ihn mit Menschen, die ihn auch unterschreiben sollten. Gemeinsam wollen wir {goal} Unterschriften erreichen.",
    showMe: "Mich in der Liste zeigen",
  },
  deletedModal: {
    title: "Daten gelöscht",
    heading: "",
    body: "Wir haben deine Unterschrift und alle damit verbundenen Daten unwiderruflich gelöscht.",
  },
  // Error texts users see. The server's public errors are here too.
  errors: {
    emailUnavailable:
      "Der E-Mail-Versand ist vorübergehend nicht verfügbar. Bitte versuche es später erneut.",
    generic: "Ein Fehler ist aufgetreten.",
    network: "Verbindung fehlgeschlagen. Bitte versuche es erneut.",
    resendFailed: "Senden fehlgeschlagen. Bitte versuche es später erneut.",
    tokenExpired:
      "Dieser Bestätigungslink wurde schon verwendet oder ist abgelaufen. Vielleicht hast du deine Unterschrift schon bestätigt. Trag dieselbe E-Mail-Adresse noch einmal ein. Ist sie schon bestätigt, bekommst du eine E-Mail, dass alles passt. Sonst schicken wir dir einen neuen Bestätigungslink.",
    deleteTokenExpired:
      "Der Löschlink ist abgelaufen. Bitte fordere über die Datenschutzseite einen neuen an.",
    tooMany: "Zu viele Anfragen. Bitte versuche es später erneut.",
    // A network reached its sign-ups for the hour. {minutes}: until it may
    // sign again.
    networkBusy:
      "Von diesem Netz kamen in der letzten Stunde schon viele Unterschriften. Wechsle bitte ins Mobilnetz oder versuch es in {minutes} Minuten noch einmal. Deine Angaben bleiben stehen.",
    // The bot check's answer was wrong, used or ran out.
    botCheckFailed:
      "Die Sicherheitsprüfung hat nicht geklappt. Schick das Formular bitte noch einmal ab. Deine Angaben bleiben stehen.",
    nameTooShort: "Der Name muss mindestens 2 Zeichen lang sein.",
    invalidEmail: "Bitte gib eine gültige E-Mail-Adresse an.",
  },
  // Treffen form labels without their own config key.
  zoomForm: {
    nameLabel: "Name",
    emailLabel: "E-Mail",
    emailHint: "für die Bestätigung und alle Infos",
    kvLabel: "Kreisverband",
    kvHint: "optional",
    locationLabel: "Ort:",
    mapLink: "Karte",
  },
  // /abmelden/<token>: the email settings page.
  settings: {
    title: "E-Mail-Einstellungen",
    checking: "Link wird geprüft …",
    offline:
      "Du bist offline. Bitte prüfe deine Verbindung und lade die Seite neu.",
    invalidLink: "Dieser Link ist nicht mehr gültig.",
    connectionFailed: "Die Verbindung ist fehlgeschlagen.",
    useNewestLink: "Bitte nutze den neuesten Link aus einer unserer E-Mails.",
    retry: "Erneut versuchen",
    thanks: "",
    oldLink:
      "Wir haben dir seit mehr als {days} Tagen keine E-Mail mit diesem Link geschickt. Abmelden kannst du dich weiterhin. Um deine Angaben zu ändern oder deine Unterschrift zu löschen, nutze den Link aus einer neueren E-Mail oder das Löschformular in der Datenschutzerklärung.",
    detailsHeading: "Deine Angaben",
    detailsIntro: "",
    saved: "Deine Angaben wurden aktualisiert.",
    nameLabel: "Name",
    optional: "optional",
    occupationLabel: "Beruf",
    showPublicly: "Meinen Namen öffentlich anzeigen",
    showSignerDetails: "Meine Angaben neben meinem Namen öffentlich anzeigen",
    inviteShowName: "Meinen Vornamen auf meinem Einladungslink zeigen",
    newsletter: "Newsletter erhalten",
    delegierter: "Ich bin Delegierte*r zum Parteitag.",
    saving: "Wird gespeichert …",
    save: "Angaben speichern",
    errNameLong: "Bitte kürze den Namen auf maximal 100 Zeichen.",
    errKvLong: "Bitte kürze den {region} auf maximal 80 Zeichen.",
    errOccupationLong: "Bitte kürze den Beruf auf maximal 80 Zeichen.",
    errFields: "Bitte korrigiere die markierten Felder.",
    offlineShort: "Du bist offline. Bitte prüfe deine Verbindung.",
    saveFailed: "Speichern fehlgeschlagen.",
    actionFailed:
      "Die Aktion konnte nicht abgeschlossen werden. Bitte versuche es später erneut.",
    actionFailedConnection:
      "Die Aktion konnte nicht abgeschlossen werden. Bitte prüfe deine Verbindung.",
    doneNewsletter:
      "Du erhältst keinen Newsletter mehr. Deine Unterschrift bleibt bestehen.",
    doneZoom:
      "Du erhältst keine Zoom-Mails mehr. Wir haben deine Anmeldung entfernt.",
    doneAll: "Du bist von allem abgemeldet.",
    doneDelete:
      "Wir haben deine Unterschrift und die damit verbundenen Daten gelöscht.",
    done: "Erledigt.",
    chooseUnsubscribe: "Wähle, wovon du dich abmelden möchtest:",
    unsubscribingAll: "Wird abgemeldet …",
    unsubscribeAll: "Von allem abmelden",
    unsubscribingNewsletter: "Wird abbestellt …",
    unsubscribeNewsletter: "Keinen Newsletter mehr",
    unsubscribingZoom: "Wird abgemeldet …",
    unsubscribeZoom: "Keine Zoom-Mails mehr",
    alreadyUnsubscribed:
      "Du bist bereits von allen E-Mails abgemeldet. Deine Unterschrift ist weiterhin sichtbar.",
    deleteIntro:
      "Du kannst auch deine Unterschrift und alle damit verbundenen Daten unwiderruflich löschen:",
    deleting: "Wird gelöscht …",
    delete: "Unterschrift vollständig löschen",
  },
  // Wording the server sends to public users: meeting dates, mail parts, the
  // meeting info block, calendar files. Strings with <p> are trusted HTML.
  server: {
    // Meeting date, e.g. "9. Juni, 20:00 Uhr".
    dateLabel: "{day}, {time} Uhr",
    // {label} is the date label; empty while no date is set.
    when: " am {label}",
    meetingFallback: "Treffen",
    noDateYet: "Termin noch nicht festgelegt.",
    // How long before the meeting the join link arrives.
    oneHour: "eine Stunde",
    hours: "{n} Stunden",
    oneDay: "einen Tag",
    days: "{n} Tage",
    // Words for 1 to 7 days, comma-separated; larger numbers stay digits.
    numberWords: "eins,zwei,drei,vier,fünf,sechs,sieben",
    shortly: "kurz",
    meetInPerson: "<p>Wir treffen uns <strong>vor Ort</strong>: {where}.</p>",
    placeLater:
      "<p>Den genauen Ort schicken wir dir rechtzeitig vor dem Termin per E-Mail.</p>",
    mapLink: "Auf der Karte ansehen",
    linkPending:
      "<p>Den <strong>Einwahllink bekommst du {timing} vor dem Termin</strong> per E-Mail.</p>",
    // {link} is the finished <a> element.
    linkNow: "<p>Hier geht's direkt zum Treffen: {link}</p>",
    linkLater:
      "<p>Den Einwahllink schicken wir dir rechtzeitig vor dem Termin per E-Mail.</p>",
    calendarButton: "Zum Kalender hinzufügen",
    unsubscribeFooter:
      '<footer>Du möchtest keine E-Mails mehr erhalten? <a href="{url}">Hier abmelden</a>.</footer>',
    // Ends every confirmation mail (server/not-me.js).
    notMeFooter:
      '<footer>Du hast nicht unterschrieben? Klick auf <a href="{url}">Nicht ich</a>, dann löschen wir die Anmeldung und schreiben dir nicht mehr.</footer>',
    // Calendar file (.ics).
    icsSummary: "Treffen der {brand}",
    icsPlace: "Treffen der {brand}.\nOrt: {where}",
    icsPlaceLater:
      "Treffen der {brand}.\nDen genauen Ort bekommst du per E-Mail.",
    icsInPerson: "Vor Ort",
    icsOnlineLocation: "Online",
    icsOnline: "Online-Treffen der {brand}.\nEinwahl: {link}",
    icsOnlineLater:
      "Online-Treffen der {brand}.\nDen Einwahllink bekommst du per E-Mail.",
  },
};

// The same table in English. Every key of UI_DEFAULTS, with the same
// {placeholders} (test/ui-parity.test.js checks both).
const UI_EN = {
  privacy: {
    title: "Privacy policy",
    deletionSent:
      "If we have your email address, we have sent you an erasure link. Please check your spam folder too.",
    deletionPlaceholder: "you@example.org",
    deletionLabel: "Email address for erasure request",
    deletionSending: "Sending…",
    deletionSubmit: "Request erasure link",
    emailProcessing:
      "Email is delivered through {processor}. Processing region: {region}. The recipient email address is provided to this processor for delivery.",
    transactionalProcessing:
      "Email about your signature and your registration, such as confirmation links, is delivered through {processor}. Processing region: {region}.",
    campaignProcessing:
      "Newsletters, campaign email and email to everyone registered for a meeting are delivered through {processor}. Processing region: {region}. The recipient email address is provided to both processors for delivery.",
    unknownRegion: "Please ask the controller",
    builtinProcessing:
      "We use Analytik on our server for public page views, approximate daily visitors, referring domains, pages and languages. Monthly pseudonymous identifiers and records are retained for 30 days. We store no raw IP addresses, raw user agents, location or screen data, and never link statistics to signers. DNT/GPC, private links, admin, previews, APIs, assets and recognised bots are excluded. This processing is not anonymous, and no automatic exemption from consent requirements is claimed.",
    externalProcessing:
      "External analytics is configured. Ask the controller about its provider, processing and legal basis.",
    analyticsDisabled: "Analytics is disabled.",
    turnstileProcessing:
      "The signature form keeps bots out with Cloudflare Turnstile. The provider is Cloudflare, Inc., which processes the data on our behalf. Its script loads only once you start filling in the form. Cloudflare then receives your IP address, the TLS fingerprint of your connection and your browser's identifier (user agent). Cloudflare may process this data in the USA. The transfer relies on the EU-US Data Privacy Framework, under which Cloudflare is certified. The legal basis is Art. 6(1)(f) GDPR (legitimate interest in preventing misuse of the form). Read more in {addendum}.",
    turnstileAddendum: "Cloudflare's Turnstile Privacy Addendum",
  },
  chrome: {
    skipLink: "Skip to content",
    toTop: "Back to top",
    mainNav: "Main navigation",
    mobileNav: "Mobile navigation",
    menuOpen: "Open menu",
    menuClose: "Close menu",
    close: "Close",
    footerContact: "Contact",
    footerLegal: "Legal",
    impressum: "Legal notice",
    datenschutz: "Privacy",
    languageNav: "Language",
    languageLink: "This page in {language}",
    languageNames: { de: "German", en: "English" },
  },
  hero: {
    ariaCampaign: "Title and signature counter",
    ariaSuccess: "Announcement",
    counterAria: "{total} of {goal} signatures",
    progressAria: "Progress towards the signature goal",
    reached: "{pct}% reached",
    updated: "Updated {time}",
    successCtaFallback: "Sign up",
    successAntragFallback: "Learn more",
  },
  stoerer: {
    showFrom: 2000,
    aria: "Sign up for the meeting now",
    head: "We're {count}!",
    body: "Now we meet and plan the next steps.",
    cta: "Join us!",
  },
  sections: {
    brief: "The open letter",
    sign: "Signature form",
    list: "List of supporters",
    faq: "FAQ",
    zoom: "Meeting sign-up",
  },
  list: {
    last24h: "in the last 24 hours",
    statTotal: "Verified total",
    statToday: "Today",
    statWeek: "This week",
    filterAria: "Filter",
    filterAll: "All",
    filterNewest: "Newest",
    filterMap: "Map",
    filterOccupations: "Occupations",
    searchLabel: "Search by name or {region}",
    searchPlaceholder: "Search by name or {region}…",
    searchNameLabel: "Search by name",
    searchNamePlaceholder: "Search by name…",
    loadingMap: "Loading map…",
    emptyRegions: "No {regions} yet.",
    emptyOccupations: "No occupations given yet.",
    loading: "Loading signatures…",
    loadError: "Couldn't load the data.",
    shown: "{shown} of {total} shown",
    loadMore: "Load more",
    mapChipAria: "{name}: {count} signatures, show details",
    mapPopupAria: "{name}: {count} signatures",
    firstSigner: "First signatory",
  },
  time: {
    prefix: "",
    justNow: "just now",
    minutes: "{n} min ago",
    hours: "{n} h ago",
    day: "{n} day ago",
    days: "{n} days ago",
    weeks: "{n} wk ago",
    months: "{n} mo ago",
  },
  signForm: {
    emailDelayed:
      "Email delivery is limited right now. You can still sign: your signature is saved, and the confirmation link reaches you automatically once delivery works again.",
    badge: "Sign",
    nameLabel: "Name",
    nameHint: "shown publicly",
    namePlaceholder: "e.g. Anna Berger",
    emailLabel: "Email",
    emailHint: "only for verification, never public",
    emailPlaceholder: "anna@example.org",
    publicLabel: "My name{fields} may be shown publicly on this page.",
    publicFieldsExtra: " (and {fields}, if given)",
    visibilityLegend: "What should appear in the public list?",
    visibilityPrivate: "Keep my signature private",
    visibilityName: "Show only my name",
    optional: "(optional)",
    newsletterLabel:
      "Keep me posted about the campaign (occasional emails, unsubscribe any time).",
    submitting: "Sending…",
    legal:
      "When you click “Sign”, we email you a confirmation link. Your signature only counts after that.",
    errName: "Please enter your full name.",
    errEmail: "Please enter a valid email address.",
    pausedTitle: "Signing paused",
    pausedMessage:
      "We’re not taking new signatures at the moment. Please try again later.",
  },
  botCheck: {
    label: "I’m not a robot",
    loading: "Loading…",
    verifying: "Checking…",
    verified: "Checked",
    waitAlert: "Checking. One moment, please.",
    verificationRequired: "Please wait until the check is done.",
    expired: "The check ran out. Tick the box again.",
    error: "The check didn’t work. Reload the page and try again.",
    verify: "Check",
    reload: "Reload",
  },
  emailModal: {
    title: "Please confirm your email",
    sent: "Thank you, {name}. We've sent a confirmation link to:",
    explain:
      "Your signature is counted and listed publicly only after you click the link in that email.",
    spamHint: "No email? Check your spam folder.",
    delayHint: "Emails can sometimes take a few minutes to arrive.",
    resendSent: "Email sent ✓ again in {seconds}s",
    resendWait: "Resend in {seconds}s",
    resend: "Send the link again",
    ok: "Got it",
    delayedTitle: "Signature saved",
    delayedSent:
      "Thank you, {name}. Email delivery is limited right now, so the confirmation link will arrive a little later at:",
    delayedHint:
      "There's nothing else to do. The email arrives automatically once delivery works again, and the link is valid for {hours} hours from then. If it can't be sent within {waitHours} hours, your signature expires. Please sign again then.",
  },
  successModal: {
    title: "Signature counted",
    heading: "",
    body: "Your signature is now part of the open letter. Share it with people who should sign it too. Together we want to reach {goal} signatures.",
    showMe: "Show me in the list",
  },
  deletedModal: {
    title: "Data deleted",
    heading: "",
    body: "Your signature and all data connected to it have been deleted for good.",
  },
  errors: {
    emailUnavailable:
      "Email delivery is temporarily unavailable. Please try again later.",
    generic: "Something went wrong.",
    network: "Connection failed. Please try again.",
    resendFailed: "Sending failed. Please try again later.",
    tokenExpired:
      "This confirmation link has already been used or has expired. Your signature may already be confirmed: just enter the same email address again. If it is confirmed, we'll email you that all is well; if not, you'll get a new confirmation link.",
    deleteTokenExpired:
      "The deletion link has expired. Please request a new one from the privacy page.",
    tooMany: "Too many requests. Please try again later.",
    networkBusy:
      "Many signatures came from this network in the last hour. Switch to mobile data, or try again in {minutes} minutes. Your entries are kept.",
    botCheckFailed:
      "The security check didn’t go through. Please send the form again. Your entries are kept.",
    nameTooShort: "Your name must be at least 2 characters long.",
    invalidEmail: "Please enter a valid email address.",
  },
  zoomForm: {
    nameLabel: "Name",
    emailLabel: "Email",
    emailHint: "for the confirmation and all updates",
    kvLabel: "Local branch",
    kvHint: "optional",
    locationLabel: "Where:",
    mapLink: "Map",
  },
  settings: {
    title: "Email settings",
    checking: "Checking link …",
    offline:
      "You're offline. Please check your connection and reload the page.",
    invalidLink: "This link is no longer valid.",
    connectionFailed: "The connection failed.",
    useNewestLink: "Please use the latest link from one of our emails.",
    retry: "Try again",
    thanks: "",
    oldLink:
      "We haven't sent you an email with this link in over {days} days. You can still unsubscribe. To change your details or delete your signature, use the link from a more recent email or the deletion form in the privacy policy.",
    detailsHeading: "Your details",
    detailsIntro: "",
    saved: "Your details have been updated.",
    nameLabel: "Name",
    optional: "optional",
    occupationLabel: "Occupation",
    showPublicly: "Show my name publicly",
    showSignerDetails: "Show my details next to my name publicly",
    inviteShowName: "Show my first name on my invite link",
    newsletter: "Get newsletter updates",
    delegierter: "I'm a delegate to the party conference.",
    saving: "Saving …",
    save: "Save details",
    errNameLong: "Please shorten the name to 100 characters or fewer.",
    errKvLong: "Please shorten the {region} to 80 characters or fewer.",
    errOccupationLong:
      "Please shorten the occupation to 80 characters or fewer.",
    errFields: "Please correct the highlighted fields.",
    offlineShort: "You're offline. Please check your connection.",
    saveFailed: "Saving failed.",
    actionFailed: "That didn't work. Please try again later.",
    actionFailedConnection: "That didn't work. Please check your connection.",
    doneNewsletter:
      "You won't get any more newsletter updates. Your signature stays.",
    doneZoom:
      "You won't get any more Zoom emails. Your registration was removed.",
    doneAll: "You're unsubscribed from everything.",
    doneDelete: "Your signature and all related data have been deleted.",
    done: "Done.",
    chooseUnsubscribe: "Choose what to unsubscribe from:",
    unsubscribingAll: "Unsubscribing …",
    unsubscribeAll: "Unsubscribe from everything",
    unsubscribingNewsletter: "Unsubscribing …",
    unsubscribeNewsletter: "No more newsletter updates",
    unsubscribingZoom: "Unsubscribing …",
    unsubscribeZoom: "No more Zoom emails",
    alreadyUnsubscribed:
      "You're already unsubscribed from all emails. Your signature is still visible.",
    deleteIntro:
      "You can also permanently delete your signature and all related data:",
    deleting: "Deleting …",
    delete: "Delete signature completely",
  },
  server: {
    dateLabel: "{day}, {time}",
    when: " on {label}",
    meetingFallback: "Meeting",
    noDateYet: "No date has been set yet.",
    oneHour: "one hour",
    hours: "{n} hours",
    oneDay: "one day",
    days: "{n} days",
    numberWords: "one,two,three,four,five,six,seven",
    shortly: "shortly",
    meetInPerson: "<p>We meet <strong>in person</strong>: {where}.</p>",
    placeLater:
      "<p>We'll email you the exact place in good time before the meeting.</p>",
    mapLink: "View on the map",
    linkPending:
      "<p>You'll get the <strong>join link {timing} before the meeting</strong> by email.</p>",
    linkNow: "<p>Join the meeting here: {link}</p>",
    linkLater:
      "<p>We'll email you the join link in good time before the meeting.</p>",
    calendarButton: "Add to calendar",
    unsubscribeFooter:
      '<footer>Don\'t want these emails any more? <a href="{url}">Unsubscribe here</a>.</footer>',
    notMeFooter:
      "<footer>Didn't sign this? Click <a href=\"{url}\">Not me</a> and we'll delete the sign-up and stop emailing you.</footer>",
    icsSummary: "Meeting - {brand}",
    icsPlace: "{brand} meeting.\nPlace: {where}",
    icsPlaceLater: "{brand} meeting.\nWe'll email you the exact place.",
    icsInPerson: "In person",
    icsOnlineLocation: "Online",
    icsOnline: "{brand} online meeting.\nJoin: {link}",
    icsOnlineLater: "{brand} online meeting.\nWe'll email you the join link.",
  },
};

// Per-language tables besides the German UI_DEFAULTS.
export const UI_TRANSLATIONS = { en: UI_EN };

// What a default above said before, by table and copy path. A site stores
// its copy, so a text stored while one of these was the default is the old
// default and not the team's: it moves on to the current one. Only a site
// from before defaults were recorded needs this list (server/publications.js);
// add an entry when a default changes while such sites may still exist.
export const PREVIOUS_UI_DEFAULTS = {
  de: {
    "ui.successModal.heading": ["Solidarisch dabei."],
    "ui.deletedModal.heading": ["Erledigt."],
    "ui.settings.thanks": ["Danke für deine Rückmeldung."],
    "ui.settings.detailsIntro": [
      "Hier kannst du deine Daten jederzeit anpassen.",
    ],
    "ui.emailModal.delayedSent": [
      "Danke, {name}. Deine Unterschrift ist gespeichert. Der E-Mail-Versand ist gerade eingeschränkt, deshalb kommt der Bestätigungslink etwas später an:",
    ],
    "ui.successModal.body": [
      "Deine Unterschrift ist jetzt Teil des offenen Briefes. Teile ihn mit deinem Kreisverband. Wir wollen vor dem nächsten Parteitag bei {goal} stehen.",
    ],
    "ui.signForm.pausedMessage": [
      "Der Versand der Bestätigungs-E-Mails ist vorübergehend gestört. Wir arbeiten daran, damit du bald wieder unterzeichnen kannst. Wir bitten um etwas Geduld und danken für dein Verständnis!",
    ],
    "ui.emailModal.delayedHint": [
      "Du musst nichts weiter tun. Die E-Mail kommt automatisch, sobald der Versand wieder läuft, und der Link ist ab dann {hours} Stunden gültig.",
    ],
  },
  en: {
    "ui.successModal.heading": ["You're in."],
    "ui.deletedModal.heading": ["Done."],
    "ui.settings.thanks": ["Thanks for letting us know."],
    "ui.settings.detailsIntro": [
      "You can update your details here at any time.",
    ],
    "ui.emailModal.delayedSent": [
      "Thank you, {name}. Your signature is saved. Email delivery is limited right now, so the confirmation link will arrive a little later at:",
    ],
    "ui.successModal.body": [
      "Your signature is now part of the open letter. Share it with your local branch - we want to reach {goal} before the next party congress.",
    ],
    "ui.signForm.pausedMessage": [
      "Confirmation emails are temporarily unavailable. We’re working to restore them so you can sign again soon.",
    ],
    "ui.emailModal.delayedHint": [
      "There's nothing else to do. The email arrives automatically once delivery works again, and the link is valid for {hours} hours from then.",
    ],
  },
};

// The text table for a language; German for "de" and anything unknown.
export function uiDefaults(lang) {
  return UI_TRANSLATIONS[lang] || UI_DEFAULTS;
}

// Fill {key} placeholders; unknown keys are left as they are.
export function fillText(text, values = {}) {
  return String(text ?? "").replace(/\{(\w+)\}/g, (m, k) =>
    k in values ? String(values[k] ?? "") : m,
  );
}

function isPlainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

// Deep merge for plain config objects: `over` wins, arrays are replaced.
export function deepMerge(base, over) {
  if (!isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(base?.[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}
