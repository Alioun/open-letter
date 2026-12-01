// Child process for test/email-templates.test.js: a letter that ships no
// deletion template renders the built-in one, and an unknown slug fails with
// its name. Prints one JSON line.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import letter from "../../config/letters/example/index.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = mkdtempSync(join(tmpdir(), "open-letter-templates-test-"));
process.env.DATABASE_PATH = join(tmp, "test.db");
process.env.DATABASE_ENCRYPTION_KEY = "test-encryption-key-123";
process.env.BACKUP_ENCRYPTION_KEY = "test-encryption-key-123";
process.env.HONKER_EXTENSION_PATH ??= join(
  repoRoot,
  process.platform === "darwin"
    ? "vendor/libhonker_ext.dylib"
    : "vendor/libhonker_ext.so",
);

delete letter.email.templates.deletion;
letter.features = { ...letter.features, multiLanguage: true };
letter.brand = { ...letter.brand, lang: "de" };
letter.languages = ["de", "en"];

const { db } = await import("../../db/connection.js");
await db.run(readFileSync(join(repoRoot, "db/schema.sql"), "utf-8"));
const { renderTemplateBySlug } = await import("../../server/email.js");

const vars = { deleteUrl: "https://example.org/api/delete/t" };
let unknown = null;
try {
  await renderTemplateBySlug("no_such_mail", vars, "en");
} catch (err) {
  unknown = err.message;
}
console.log(
  JSON.stringify({
    de: await renderTemplateBySlug("deletion", vars),
    en: await renderTemplateBySlug("deletion", vars, "en"),
    unknown,
  }),
);
rmSync(tmp, { recursive: true, force: true });
process.exit(0);
