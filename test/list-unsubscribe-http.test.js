// The one-click List-Unsubscribe links on the real server, whose campaign
// provider reports no complaints: each link that ends a subscription counts
// once as a complaint toward the campaign pause, and a link posted again
// counts nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startAdminServer } from "./fixtures/admin-server.js";

let server;
beforeAll(async () => {
  server = await startAdminServer({ env: { REQUIRE_API_TOKEN: "false" } });
}, 120_000);
afterAll(() => server?.stop());

const count = async (sql) => (await server.sql((db) => db.query(sql).get())).n;
const clicks = () =>
  count(
    "SELECT COUNT(*) AS n FROM feedback_events WHERE event_id LIKE 'list-unsubscribe:%'",
  );
const post = (path) => server.request(path, { method: "POST" });

test("a link posted again neither counts again nor starts the campaign pause", async () => {
  const now = new Date().toISOString();
  await server.sql(async (db) => {
    await db
      .query(
        `INSERT INTO signers (name, email, kreisverband, occupation,
           signer_function, state, newsletter, show_publicly, verified,
           created_at, unsubscribe_token, unsubscribe_token_created_at)
         VALUES ('Rosa', 'rosa@verein.example', 'Berlin', '', '', '', 1, 1, 1,
           ?, 'news-token', ?)`,
      )
      .run(now, now);
    await db
      .query(
        `INSERT INTO zoom_registrations (name, email, kreisverband,
           delegierter, created_at, unsubscribe_token)
         VALUES ('Karl', 'karl@verein.example', 'Berlin', 0, ?, 'zoom-token')`,
      )
      .run(now);
  });

  for (let i = 0; i < 3; i++)
    expect((await post("/api/unsubscribe/news-token/opt-out")).status).toBe(200);
  expect(await clicks()).toBe(1);
  expect((await post("/api/unsubscribe/no-such-token/opt-out")).status).toBe(
    404,
  );

  for (let i = 0; i < 3; i++)
    expect((await post("/api/zoom-abmelden/zoom-token/opt-out")).status).toBe(
      200,
    );
  expect(await clicks()).toBe(2);
  expect(
    await count(
      "SELECT COUNT(*) AS n FROM app_settings WHERE key = 'feedback:campaign-pause'",
    ),
  ).toBe(0);
}, 60_000);
