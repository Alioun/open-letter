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

## Provider feedback

Resend and Scaleway report hard bounces and spam complaints to `/api/webhooks/resend` and `/api/webhooks/scaleway`. Both routes take at most 600 requests per minute from one address and refuse a body over 256 KiB. A request whose signature fails gets 401 and changes nothing.

- **Resend** signs through Svix: an HMAC-SHA256 over the `svix-id`, the `svix-timestamp` and the raw body, keyed with the endpoint's signing secret. The server refuses a timestamp more than 5 minutes away from its clock, so a recorded request cannot be replayed later.
- **Scaleway** Transactional Email publishes only to a Topics and Events topic, which posts SNS messages. The server first checks the topic, then fetches the certificate the message names over HTTPS without redirects. It fetches only `https://messaging.s3.fr-par.scw.cloud/fr-par/sns/sns_certificate_<serial>.crt`, where Scaleway's docs put the certificates, so a forged message cannot make the server request another host. It accepts the certificate only when a CA in `config/scaleway-sns-ca.pem` issued it and both are valid now. That file is Scaleway's published `sns-trust-chain.pem`. Its intermediate expires on 5 December 2027, so replace the file before then. The message must name the topic ARN the server created and be younger than 30 days, and its signature must verify with SHA-1 or SHA-256, as its `SignatureVersion` says.

Activating a Resend or Scaleway profile registers the webhook. "Rückmeldungen einrichten" in the email settings registers it again and writes `email.webhook` to the admin log. For Scaleway, the server turns Topics and Events on for the project, creates credentials that may only manage topics, creates the topic, subscribes its endpoint and creates the TEM webhook for the sender's domain. It confirms the subscription when the signed confirmation message arrives, by opening its `SubscribeURL`, and only when that URL is `https://sns.mnq.fr-par.scaleway.com/` with `Action=ConfirmSubscription`. A new registration first deletes the previous webhook and credentials. The signing secret, the topic credentials and the topic ARN live in the encrypted `email_configuration` row beside the profile, and never appear in settings or diagnostics. The settings show when the webhook was registered and when the last event arrived.

`server/feedback.js` logs each event in `feedback_events` under the provider's event id, with the kind and mailing of the mail that the send attempt stored, and without the address. A repeated id changes nothing. A complaint that arrives before the send call has returned the provider's id keeps the mailbox's block key and domain for up to an hour, until that id names its mail, and no mail goes to the mailbox meanwhile. A complaint about a confirmation mail then counts as a "Nicht ich" press. Any other complaint, or one whose mail stays unknown for the hour, blocks further mail to the mailbox. The log is swept after 30 days.

A provider can report a mail before its send call answers, so before the attempt holds the provider's message id. Such an event acts on the mailbox at once and keeps the message id. When the mail service stores that id, the same transaction gives the event its mail's kind and mailing and counts it toward the campaign pause, once. An event that finds no mail within an hour stays without one.

The mail service checks the `undeliverable` entry right before each mail leaves, after any wait for the provider's rate limit. This covers transactional mail, campaigns and meeting mailings.

- **Hard bounce:** Resend `email.bounced` with a permanent type, or TEM `email_dropped`, `email_mailbox_not_found` and `email_spam`. The server writes an `undeliverable` entry to `erasure_log`, keyed like the signing block list, deletes the mailbox's unconfirmed sign-ups with a `discard-pending` entry and ends its newsletter subscription. The mail service then sends nothing to that mailbox. A confirmed signature stays and signing stays open. The entry survives a restore and is kept as long as signing blocks.
- **Complaint** about a confirmation mail, Resend's `email.complained`: it acts like a "Nicht ich" press, logged as `complaint`, and counts toward the hold-all.
- **Complaint** about any other mail, or about a mail whose send attempt is gone: the subscription ends and the mailbox gets the `undeliverable` entry.
- Soft bounces and deferrals change nothing. The providers retry and report a lasting failure as a hard bounce.

### Campaign pause

`server/campaign-pause.js` pauses campaigns and meeting mailings, and the mailer defers them as `campaigns-paused`, while either cause holds. The mailer checks the pause before the send and again right before the mail leaves, so a pause that starts while a mail waits for the provider's rate limit stops it:

- At least 3 complaints about mail other than confirmation mails arrived in the last 7 days, and they reach 0.1 % of the campaign and meeting mails sent in that window.
- One mailing's hard bounces reach 4 % of its mails.

