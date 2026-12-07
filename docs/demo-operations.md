# Demo security and data operations

These instructions cover one Node service with one MongoDB database. Source checks and offline integration tests do not certify the deployed service.

## Authentication

All sign-up, reset, change-password and server-side set-password requests require 8–128 characters and at least one number. Changing a password revokes other sessions; resetting it revokes all sessions. Both account-deletion entry points require the current password. The readable duplicate-email message remains deliberate: it reveals account existence, but its lookup is guarded by both the HTTP limit and an email-based limit.

The HTTP limits below are explicit and enabled in development too:

| Operation | Window | Maximum attempts |
| --- | --- | --- |
| Sign-up | 10 minutes | 5 |
| Sign-in / verify current password | 1 minute | 10 each |
| Request reset | 15 minutes | 3 |
| Submit reset | 15 minutes | 5 |
| Change password / delete account | 15 minutes | 5 each |

Additional limits, including calls through `auth.api`, use normalized email HMACs (sign-up: 5/10 minutes, sign-in: 10/10 minutes, request reset: 3/15 minutes) or user IDs hashed the same way (password change and deletion: 5/15 minutes; verify current password: 10/10 minutes). Counters contain no plaintext email addresses and are bounded in memory. Limits count successful and failed attempts. All counters reset on restart and are per process; keep one instance. Provider endpoints continue to limit by authenticated user ID.

Sessions expire after seven days, refresh at most once a day, and count as fresh for sensitive operations for 15 minutes. Cookie caching and cross-subdomain sharing are disabled. Cookies are HttpOnly, SameSite=Lax, and Secure in production or whenever the configured auth URL is HTTPS. Production must use its public HTTPS `BETTER_AUTH_URL`.

## Proxy review on the actual host

`AUTH_TRUSTED_IP_HEADER` is unset by default. Forwarding headers are ignored; Better Auth then applies shared per-path HTTP limits, in addition to the account-based limits. This conservative fallback can throttle different demo visitors together.

Only set the variable after confirming that the hosting proxy **overwrites** that header and the origin cannot be accessed around it. Supported values are `x-forwarded-for`, `x-real-ip` and `cf-connecting-ip`. The installed Better Auth rejects multi-value forwarded chains without trusted-proxy configuration, so an appending header will fall back to the shared bucket. Do not enable a header because its name looks familiar, or trust the leftmost value of an arbitrary chain. No proxy CIDRs are guessed by this app.

Run the read-only public checks:

```sh
node scripts/review-demo-host.mjs https://nobojatra.onrender.com
```

Then use a disposable account in a browser on the deployed host:

1. Inspect the login response and session cookie: Secure, HttpOnly, SameSite=Lax, Path=/, no broad Domain attribute.
2. Sign in in two browsers. Change the password in one; the other session should stop working. Reset the password; both sessions should stop working.
3. Sign out and check that the old cookie no longer grants access.
4. Confirm the proxy's overwrite/append behavior in the host settings. Try forged forwarding headers against a disposable account and confirm they cannot evade attempt limits. The public check script cannot perform this review.

On 11 October 2026, public `/signin` and `/api/auth/get-session` checks returned 200. HSTS, nosniff, frame protection and referrer policy were present, and the sign-in page had CSP. Neither response issued an authenticated cookie. Authenticated cookie/proxy settings remain unverified; local changes have not been deployed by this work.

## Back up before cleanup or schema changes

```sh
pnpm backup:demo
pnpm backup:verify backups/demo-<timestamp>.ndjson.gz
```

The export reads the configured `.env` database without writing to it. It includes auth and application collections, BSON types, collection options and indexes. Documents share a MongoDB snapshot session, requiring snapshot support (replica set or sharded deployment). Pause schema/index changes for the export. Views and time-series collections are refused; use MongoDB Database Tools for those.

Archives use gzip-compressed canonical Extended JSON records: header, collection metadata, documents and a footer with counts. Verification reads the entire compressed archive, parses each record and checks counts; it reports a SHA-256 digest. This is a custom export format, **not** a `mongorestore` archive. Restoring requires a BSON-aware importer: create collections from metadata, insert each `document` parsed with `BSON.EJSON.parse(..., { relaxed: false })`, then recreate the recorded indexes. Use a separate empty database first; a full restore drill is outside this demo task. MongoDB Database Tools are an alternative when a standard dump/restore format is needed.

The default directory is `backups/`, mode 700, and files are mode 600. Existing destinations are never overwritten; failed exports remove partial files. Custom output paths require a private parent directory. Backups are ignored by Git, but contain passwords hashes, sessions and personal data: keep them protected and retain a dated copy outside the disposable host, using encrypted storage. Record the verification digest alongside that copy.

