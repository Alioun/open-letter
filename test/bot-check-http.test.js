// The bot check as the sign form and the admin meet it: a solved challenge
// sends, a missing or too quick answer holds, a used one asks the person to
// send again, and Turnstile, once chosen, changes the page's CSP and config.
// Cloudflare is answered by test/fixtures/turnstile-stub.js.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ADMIN_PATH, startAdminServer } from "./fixtures/admin-server.js";
import {
  ALTCHA_FIXTURE_SECRET,
  powAnswer,
} from "./fixtures/bot-check.js";
import { uiDefaults } from "../config/ui.js";
import { signupIp, solvePowAnswers } from "../loadtest/pow-answers.js";

let server;
let token;
beforeAll(async () => {
  server = await startAdminServer({
    env: { REQUIRE_API_TOKEN: "false", TRUST_PROXY: "true" },
    preload: ["./test/fixtures/turnstile-stub.js"],
  });
  token = await server.login();
}, 120_000);
afterAll(() => server?.stop());

let addresses = 0;
const sign = (email, answer = {}) =>
  server.request("/api/sign", {
    method: "POST",
    headers: { "X-Forwarded-For": `198.51.${++addresses}.1` },
    body: { name: "Rosa Beispiel", email, agree: true, ...answer },
  });
const solved = async (issuedAt) => ({
  altcha: await powAnswer({ secret: ALTCHA_FIXTURE_SECRET, issuedAt }),
});
const query = (sql, ...params) =>
  server.sql((db) => db.query(sql).all(...params));
const outcome = async (email) =>
  (
    await query(
      "SELECT held_reason AS reason, held_group AS grp FROM signers WHERE email = ?",
      email,
    )
  )[0];
const settings = (body) =>
  server.request("/api/admin/abuse-settings", {
    method: "POST",
    token,
    body,
  });

test("the form fetches a fresh challenge, never from a cache", async () => {
  const response = await server.request("/api/bot-check/challenge");
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const challenge = await response.json();
  expect(challenge.parameters.algorithm).toBe("PBKDF2/SHA-256");
  expect(challenge.signature).toMatch(/^[0-9a-f]{64}$/);
});

test("a solved challenge sends, and the same answer again asks the person to send the form again", async () => {
  const answer = await solved();
  const sent = await sign("rosa@verein.de", answer);
  expect(sent.status).toBe(200);
  expect(await outcome("rosa@verein.de")).toEqual({ reason: null, grp: null });

  const again = await sign("karl@verein.de", answer);
  expect(again.status).toBe(400);
  expect((await again.json()).error).toBe(uiDefaults("en").errors.botCheckFailed);
  expect(
    await query("SELECT 1 FROM signers WHERE email = 'karl@verein.de'"),
  ).toEqual([]);
  expect(
    await query(
      "SELECT event, reason FROM signup_log WHERE domain = 'verein.de' ORDER BY id",
    ),
  ).toEqual([
    { event: "mailed", reason: null },
    { event: "bot-fail", reason: "reused" },
  ]);
});

test("the load test's answers, solved from the app's own challenges, send once 3 seconds old", async () => {
  const { answers } = await solvePowAnswers(server.origin, 2);
  await Bun.sleep(3100);
  for (const [n, altcha] of answers.entries()) {
    const email = `last-${n}@lasttest.de`;
    const sent = await server.request("/api/sign", {
      method: "POST",
      headers: { "X-Forwarded-For": signupIp(n) },
      body: { name: "Last Test", email, agree: true, altcha },
    });
    expect(sent.status).toBe(200);
    expect(await outcome(email)).toEqual({ reason: null, grp: null });
  }
  expect(
    await query(
      "SELECT event, reason FROM signup_log WHERE domain = 'lasttest.de'",
    ),
  ).toEqual([
    { event: "mailed", reason: null },
    { event: "mailed", reason: null },
  ]);
});

test("a sign-up without an answer, or within 3 seconds of its challenge, is stored and held", async () => {
  expect((await sign("ohne@gewerkschaft.de")).status).toBe(200);
  expect(await outcome("ohne@gewerkschaft.de")).toEqual({
    reason: "bot-noanswer",
    grp: "bot",
  });
  const quick = await solved(new Date(Date.now() - 1000));
  expect((await sign("schnell@gewerkschaft.de", quick)).status).toBe(200);
  expect(await outcome("schnell@gewerkschaft.de")).toEqual({
    reason: "fast-form",
    grp: "bot",
  });
});

test("challenges are limited to 30 per network in 15 minutes, an IPv6 /64 counting as one", async () => {
  const challenge = (address) =>
    server.request("/api/bot-check/challenge", {
      headers: { "X-Forwarded-For": address },
    });
  for (let n = 1; n <= 30; n++)
    expect((await challenge(`2001:db8:5:6::${n.toString(16)}`)).status).toBe(
      200,
    );
  expect((await challenge("2001:db8:5:6::ffff")).status).toBe(429);
  expect((await challenge("2001:db8:5:7::1")).status).toBe(200);
});

