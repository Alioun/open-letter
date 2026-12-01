// While campaigns and meeting mailings pause (server/campaign-pause.js): on
// every area of the admin, each cause, when the pause ends by itself, and the
// button that ends it now.
import { useState } from "react";
import { Button } from "@base-ui/react/button";

const number = (value) => value.toLocaleString("de-DE");
const dayClock = (value) =>
  new Date(value).toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }) + " Uhr";

function causeText(cause) {
  if (cause.cause === "complaints")
    return `In den letzten 7 Tagen kamen ${number(cause.complaints)} Beschwerden über ${number(cause.sent)} Kampagnenmails, mindestens 0,1 %.`;
  const mailing = cause.subject
    ? `der Kampagne „${cause.subject}“`
    : "einer Treffen-Mail";
  return `${number(cause.bounces)} von ${number(cause.sent)} Mails ${mailing} waren unzustellbar, mindestens 4 %.`;
}

export default function CampaignPauseBanner({ pause, api, onEnded }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!pause) return null;
  async function end() {
    setBusy(true);
    setError("");
    try {
      const response = await api("/api/admin/email/end-campaign-pause", {
        method: "POST",
      });
      if (!response.ok)
        setError(
          (await response.json().catch(() => null))?.error ||
            "Der Server hat die Pause nicht beendet.",
        );
    } catch {
      setError(
        "Der Server hat das Ende nicht bestätigt. Prüfe die Verbindung und lade die Seite neu.",
      );
    } finally {
      setBusy(false);
      onEnded();
    }
  }
  return (
    <section
      className="admin-delivery-warning is-severe"
      aria-label="Kampagnen pausiert"
    >
      <div className="admin-delivery-summary">
        <p role="status">
          <strong>Kampagnen und Treffen-Mails sind pausiert.</strong>{" "}
          {pause.causes.map(causeText).join(" ")} Die Pause schützt den Ruf
          deines Absenders. Sie endet von selbst am {dayClock(pause.endsAt)}, 24
          Stunden nach der letzten Meldung. Danach machen die Kampagnen dort
          weiter, wo sie stehen geblieben sind.
        </p>
        <div className="held-banner-actions">
          <Button
            type="button"
            className="admin-button admin-button--quiet admin-button--small"
            disabled={busy}
            onClick={end}
          >
            {busy ? "Wird beendet…" : "Pause beenden"}
          </Button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