The CLI uses the app's development-only public-DNS workaround for Atlas SRV resolution. Production keeps the host resolver. A live export succeeded on 11 October 2026 after earlier connection failures: `backups/demo-2026-10-11T16-28-01.243Z.ndjson.gz` contains 16 collections and 328 documents from `nobojatra`. Independent archive verification returned the same counts and SHA-256 `55905d29bb9efa0f65ed74680bd5fd8b9cd8c124b93c5adc1b3c6534ab9c7329`. Directory/file modes are 700/600, and Git ignores the archive. This confirms a readable export, not a completed restore test or an off-machine backup copy. Synthetic export, BSON preservation, permission, corruption and partial-file tests pass.

## Account deletion and legacy data

Better Auth owns auth-account deletion. Its shared `beforeDelete` hook removes user-owned alerts, saved trips, profile, places, trip history, trip-assistant chats and route-linked traffic, plus legacy `tripinputrequests` and user-linked verification records. Owner routes are deleted last, after all dependent work has settled successfully, so a failed cleanup can still find traffic records on retry. An explicitly foreign-owned trip history record is never deleted just because its route reference matches.

Cleanup is idempotent but not a transaction across both database adapters: a failure may remove some application records while retaining the auth account for retry. Back up before bulk cleanup. Do not drop legacy collections or indexes just because a model is unused; inventory their records and references first. No live collection, index or schema was changed in this work.

Offline tests cover failure retries, deletion requiring a password, and foreign-owner reads/updates/deletes. Browser tests against two deployed accounts and the live legacy-data inventory remain outstanding.

## Failure visibility

Core planner responses include a server-generated `X-Request-ID`; unexpected failures return a generic error and that ID. Structured `feature_failure` logs identify the feature, provider, category and safe HTTP status. Logs never serialize request bodies, error messages/stacks, URLs, email addresses, credentials or upstream response text. Search host logs by the request ID.

Weather and traffic degradation and Pathao rate-card fallbacks log through the same reporter. Camera loading stops waiting after one minute, offers retry/external access, and reports only an allowlisted event to a signed-in endpoint capped at six reports per minute per account. Browser camera diagnostics describe an observed load failure, not proof that the provider is offline. An iframe load event cannot prove its videos work.

## Trip assistant (chat button)

The chat button appears when either `OLLAMA_API_KEY` or `GROQ_API_KEY` is set. Ollama handles chat first. A confirmed credit exhaustion switches the turn to Groq and skips Ollama for one minute before trying it again. With only the Groq key, chat goes directly to Groq.

- **Cost.** Ollama Cloud bills per token (glm-5.3-flash: about $0.15 per million input and $0.50 per million output). Measured on 2026-11-16: 78 messages, 131 model calls, about $0.022 in total, or $0.0003 per message.
- **Caps.** At most 400 model calls a day for the whole app (`DEMO_BUDGET_OLLAMA`, counted in the database like the other provider budgets), 6 messages a minute and 40 a day per account (per process), at most 4 model calls per message, and 600 output tokens per call. At the measured rate, using the whole daily cap costs well under $0.10 a day.
- **Groq caps.** `DEMO_BUDGET_GROQ_CHAT` defaults to 100 calls per UTC day. A rate-limited chat call can retry once when Groq's `Retry-After` is at most ten seconds. Voice has a separate `DEMO_BUDGET_GROQ` cap of 200 calls.
- **Usage log.** Each message logs one `assistant_usage` line with model calls, token counts and the final provider. The cost estimate applies to turns handled entirely by Ollama. Messages and places are never logged.
- **What leaves the server.** The user's messages, place names and numbers from app results, and saved-place labels go to the chat provider. The chat panel discloses Ollama Cloud and Groq when both can process chat.
- **Saved chats.** Chats are stored in the `assistantconversations` collection against the account and the country they were started in, so they survive a reload and follow the account to other devices. History is always on. A chat is deleted 30 days after its last message (TTL index on `updatedAt`), a user keeps at most 20 chats (the oldest goes first) and a chat holds at most 50 messages. Only text and the cards shown are stored; failed and stopped turns are kept for display but never sent to the model. Chats are removed with the account and included in demo backups. The panel says chats are saved for 30 days.
- **Streaming and Stop.** Replies are streamed word by word. Stop (or closing the tab) cancels the model call and the app's internal route and fare calls; the stopped turn is stored as "Stopped." A turn has a 45-second overall deadline.
- **Writes.** The model has no write tools. Planning a trip records it in trip history exactly as a planner search does (a future departure appears under Scheduled trips); saving a vehicle or a saved trip happens only on the card's buttons.
