// The held queue as the admin page calls it: the review, release and discard
// of one group, the sign-up log, and the admin's own resend of a held one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startAdminServer } from "./fixtures/admin-server.js";
import { solvedForServer } from "./fixtures/bot-check.js";

let server;
let token;
beforeAll(async () => {
  // Behind a proxy, so each sign-up comes from an address of its own.
  server = await startAdminServer({
    env: { REQUIRE_API_TOKEN: "false", TRUST_PROXY: "true" },
  });
  token = await server.login();
}, 120_000);
afterAll(() => server?.stop());

let addresses = 0;
const sign = async (email) =>
  server.request("/api/sign", {
    method: "POST",
    headers: { "X-Forwarded-For": `198.18.${++addresses}.1` },
    body: {
      name: "Rosa Beispiel",
      email,
      agree: true,
      ...(await solvedForServer()),
    },
  });
const call = (path, options = {}) =>
  server.request(path, { token, ...options });
const post = (path, body) => call(path, { method: "POST", body });
const query = (sql, ...params) =>
  server.sql((db) => db.query(sql).all(...params));

// Five mails go out to `domain` within the hour, the sixth is held.
async function holdOne(domain) {
  for (let n = 1; n <= 6; n++)
    expect((await sign(`mdb${n}@${domain}`)).status).toBe(200);
  const queue = await (await call("/api/admin/held")).json();
  return queue.groups.find((group) => group.key === `domain:${domain}`);
}

test("every route of the queue needs a session", async () => {
  for (const [path, method] of [
    ["/api/admin/held", "GET"],
    ["/api/admin/held/release", "POST"],
    ["/api/admin/held/discard", "POST"],
    ["/api/admin/signup-log", "GET"],
  ])
    expect(
      (
        await server.request(path, {
          method,
          ...(method === "POST" && { body: {} }),
        })
      ).status,
    ).toBe(401);
});

test("a released group gets its mail queued now, kept a day, and the admin log names it", async () => {
  const group = await holdOne("landtag.de");
  expect(group).toMatchObject({ count: 1, label: "landtag.de", sent: 5 });

  const [{ id }] = await query(
    "SELECT id FROM signers WHERE email = 'mdb6@landtag.de'",
  );
  const resend = await post(`/api/admin/signers/${id}/resend-confirmation`);
  expect(resend.status).toBe(409);

  const before = await query(
    "SELECT COUNT(*) AS n FROM _honker_live WHERE queue = 'emails'",
  );
  const released = await post("/api/admin/held/release", {
    group: group.key,
    through: group.through,
  });
  expect(released.status).toBe(200);
  const body = await released.json();
  expect(body.count).toBe(1);
  expect(Math.abs(Date.parse(body.lastSendAt) - Date.now())).toBeLessThan(
    10_000,
  );

  const jobs = await query(
    `SELECT payload, run_at - unixepoch() AS wait, expires_at - unixepoch() AS kept
     FROM _honker_live WHERE queue = 'emails' ORDER BY id DESC LIMIT 1`,
  );
  expect(JSON.parse(jobs[0].payload)).toMatchObject({
    kind: "verification",
    signerId: id,
  });
  expect(jobs[0].wait).toBeLessThanOrEqual(1);
  expect(jobs[0].kept).toBeGreaterThan(23 * 3600);
  expect(
    (
      await query(
        "SELECT COUNT(*) AS n FROM _honker_live WHERE queue = 'emails'",
      )
    )[0].n,
  ).toBe(before[0].n + 1);

  const { actions } = await (await call("/api/admin/actions")).json();
  expect(actions[0]).toMatchObject({
    action: "held.release",
    count: 1,
    detail: { group: "domain:landtag.de" },
  });

  // Decided once: the same group has nothing left.
  expect(
    (
      await post("/api/admin/held/release", {
        group: group.key,
        through: group.through,
      })
    ).status,
  ).toBe(404);
});

test("a discarded group's sign-ups are gone and nothing is queued for them", async () => {
  const group = await holdOne("bundestag.de");
  const discarded = await post("/api/admin/held/discard", {
    group: group.key,
    through: group.through,
  });
  expect(discarded.status).toBe(200);
  expect(await discarded.json()).toEqual({ count: 1 });
  expect(
    await query("SELECT 1 FROM signers WHERE email = 'mdb6@bundestag.de'"),
  ).toEqual([]);
  const { actions } = await (await call("/api/admin/actions")).json();
  expect(actions[0]).toMatchObject({
    action: "held.discard",
    count: 1,
    detail: { group: "domain:bundestag.de" },
  });
  expect(
    (await (await call("/api/admin/held")).json()).groups.some(
      (entry) => entry.key === group.key,
    ),
  ).toBe(false);
});

test("a decision without a group or a time is refused", async () => {
  expect((await post("/api/admin/held/discard", { group: "x" })).status).toBe(
    400,
  );
  expect(
    (await post("/api/admin/held/release", { through: "2026-12-01" })).status,
  ).toBe(400);
});

test("a decision with an empty group is refused and leaves every group held", async () => {
  await holdOne("kreistag.de");
  await holdOne("stadtrat.de");
  for (const path of ["/api/admin/held/discard", "/api/admin/held/release"])
    expect(
      (await post(path, { group: "", through: "2000-01-01" })).status,
    ).toBe(400);
  const queue = await (await call("/api/admin/held")).json();
  expect(queue.groups.map((group) => [group.key, group.count])).toEqual([
    ["domain:kreistag.de", 1],
    ["domain:stadtrat.de", 1],
  ]);
});

test("the sign-up log shows time, event, domain and short hashes, no address", async () => {
  const response = await call("/api/admin/signup-log");
  expect(response.status).toBe(200);
  const log = await response.json();
  expect(log.days).toBe(7);
  expect(log.total).toBeGreaterThan(10);
  expect(log.rows[0]).toMatchObject({ event: expect.any(String) });
  const released = log.rows.find((row) => row.event === "released");
  expect(released).toMatchObject({ domain: "landtag.de", network: null });
  const mailed = log.rows.find((row) => row.event === "mailed");
  expect(mailed.network).toMatch(/^[0-9a-f]{4}$/);
  expect(mailed.agent).toMatch(/^[0-9a-f]{4}$/);
  expect(JSON.stringify(log)).not.toContain("@");
  expect(JSON.stringify(log)).not.toContain("198.18.");
});
