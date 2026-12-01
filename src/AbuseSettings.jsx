// "Schutz vor Missbrauch": the sign-up limits, the freemail list, the bot
// check and the recipient of the alert mail (server/abuse-settings.js). A
// value equal to the letter's default is saved as no override, so a new
// default reaches it.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@base-ui/react/button";
import { Choice, Notice } from "./ui.jsx";
import { loadTurnstile } from "./BotCheck.jsx";

const LIMITS = [
  [
    "ipPerHour",
    "Anmeldungen je IP-Adresse pro Stunde",
    "Darüber bittet das Formular, es über ein anderes Netz zu versuchen, etwa mobile Daten.",
  ],
  [
    "domainPerHour",
    "Bestätigungsmails je Domain pro Stunde",
    "Für alle Domains, die nicht auf der Freemail-Liste stehen.",
  ],
  ["freemailDomainPerHour", "Je Freemail-Domain pro Stunde", null],
  ["freemailPerHour", "Alle Freemail-Domains zusammen pro Stunde", null],
  [
    "mailsPerAddressPerDay",
    "E-Mails an dieselbe Adresse in 24 Stunden",
    "Zählt Bestätigungsmails und Hinweise „schon unterschrieben“.",
  ],
  ["notMePerHour", "„Nicht ich“-Meldungen pro Stunde bis zur Warnmail", null],
];

const BOT_CHECKS = [
  [
    "pow",
    "Proof-of-Work",
    "Der Browser rechnet vor dem Absenden etwa eine Sekunde lang. Es gehen keine Daten an Dritte. Nach einer Welle zurückgehaltener Mails rechnet er eine Stunde lang etwa viermal so lange.",
  ],
  [
    "turnstile",
    "Cloudflare Turnstile",
    "Cloudflare prüft den Browser, sobald jemand das Formular ausfüllt. Die Datenschutzerklärung nennt Cloudflare dann als Auftragsverarbeiter.",
  ],
];

const domainList = (text) =>
  text
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
const sameList = (a, b) =>
  a.length === b.length && a.every((entry, n) => entry === b[n]);

function formOf({ settings, turnstile }) {
  return {
    ...Object.fromEntries(LIMITS.map(([key]) => [key, String(settings[key])])),
    freemail: settings.freemail.join(", "),
    alertTo: settings.alertTo,
    botCheck: settings.botCheck,
    siteKey: turnstile.siteKey,
    secret: "",
    // What the key check's widget got with the pasted site key.
    token: "",
  };
}

// What the form changes against the saved settings. A value back at the
// letter's default goes as null.
function changesOf(form, { settings, defaults, turnstile }) {
  const changes = {};
  for (const [key] of LIMITS) {
    const value = Number(form[key]);
    if (value === settings[key]) continue;
    changes[key] = value === defaults[key] ? null : value;
  }
  const freemail = domainList(form.freemail);
  if (!sameList(freemail, settings.freemail))
    changes.freemail = sameList(freemail, defaults.freemail) ? null : freemail;
  const alertTo = form.alertTo.trim();
  if (alertTo !== settings.alertTo)
    changes.alertTo = alertTo === defaults.alertTo ? null : alertTo;
  if (form.botCheck !== settings.botCheck)
    changes.botCheck =
      form.botCheck === defaults.botCheck ? null : form.botCheck;
  // The secret is never sent back, so a filled-in field is a new one.
  const siteKey = form.siteKey.trim();
  if (siteKey !== turnstile.siteKey || form.secret.trim())
    changes.turnstile = {
      siteKey,
      secret: form.secret.trim(),
      token: form.token,
    };
  return changes;
}

const wrongLimit = (value) => !/^[1-9]\d*$/.test(value.trim());
const likeSiteKey = (value) => /^[\w-]{8,100}$/.test(value.trim());

