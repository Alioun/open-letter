// Preload for a test server: Cloudflare's siteverify answered inside the
// server process, so no test reaches Cloudflare.
//
//   pass-…                      passes for this server's host and the action
//                               "sign", with any secret
//   slow-…                      passes the same way after 3.1 seconds, issued
//                               the moment siteverify was asked
//   widget:<siteKey>:<action>   what a widget with that site key gets in the
//                               browser: passes for this server's host and
//                               that action when the secret is
//                               `<siteKey>-secret`, the same widget's
//
// Any other token, or a widget token checked with another widget's secret,
// is one Cloudflare calls invalid.
const realFetch = globalThis.fetch;
const passed = (action, issuedAt = Date.now() - 60_000) =>
  Response.json({
    success: true,
    challenge_ts: new Date(issuedAt).toISOString(),
    hostname: "127.0.0.1",
    action,
    "error-codes": [],
  });
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://challenges.cloudflare.com/"))
    return realFetch(url, init);
  const { response, secret } = JSON.parse(init.body);
  if (response.startsWith("pass-")) return passed("sign");
  if (response.startsWith("slow-")) {
    const asked = Date.now();
    await Bun.sleep(3100);
    return passed("sign", asked);
  }
  const [kind, siteKey, action] = response.split(":");
  if (kind === "widget" && secret === `${siteKey}-secret`)
    return passed(action);
  return Response.json({
    success: false,
    "error-codes": ["invalid-input-response"],
  });
};
