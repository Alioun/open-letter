// Preload for the HTTP test of the providers' webhooks: a Resend API that
// takes every mail, writes it to `messages.jsonl` in WEBHOOK_FIXTURE_DIR
// with the id it gave it, and answers a webhook registration with the
// throwaway signing secret WEBHOOK_FIXTURE_SECRET.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.WEBHOOK_FIXTURE_DIR;
if (!dir?.startsWith("/tmp/") && !dir?.startsWith("/var/folders/"))
  throw new Error("Only for the HTTP test fixture");

const otherFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input?.url || input));
  if (url.origin !== "https://api.resend.com") return otherFetch(input, init);
  const body = JSON.parse(init.body || "{}");
  if (url.pathname === "/webhooks") {
    appendFileSync(join(dir, "webhooks.jsonl"), JSON.stringify(body) + "\n");
    return Response.json({
      object: "webhook",
      id: "wh_fixture",
      signing_secret: process.env.WEBHOOK_FIXTURE_SECRET,
    });
  }
  const id = crypto.randomUUID();
  const to = Array.isArray(body.to) ? body.to[0] : body.to;
  appendFileSync(
    join(dir, "messages.jsonl"),
    JSON.stringify({ id, to, subject: body.subject }) + "\n",
  );
  return Response.json({ id });
};
