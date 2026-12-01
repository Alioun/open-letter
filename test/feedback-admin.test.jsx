// What the admin shows about the providers' feedback: the campaign pause
// banner on every area, and in the email settings whether the provider
// reports bounces and complaints and when its last report came.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import EmailSetup from "../src/EmailSetup.jsx";
import CampaignPauseBanner from "../src/CampaignPauseBanner.jsx";

let root;
let browser;
let restore;

beforeEach(() => {
  browser = new Window({ url: "https://example.invalid/#zoom" });
  const globals = {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    HTMLElement: browser.HTMLElement,
    Element: browser.Element,
    Node: browser.Node,
    Event: browser.Event,
    MouseEvent: browser.MouseEvent,
    MutationObserver: browser.MutationObserver,
    getComputedStyle: browser.getComputedStyle.bind(browser),
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
    localStorage: browser.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: globalThis.fetch,
  };
  const descriptors = Object.fromEntries(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  restore = () => {
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await browser.happyDOM.close();
  restore();
});

const text = () => document.body.textContent.replace(/\s+/g, " ");
const button = (label) =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === label);

test("a Scaleway profile names its unconfirmed webhook, says it reports no complaints, and registers again", async () => {
  const state = {
    source: "admin",
    revision: 4,
    ready: true,
    activatedAt: "2026-12-01T09:00:00Z",
    active: { provider: "scaleway", from: "brief@example.org" },
    feedback: {
      complaints: false,
      webhook: {
        provider: "scaleway",
        registeredAt: "2026-12-01T09:00:05Z",
        confirmedAt: null,
        lastEventAt: null,
      },
      failure: null,
    },
  };
  const posted = [];
  const api = async (path, options) => {
    if (!options) return Response.json(state);
    posted.push(JSON.parse(options.body));
    return Response.json(state);
  };
  await act(async () => root.render(<EmailSetup api={api} />));
  expect(text()).toContain(
    "Scaleway meldet unzustellbare Adressen an den Server",
  );
  expect(text()).toContain("Scaleway hat das Abo noch nicht bestätigt.");
  expect(text()).toContain("Bisher kam keine Meldung.");
  expect(text()).toContain(
    "Scaleway meldet keine Spam-Beschwerden. Deshalb zählt jeder Klick auf „Abbestellen“ im Mailprogramm als Beschwerde.",
  );
  await act(async () => button("Rückmeldungen neu einrichten").click());
  expect(posted).toEqual([
    { action: "webhook", kind: "main", expectedRevision: 4 },
  ]);
});

test("a Resend profile shows its last report and a failed registration", async () => {
  const state = {
    source: "admin",
    revision: 2,
    ready: true,
    active: { provider: "resend", from: "brief@example.org" },
    feedback: {
      complaints: true,
      webhook: null,
      failure: {
        step: "resend-webhook",
        status: 401,
        at: "2026-12-01T09:00:00Z",
      },
    },
  };
  await act(async () =>
    root.render(<EmailSetup api={async () => Response.json(state)} />),
  );
  expect(text()).toContain("Resend meldet noch nichts an den Server.");
  expect(text()).toContain("Der Schritt „Webhook bei Resend anlegen“ ist am");
  expect(text()).toContain("fehlgeschlagen (401)");
  expect(text()).not.toContain("meldet keine Spam-Beschwerden");
  expect(button("Rückmeldungen einrichten")).toBeDefined();
});

test("the pause banner names each cause and ends the pause", async () => {
  const pause = {
    since: "2026-12-01T10:00:00Z",
    endsAt: "2026-12-02T12:00:00Z",
    causes: [
      { cause: "complaints", complaints: 4, sent: 3500 },
      {
        cause: "bounces",
        mailing: "campaign:7",
        subject: "Aufruf",
        bounces: 2,
        sent: 50,
      },
    ],
  };
  const calls = [];
  let ended = 0;
  const api = async (path, options) => {
    calls.push([path, options.method]);
    return Response.json({ ok: true });
  };
  await act(async () =>
    root.render(
      <CampaignPauseBanner pause={pause} api={api} onEnded={() => ended++} />,
    ),
  );
  expect(text()).toContain("Kampagnen und Treffen-Mails sind pausiert.");
  expect(text()).toContain(
    "In den letzten 7 Tagen kamen 4 Beschwerden über 3.500 Kampagnenmails, mindestens 0,1 %.",
  );
  expect(text()).toContain(
    "2 von 50 Mails der Kampagne „Aufruf“ waren unzustellbar, mindestens 4 %.",
  );
  await act(async () => button("Pause beenden").click());
  expect(calls).toEqual([["/api/admin/email/end-campaign-pause", "POST"]]);
  expect(ended).toBe(1);
});

test("no pause, no banner", async () => {
  await act(async () =>
    root.render(
      <CampaignPauseBanner pause={null} api={null} onEnded={() => {}} />,
    ),
  );
  expect(document.querySelector("section")).toBeNull();
});