A mail counts as sent once the provider has taken it, as `email_attempts` records in the transaction that stores the provider's id, so an event about it never comes first. The complaint window counts only these attempts and places each by its first try, which an admin's settling of unclear mail leaves alone. Mail sent before this version does not count there, so for a week after the update the complaint rule may pause sooner. A complaint whose mail stays unknown counts once it stops waiting. A meeting's new generation clears `mailing_deliveries` but leaves these counts.

Each cause ends by itself 24 hours after its last event. An admin can end the pause earlier with "Pause beenden", which writes `email.end-campaign-pause` to the admin log. After that end, only later events count. The state lives under `feedback:campaign-pause` in `app_settings`. A banner on every admin area names each cause and the end. A paused campaign picks up where it stopped.

Scaleway, SMTP servers and mailbox.org report no complaints. Where the profile that sends campaign mail is one of them, a one-click List-Unsubscribe (RFC 8058) on a campaign or meeting mail counts as a complaint, logged without the address. Only a click that ends a subscription counts, in the transaction that ends it, so a link posted again counts nothing. On confirmation mails the one-click already is the "Nicht ich" press.

## Sign-up limits

The sign-up form makes the server mail the address it is given. So that nobody can use it to mail people in bulk who never signed, `server/signup-guard.js` decides for every sign-up whether its confirmation mail goes out. It runs inside the job transaction, one sign-up at a time, so two sign-ups cannot both take the last free place under a limit.

