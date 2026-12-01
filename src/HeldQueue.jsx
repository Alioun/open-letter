// The held queue in the admin (server/held-queue.js): the banner on every
// area, the review of one group at a time at the top of the overview, and the
// sign-up log below it.
import { useEffect, useState } from "react";
import { Button } from "@base-ui/react/button";
import { heldReasonText } from "../config/held-groups.js";
import { SIGNUP_EVENTS } from "../config/signup-events.js";
import { useAdminRead } from "./admin-read.jsx";
import Pager from "./Pager.jsx";
import { Notice } from "./ui.jsx";

export const isHeldQueue = (data) =>
  Number.isInteger(data?.total) && Array.isArray(data.groups);

const number = (value) => value.toLocaleString("de-DE");
const count = (n, one, many) => `${number(n)} ${n === 1 ? one : many}`;
const clock = (value) =>
  new Date(value).toLocaleTimeString("de-DE", {
    hour: "2-digit",
    minute: "2-digit",
  });
const day = (value) =>
  new Date(value).toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
  });
const dayClock = (value) => `${day(value)}, ${clock(value)} Uhr`;
const span = (from, through) => {
  if (dayClock(from) === dayClock(through)) return dayClock(from);
  return day(from) === day(through)
    ? `${day(from)}, ${clock(from)} bis ${clock(through)} Uhr`
    : `${day(from)}, ${clock(from)} bis ${dayClock(through)}`;
};

