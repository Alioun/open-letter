// The bot check: which answers pass, which fail, which count as none, and
// what the proof-of-work costs. Turnstile's siteverify is stubbed: no test
// reaches Cloudflare.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { db, resetDb } from "./helpers.js";
import {
  BOT_CHECKS,
  POW_RAISED_FACTOR,
  checkTurnstileKeys,
  getTurnstileKeys,
  powRaisedUntil,
  purgeUsedBotChecks,
  saveTurnstileKeys,
  verifyBotCheck,
} from "../server/bot-check.js";
import { recordSignupEvent } from "../db/signup-log.js";
import { powAnswer } from "./fixtures/bot-check.js";

const MINUTE = 60_000;
const settings = { botCheck: "pow", powCost: 5000 };
const ctx = (extra = {}) => ({
  db,
  now: new Date(),
  settings,
  hostname: "letter.example",
  ip: "203.0.113.5",
  ...extra,
});
const decode = (answer) =>
  JSON.parse(Buffer.from(answer, "base64").toString("utf8"));
const encode = (payload) =>
  Buffer.from(JSON.stringify(payload)).toString("base64");

beforeEach(resetDb);

test("a solved challenge passes once, with the time it was issued", async () => {
  const issuedAt = new Date(Date.now() - 5 * MINUTE);
  const answer = await powAnswer({ issuedAt });
  expect(await BOT_CHECKS.pow.verify(answer, ctx())).toEqual({
    outcome: "pass",
    issuedAt,
  });
  expect(await BOT_CHECKS.pow.verify(answer, ctx())).toEqual({
    outcome: "fail",
    reason: "reused",
  });
});

test("a missing answer is none, and a wrong, foreign or run-out one fails", async () => {
  expect(await BOT_CHECKS.pow.verify(undefined, ctx())).toEqual({
    outcome: "no-answer",
  });
  expect(await BOT_CHECKS.pow.verify("", ctx())).toEqual({
    outcome: "no-answer",
  });
  expect(await BOT_CHECKS.pow.verify("not base64 json", ctx())).toMatchObject(
    { outcome: "fail", reason: "invalid" },
  );
  // The widget's test mode answers without solving anything.
  const testMode = encode({ challenge: null, solution: null, test: true });
  expect(await BOT_CHECKS.pow.verify(testMode, ctx())).toMatchObject({
    outcome: "fail",
  });

  const wrong = decode(await powAnswer());
  wrong.solution.derivedKey = "00".repeat(32);
  expect(await BOT_CHECKS.pow.verify(encode(wrong), ctx())).toMatchObject({
    outcome: "fail",
    reason: "invalid",
  });
  const foreign = await powAnswer({ secret: "someone else's secret" });
  expect(await BOT_CHECKS.pow.verify(foreign, ctx())).toMatchObject({
    outcome: "fail",
    reason: "invalid",
  });
  const old = await powAnswer({ issuedAt: new Date(Date.now() - 31 * MINUTE) });
  expect(await BOT_CHECKS.pow.verify(old, ctx())).toMatchObject({
    outcome: "fail",
    reason: "expired",
  });
});

test("a malformed proof-of-work answer fails like a wrong one and never throws", async () => {
  const good = decode(await powAnswer());
  const withChallenge = (change) => ({
    ...good,
    challenge: { ...good.challenge, ...change },
  });
  const withParameters = (change) =>
    withChallenge({
      parameters: { ...good.challenge.parameters, ...change },
    });
  const malformed = [
    withChallenge({ signature: { length: 64 } }),
    withChallenge({ signature: 7 }),
    withChallenge({ signature: ["a".repeat(64)] }),
    withChallenge({ parameters: [] }),
    withParameters({ nonce: { length: 32 } }),
    withParameters({ salt: 1 }),
    withParameters({ keySignature: { length: 64 } }),
    withParameters({ keyPrefix: null }),
    withParameters({ cost: "1" }),
    withParameters({ expiresAt: "soon" }),
    withParameters({ data: null }),
    withParameters({ data: { issuedAt: "now" } }),
    withParameters({ algorithm: "SCRYPT" }),
    { ...good, solution: { counter: "1", derivedKey: [] } },
    { ...good, solution: "x" },
    [],
    42,
    null,
  ];
  for (const payload of malformed)
    expect(await BOT_CHECKS.pow.verify(encode(payload), ctx())).toEqual({
      outcome: "fail",
      reason: "invalid",
    });
});

