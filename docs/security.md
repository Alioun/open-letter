# Security

## Requests and authentication

The server sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: strict-origin-when-cross-origin`. In production, its content security policy restricts resources to the configured sources, including the app and Google Fonts.

Public read routes require a 30-minute JWT from `/api/session` unless `REQUIRE_API_TOKEN=false`. `API_TOKEN_SECRET` signs these tokens. Admin sessions use a separate `ADMIN_JWT_SECRET`. Production rejects equal secrets. CORS uses `ALLOWED_ORIGINS`, which defaults to `BASE_URL`.

Signature requests use an in-memory sliding rate limit of 30 requests per IP per 15 minutes. Public reads also have per-IP limits. With `TRUST_PROXY=true`, the server takes the client address from the last `X-Forwarded-For` entry, which is the one the reverse proxy adds for the peer it saw. If that entry is missing or not an IP address, the server uses the socket address. It never reads `X-Real-IP` or an earlier `X-Forwarded-For` entry, because a client can set both. The proxy must set or append `X-Forwarded-For` itself; Caddy does this by default, and the shipped `Caddyfile` also overwrites `X-Real-IP`. Prevent direct access to the application port, since a direct client could write the whole header. Without `TRUST_PROXY`, the server ignores forwarding headers.

Admin sign-in allows 5 attempts per address per 15 minutes. Failed attempts from all addresses together are capped at 30 per 15 minutes, so a guess spread over many addresses stops there. While that cap is reached, nobody can sign in, including the team, and existing sessions keep working. Both limits answer 429 with `Retry-After`. Each failed attempt is logged with its address and never with the password that was tried.

An admin token lasts two hours and carries the session generation it was issued under. `POST /api/admin/logout-everywhere` raises the generation, which ends every session at once. Starting the server with a different `ADMIN_PASSWORD` does the same, and so does restoring a backup. The ordinary sign-out only discards the token in that browser. Tokens issued before this mechanism existed are rejected, so the first deploy signs everyone out once.

`robots.txt` does not name the admin path, and the admin page is served with `X-Robots-Tag: noindex`.

Text input is trimmed, stripped of HTML, and length-limited. Database queries use parameters. Public signer responses contain no email addresses. A signature request returns the same success response for new and existing addresses.

Confirmation and deletion links use UUID tokens. They expire after `privacy.confirmationLinkHours`, which defaults to 24 hours, and are cleared after use. Other link lifetimes follow the [retention configuration](operations.md#data-retention).

## Email providers

The server sends mail through generic SMTP, mailbox.org, Resend or Scaleway Transactional Email. SMTP always uses certificate-validated TLS. Resend and Scaleway are reached over HTTPS, at `api.resend.com` and `api.scaleway.com` in the `fr-par` region. Their hosts are fixed in code, so a saved profile cannot send the API key to another server. Scaleway authenticates with the `X-Auth-Token` header and a project ID. Its processor is Scaleway SAS, and it processes the mail in France. Saved keys never appear in settings, previews or diagnostics. Diagnostics keep a category and the status code, never the error text or a recipient.

## Sign-up limits

The sign-up form makes the server mail the address it is given. So that nobody can use it to mail people in bulk who never signed, `server/signup-guard.js` decides for every sign-up whether its confirmation mail goes out. It runs inside the job transaction, one sign-up at a time, so two sign-ups cannot both take the last free place under a limit.

| Key in `abuse`          | Default | What it limits                                                                                                                                                                                                                                           |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipPerHour`             | 10      | Accepted sign-ups per network in an hour. A network is an IPv4 address or an IPv6 /64. The count lives in memory. Over the limit, the answer is 429 with `Retry-After` and the `networkBusy` message, which suggests mobile data, and nothing is stored. |
| `domainPerHour`         | 5       | Confirmation mails in an hour to one registrable domain that is not freemail, its subdomains included. Over the limit, the sign-up is stored and its mail held.                                                                                          |
| `freemailDomainPerHour` | 40      | The same for one freemail domain.                                                                                                                                                                                                                        |
| `freemailPerHour`       | 100     | Confirmation mails in an hour to all freemail domains together. Over the limit, the mail is held.                                                                                                                                                        |
| `mailsPerAddressPerDay` | 1       | Sign-up mails to one address in 24 hours, spaced 24 hours divided by the limit apart. Over the limit, nothing is stored or sent. The resend button in the modal after signing follows this limit too.                                                    |
| `notMePerHour`          | 3       | Reserved for the "Nicht ich" alert, which no route reads yet.                                                                                                                                                                                            |