// A Turnstile widget with the pasted site key. Its token goes along with
// the keys, and the server saves them only when the token passes with the
// secret. Cloudflare checks the token once, so the card renders a new
// widget after every save attempt.
function KeyCheck({ siteKey, onToken }) {
  const box = useRef(null);
  const [state, setState] = useState("loading");
  useEffect(() => {
    let widget = null;
    let gone = false;
    onToken("");
    loadTurnstile()
      .then(() => {
        if (gone) return;
        widget = window.turnstile.render(box.current, {
          sitekey: siteKey,
          action: "key-check",
          language: "de",
          callback: (token) => {
            onToken(token);
            setState("ready");
          },
          "expired-callback": () => {
            onToken("");
            setState("loading");
          },
          "error-callback": () => {
            onToken("");
            setState("error");
            return true;
          },
        });
      })
      .catch(() => !gone && setState("blocked"));
    return () => {
      gone = true;
      if (widget != null) window.turnstile.remove(widget);
    };
  }, [siteKey, onToken]);
  return (
    <div className="field abuse-key-check">
      <span className="admin-label">Prüfung der Schlüssel</span>
      <div ref={box} />
      <small aria-live="polite">
        {
          {
            loading:
              "Cloudflare prüft diesen Browser mit dem Websiteschlüssel. Danach kannst du speichern.",
            ready:
              "Das Widget hat geantwortet. Beim Speichern prüft der Server die Antwort mit dem geheimen Schlüssel.",
            error:
              "Cloudflare hat das Widget nicht geladen. Prüf den Websiteschlüssel und ob diese Domain im Dashboard bei den Hostnamen des Widgets steht.",
            blocked:
              "Das Skript von Cloudflare ließ sich nicht laden. Prüf die Verbindung oder einen Werbeblocker und lade die Seite neu.",
          }[state]
        }
      </small>
    </div>
  );
}