// While every confirmation mail is held (server/hold-all.js): its cause, when
// it ends by itself, and the button that ends it now.
function HoldAllBanner({ queue, api, onOpen, onEnded }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { holdAll } = queue;
  async function end() {
    setBusy(true);
    setError("");
    try {
      const response = await api("/api/admin/held/end-hold-all", {
        method: "POST",
      });
      if (!response.ok) setError(await decisionError(response));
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
      aria-label="Alle Bestätigungsmails angehalten"
    >
      <div className="admin-delivery-summary">
        <p role="status">
          <strong>Alle neuen Bestätigungsmails werden angehalten.</strong>{" "}
          {count(holdAll.events, "Empfänger hat", "Empfänger haben")} innerhalb
          einer Stunde „Nicht ich“ gemeldet oder eine Bestätigungsmail als Spam
          markiert. Vermutlich trägt jemand fremde
          Adressen ein. Der Stopp endet von selbst am {dayClock(holdAll.endsAt)}
          , 24 Stunden nach der letzten Meldung.
          {queue.total > 0 &&
            ` ${count(queue.total, "Bestätigungsmail wartet", "Bestätigungsmails warten")} auf deine Entscheidung.`}
        </p>
        <div className="held-banner-actions">
          {queue.total > 0 && (
            <Button
              type="button"
              className="admin-button admin-button--small"
              onClick={onOpen}
            >
              Anmeldungen prüfen
            </Button>
          )}
          <Button
            type="button"
            className="admin-button admin-button--quiet admin-button--small"
            disabled={busy}
            onClick={end}
          >
            {busy ? "Wird beendet…" : "Stopp beenden"}
          </Button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function HeldBanner({ queue, api, onOpen, onEnded }) {
  if (queue?.holdAll)
    return (
      <HoldAllBanner
        queue={queue}
        api={api}
        onOpen={onOpen}
        onEnded={onEnded}
      />
    );
  // While proof-of-work costs more after a wave (server/bot-check.js), the
  // banner says so too, also with nothing held.
  const raised = queue?.powRaisedUntil;
  if (!queue?.total && !raised) return null;
  return (
    <section
      className="admin-delivery-warning"
      aria-label={
        queue.total > 0 ? "Zurückgehaltene Bestätigungsmails" : "Bot-Prüfung"
      }
    >
      <div className="admin-delivery-summary">
        <p role="status">
          {queue.total > 0 && (
            <>
              <strong>
                {count(
                  queue.total,
                  "Bestätigungsmail zurückgehalten.",
                  "Bestätigungsmails zurückgehalten.",
                )}
              </strong>{" "}
              Die Regeln gegen Missbrauch haben sie angehalten. Prüfe, ob es
              echte Unterschriften sind, bevor die Mails rausgehen.
              {queue.expiringSoon > 0 &&
                ` ${count(queue.expiringSoon, "Anmeldung verfällt", "Anmeldungen verfallen")} in den nächsten 12 Stunden.`}{" "}
            </>
          )}
          {raised &&
            `Bis ${clock(raised)} Uhr ist die Bot-Prüfung aufwendiger: Browser rechnen etwa viermal so lange, bevor das Formular abgeschickt wird.`}
        </p>
        {queue.total > 0 && (
          <Button
            type="button"
            className="admin-button admin-button--small"
            onClick={onOpen}
          >
            Anmeldungen prüfen
          </Button>
        )}
      </div>
    </section>
  );
}

function HourlyBars({ hours, label }) {
  const max = Math.max(...hours.map((hour) => hour.count), 1);
  const busy = hours.filter((hour) => hour.count);
  return (
    <div className="held-hours">
      <div
        className="held-bars"
        role="img"
        aria-label={`${label}: ${busy
          .map((hour) => `${clock(hour.at)} Uhr ${number(hour.count)}`)
          .join(", ")}`}
      >
        {hours.map((hour) => (
          <span
            key={hour.at}
            title={`${dayClock(hour.at)}: ${number(hour.count)}`}
            className={hour.count ? "is-on" : undefined}
            style={{
              height: `${hour.count ? Math.max(6, (hour.count / max) * 100) : 2}%`,
            }}
          />
        ))}
      </div>
      <div className="held-axis" aria-hidden="true">
        <span>{dayClock(hours[0].at)}</span>
        {hours.length > 1 && <span>{dayClock(hours.at(-1).at)}</span>}
      </div>
    </div>
  );
}

function releaseLine(group, now) {
  if (Date.parse(group.releaseEndsAt) <= now + 60_000)
    return "Gibst du sie frei, gehen die Mails sofort raus.";
  return `Gibst du sie frei, gehen die Mails nach und nach raus, höchstens 100 pro Stunde je Domain. Die letzte geht am ${dayClock(group.releaseEndsAt)} raus.`;
}

function GroupDetail({ group, limits, busy, onRelease, onDiscard }) {
  const shown = group.names.length;
  return (
    <div className="held-detail">
      <h3 className="held-detail-title">{group.label}</h3>
      <p>
        {heldReasonText(group.reason, limits)}.{" "}
        {count(
          group.count,
          "Bestätigungsmail wartet",
          "Bestätigungsmails warten",
        )}
        {group.sent !== null &&
          `, ${count(group.sent, "ging", "gingen")} vorher raus`}
        .
      </p>
      <HourlyBars
        hours={group.hourly}
        label={`Zurückgehaltene Mails pro Stunde an ${group.label}`}
      />
      <dl className="held-facts">
        <div>
          <dt>Zeitraum</dt>
          <dd>{span(group.from, group.through)}</dd>
        </div>
        <div>
          <dt>Quellen</dt>
          <dd>
            {group.networks === 1
              ? "1 Netz"
              : `${number(group.networks)} verschiedene Netze`}
          </dd>
        </div>
        {group.notMe !== null && (
          <div>
            <dt>„Nicht ich“</dt>
            <dd>
              {group.notMe
                ? `${count(group.notMe, "Empfänger hat", "Empfänger haben")} widersprochen`
                : "Niemand hat widersprochen"}
            </dd>
          </div>
        )}
        <div className={group.expiringSoon ? "is-warning" : undefined}>
          <dt>Verfällt</dt>
          <dd>
            Die erste am {dayClock(group.firstEndsAt)}
            {group.expiringSoon > 0 &&
              `. ${count(group.expiringSoon, "Anmeldung verfällt", "Anmeldungen verfallen")} in den nächsten 12 Stunden.`}
          </dd>
        </div>
        {group.domains && (
          <div className="held-facts-wide">
            <dt>Verteilung</dt>
            <dd>
              {group.domains
                .map(([domain, n]) => `${domain} ${number(n)}`)
                .join(" · ")}
            </dd>
          </div>
        )}
      </dl>
      <p className="held-names">
        <strong>Namen:</strong> {group.names.join(", ")}
        {group.count > shown && ` und ${number(group.count - shown)} weitere`}
      </p>
      <p className="admin-muted">{releaseLine(group, Date.now())}</p>
      <div className="held-verdict">
        <Button
          type="button"
          className="admin-button admin-button--primary"
          disabled={busy}
          onClick={onRelease}
        >
          Echte Unterschriften: Mails senden
        </Button>
        <Button
          type="button"
          className="admin-button admin-button--danger-secondary"
          disabled={busy}
          onClick={onDiscard}
        >
          Angriff: Anmeldungen löschen
        </Button>
      </div>
    </div>
  );
}

async function decisionError(response) {
  const body = await response.json().catch(() => null);
  return (
    body?.error ||
    "Der Server hat die Entscheidung nicht bestätigt. Lade die Liste neu und prüfe die Gruppe."
  );
}

// One group at a time: the list on the left, the evidence for one group on
// the right. A decision covers the group as the admin saw it, up to its
// `through` time, and moves on to the next group.
export function HeldReview({ api, queue, askConfirmation }) {
  const [current, setCurrent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState([]);
  const [error, setError] = useState("");
  const groups = queue.data?.groups ?? [];
  const index = Math.max(
    0,
    groups.findIndex((group) => group.key === current),
  );
  const group = groups[index];
  if (!groups.length && !results.length) return null;

  async function decide(path, describe) {
    setBusy(true);
    setError("");
    const next = groups[index + 1] ?? groups[index - 1];
    try {
      const response = await api(path, {
        method: "POST",
        body: JSON.stringify({ group: group.key, through: group.through }),
      });
      if (!response.ok) {
        setError(await decisionError(response));
        return;
      }
      const result = await response.json();
      setResults((list) => [describe(result), ...list].slice(0, 5));
      setCurrent(next?.key ?? null);
    } catch {
      setError(
        "Der Server hat die Entscheidung nicht bestätigt. Prüfe die Verbindung und lade die Liste neu.",
      );
    } finally {
      setBusy(false);
      queue.reload();
    }
  }

  const release = () =>
    decide("/api/admin/held/release", (result) =>
      [
        `${group.label}: ${count(result.count, "Mail freigegeben", "Mails freigegeben")}.`,
        Date.parse(result.lastSendAt) > Date.now() + 60_000
          ? `Die letzte geht am ${dayClock(result.lastSendAt)} raus.`
          : "Sie gehen jetzt raus.",
        result.emailDelayed &&
          "Der Versand ist gerade pausiert. Die Mails warten, bis er wieder läuft.",
      ]
        .filter(Boolean)
        .join(" "),
    );
  const discard = async () => {
    if (
      !(await askConfirmation(
        `Die Verwaltung löscht ${count(group.count, "Anmeldung", "Anmeldungen")} an ${group.label}, ohne eine Mail zu senden. Wer echt unterschrieben hat, kann es später noch einmal tun.`,
        {
          title: "Anmeldungen löschen?",
          confirmLabel: "Anmeldungen löschen",
          danger: true,
        },
      ))
    )
      return;
    await decide(
      "/api/admin/held/discard",
      (result) =>
        `${group.label}: ${count(result.count, "Anmeldung gelöscht", "Anmeldungen gelöscht")}.`,
    );
  };

  return (
    <section
      className="admin-card held-review"
      aria-labelledby="held-review-heading"
    >
      <div className="admin-card-header">
        <h2 className="admin-card-title" id="held-review-heading" tabIndex={-1}>
          Zurückgehaltene Anmeldungen prüfen
        </h2>
        {group && (
          <span className="admin-muted">
            Gruppe {index + 1} von {groups.length}
          </span>
        )}
      </div>
      {results.length > 0 && (
        <ul className="held-results" role="status">
          {results.map((line, n) => (
            <li key={`${n}-${line}`}>{line}</li>
          ))}
        </ul>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {group ? (
        <div className="held-split">
          <ul className="held-groups" aria-label="Gruppen">
            {groups.map((entry) => (
              <li key={entry.key}>
                <button
                  type="button"
                  aria-current={entry.key === group.key}
                  className={entry.expiringSoon ? "is-expiring" : undefined}
                  onClick={() => setCurrent(entry.key)}
                >
                  <span>{entry.label}</span>
                  <span className="held-group-count">
                    {number(entry.count)}
                    {entry.expiringSoon > 0 && (
                      <span className="sr-only">
                        , davon {number(entry.expiringSoon)} bald verfallen
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <GroupDetail
            key={group.key}
            group={group}
            limits={queue.data.limits}
            busy={busy}
            onRelease={release}
            onDiscard={discard}
          />
        </div>
      ) : (
        <p className="held-empty">
          Alles geprüft. Keine Bestätigungsmail wartet auf dich.
        </p>
      )}
    </section>
  );
}

const PAGE = 50;
const isLog = (data) =>
  Number.isInteger(data?.total) && Array.isArray(data.rows);

// The hashed sign-up log, newest first. It holds no addresses: "Netz" is the
// start of a keyed hash of the sign-up's network.
export function SignupLog({ api, version }) {
  const [page, setPage] = useState(0);
  const log = useAdminRead(
    api,
    `/api/admin/signup-log?offset=${page * PAGE}`,
    true,
    isLog,
  );
  const { reload } = log;
  useEffect(() => {
    if (version) reload();
  }, [version, reload]);
  if (!log.data?.total) return null;
  return (
    <section className="admin-card" aria-labelledby="signup-log-heading">
      <h2 className="admin-card-title" id="signup-log-heading">
        Anmeldeprotokoll der letzten {log.data.days} Tage
      </h2>
      <p className="admin-muted held-lead">
        Adressen stehen hier nicht. „Netz“ ist ein Kurzname, den der Server aus
        der IP-Adresse berechnet. Gleiche Kurznamen heißen: dasselbe Netz. So
        siehst du, ob Anmeldungen aus wenigen oder vielen Quellen kommen.
      </p>
      <div className="admin-table-wrap">
        <table className="admin-table held-log">
          <thead>
            <tr>
              <th scope="col">Zeit</th>
              <th scope="col">Ereignis</th>
              <th scope="col">Domain</th>
              <th scope="col">Quelle</th>
            </tr>
          </thead>
          <tbody>
            {log.data.rows.map((row) => (
              <tr key={row.id}>
                <td>{dayClock(row.at)}</td>
                <td>{SIGNUP_EVENTS[row.event] ?? row.event}</td>
                <td>{row.domain ?? "–"}</td>
                <td>{row.network ? `Netz ${row.network}` : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager
        page={page}
        pages={Math.ceil(log.data.total / PAGE)}
        onPage={setPage}
      />
    </section>
  );
}
