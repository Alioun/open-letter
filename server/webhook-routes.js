// The public endpoints the mail providers post to: /api/webhooks/resend and
// /api/webhooks/scaleway. A request whose signature does not check out gets
// 401 and changes nothing. A checked event goes to `apply`
// (server/feedback.js) and moves the "last event" time in the settings.
import { normalizeResend, normalizeScaleway } from "./feedback.js";
import { subscribeUrl, verifySns, verifySvix } from "./webhooks.js";

const MAX_BODY = 256 * 1024;

const answer = (status) =>
  new Response(status === 200 ? "ok" : null, { status });

async function readBody(req) {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_BODY) return null;
  const body = await req.text();
  return body.length > MAX_BODY ? null : body;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// `managers`: the email managers whose webhooks may post (main first).
// `apply(event)`: applies one feedback event. `confirm(url)`: opens a
// Topics and Events subscription's confirmation URL.
export function createWebhookHandlers({
  managers,
  apply,
  confirm = (url) =>
    fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) }),
  verify = { sns: verifySns, svix: verifySvix },
  now = () => new Date(),
}) {
  return {
    async resend(req) {
      const body = await readBody(req);
      if (body === null) return answer(413);
      const manager = managers.find((m) =>
        verify.svix(req.headers, body, m.webhookSecrets, now()),
      );
      if (!manager) return answer(401);
      const parsed = parse(body);
      if (!parsed) return answer(400);
      const event = normalizeResend(parsed, req.headers.get("svix-id"));
      if (event) await apply(event);
      await manager.noteWebhook({ lastEventAt: now().toISOString() });
      return answer(200);
    },

    async scaleway(req) {
      const body = await readBody(req);
      if (body === null) return answer(413);
      const message = parse(body);
      const manager = managers.find((m) => m.webhookTopics.length);
      if (
        !manager ||
        !(await verify.sns(message, manager.webhookTopics, { now: now() }))
      )
        return answer(401);
      if (message.Type === "SubscriptionConfirmation") {
        const url = subscribeUrl(message.SubscribeURL);
        if (!url) return answer(400);
        const response = await confirm(url.href);
        if (!response.ok) return answer(502);
        await manager.noteWebhook({ confirmedAt: now().toISOString() });
        return answer(200);
      }
      if (message.Type !== "Notification") return answer(200);
      const tem = parse(message.Message);
      const event = tem && normalizeScaleway(tem);
      if (event) await apply(event);
      await manager.noteWebhook({ lastEventAt: now().toISOString() });
      return answer(200);
    },
  };
}