test("a used answer is forgotten once it would have run out anyway", async () => {
  await BOT_CHECKS.pow.verify(await powAnswer(), ctx());
  const rows = () => db.query("SELECT * FROM bot_check_used").all();
  expect(await rows()).toHaveLength(1);
  expect(await purgeUsedBotChecks(db)).toBe(0);
  expect(await purgeUsedBotChecks(db, new Date(Date.now() + 30 * MINUTE))).toBe(
    1,
  );
  expect(await rows()).toEqual([]);
});

test("the cost rises 4 times for an hour after a domain, freemail-total or hold-all hold", async () => {
  const now = new Date();
  const cost = async () =>
    (await BOT_CHECKS.pow.challenge({ db, now, settings })).parameters.cost;
  const held = (reason, at) =>
    recordSignupEvent(db, { event: "held", reason, domain: "x.de", at });

  expect(await cost()).toBe(5000);
  // Holds that are not a wave, and a wave over an hour ago, change nothing.
  await held("freemail-domain", new Date(now - 10 * MINUTE));
  await held("bot-noanswer", new Date(now - 10 * MINUTE));
  await held("domain", new Date(now - 61 * MINUTE));
  expect(await cost()).toBe(5000);
  expect(await powRaisedUntil(db, now)).toBeNull();

  for (const reason of ["domain", "freemail-total", "hold-all"]) {
    await resetDb();
    await held(reason, new Date(now - 20 * MINUTE));
    expect(await cost()).toBe(5000 * POW_RAISED_FACTOR);
    expect(await powRaisedUntil(db, now)).toEqual(
      new Date(now.getTime() + 40 * MINUTE),
    );
  }
});

test("a challenge asks for 1,000 to 2,200 attempts and expires in 30 minutes", async () => {
  const now = new Date();
  const challenge = await BOT_CHECKS.pow.challenge({ db, now, settings });
  expect(challenge.parameters).toMatchObject({
    algorithm: "PBKDF2/SHA-256",
    data: { issuedAt: now.getTime() },
    expiresAt: Math.floor((now.getTime() + 30 * MINUTE) / 1000),
  });
  expect(challenge.signature).toMatch(/^[0-9a-f]{64}$/);
  expect(challenge.parameters.keySignature).toMatch(/^[0-9a-f]{64}$/);
});

