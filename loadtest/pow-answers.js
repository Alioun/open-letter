// Proof-of-work answers for the k6 sign-ups, solved before traffic starts.
// Each comes from a challenge the app issued at its current cost
// (GET /api/bot-check/challenge), fetched from the client address that
// sign-up will use, so the bot check, its per-network challenge limit and
// its one-use record all run as they do for a browser. k6 cannot derive
// PBKDF2 keys fast enough to solve them during the run.
//
// The runner starts this inside the app image, which has altcha-lib, with
// no CPU quota, so the host needs no `bun install`:
//
//   bun loadtest/pow-answers.js http://app:3000 70 > answers.json
import { solveChallenge } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";

// The address k6's sign-up `n` uses (k6/lib.js ipFor and k6/actions.js).
export const signupIp = (n) => {
  const i = 2_000_000 + n;
  return `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
};

// `count` answers, the nth for sign-up n, each the widget's base64 payload,
// and the cost the app issued.
export async function solvePowAnswers(origin, count) {
  const challenges = await Promise.all(
    Array.from({ length: count }, async (_, n) => {
      const response = await fetch(`${origin}/api/bot-check/challenge`, {
        headers: { "X-Forwarded-For": signupIp(n) },
      });
      if (!response.ok) throw new Error(`Challenge ${n}: ${response.status}`);
      return response.json();
    }),
  );
  const costs = new Set(challenges.map((c) => c.parameters.cost));
  if (costs.size !== 1)
    throw new Error(`The app issued mixed costs: ${[...costs].join(", ")}`);
  const answers = await Promise.all(
    challenges.map(async (challenge) => {
      const solution = await solveChallenge({ challenge, deriveKey });
      if (!solution) throw new Error("A challenge had no solution");
      const payload = {
        challenge: {
          parameters: challenge.parameters,
          signature: challenge.signature,
        },
        solution,
      };
      return Buffer.from(JSON.stringify(payload)).toString("base64");
    }),
  );
  return { cost: [...costs][0], answers };
}

if (import.meta.main) {
  const [origin, count] = process.argv.slice(2);
  console.log(JSON.stringify(await solvePowAnswers(origin, Number(count))));
}
