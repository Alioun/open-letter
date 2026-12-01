// A letter that ships no deletion template still sends the deletion mail, in
// the person's language. Without it, every deletion request failed its job
// with a TypeError on `rendered.subject`.
import { test, expect, beforeAll } from "bun:test";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let out;

beforeAll(() => {
  const run = Bun.spawnSync(
    [process.execPath, "./test/fixtures/no-deletion-template.js"],
    { cwd: root, env: { ...process.env, LETTER_CONFIG: "example" } },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  out = JSON.parse(run.stdout.toString().trim().split("\n").pop());
});

test("the deletion mail falls back to the built-in text per language", () => {
  expect(out.de.subject).toBe("Lösche deine Unterschrift");
  expect(out.de.html).toContain('href="https://example.org/api/delete/t"');
  expect(out.de.html).toContain("24 Stunden");
  expect(out.en.subject).toBe("Delete your signature");
  expect(out.en.html).toContain("valid for 24 hours");
});

test("a mail without any template fails with its name", () => {
  expect(out.unknown).toBe('No email template "no_such_mail" for language en');
});