// Cloudflare's siteverify, answered here. Each test sets `answer`.
const realFetch = globalThis.fetch;
let calls;
let answer;
beforeEach(() => {
  calls = [];
  answer = () => Response.json({ success: false });
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://challenges.cloudflare.com/"))
      throw new Error(`unexpected fetch: ${url}`);
    calls.push(JSON.parse(init.body));
    return answer();
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const turnstileKeys = { siteKey: "0x4AAAAAAAtest", secret: "0x4AAAAAAAsecret" };
const turnstile = (token, extra) =>
  BOT_CHECKS.turnstile.verify(token, ctx({ turnstileKeys, ...extra }));
const verified = (fields = {}) => () =>
  Response.json({
    success: true,
    challenge_ts: "2026-12-01T10:00:00.000Z",
    hostname: "letter.example",
    action: "sign",
    "error-codes": [],
    ...fields,
  });

test("a Turnstile token passes once, checked for host and action", async () => {
  answer = verified();
  expect(await turnstile("token-1")).toEqual({
    outcome: "pass",
    issuedAt: new Date("2026-12-01T10:00:00.000Z"),
  });
  expect(calls[0]).toMatchObject({
    secret: turnstileKeys.secret,
    response: "token-1",
    remoteip: "203.0.113.5",
  });
  // Cloudflare's own check of reuse lags, the server's does not.
  expect(await turnstile("token-1")).toEqual({
    outcome: "fail",
    reason: "reused",
  });
  answer = verified({ hostname: "elsewhere.example" });
  expect(await turnstile("token-2")).toMatchObject({ outcome: "fail" });
  answer = verified({ action: "login" });
  expect(await turnstile("token-3")).toMatchObject({ outcome: "fail" });
});

test("a Turnstile token Cloudflare calls wrong fails, and no answer from Cloudflare holds", async () => {
  for (const code of ["invalid-input-response", "timeout-or-duplicate"]) {
    answer = () => Response.json({ success: false, "error-codes": [code] });
    expect(await turnstile(`bad-${code}`)).toMatchObject({ outcome: "fail" });
  }
  const none = [
    () => Response.json({ success: false, "error-codes": ["internal-error"] }),
    () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] }),
    () => new Response("down", { status: 503 }),
    () => new Response("<html>", { status: 200 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const [n, reply] of none.entries()) {
    answer = reply;
    expect(await turnstile(`token-${n}`)).toMatchObject({
      outcome: "no-answer",
    });
  }
  expect(await turnstile(undefined)).toEqual({ outcome: "no-answer" });
  expect(calls).toHaveLength(7);
});

test("the answer to the check not in use counts as none", async () => {
  const body = { altcha: await powAnswer() };
  await saveTurnstileKeys(db, turnstileKeys);
  const result = await verifyBotCheck(
    body,
    ctx({ settings: { ...settings, botCheck: "turnstile" } }),
  );
  expect(result).toEqual({ outcome: "no-answer" });
  expect(calls).toEqual([]);
  expect(await verifyBotCheck(body, ctx())).toMatchObject({ outcome: "pass" });
});

// The admin's key check: the token a widget with the pasted site key got in
// the admin's browser, verified with the pasted secret.
const keyCheck = (input, hostname = "letter.example") =>
  checkTurnstileKeys(db, input, { hostname });
const pair = { ...turnstileKeys, token: "key-check-token" };

test("pasted Turnstile keys are saved only when the site key's token passes with the secret, on this host", async () => {
  answer = verified({ action: "key-check" });
  expect(await keyCheck(pair)).toEqual(turnstileKeys);
  expect(calls).toEqual([
    expect.objectContaining({
      secret: turnstileKeys.secret,
      response: "key-check-token",
    }),
  ]);

  // A secret left out keeps the saved one, and is checked like a pasted one.
  await saveTurnstileKeys(db, turnstileKeys);
  expect(await getTurnstileKeys(db)).toEqual({
    ...turnstileKeys,
    source: "admin",
  });
  const otherSite = { siteKey: "0x4AAAAAAAother", secret: "", token: "t2" };
  expect(await keyCheck(otherSite)).toEqual({
    siteKey: "0x4AAAAAAAother",
    secret: turnstileKeys.secret,
  });
  expect(calls[1].secret).toBe(turnstileKeys.secret);

  // The secret of another widget: Cloudflare calls the token invalid.
  answer = () =>
    Response.json({ success: false, "error-codes": ["invalid-input-response"] });
  await expect(keyCheck(pair)).rejects.toThrow(/gehören nicht zusammen/);
  answer = () =>
    Response.json({ success: false, "error-codes": ["invalid-input-secret"] });
  await expect(keyCheck(pair)).rejects.toThrow(
    /kennt diesen geheimen Schlüssel nicht/,
  );
  answer = verified({ action: "key-check", hostname: "elsewhere.example" });
  await expect(keyCheck(pair)).rejects.toThrow(/letter\.example/);
  // A token the sign form got is no answer to the key check.
  answer = verified();
  await expect(keyCheck(pair)).rejects.toThrow(/Cloudflare-Prüfung/);
  answer = () => {
    throw new TypeError("fetch failed");
  };
  await expect(keyCheck(pair)).rejects.toThrow(/nicht geantwortet/);

  const asked = calls.length;
  await expect(keyCheck({ ...turnstileKeys, token: "" })).rejects.toThrow(
    /Cloudflare-Prüfung/,
  );
  await expect(keyCheck({ siteKey: "x", secret: "y", token: "t" })).rejects.toThrow(
    /Websiteschlüssel/,
  );
  expect(calls).toHaveLength(asked);
});

test("a used Turnstile token fails while Cloudflare does not answer, and its first use then holds once", async () => {
  answer = verified();
  expect(await turnstile("token-1")).toMatchObject({ outcome: "pass" });
  answer = () => new Response("down", { status: 503 });
  expect(await turnstile("token-1")).toEqual({
    outcome: "fail",
    reason: "reused",
  });

  expect(await turnstile("token-2")).toMatchObject({ outcome: "no-answer" });
  expect(await turnstile("token-2")).toEqual({
    outcome: "fail",
    reason: "reused",
  });
  answer = verified();
  expect(await turnstile("token-2")).toEqual({
    outcome: "fail",
    reason: "reused",
  });
});