| Key in `abuse`          | Default | What it limits                                                                                                                                                                                                                                           |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipPerHour`             | 10      | Accepted sign-ups per network in an hour. A network is an IPv4 address or an IPv6 /64. The count lives in memory. Over the limit, the answer is 429 with `Retry-After` and the `networkBusy` message, which suggests mobile data, and nothing is stored. |
| `domainPerHour`         | 5       | Confirmation mails in an hour to one registrable domain that is not freemail, its subdomains included. Over the limit, the sign-up is stored and its mail held.                                                                                          |
| `freemailDomainPerHour` | 40      | The same for one freemail domain.                                                                                                                                                                                                                        |
| `freemailPerHour`       | 100     | Confirmation mails in an hour to all freemail domains together. Over the limit, the mail is held.                                                                                                                                                        |
| `mailsPerAddressPerDay` | 1       | Sign-up mails to one address in 24 hours, spaced 24 hours divided by the limit apart. Over the limit, nothing is stored or sent. The resend button in the modal after signing follows this limit too.                                                    |
| `notMePerHour`          | 3       | "Nicht ich" presses in a rolling hour that hold every new confirmation mail. See ["Nicht ich"](#nicht-ich).                                                                                                                                              |

`config/freemail.js` lists about 30 freemail domains. `tldts` finds an address's registrable domain, so `mail.bundestag.de` counts as `bundestag.de`. A held sign-up gets no mail and is deleted after `privacy.heldSignupHours`, 72 by default. Every answer except the 429 is the usual success, so the form does not tell whether an address is new, signed, blocked or held.

The form has a hidden field, `remarks`, that people never see. A request that fills it in, or one for a blocked address, gets the usual success, and nothing is stored or sent. Neither takes a place in the network's count.

A letter sets its own defaults under `abuse` in its config, and `abuse.freemail` replaces the freemail list. `abuse.alertTo` names the recipient of the alert mail about held sign-ups, `legal.contactEmail` by default, and an empty string turns that mail off. The team overrides any of them with `POST /api/admin/abuse-settings` or in the admin's "Schutz vor Missbrauch" card. The server keeps only the overrides, under `abuse:settings` in `app_settings`, and writes each change to the admin log as `settings.abuse`.

Every decision writes a row to `signup_log`: the time, the event and its reason, the registrable domain, whether it is freemail, and HMAC hashes of the IP address, of its /24 or /48 prefix and of the user agent. The hash key derives from `DATABASE_ENCRYPTION_KEY`. No name or address is stored. The domain and freemail counts read this log, so a restart forgets none of them. Rows are deleted after `privacy.signupLogDays`, 7 by default.

### Held sign-ups

The guard holds a sign-up in a group: `domain:<registrable domain>`, `freemail` for the freemail total, `bot` for a sign-up the [bot check](#bot-check) did not vouch for, or `hold-all` while all confirmation mails are held. The admin's overview shows a banner on every area while anything is held, and a review of one group at a time. For each group it shows the reason, how many mails wait and how many went out before the limit, an hourly chart, the number of distinct networks from the log, the "Nicht ich" count, the split by domain, up to 8 names and no address. A decision covers the group up to the last hold the admin saw, so a sign-up held a second later waits for the next decision.

- **Release** queues the group's confirmation mails and logs `released`. It skips the limits, and a released mail is never held again. Mails to one domain go out at most 100 an hour, 36 seconds apart. A release plans its mails after the domain's last released mail of the hour and after every released mail to the domain that still waits, overdue ones included. Before the mail worker sends a released mail, it claims the domain's slot in `release_pacing`, a table of domain and time whose rows are deleted after an hour. The claim holds the domain while the mail is with the mail service. The sending process renews it every 5 minutes, so a process that dies mid-send blocks the domain for 15 minutes at most. After the send, the claim counts from when it finished. A released mail that falls due less than 36 seconds after that, after downtime or from a second release, waits for its turn. A claim stays when the send fails or its acceptance is not recorded, so such a failure only delays the next mail. Each released mail that goes out is logged as `release-sent`, and the limits for new sign-ups do not count it. Each sign-up waits until its mail's planned send time plus `privacy.emailJobRetentionHours`. Its link counts its own hours from when the mail goes out, and so does the address's one mail per day. Until then, the planned send time counts as its last mail.
- **Discard** deletes the group's sign-ups, sends nothing and logs `discarded`. It writes no block entry, so the people can sign again.
- **Expiry**: a held sign-up nobody decides is deleted after `privacy.heldSignupHours` and logged as `expired`. The overview counts these apart from sign-ups lost to a mail outage. The review, the banner and the alert mail name the sign-ups that expire within 12 hours.

Both decisions go to the admin log with the group and the count. While anything is held, the server mails `alertTo` once an hour with the held total, the groups and the link to the review. The admin's own resend refuses a held sign-up with 409, so a mail the limits held goes out only through a release.

### "Nicht ich"

Every confirmation mail ends with a line in the signer's language that links to `/api/nicht-ich/<token>`, below a template's own footer too. The mail's `List-Unsubscribe` and `List-Unsubscribe-Post` headers name the same link, so a mail client's one-click unsubscribe (RFC 8058) blocks without a page. `server/not-me.js` builds the token without state: the HMAC of the canonical mailbox, an expiry 30 days out and a MAC, all keyed from `DATABASE_ENCRYPTION_KEY`. The URL holds no address, and the link still works after the sweep deleted the unconfirmed sign-up.

A GET shows a page with one button and blocks nothing, so a mail scanner that follows links changes nothing. The POST from that button or from the mail client deletes the mailbox's unconfirmed sign-ups and their queued mails, writes a `discard-pending` and a `block-signing` entry to `erasure_log`, so a restored backup loses those sign-ups and keeps the block, and logs `not-me` with the domain of the deleted sign-up, without network or user agent hashes. A confirmed signature stays. A later sign-up for the mailbox gets the usual success and sends nothing, until the team lifts the block with "Sperre aufheben". A press for a mailbox that is already blocked deletes its unconfirmed sign-ups and counts nothing, so one link cannot start the hold on its own. Both pages name the team's contact address for anyone who did sign. The admin's overview shows the presses per calendar day in Berlin time (`config/time-zone.js`) over the sign-up log's days, and the review of each group its "Nicht ich" count.

When `notMePerHour` presses and complaints about confirmation mails fall within a rolling hour, `server/hold-all.js` holds every new confirmation mail in the group `hold-all` and mails `alertTo` once. While no mail profile works, or a provider error a later try can fix, that mail waits for up to 24 hours. A hold that lasts longer gets it from the hourly check of held mails. The state records the alert once the mail service took it, so it goes out once per hold. Right before the mail service takes it, the server checks that the same hold is still on, so an alert never announces a hold that already ended. The state lives under `abuse:hold-all` in `app_settings`. The hold ends by itself 24 hours after the last press, or earlier when an admin presses "Stopp beenden", which writes `held.end-hold-all` to the admin log. After that end, only presses that come later count toward a new hold. Mails held during it stay in their group until the team releases or discards them. The banner on every admin area names the cause, the number of presses and the end.

### Bot check

The sign form asks the browser for proof that a person sends it. `server/bot-check.js` holds the two checks the team can choose between in the admin's "Schutz vor Missbrauch" card, as the abuse setting `botCheck`:

- **`pow`**, the default, is an [ALTCHA](https://altcha.org) proof of work. The browser fetches a challenge from `GET /api/bot-check/challenge` and derives PBKDF2-SHA-256 keys until it finds the one the challenge names. The server signs each challenge with an HMAC and checks the answer itself, so nothing leaves the server. The secret is `ALTCHA_HMAC_SECRET`, or one derived from `DATABASE_ENCRYPTION_KEY`. A challenge is valid for 30 minutes, and the route answers 30 requests per network in 15 minutes, a network being an IPv4 address or an IPv6 /64. An answer that is not shaped like this server's challenges fails before ALTCHA's check runs, and an error inside that check also counts as a wrong answer. The widget comes from the `altcha` package and is served by this app, its workers included.
- **`turnstile`** is Cloudflare Turnstile. The team pastes the site key and the secret key from the Cloudflare dashboard into the card, or sets `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. Keys saved in the admin win over the environment. Before saving, the card renders a Turnstile widget with the pasted site key and the action `key-check`, and the server verifies that widget's token at siteverify with the pasted secret. The token passes only when both keys belong to one widget, and its hostname must be this site's. For that widget, the admin page's Content Security Policy always allows `https://challenges.cloudflare.com`. The server stores the secret in the encrypted database under `bot-check:turnstile` and never sends it back to the admin. The server checks each token at siteverify, along with its hostname and its action, `sign`. While Turnstile is chosen, the page's Content Security Policy allows scripts and frames from `https://challenges.cloudflare.com`, the privacy policy gains a paragraph on Cloudflare, and the challenge route answers 404.