export default function AbuseSettings({ api, onDirtyChange }) {
  const [saved, setSaved] = useState(null);
  const [form, setForm] = useState(null);
  const [readError, setReadError] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  // Counts save attempts, so the key check gets a fresh token after each.
  const [attempt, setAttempt] = useState(0);
  const feedback = useRef(null);

  async function load() {
    try {
      const response = await api("/api/admin/abuse-settings");
      if (!response.ok) throw new Error();
      const next = await response.json();
      setSaved(next);
      setForm(formOf(next));
      setReadError(false);
      return next;
    } catch {
      setReadError(true);
      return null;
    }
  }
  useEffect(() => {
    load();
  }, []);

  const changes = saved && form ? changesOf(form, saved) : {};
  const dirty = Object.keys(changes).length > 0;
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (error) feedback.current?.focus({ preventScroll: true });
  }, [error]);

  const set = (key) => (event) => {
    setStatus("");
    setForm((current) => ({ ...current, [key]: event.target.value }));
  };
  const setToken = useCallback(
    (token) => setForm((current) => ({ ...current, token })),
    [],
  );

  async function save(event) {
    event.preventDefault();
    if (LIMITS.some(([key]) => wrongLimit(form[key]))) {
      setError("Trag bei jeder Grenze eine ganze Zahl ab 1 ein.");
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const response = await api("/api/admin/abuse-settings", {
        method: "POST",
        body: JSON.stringify(changes),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        setError(
          body?.error ||
            "Der Server hat das Speichern nicht bestätigt. Deine Eingaben bleiben erhalten.",
        );
        return;
      }
      if (await load()) setStatus("Gespeichert. Die Werte gelten ab sofort.");
    } catch {
      setError(
        "Der Server hat das Speichern nicht bestätigt. Prüfe die Verbindung. Deine Eingaben bleiben erhalten.",
      );
    } finally {
      setBusy(false);
      if (changes.turnstile) setAttempt((n) => n + 1);
    }
  }

  const botCheckId = useId();
  const preview = saved?.alertPreview;
  const chosen = BOT_CHECKS.find(([kind]) => kind === form?.botCheck);
  return (
    <form
      className="admin-card admin-card--wide"
      aria-labelledby="settings-abuse-heading"
      onSubmit={save}
      noValidate
    >
      <h2
        className="admin-card-title"
        id="settings-abuse-heading"
        tabIndex={-1}
      >
        Schutz vor Missbrauch
      </h2>
      <p className="admin-muted held-lead">
        Die Standardwerte stammen aus der Briefkonfiguration. Was du hier
        änderst, gilt sofort und steht im Protokoll.
      </p>
      {readError && (
        <Notice
          tone="error"
          action={
            <Button
              type="button"
              className="admin-button admin-button--small"
              onClick={load}
            >
              Erneut laden
            </Button>
          }
        >
          Die Einstellungen konnten nicht geladen werden.
        </Notice>
      )}
      {form && (
        <>
          <div className="abuse-limits">
            {LIMITS.map(([key, label, hint]) => {
              const standard = saved.defaults[key];
              return (
                <label className="field" key={key}>
                  {label}
                  <input
                    type="number"
                    inputMode="numeric"
                    min="1"
                    step="1"
                    value={form[key]}
                    aria-invalid={wrongLimit(form[key])}
                    disabled={busy}
                    onChange={set(key)}
                  />
                  <small>
                    {Number(form[key]) === standard
                      ? "Standard"
                      : `Standard: ${standard.toLocaleString("de-DE")}`}
                    {hint && `. ${hint}`}
                  </small>
                </label>
              );
            })}
          </div>
          <label className="field">
            Freemail-Domains
            <textarea
              rows={4}
              value={form.freemail}
              disabled={busy}
              onChange={set("freemail")}
            />
            <small>
              Mit Komma oder Zeilenumbruch getrennt. Unterdomains zählen zur
              Hauptdomain: mail.bundestag.de zählt als bundestag.de.
            </small>
          </label>
          <div className="abuse-bot-check">
            <div className="field">
              <label htmlFor={botCheckId}>Bot-Prüfung</label>
              <Choice
                id={botCheckId}
                label="Bot-Prüfung"
                value={form.botCheck}
                disabled={busy}
                options={BOT_CHECKS.map(([kind, label]) => [kind, label])}
                onChange={(botCheck) => {
                  setStatus("");
                  setForm((current) => ({ ...current, botCheck }));
                }}
              />
              <small>
                {chosen[2]}{" "}
                {form.botCheck === saved.defaults.botCheck
                  ? "Standard."
                  : `Standard: ${BOT_CHECKS.find(([kind]) => kind === saved.defaults.botCheck)[1]}.`}
              </small>
            </div>
            {form.botCheck === "turnstile" && (
              <>
                <label className="field">
                  Websiteschlüssel
                  <input
                    value={form.siteKey}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    onChange={set("siteKey")}
                  />
                </label>
                <label className="field">
                  Geheimer Schlüssel
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={form.secret}
                    placeholder={
                      saved.turnstile.hasSecret
                        ? "Gespeichert. Leer lassen, um ihn zu behalten."
                        : "Secret Key aus dem Cloudflare-Dashboard"
                    }
                    disabled={busy}
                    onChange={set("secret")}
                  />
                  <small>
                    Beide Schlüssel stehen im Cloudflare-Dashboard unter
                    Turnstile. Gespeichert wird nur ein Paar aus demselben
                    Widget. Angezeigt wird der geheime Schlüssel danach nicht
                    mehr.
                    {saved.turnstile.source === "env" &&
                      " Gerade gelten die Schlüssel aus der Serverumgebung. Was du hier einträgst, ersetzt sie."}
                  </small>
                </label>
                {changes.turnstile && likeSiteKey(form.siteKey) && (
                  <KeyCheck
                    key={`${form.siteKey.trim()} ${attempt}`}
                    siteKey={form.siteKey.trim()}
                    onToken={setToken}
                  />
                )}
              </>
            )}
          </div>
          <label className="field abuse-alert-to">
            Warnmail an
            <input
              type="email"
              value={form.alertTo}
              disabled={busy}
              onChange={set("alertTo")}
            />
            <small>
              Höchstens eine Warnmail pro Stunde, solange Bestätigungsmails
              zurückgehalten werden.{" "}
              {saved.defaults.alertTo
                ? `Standard: ${saved.defaults.alertTo}.`
                : "Ohne Adresse geht keine Warnmail raus."}
            </small>
          </label>
          {preview && (
            <div className="abuse-preview">
              <h3>So sieht die Warnmail aus</h3>
              {preview.example && (
                <p className="admin-muted">
                  Gerade wartet keine Mail. Die Vorschau zeigt ein Beispiel.
                </p>
              )}
              <div className="abuse-mail">
                <p>
                  <strong>Betreff:</strong> {preview.subject}
                </p>
                {preview.paragraphs.map((paragraph) => (
                  <p key={paragraph}>{paragraph}</p>
                ))}
              </div>
            </div>
          )}
          {error && (
            <Notice tone="error" tabIndex={-1} ref={feedback}>
              {error}
            </Notice>
          )}
          {status && <Notice tone="success">{status}</Notice>}
          <Button
            type="submit"
            className="admin-button admin-button--primary"
            disabled={busy || !dirty}
          >
            {busy ? "Wird gespeichert…" : "Speichern"}
          </Button>
        </>
      )}
    </form>
  );
}
