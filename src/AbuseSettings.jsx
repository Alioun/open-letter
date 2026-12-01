// "Schutz vor Missbrauch": the sign-up limits, the freemail list and the
// recipient of the alert mail (server/abuse-settings.js). A value equal to
// the letter's default is saved as no override, so a new default reaches it.
import { useEffect, useRef, useState } from "react";
import { Button } from "@base-ui/react/button";
import { Notice } from "./ui.jsx";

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

const domainList = (text) =>
  text
    .split(/[\s,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
const sameList = (a, b) =>
  a.length === b.length && a.every((entry, n) => entry === b[n]);

function formOf(settings) {
  return {
    ...Object.fromEntries(LIMITS.map(([key]) => [key, String(settings[key])])),
    freemail: settings.freemail.join(", "),
    alertTo: settings.alertTo,
  };
}

// What the form changes against the saved settings. A value back at the
// letter's default goes as null.
function changesOf(form, { settings, defaults }) {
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
  return changes;
}

const wrongLimit = (value) => !/^[1-9]\d*$/.test(value.trim());

export default function AbuseSettings({ api, onDirtyChange }) {
  const [saved, setSaved] = useState(null);
  const [form, setForm] = useState(null);
  const [readError, setReadError] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const feedback = useRef(null);

  async function load() {
    try {
      const response = await api("/api/admin/abuse-settings");
      if (!response.ok) throw new Error();
      const next = await response.json();
      setSaved(next);
      setForm(formOf(next.settings));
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
    }
  }

  const preview = saved?.alertPreview;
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
