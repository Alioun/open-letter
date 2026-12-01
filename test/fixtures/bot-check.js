// Answers to the sign form's proof-of-work, solved here rather than in a
// browser. The challenge is the server's own (server/bot-check.js), signed
// with `secret` (the HTTP fixture's ALTCHA_HMAC_SECRET, or this process's
// key), issued a minute ago unless `issuedAt` says otherwise, and as cheap
// as a challenge can be.
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { createPowChallenge } from "../../server/bot-check.js";

export const ALTCHA_FIXTURE_SECRET = "http-fixture-altcha-secret";

// The body field a sign-up to the HTTP fixture's server passes with.
export const solvedForServer = async () => ({
  altcha: await powAnswer({ secret: ALTCHA_FIXTURE_SECRET }),
});

export async function powAnswer({
  issuedAt = new Date(Date.now() - 60_000),
  secret,
} = {}) {
  const challenge = await createPowChallenge({ now: issuedAt, cost: 1, secret });
  const solution = await solveChallenge({ challenge, deriveKey });
  const payload = {
    challenge: { parameters: challenge.parameters, signature: challenge.signature },
    solution,
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}