`config/freemail.js` lists about 30 freemail domains. `tldts` finds an address's registrable domain, so `mail.bundestag.de` counts as `bundestag.de`. A held sign-up gets no mail and is deleted after `privacy.heldSignupHours`, 72 by default. Every answer except the 429 is the usual success, so the form does not tell whether an address is new, signed, blocked or held.

The form has a hidden field, `remarks`, that people never see. A request that fills it in, or one for a blocked address, gets the usual success, and nothing is stored or sent. Neither takes a place in the network's count.

A letter sets its own defaults under `abuse` in its config, and `abuse.freemail` replaces the freemail list. The team overrides any of them with `POST /api/admin/abuse-settings`. The server keeps only the overrides, under `abuse:settings` in `app_settings`, and writes each change to the admin log as `settings.abuse`.

Every decision writes a row to `signup_log`: the time, the event and its reason, the registrable domain, whether it is freemail, and HMAC hashes of the IP address, of its /24 or /48 prefix and of the user agent. The hash key derives from `DATABASE_ENCRYPTION_KEY`. No name or address is stored. The domain and freemail counts read this log, so a restart forgets none of them. Rows are deleted after `privacy.signupLogDays`, 7 by default.

## Database encryption

`@journeyapps/sqlcipher` provides SQLite with SQLCipher through N-API. Each connection applies `PRAGMA key` before any other statement and checks `PRAGMA cipher_version`. The app refuses to proceed if encryption is unavailable. The database, its write-ahead log, and backup snapshots are encrypted. Database access uses the driver's asynchronous API.

Do not replace the driver with `bun:sqlite` without verifying encryption on every supported platform. On Bun's Linux builds, `Database.setCustomSQLite()` does not load SQLCipher, so `PRAGMA key` alone can leave a database unencrypted.

The database contains signatures, email templates, campaigns and selections, meeting registrations and mailings, settings, publications, images, email profiles, analytics, and resolution caches. See `db/schema.sql` and `db/publishing.sql` for the schema. Timestamps generally use ISO-8601 UTC text. Booleans use `0` and `1`. Schema creation uses `IF NOT EXISTS` and can run at every startup.

Keep encryption keys separate from backups. See [operations](operations.md) for restoration and the steps needed to preserve erasures and opt-outs. See [publishing and email administration](publishing.md) for publication transactions, preview and CSS isolation, credential handling, delivery reconciliation, and statistics collection.

## Erasure and in-flight mail

A queued invitation stores its private statistics token in the encrypted job payload so a retry preserves the mailed link. The signer row stores only its hash. Successful acknowledgement removes the pending job. Failed jobs expire under `privacy.emailJobRetentionHours`, and erasure deletes queued messages for the recipient.

Authorized erasure deletes the person's records and writes the restore tombstone in one transaction. Live erasure and restore share the same deletion rules. New send attempts carry a keyed address hash so erasure can remove them without preserving the address. Acceptance updates require the original recipient identity, so a provider response after erasure cannot recreate a delivery record.

An upgrade matches older send attempts to surviving campaign, registration, and queue records. Unmatched legacy attempts keep their existing retry protection until the delivery-log retention sweep removes them. They have no recoverable subject identity, so an erasure cannot reliably associate them with an address. Their original age limits retention even if a retry updates them.

A send attempt keeps the ID the provider gave the accepted message, such as Resend's `id` or Scaleway's `emails[0].id`. It holds no address and is deleted with the attempt.

Workers check current consent immediately before calling the provider. A message already submitted to an external provider cannot be recalled by a later opt-out or erasure. Backups retain encrypted historical data until they expire. Restoration can preserve later erasures only when their tombstones remain readable.
