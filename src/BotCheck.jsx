// The bot check above the sign button: ALTCHA's proof-of-work or Cloudflare
// Turnstile, whichever the page's config names (server/bot-check.js). Nothing
// loads before someone starts the form, so a visitor who only reads the
// letter sends nothing to Cloudflare.
import { useCallback, useEffect, useRef, useState } from "react";

// The server holds a sign-up sent less than 3 seconds after its challenge
// (FAST_FORM_MS in server/signup-guard.js). A person who sends again right
// after an error waits out the rest, with a little room for the clock.
const READY_AFTER_MS = 3200;
// How long a sent form waits for an answer still being worked out. Without
// one the sign-up still goes in, and its mail is held for the team.
const ANSWER_WAIT_MS = 20_000;
const TURNSTILE_SCRIPT =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const FIELDS = { pow: "altcha", turnstile: "turnstile" };

const loading = new Map();
function load(tag, attrs) {
  const url = attrs.src || attrs.href;
  if (!loading.has(url))
    loading.set(
      url,
      new Promise((resolve, reject) => {
        const el = Object.assign(document.createElement(tag), attrs);
        el.onload = resolve;
        el.onerror = () => {
          loading.delete(url);
          el.remove();
          reject(new Error(`${url} did not load`));
        };
        document.head.append(el);
      }),
    );
  return loading.get(url);
}

// Cloudflare's Turnstile script, once per page. The admin's key check
// (src/AbuseSettings.jsx) loads it too.
export const loadTurnstile = () => load("script", { src: TURNSTILE_SCRIPT });

async function loadWidget({ widget }, strings, lang, onFetched) {
  await Promise.all([
    ...widget.css.map((href) => load("link", { rel: "stylesheet", href })),
    load("script", { type: "module", src: widget.script }),
  ]);
  const { $altcha } = globalThis;
  $altcha.i18n.set(lang, { ...$altcha.i18n.get("en"), ...strings });
  $altcha.defaults.set({
    hideLogo: true,
    hideFooter: true,
    humanInteractionSignature: false,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      onFetched();
      return response;
    },
  });
}

// `botCheck` is the page config's { kind, siteKey?, widget }, or null where
// the form sends without one, as in the admin's preview. `start` loads the
// check, `take` resolves to the body fields of an answer once there is one,
// and `renew` gets the next answer after a send used this one.
export function useBotCheck(botCheck, { strings, lang }) {
  const [started, setStarted] = useState(false);
  const [ready, setReady] = useState(false);
  const answer = useRef(null);
  const waiting = useRef(new Set());
  const issuedAt = useRef(0);
  const widget = useRef(null);
  const turnstile = useRef(null);

  const settle = useCallback((value, at = Date.now()) => {
    answer.current = value ? { value, readyAt: at + READY_AFTER_MS } : null;
    if (!value) return;
    for (const resolve of waiting.current) resolve();
    waiting.current.clear();
  }, []);

  const start = useCallback(() => {
    if (botCheck) setStarted(true);
  }, [botCheck]);

  useEffect(() => {
    if (!started) return;
    let gone = false;
    const loaded =
      botCheck.kind === "pow"
        ? loadWidget(botCheck, strings, lang, () => {
            issuedAt.current = Date.now();
          })
        : loadTurnstile();
    loaded
      .then(() => !gone && setReady(true))
      // A blocked script leaves the form without a check: the sign-up still
      // goes in and its mail waits for the team.
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [started]);

  // ALTCHA solves as soon as it is on the page, and again when a challenge
  // runs out. Its events carry the answer.
  const widgetRef = useCallback(
    (el) => {
      widget.current = el;
      if (!el) return;
      el.addEventListener("statechange", ({ detail }) =>
        settle(
          detail.state === "verified" ? detail.payload : null,
          issuedAt.current,
        ),
      );
      el.addEventListener("expired", () => el.verify());
    },
    [settle],
  );

  const turnstileRef = useCallback(
    (el) => {
      if (!el || turnstile.current != null) return;
      turnstile.current = window.turnstile.render(el, {
        sitekey: botCheck.siteKey,
        action: "sign",
        language: lang,
        size: "flexible",
        callback: (token) => settle(token),
        "expired-callback": () => settle(null),
        "error-callback": () => settle(null),
      });
    },
    [botCheck, lang, settle],
  );

  const take = useCallback(async () => {
    if (!botCheck) return {};
    start();
    if (!answer.current)
      await new Promise((resolve) => {
        waiting.current.add(resolve);
        setTimeout(resolve, ANSWER_WAIT_MS);
      });
    const current = answer.current;
    if (!current) return {};
    const wait = current.readyAt - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return { [FIELDS[botCheck.kind]]: current.value };
  }, [botCheck, start]);

  const renew = useCallback(() => {
    settle(null);
    if (widget.current) {
      widget.current.reset();
      widget.current.verify();
    }
    if (turnstile.current != null) window.turnstile.reset(turnstile.current);
  }, [settle]);

  const element = botCheck && (
    <div className={`bot-check bot-check--${botCheck.kind}`}>
      {ready &&
        (botCheck.kind === "pow" ? (
          <altcha-widget
            ref={widgetRef}
            challenge="/api/bot-check/challenge"
            auto="onload"
            language={lang}
          />
        ) : (
          <div ref={turnstileRef} />
        ))}
    </div>
  );

  return { start, take, renew, element };
}
