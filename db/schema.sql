-- SQLite (SQLCipher) schema for diaetendeckel.
--
-- Notes on the Postgres → SQLite translation:
--   SERIAL PRIMARY KEY      -> INTEGER PRIMARY KEY AUTOINCREMENT
--   BOOLEAN                 -> INTEGER (0/1)
--   TIMESTAMPTZ             -> TEXT (ISO-8601 UTC, e.g. 2026-06-09T12:34:56.789Z)
--   DEFAULT NOW()           -> DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
--   INTEGER[] (arrays)      -> TEXT holding a JSON array (or NULL)
-- The strftime default is chosen so DB-generated timestamps share the exact
-- same format as JavaScript `new Date().toISOString()`, keeping lexicographic
-- comparisons (`created_at > ?`) correct.
--
-- SQLite has no `ALTER TABLE ADD COLUMN IF NOT EXISTS`, so every column lives in
-- the consolidated CREATE TABLE below. `CREATE TABLE/INDEX IF NOT EXISTS` keeps
-- the file idempotent across restarts.

CREATE TABLE IF NOT EXISTS signers (
  id                            INTEGER PRIMARY KEY AUTOINCREMENT,
  name                          TEXT NOT NULL,
  -- NULL only for a first signer the team added by hand in the admin: such
  -- an entry has no address, so nothing can ever be mailed to it (see the
  -- CHECK below).
  email                         TEXT UNIQUE,
  kreisverband                  TEXT DEFAULT '',
  occupation                    TEXT DEFAULT '',
  signer_function               TEXT NOT NULL DEFAULT '',
  state                         TEXT DEFAULT '',
  newsletter                    INTEGER NOT NULL DEFAULT 0,
  show_publicly                 INTEGER NOT NULL DEFAULT 1,
  show_signer_details            INTEGER CHECK(show_signer_details IN (0, 1)),
  verified                      INTEGER NOT NULL DEFAULT 0,
  verification_token            TEXT UNIQUE,
  -- The two clocks of an unconfirmed sign-up. token_expires_at: until when
  -- the link in a confirmation mail that went out works; NULL until the mail
  -- service has taken a mail with the current token. mail_wait_until: until
  -- when the sign-up waits for a confirmation mail that was asked for and has
  -- not gone out; NULL once it has.
  token_expires_at              TEXT,
  mail_wait_until               TEXT,
  -- A sign-up whose confirmation mail a limit held (server/signup-guard.js):
  -- which limit (held_reason), the admin's group for it (held_group, such as
  -- 'domain:bundestag.de' or 'freemail') and since when. NULL when not held.
  -- Holding sets mail_wait_until to held_at plus privacy.heldSignupHours.
  held_reason                   TEXT,
  held_group                    TEXT,
  held_at                       TEXT,
  -- When the last confirmation or "already signed" mail for this address was
  -- queued, for the limit of mails per address and day. A released mail
  -- counts from its planned send time until it goes out, then from then.
  last_signup_mail_at           TEXT,
  -- A released mail that has not gone out: its planned send time. Release
  -- paces new mails after these (server/held-queue.js).
  release_planned_at            TEXT,
  deletion_token                TEXT UNIQUE,
  deletion_token_expires_at     TEXT,
  unsubscribe_token             TEXT UNIQUE,
  unsubscribe_token_created_at  TEXT,
  -- Language the person reads mails and link pages in (NULL = the letter's
  -- default language).
  lang                          TEXT,
  -- Personal invite link (features.inviteLinks). Set on confirmation, so only
  -- verified signers have one. Only the stats token's SHA-256 is stored; the
  -- token itself exists in the invite mail alone. invite_count is the one
  -- aggregate kept about invitees: who signed through whose link isn't stored.
  -- pending_ref holds the inviter's code on an unconfirmed row until confirm
  -- (then NULL) and goes with the row when an unconfirmed sign-up is purged.
  invite_code                   TEXT,
  invite_stats_hash             TEXT,
  invite_show_name              INTEGER NOT NULL DEFAULT 0,
  invite_count                  INTEGER NOT NULL DEFAULT 0,
  pending_ref                   TEXT,
  -- Set when the team switched public display on for someone in the admin:
  -- when they recorded that the person agreed, and their note on how.
  admin_consent_at              TEXT,
  admin_consent_note            TEXT,
  -- Marked as a first signer: the public list labels the name. Where the
  -- name stands is separate (first_signer_pins).
  first_signer                  INTEGER NOT NULL DEFAULT 0 CHECK(first_signer IN (0, 1)),
  created_at                    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (email IS NOT NULL OR (verified = 1 AND newsletter = 0
    AND verification_token IS NULL AND unsubscribe_token IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_signers_verified
  ON signers (verified, created_at DESC);

-- Where a signature stands at the top of the public list (default view only).
CREATE TABLE IF NOT EXISTS first_signer_pins (
  signer_id INTEGER PRIMARY KEY REFERENCES signers(id) ON DELETE CASCADE,
  position INTEGER NOT NULL UNIQUE CHECK(position > 0)
);

-- Every public read filters on `verified = 1 AND show_publicly = 1` and then
-- needs one more column. Without that column in the index SQLite walks the
-- index and fetches each matching row from the table for it. At 100k signers
-- that per-row fetch, not the aggregation, was the entire cost: the signer
-- list's COUNT(*) took 632ms, the three GROUP BY endpoints ~710ms each, and
-- the search scan 664ms. Covering the column each one reads brings them to
-- 8ms, 5-36ms and 27ms respectively, for about 6 MB of index per 100k signers.
--
-- Keep these aligned with the queries in server/db.js: if a public read starts
-- reading another column, it needs to be in the matching index or the fetch
-- comes back.

-- /api/signers: count + the created_at-ordered page.
CREATE INDEX IF NOT EXISTS idx_signers_public
  ON signers (verified, show_publicly, created_at);

-- /api/kreisverband-stats and /api/state-stats (GROUP BY kreisverband, state).
CREATE INDEX IF NOT EXISTS idx_signers_public_kv
  ON signers (verified, show_publicly, kreisverband, state);

-- /api/occupations (GROUP BY occupation).
CREATE INDEX IF NOT EXISTS idx_signers_public_occ
  ON signers (verified, show_publicly, occupation);

-- /api/signers?search=: the LIKE scan can't use an index to seek, but keeping
-- name and kreisverband in one makes it an index-only scan instead of 95k
-- row fetches.
CREATE INDEX IF NOT EXISTS idx_signers_public_name
  ON signers (verified, show_publicly, name, kreisverband);

CREATE INDEX IF NOT EXISTS idx_signers_created
  ON signers (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_signers_token
  ON signers (verification_token)
  WHERE verification_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_signers_kreisverband
  ON signers (kreisverband)
  WHERE kreisverband != '' AND verified = 1;

CREATE INDEX IF NOT EXISTS idx_signers_deletion_token
  ON signers (deletion_token)
  WHERE deletion_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_signers_unsubscribe_token
  ON signers (unsubscribe_token)
  WHERE unsubscribe_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_signers_newsletter
  ON signers (verified, newsletter)
  WHERE verified = 1 AND newsletter = 1;

CREATE INDEX IF NOT EXISTS idx_signers_state
  ON signers (state)
  WHERE verified = 1 AND state != '';

CREATE TABLE IF NOT EXISTS email_templates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  subject      TEXT NOT NULL,
  html_body    TEXT NOT NULL,
  updated_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS campaigns (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id     INTEGER REFERENCES email_templates(id),
  subject         TEXT NOT NULL,
  scheduled_at    TEXT NOT NULL,
  sent_at         TEXT,
  status          TEXT NOT NULL DEFAULT 'scheduled',
  recipient_count INTEGER,
  audience        TEXT NOT NULL DEFAULT 'newsletter',
  sent_offset     INTEGER NOT NULL DEFAULT 0,
  -- Hand-picked recipient list for audience = 'selection'; JSON array or NULL.
  recipient_ids   TEXT,
  -- Sending attempts so far; past the cap the campaign is 'aborted'.
  attempts        INTEGER NOT NULL DEFAULT 0,
  -- Refreshed while a send runs. A 'sending' row whose heartbeat went stale
  -- (the process died mid-send) may be claimed again.
  heartbeat_at    TEXT,
  failure         TEXT,
  delivery_expires_at TEXT,
  -- Texts in further languages (features.multiLanguage), JSON
  -- {"<lang>": {"templateId": …, "subject": "…"}}; NULL = default text only.
  i18n            TEXT,
  -- Recipients in the audience when the latest attempt started, so the admin
  -- can show "18 von 122" while it sends.
  audience_size   INTEGER,
  request_key     TEXT,
  request_hash    TEXT,
  created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_campaigns_due
  ON campaigns (status, scheduled_at);

CREATE TABLE IF NOT EXISTS zoom_registrations (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT NOT NULL,
  email             TEXT NOT NULL UNIQUE,
  kreisverband      TEXT DEFAULT '',
  delegierter       INTEGER NOT NULL DEFAULT 0,
  unsubscribe_token TEXT UNIQUE,
  lang              TEXT,
  created_at        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_zoom_reg_created
  ON zoom_registrations (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_zoom_reg_unsub
  ON zoom_registrations (unsubscribe_token)
  WHERE unsubscribe_token IS NOT NULL;

-- Treffen sign-ups from the public form that haven't clicked the confirmation
-- link yet. Only confirmed rows move to zoom_registrations, which is what every
-- Treffen mailing reads. Unconfirmed rows are deleted once the link expires.
CREATE TABLE IF NOT EXISTS zoom_pending (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  kreisverband  TEXT DEFAULT '',
  delegierter   INTEGER NOT NULL DEFAULT 0,
  token         TEXT NOT NULL UNIQUE,
  expires_at    TEXT NOT NULL,
  lang          TEXT,
  created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Erasures and opt-outs of the last privacy.erasureLogDays, keyed by an HMAC of
-- the email address. db/restore-backup.js re-applies them after restoring a
-- backup, which would otherwise bring the data back. See db/erasure-log.js.
CREATE TABLE IF NOT EXISTS erasure_log (
  email_hmac  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (email_hmac, kind)
);

-- One row per sign-up decision, kept privacy.signupLogDays (db/signup-log.js).
-- No address, name, signer id or token. `domain` is the recipient's
-- registrable domain; the hashes are keyed HMACs of the client's address, its
-- /24 or /48 network and its user agent. `event` is a key of
-- config/signup-events.js, `reason` the limit or check behind it.
CREATE TABLE IF NOT EXISTS signup_log (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  event     TEXT NOT NULL,
  reason    TEXT,
  domain    TEXT,
  freemail  INTEGER NOT NULL DEFAULT 0,
  ip_hash   TEXT,
  net_hash  TEXT,
  ua_hash   TEXT
);

CREATE INDEX IF NOT EXISTS idx_signup_log_domain ON signup_log (domain, at);
CREATE INDEX IF NOT EXISTS idx_signup_log_event ON signup_log (event, at);
CREATE INDEX IF NOT EXISTS idx_signup_log_at ON signup_log (at);

-- What the mail providers reported back (server/feedback.js): one row per
-- hard bounce or complaint, kept FEEDBACK_RETENTION_MS. The provider's event
-- id drops a delivery the provider repeats. No address: `mail_kind` and
-- `mailing` come from the send attempt the event names, and the campaign
-- pause (server/campaign-pause.js) counts the rows. An event that came
-- before its attempt held the provider's id keeps that id in
-- `pending_message_id` until the attempt stores it, for at most
-- EARLY_FEEDBACK_MS. An early complaint keeps the mailbox's block key
-- (`pending_subject`, the HMAC the erasure log keys by) and its registrable
-- domain for as long: its mail's kind decides its lasting effect, and the
-- mail service sends the mailbox nothing meanwhile.
CREATE TABLE IF NOT EXISTS feedback_events (
  event_id           TEXT PRIMARY KEY,
  provider           TEXT NOT NULL,
  kind               TEXT NOT NULL,
  mail_kind          TEXT,
  mailing            TEXT,
  pending_message_id TEXT,
  pending_subject    TEXT,
  pending_domain     TEXT,
  at                 TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_events_kind ON feedback_events (kind, at);
CREATE INDEX IF NOT EXISTS idx_feedback_events_pending
  ON feedback_events (pending_message_id)
  WHERE pending_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_feedback_events_pending_subject
  ON feedback_events (pending_subject)
  WHERE pending_subject IS NOT NULL;

-- Bot-check answers already used (server/bot-check.js): a proof-of-work
-- challenge's nonce or a hash of a Turnstile token, kept until the answer
-- would have run out, so none counts twice.
CREATE TABLE IF NOT EXISTS bot_check_used (
  id         TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);

-- When the last released mail to each recipient domain went out, claimed
-- before it is sent and moved to when the mail service took it. Released
-- mails to one domain go out RELEASE_GAP_MS apart (server/held-queue.js).
-- Rows older than an hour are deleted.
CREATE TABLE IF NOT EXISTS release_pacing (
  domain   TEXT PRIMARY KEY,
  sent_at  TEXT NOT NULL
);

-- Pending "delete my data" requests from the privacy-policy form. Keyed by
-- email, not by signer, so an address that only registered for the Treffen can
-- be erased too. Rows live for the 24h link validity and are removed on use.
CREATE TABLE IF NOT EXISTS deletion_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT NOT NULL UNIQUE,
  token       TEXT NOT NULL UNIQUE,
  expires_at  TEXT NOT NULL,
  lang        TEXT,
  created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS zoom_event_mailings (
  kind            TEXT PRIMARY KEY,
  status          TEXT NOT NULL DEFAULT 'sending',
  recipient_count INTEGER,
  sent_at         TEXT,
  failure         TEXT,
  -- updated_at doubles as the heartbeat of a running send (see campaigns).
  attempts        INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Who has already received a mailing ('campaign:<id>', 'zoom-link',
-- 'zoom-reminder'). A resumed send skips exactly these addresses, so an
-- interrupted or partly failed mailing neither skips nor repeats anyone.
CREATE TABLE IF NOT EXISTS mailing_deliveries (
  mailing   TEXT NOT NULL,
  email     TEXT NOT NULL,
  sent_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (mailing, email)
);

CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS kv_state_cache (
  kreisverband  TEXT PRIMARY KEY,
  state         TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL DEFAULT 'nominatim',
  resolved_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS kv_not_typo (
  canonical     TEXT NOT NULL,
  outlier       TEXT NOT NULL,
  created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (canonical, outlier)
);

CREATE TABLE IF NOT EXISTS occupation_not_typo (
  canonical     TEXT NOT NULL,
  outlier       TEXT NOT NULL,
  created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (canonical, outlier)
);

-- Spelling variants merged in the admin, kept so a merge can be taken back:
-- which signatures it changed and what they held before. `detail` is JSON:
--   occupation    {"ids": [signer id, ...]}
--   kreisverband  {"states": [[signer id, previous state], ...]}
--   state         {"ids": [...], "cache": previous kv_state_cache row or null}
-- For 'state', from_value is the Kreisverband and to_value the Land assigned.
CREATE TABLE IF NOT EXISTS admin_merges (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL,
  from_value  TEXT NOT NULL,
  to_value    TEXT NOT NULL,
  detail      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  undone_at   TEXT
);

-- What was done in the admin and when (db/admin-actions.js). Never an email
-- address. `detail` is JSON and only set for edits of a signature:
--   {"changes": {"<field>": [old, new], ...}, "consentNote": "..."}
-- It is cleared when that signature is deleted; rows go after
-- privacy.adminLogDays.
CREATE TABLE IF NOT EXISTS admin_actions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  action     TEXT NOT NULL,
  target_id  INTEGER,
  count      INTEGER,
  detail     TEXT
);