Both widgets load only once the person focuses the form, and Turnstile's script loads only then too. Each answer counts once: its id goes into `bot_check_used` until it would have run out anyway. A Turnstile token goes in before the server asks Cloudflare, so a used token fails even while Cloudflare does not answer, and a first use that Cloudflare does not answer for is held once. The 3 seconds count from the challenge to the moment the form reached the server, so a slow siteverify cannot push a quick form past them. The guard then decides:

| Answer                                    | What happens                                                                                                   | Sign-up log                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Valid, and older than 3 seconds           | The usual limits apply.                                                                                        | as usual                                                       |
| Missing, or Cloudflare did not answer     | The sign-up is stored and its mail held in the `bot` group.                                                    | `held`, `bot-noanswer`                                         |
| Valid, but issued less than 3 seconds ago | The same hold.                                                                                                 | `held`, `fast-form`                                            |
| Wrong, expired, used or for another site  | Answer 400 with the `botCheckFailed` message, which asks the person to send the form again. Nothing is stored. | `bot-fail` with `invalid`, `expired`, `reused` or `wrong-site` |

An address that already signed gets its usual mail before the bot check counts, so a confirmed signer is never held for a missing answer. The form waits until 3.2 seconds after its answer arrived before it sends, so a person who sends again right after an error is not held as too fast.

#### Proof-of-work cost

A challenge asks for 1,000 to 2,200 attempts at `abuse.powCost` PBKDF2 iterations each, 5,000 by default. The cost was set to take about 1 second on a low-end Android phone, measured as follows:

- On an Apple M1 Pro with 8 cores, PBKDF2-SHA-256 runs at about 11.5 million iterations per second on one core and 61 to 76 million on all 8. A challenge at cost 5,000 took the client 595 ms on one thread. In the browser, the widget loaded and solved one in 708 ms.
- Geekbench 6 puts the MediaTek Helio G85, a common chip in phones around 150 euros, at about 1,460 multi-core points and the M1 Pro at about 10,400 to 11,200, a ratio of about 7.7.
- The mean of 1,600 attempts is 8 million iterations, about 0.1 to 0.13 seconds on the Mac, so about 0.8 to 1.0 seconds on a G85. The most a challenge asks for, 2,200 attempts, takes about 1.2 seconds there.

After a hold for a domain that is not freemail, for the freemail total, or for every mail, the cost rises 4 times for an hour after the last such hold, to about 4 seconds on a G85. The admin's banner says until when.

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
