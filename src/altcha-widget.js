// ALTCHA's proof-of-work widget, which the sign form loads once someone
// starts it while proof-of-work is the bot check. The external build has no
// inline workers, so the CSP needs no blob: source: its one worker is a file
// of its own on this server (server/frontend.js names it ALTCHA_WORKER_URL).
/* global ALTCHA_WORKER_URL */
import "altcha/external";
import "altcha/altcha.css";

globalThis.$altcha.algorithms.set(
  "PBKDF2/SHA-256",
  () => new Worker(ALTCHA_WORKER_URL),
);