test("a malformed proof-of-work answer asks the person to send again", async () => {
  const answer = JSON.parse(
    Buffer.from((await solved()).altcha, "base64").toString("utf8"),
  );
  answer.challenge.signature = { length: 64 };
  const response = await sign("kaputt@verein.de", {
    altcha: Buffer.from(JSON.stringify(answer)).toString("base64"),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe(
    uiDefaults("en").errors.botCheckFailed,
  );
});

// What the admin's browser gets from a Turnstile widget with `siteKey` for
// the key check (the stub's convention), and that widget's secret.
const keyCheckToken = (siteKey) => `widget:${siteKey}:key-check`;
const siteKey = "0x4AAAAAAAfixture-site";
const secret = `${siteKey}-secret`;

test("choosing Turnstile checks the pasted keys once, keeps the secret to itself, and opens the CSP to Cloudflare only while chosen", async () => {
  const csp = async () =>
    (await server.request("/")).headers.get("Content-Security-Policy");
  expect(await csp()).not.toContain("challenges.cloudflare.com");

  const missing = await settings({ botCheck: "turnstile" });
  expect(missing.status).toBe(400);
  expect((await missing.json()).error).toMatch(/fehlen die Schlüssel/);

  // The admin page may load the widget that checks pasted keys.
  const adminPolicy = (await server.request(`/${ADMIN_PATH}`)).headers.get(
    "Content-Security-Policy",
  );
  expect(adminPolicy).toMatch(
    /script-src [^;]*https:\/\/challenges\.cloudflare\.com/,
  );
  expect(adminPolicy).toMatch(
    /frame-src [^;]*https:\/\/challenges\.cloudflare\.com/,
  );

  // A site key and a secret of two different widgets are no pair: the token
  // the site key's widget got does not pass with the other secret.
  const otherSite = "0x4AAAAAAAother-site";
  const mismatched = await settings({
    botCheck: "turnstile",
    turnstile: { siteKey: otherSite, secret, token: keyCheckToken(otherSite) },
  });
  expect(mismatched.status).toBe(400);
  expect((await mismatched.json()).error).toMatch(/gehören nicht zusammen/);
  const noToken = await settings({
    botCheck: "turnstile",
    turnstile: { siteKey, secret },
  });
  expect(noToken.status).toBe(400);
  // A token the sign form got names the action "sign", not the key check.
  const signToken = await settings({
    botCheck: "turnstile",
    turnstile: { siteKey, secret, token: "pass-key-check" },
  });
  expect(signToken.status).toBe(400);
  const unsaved = await server.request("/api/admin/abuse-settings", { token });
  expect((await unsaved.json()).turnstile.source).toBeNull();

  const saved = await settings({
    botCheck: "turnstile",
    turnstile: { siteKey, secret, token: keyCheckToken(siteKey) },
  });
  expect(saved.status).toBe(200);
  const view = await saved.json();
  expect(view.settings.botCheck).toBe("turnstile");
  expect(view.turnstile).toEqual({
    siteKey: "0x4AAAAAAAfixture-site",
    source: "admin",
    hasSecret: true,
  });
  expect(view.changed).toBe(2);
  const read = await server.request("/api/admin/abuse-settings", { token });
  expect(await read.text()).not.toContain(secret);
  expect(
    await query(
      "SELECT count FROM admin_actions WHERE action = 'settings.abuse' ORDER BY rowid DESC LIMIT 1",
    ),
  ).toEqual([{ count: 2 }]);

  const page = await server.request("/");
  const policy = page.headers.get("Content-Security-Policy");
  expect(policy).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
  expect(policy).toMatch(/frame-src [^;]*https:\/\/challenges\.cloudflare\.com/);
  const html = await page.text();
  expect(html).toContain('"kind":"turnstile"');
  expect(html).toContain("0x4AAAAAAAfixture-site");
  expect(html).not.toContain(secret);
  expect((await server.request("/api/bot-check/challenge")).status).toBe(404);

  // A Turnstile token passes once; the proof-of-work answer is none now.
  expect((await sign("token@partei.de", { turnstile: "pass-1" })).status).toBe(
    200,
  );
  expect(await outcome("token@partei.de")).toEqual({ reason: null, grp: null });
  expect((await sign("alt@partei.de", await solved())).status).toBe(200);
  expect(await outcome("alt@partei.de")).toEqual({
    reason: "bot-noanswer",
    grp: "bot",
  });
  expect((await sign("wieder@partei.de", { turnstile: "pass-1" })).status).toBe(
    400,
  );

  expect((await settings({ botCheck: null })).status).toBe(200);
  expect(await csp()).not.toContain("challenges.cloudflare.com");
});

test("a form sent within 3 seconds of its challenge holds however long Cloudflare takes to answer", async () => {
  const chosen = await settings({
    botCheck: "turnstile",
    turnstile: { siteKey, secret, token: keyCheckToken(siteKey) },
  });
  expect(chosen.status).toBe(200);
  try {
    // Issued the moment the server asks Cloudflare, answered 3.1 s later.
    expect((await sign("langsam@partei.de", { turnstile: "slow-1" })).status).toBe(
      200,
    );
    expect(await outcome("langsam@partei.de")).toEqual({
      reason: "fast-form",
      grp: "bot",
    });
  } finally {
    await settings({ botCheck: null });
  }
}, 20_000);
