# Kept - release checklist

Everything to check before a build goes to App Review, and before any change goes to production with it.
Written 2026-12-01 for the first App Store release, meant to be rerun for every release after it.
The record of a particular run (dates, results, who did what) lives outside the repo; this file is the procedure.

**How to run it.**
The phases go in order.
Anything in phases 1 to 3 that changes code means a new build, which sends you back through phase 2 for what changed and through all of phase 5.
Every pass condition is an artifact you read (a log line, a row count, a file you opened, a screen you saw), never an exit code (root `CLAUDE.md`, "Verify artifacts, not reports").
Write the expected result down before you look (root `CLAUDE.md`, "Predict before verifying").

**Who does what.**
**[A]** an agent can do it locally or in CI.
**[R]** read-only against production; allowed without asking.
**[W]** writes to production, changes a secret, deploys or touches DNS: the owner must ask for it in that session (root `CLAUDE.md`, "Production is live").
**[O]** only the owner can do it (Apple account, a physical phone, a signature, a judgement).
**[ASC]** App Store Connect, done by the owner or with the owner watching.

The operations detail behind many items is in `docs/Runbook.md`; the device commands are in `ios/CLAUDE.md`.

---

## Phase 0 · Decisions and blockers

These change what the rest of the list has to do, so they come first.

- [ ] **0.1 Visibility.** Unlisted or public. [O]
  - Unlisted is permanent for the app record (spec §11). Anyone with the link can still install.
  - Apple's unlisted page says the app must be final and submitted to App Review first, with a Review Note stating the unlisted intent. A request filed before approval may need filing again.
  - Apple's guidelines say an app built only for family and friends does not belong on the App Store. Describe the audience honestly; a small-business record-keeping tool is what the app is.
- [ ] **0.2 Third-party AI (Guideline 5.1.2(i)).** The server sends receipt OCR text to Anthropic for the parse sweep. Apple requires clear disclosure, naming the recipient, and explicit permission **before** personal data goes to a third-party AI. A privacy-policy mention alone is not enough. Choose one: [O]
  - an in-app consent step that names Anthropic, a per-user consent flag on the server, and a sweep that skips users who have not consented (money is already heuristic-only, so declining loses vendor and payment suggestions, not amounts);
  - or remove the LLM sweep;
  - or ship with disclosure only and accept a likely rejection.
- [ ] **0.3 Usage data (Guideline 5.1.1(ii)).** The fixed-vocabulary telemetry (`user_events`) has no in-app opt-out. Decide whether to add one before submission. [O]
- [ ] **0.4 The service will be run for the life of the listing:** a named privacy contact, a support channel that is answered, renewals paid, and backups watched. [O]
- [ ] **0.5 Accounts in good standing.** Every account the production stack runs on is in good standing for a public release, and its renewal date is recorded (3.10.4). [O]
- [ ] **0.6 Apple Developer Program License Agreement accepted** by the Account Holder at developer.apple.com. Export fails with `PLA Update available` until it is. [O]
- [ ] **0.7 Legal posture for Canada.** [O]
  - PIPEDA, or the provincial law that applies: a named accountable person, stated purposes, meaningful consent (financial information is sensitive, so express consent), safeguards, access requests answered within 30 days, and a record of every breach.
  - Québec Law 25, if any user may be in Québec: a published person in charge of privacy, a privacy policy in plain terms, a transfer assessment before data leaves Québec (Neon, R2, Anthropic, the VM), an incident register.
  - Québec's Charter of the French language for software offered there.
  - Disclosure that data is stored and processed outside Canada.
  - Get legal advice where unsure; record what was decided.
- [ ] **0.8 Retention promise.** The privacy page says receipts are kept six years and that deletion is by request. The app hard-deletes on request. Decide the true policy and say it everywhere (privacy page, deletion dialog, Review Notes). CRA's six-year rule binds the taxpayer, not the app. [O]
- [ ] **0.9 Old TestFlight installs.** TestFlight builds expire 90 days after upload, and an expired build will not open. Note each installed build's upload date and plan the new upload before it lapses. [ASC]

## Phase 1 · Changes the checks already require

Each item is a code or content change; do them before the build is cut.

- [ ] **1.1 Privacy policy link inside the app** (Guideline 5.1.1(i)), reachable before and after sign-in: the sign-in screen and Home's More menu. Today the app has none. [A]
- [ ] **1.2 Account deletion copy.** The confirmation (`ios/Kept/Screens/HomeView.swift`, "Delete your account?") says to "run an export from the web app first". Point it at the in-app Export instead, and keep it true to 0.8. [A]
- [ ] **1.3 Whatever 0.2 decided:** consent UI, server flag, sweep honouring it, tests on both sides; or the sweep's removal. Amend spec and DECISIONS in the same commit. [A]
- [ ] **1.4 Whatever 0.3 decided:** a telemetry toggle that the client honours before anything is queued. [A]
- [ ] **1.5 Camera denied.** The app never checks camera authorisation, and the scanner's failure path closes silently (`ios/Kept/Capture/CaptureFlowView.swift`). Show what happened and offer Open Settings, for Capture and for Add/Replace page. [A]
- [ ] **1.6 User-facing "This is a bug."** in `ios/Kept/Networking/APIError.swift`: replace with a sentence a reviewer can read without alarm. [A]
- [ ] **1.7 Non-Gregorian calendars.** Capture-day dates and export defaults use the device calendar's year (`ReceiptFormat.swift`, `FiscalPresets.swift`, `ExportView.swift`). Pin those computations to the Gregorian calendar and test with Japanese and Buddhist calendars. [A]
- [ ] **1.8 Empty export.** An export of a period with zero receipts must complete with an empty but valid zip, or refuse with a stated reason. Verify on the server; a reviewer with a brand-new account will try it. [A]
- [ ] **1.9 Large PDF import** reads the whole file into memory (`PDFImportModel.swift`). Measure a 50 MB PDF on a device; bound or stream it if memory spikes. [A][O]
- [ ] **1.10 Upload size.** The presigned PUT signs no content length, so object size is unbounded. Either sign a bound or record the decision. [A][O]
- [ ] **1.11 Isolation tests that may be missing:** a cross-user case for `POST /api/events` and for account deletion leaving the other user's rows and objects untouched. Read `events.test.ts` and `deleteAccount.test.ts`; add what is not there. [A]
- [ ] **1.12 Privacy policy rewritten** (`web/public/privacy/index.html`) to match the code and 0.2 to 0.8: [A][O]
  - every data type in `PrivacyInfo.xcprivacy`;
  - Anthropic as a recipient (what is sent: OCR text and the capture date, never images), and the consent;
  - where data lives (database region, object storage, origin region) and that it is outside Canada;
  - in-app deletion and what it removes, plus the backup prune window;
  - retention as decided in 0.8;
  - access and correction requests, breach notification, the accountable person and contact;
  - the telemetry and its opt-out;
  - a new "Last updated" date.
- [ ] **1.13 A real support page** (e.g. `web/public/support/`) with a working contact and what to include in a request. The web client answers 200 for every path, so a 200 at `/support` today proves nothing. [A]
- [ ] **1.14 Publish 1.12 and 1.13** with the Pages deploy (web/README). [W]
- [ ] **1.15 Privacy manifest** still matches the code: every collected type, every required-reason API (today only UserDefaults, `CA92.1`). Fix the manifest comment that says UserDefaults holds one key; there are three. [A]
- [ ] **1.16 Doc consistency** before the release is recorded: README route table against the routes `server/src/app.ts` registers; the spec against the code (a pass on 2026-12-06 corrected what the repository proves, spec update log; repeat it for what has changed since); the spec's "not deployed" notes on migration `0008` and the 2026-08-28 and 2026-09-01 batches, and the Runbook §2 line that says `0008` has not run against production, each settled by a production read and not by the repo [R]; the Runbook's first-deploy `fly logs` line and its remaining references to `docs/gates/wave-6.md`; the "Three verified backups" heading; `server/src/index.ts` env reads against the Runbook §0 table. [A]
- [ ] **1.17 Every change above:** DECISIONS entry plus spec amendment in the same commit (root `CLAUDE.md`, "Doc ownership"). [A]

## Phase 2 · Automated passes on the release commit

Run on the exact commit that will be built and deployed.

### 2.1 Repository

- [ ] **2.1.1** Working tree clean, on the release branch, pushed. Record the commit. [A]
- [ ] **2.1.2** `gitleaks` over the full history: zero findings. `git ls-files | grep -E '\.env|\.p8|backup\.env'` lists only the two `.example` files. [A]
- [ ] **2.1.3** Public-repo review of everything since the last release for personal identifiers and statements not meant to be public. [A][O]
- [ ] **2.1.4** CI green on the release commit for server and web: `gh run list --branch main --limit 4`. The server job's pinned runner and MinIO image still pull. [A]
- [ ] **2.1.5** `npm audit` in `server/` and `web/`: no high or critical; moderate ones listed and accepted or fixed. [A]
- [ ] **2.1.6** Dependency licences compatible with distribution. [A]

### 2.2 Server

- [ ] **2.2.1** Typecheck and lint clean. [A]
- [ ] **2.2.2** The full suite against real Postgres 16 and MinIO, zero failures, zero skips that were not there last release. [A]
- [ ] **2.2.3** **The real server, the real way** (root `CLAUDE.md`): from a clean checkout, config loaded as an operator would, `npm run dev`, then one real `GET /api/me` answering 401 JSON with `Cache-Control: no-store`. [A]
- [ ] **2.2.4** The production image built from `server/Dockerfile` refuses to start, each by name, on: missing `STORAGE_*`, http `STORAGE_ENDPOINT`, loopback `DATABASE_URL`, `DATABASE_URL` without sslmode, a session secret under 32 characters, missing `ANTHROPIC_API_KEY` (or whatever 0.2 changed), a partial set of the three Apple revocation variables, an unreachable database, unreachable storage. Neither unreachable case binds the port. [A]
- [ ] **2.2.5** Container runs as a non-root user; no dev dependencies beyond what the entrypoint needs; SIGTERM drains within the compose grace period. [A]
- [ ] **2.2.6** Migrations: no `.sql` newer than what production has, or the before/after-deploy order is written down (Runbook §2). `src/index.ts` never migrates on boot. A production `db:migrate` without `DATABASE_URL` refuses. [A]

### 2.3 The three constraints and the engineering rules

- [ ] **2.3.1 HST is its own field** in the schema, every route, both clients and the export; no code derives HST from the total; tip and other fees never fold into HST. [A]
- [ ] **2.3.2 No OCR value saves unconfirmed.** A create without an explicit confirmation lands pending; confirmed creates come only from a Save; the withheld-amount guard answers 409 `amounts_need_review`; web bulk confirm skips withheld rows; iOS swipe-confirm is refused on them. [A]
- [ ] **2.3.3 Per-user isolation.** `isolation.test.ts` green, and one cross-user test per route family located by file: receipts, images, options, summary, duplicates, restore, export jobs, events, account deletion. Denials are 404, never 403. [A]
- [ ] **2.3.4 `user_id` only from the session.** No body or query schema names a user; strict schemas refuse an unknown key with 400 (the three documented 1.0 (1) shims excepted); no route parameter names a user. [A]
- [ ] **2.3.5 Integer cents.** No float arithmetic on money in `server/src`, `web/src` or `ios/Kept` outside display; XLSX money is derived from the cents string. [A]
- [ ] **2.3.6 Category is free text.** No enum, foreign key or taxonomy on it. [A]
- [ ] **2.3.7 Pending is never in an export;** soft-deleted rows are never in any list, count, summary, duplicate search or export. [A]
- [ ] **2.3.8 Error masking.** No `catch {}` or empty handler that swallows signal, no `?? 0` on money, no silently defaulted value, in all three codebases (root `CLAUDE.md`, "Review discipline"). [A]

### 2.4 API behaviour

- [ ] **2.4.1** Every route except `/health` and `POST /api/auth/apple` answers 401 without a token. [A]
- [ ] **2.4.2** Every response, success and error, carries `Cache-Control: no-store`; every non-2xx has the `{"error":{"code":...}}` envelope with no stack or SQL. [A]
- [ ] **2.4.3** Literal routes (`/options`, `/summary`, `/possible-duplicates`, `/parse`) are not shadowed by `:id`. [A]
- [ ] **2.4.4** Route by route, the behaviours spec §6 states (status codes, limits, cursor rules, 409 shapes, restore conflicts, export single-flight, event bounds). [A]
- [ ] **2.4.5** The 17-spelling routing-bypass probe from `docs/security/review-2026-08.md` §6, rerun locally. [A]
- [ ] **2.4.6** 1 MiB body limit before routing, logged `refused:body-limit`; the largest legal create still fits. [A]
- [ ] **2.4.7** Edge secret compared in constant time; `/health` answers without it; CORS grants exactly `WEB_ORIGIN`, never `*`, and allows PUT. [A]

### 2.5 Money, dates and the export

- [ ] **2.5.1** Arithmetic warning is advisory and never blocks; `deriveMissingAmount` is never called from a route; the withheld-amount floor and its 2¢ allowance hold. [A]
- [ ] **2.5.2** Fiscal slicing with a non-December year end, a Feb 29 year end and leap years; iOS `FiscalPresets.swift` and `web/src/fiscalPresets.ts` agree on the same inputs. [A]
- [ ] **2.5.3** Dates: year 0000 refused; the parser discards readings in the future or older than seven years; a time zone west of UTC late in the evening does not shift a purchase date. [A]
- [ ] **2.5.4** Summaries never add currencies together; the 13% HST chip appears only on CAD. [A]
- [ ] **2.5.5** Export, generated locally from seeded data: 15 columns in the spec's order, identical across XLSX, CSV and JSON; filenames `{date}_{vendor-slug}_{8-hex}.{ext}` with `unknown-vendor` and `_p{n}`; every `image_filename` resolves; true file extensions; archive name per period; formula-shaped text stays text; row count and summed totals equal a SQL query of the same period. [A]
- [ ] **2.5.6** The zip opens in macOS Archive Utility, `unzip -t`, Numbers and Excel; on Windows in Explorer's built-in zip, 7-Zip and Excel. Windows has never been tested. [A][O]
- [ ] **2.5.7** An export over 4 GiB from the harness (ZIP64) opens on macOS and Windows, or the byte budget refuses it with "export a shorter period". [A][O]
- [ ] **2.5.8** Failure paths: an aborted job leaves no partial object; a source stall fails the job; a missing image's message leads with replace-page. [A]
- [ ] **2.5.9** The CSV imports into the accountant's software with dates and money parsed. [O]

### 2.6 Parse pipeline

- [ ] **2.6.1** iOS heuristic parser suites green; split-HST, ranking and summary-row cases pinned. [A]
- [ ] **2.6.2** Merge rule: amounts heuristic-only; `pdf-text` falls through; disagreement flags set; reviewed fields get no suggestion. [A]
- [ ] **2.6.3** The request to Anthropic carries only the capture date and OCR text, never an image or a typed field; thinking disabled; `max_tokens` 1024; prompt version stamped. [A]
- [ ] **2.6.4** Stored suggestions are immutable; the sweep's UPDATE is guarded by `llm_suggestions IS NULL`; failure records after three attempts. [A]
- [ ] **2.6.5** Parse logs carry no receipt contents (`logHygiene.test.ts`). [A]
- [ ] **2.6.6** Whatever 0.2 decided is enforced by a test: no request leaves for a user without consent. [A]

### 2.7 Web client

- [ ] **2.7.1** Tests and build clean. [A]
- [ ] **2.7.2** The built bundle carries no `localhost:3000` and no dev-token UI, with a positive control on a dev build; no sourcemaps in `dist/`. [A]
- [ ] **2.7.3** `_headers`: CSP `script-src 'self' https://appleid.cdn-apple.com` only; `connect-src`, `img-src` and `frame-src` name the R2 endpoint; the localStorage token decision still rests on that CSP. [A]
- [ ] **2.7.4** pdf.js loads only on PDF upload. [A]

### 2.8 iOS

- [ ] **2.8.1** Unit tests and UI tests green (`ios/CLAUDE.md`). A run where the test runner never connected is not a pass: fix the simulator and rerun. [A]
- [ ] **2.8.2** A clean build of both configurations with zero warnings, including the Swift concurrency notes the UI tests print today. [A]
- [ ] **2.8.3** Static analyser (`xcodebuild analyze`) clean. [A]
- [ ] **2.8.4** An accessibility audit (`XCUIApplication().performAccessibilityAudit()`) over every screen reachable in UI tests; failures fixed or recorded. [A]
- [ ] **2.8.5** The app launches and runs the UI suite on the oldest supported iOS (17) and on the current one, on the smallest supported screen (iPhone SE / 16e class) and the largest. [A]
- [ ] **2.8.6** Simulator screenshots at the largest Dynamic Type sizes, in Dark Mode, and in fr-CA with a comma decimal separator: nothing clipped, money input accepts "12,50". [A]
- [ ] **2.8.7** `InfoPlistConfigurationTests`, `ShippedConfigurationTests` and `ServerEnvironmentTests` green: Release reaches only `https://api.keptapp.net`, ignores the stored override, and compiles out the settings sheet and the UI-test harness (Guideline 2.5.19, no hidden features). [A]
- [ ] **2.8.8** Entitlements carry only Sign in with Apple; outbox writes use complete file protection; the session token lives in the keychain with `WhenUnlocked`, never in UserDefaults or a log. [A]

### 2.9 Review passes

- [ ] **2.9.1** A fresh security review of everything since the last reviewed commit (`/security-review`), with isolation, injection, storage-key traversal, SSRF in presigning, token handling and logging in scope. [A]
- [ ] **2.9.2** A code review of the same range for correctness, duplication and error masking (`/code-review`). [A]
- [ ] **2.9.3** An independent second-opinion review by a different model or worker, given the code rather than the first review's conclusions. [A]
- [ ] **2.9.4** Every finding fixed or recorded as accepted, with the reason. [A][O]

## Phase 3 · Production readiness

Read-only checks first; anything marked [W] waits for the owner.

### 3.1 The deployed server

- [ ] **3.1.1** Deployed sha recorded (`git -C /opt/kept rev-parse HEAD` on the VM); `git diff --stat <deployed>..<release> -- server/src` is empty or comments only, or deploy first. [R]
- [ ] **3.1.2** Deploy the release commit if 3.1.1 says so (Runbook §1), with `--migrate` only if a migration ships, after a fresh verified backup. [W]
- [ ] **3.1.3** Runbook §1 confirmations: compose `healthy`; log shows `Kept API listening on port 3000`, the storage probe and the parse model; `curl -i https://api.keptapp.net/api/me` answers 401 JSON with `no-store`; `/health` answers 200. [R]
- [ ] **3.1.4** The boot log carries no `Sign in with Apple token revocation is DISABLED` line. [R]
- [ ] **3.1.5** The previous image is still on the VM for rollback (Runbook §3). [R]

### 3.2 Secrets and configuration

- [ ] **3.2.1** Variable **names** in `/etc/kept/kept.env` match `server/ops/prod/kept.env.example` and Runbook §0; nothing unexpected (`RECEIPT_PARSE_MODEL`, `PORT`, `STORAGE_REGION`) is set by accident. File mode 0600, directory 0700. [R]
- [ ] **3.2.2** `ANTHROPIC_API_KEY` is valid: an in-container `GET /v1/models` answers 200 (or the variable's requirement is gone, per 0.2). Count receipts whose parse ended in a failure record while a key was dead, and decide whether to re-sweep them. [R][W]
- [ ] **3.2.3** A Sign in with Apple key minted in the developer portal and the three variables set together (Runbook §0); 3.1.4 then passes. [O][W]
- [ ] **3.2.4** Rotation status recorded for every secret: session signing secret, edge secret (its value has been displayed once), R2 token, Anthropic key, Neon password, tunnel token, backup-watch token. Rotate anything whose exposure is not accepted. [O][W]
- [ ] **3.2.5** The R2 token is scoped to bucket `kept`, object read and write, nothing more. [R]

### 3.3 Database

- [ ] **3.3.1** `drizzle.__drizzle_migrations` matches `server/drizzle/` one for one. [R]
- [ ] **3.3.2** Schema: `receipts_confirmed_complete_ck`, `status DEFAULT 'pending'`, the partial unique indexes on `(user_id, sha256)` and `(receipt_id, page)`, the `updated_at` trigger. [R]
- [ ] **3.3.3** Data health: confirmed rows whose parts do not reconcile, compared with the last count; known-wrong values from earlier reviews closed or accepted; no confirmed row without a total. [R]
- [ ] **3.3.4** The database plan's limits (compute hours, storage, connections, history window) against expected load, and autosuspend wake time against the app's 10-second request timeout. [R][O]

### 3.4 Object storage

- [ ] **3.4.1** Bucket `kept` is private: no public bucket URL, no custom-domain exposure. [R]
- [ ] **3.4.2** CORS rule grants exactly `https://keptapp.net`, PUT and GET, `Content-Type`; a preflight from another origin gets nothing. [R]
- [ ] **3.4.3** Exactly one lifecycle rule on `kept`: prefix `exports/`, 30 days; none on user prefixes; none on `kept-backups`. [R]
- [ ] **3.4.4** Presigned URLs expire after 300 seconds and bind the content type. [A][R]
- [ ] **3.4.5** A policy for orphaned objects (uploads with no row), written down; a one-time read-only count. [R][O]
- [ ] **3.4.6** The bucket's location recorded, for the privacy policy. [R]

### 3.5 Cloudflare and the network

- [ ] **3.5.1** SSL mode Full (strict); minimum TLS 1.2; HSTS on `keptapp.net`. [R]
- [ ] **3.5.2** The rate-limit rule on `POST /api/auth/apple` is enabled, with its threshold and action written into Runbook §5; decide whether the rest of the API needs one. [R][O]
- [ ] **3.5.3** No Bot Fight Mode, challenge or WAF rule that would answer the iOS app with a challenge page; a request with the app's own User-Agent passes. [R]
- [ ] **3.5.4** The `edge-secret` Transform Rule's expression is exactly `http.host eq "api.keptapp.net"`. Read the expression only, never the value. [R]
- [ ] **3.5.5** Tunnel `kept-api` healthy, connector version current, `cloudflared` enabled to start on boot. [R]
- [ ] **3.5.6** DNS records audited: nothing stale, nothing pointing at a destroyed host; DNSSEC decided. [R][O]
- [ ] **3.5.7** The live Pages bundle hash equals the local `dist/index.html`; `/privacy/` and the support page serve the new text with the CSP headers. [R]

### 3.6 The VM

- [ ] **3.6.1** Security updates applied; unattended upgrades enabled for Ubuntu and `cloudflared`. [R]
- [ ] **3.6.2** **Reboot test:** after a reboot, the container and the tunnel come back by themselves and 3.1.3 passes. [W]
- [ ] **3.6.3** Disk headroom (`df -h`), Docker log rotation in effect, old images pruned except the rollback one, memory and swap under normal load. [R]
- [ ] **3.6.4** SSH: key only, no password login, the network security group's SSH source restricted as far as practical; no other inbound port. The API port is bound to 127.0.0.1. [R][O]
- [ ] **3.6.5** Clock synchronised. [R]

### 3.7 Capacity

- [ ] **3.7.1** A full-year export on the VM stays under the container's memory limit (the measured numbers were never from the VM). [W]
- [ ] **3.7.2** The first real export through R2 multipart: an export over 8 MiB completes and its zip downloads and opens. Never exercised in production. [W]
- [ ] **3.7.3** A burst of concurrent sign-ins and list requests does not exhaust the database pool or the VM. [A][O]
- [ ] **3.7.4** Anthropic rate limits and a monthly spend limit set in its console. [O]

### 3.8 Real flows against production that have never run

- [ ] **3.8.1** **Token revocation:** with 3.2.3 done, delete a spare Apple ID's account; the log shows a successful revocation, and Kept disappears from that Apple ID's Settings → Sign-In & Security → Sign in with Apple. [O][W]
- [ ] **3.8.2** Web sign-in end to end on `https://keptapp.net` with real Apple. [O]
- [ ] **3.8.3** Session expiry and renewal on a real phone, with typed work kept. [O]

### 3.9 Backups

- [ ] **3.9.1** `npm run db:backup-status`: last success under 24 hours; the log shows restore-compare, image mirror and off-site read-back all succeeded. A dump file on disk alone proves nothing. [A]
- [ ] **3.9.2** The launchd agent is loaded and enabled. [A]
- [ ] **3.9.3** A restore drill on the newest dump with every image re-hashed (Runbook §4): zero missing, zero unreachable. [A][R]
- [ ] **3.9.4** Images restored into a throwaway bucket once. [W]
- [ ] **3.9.5** The backup-watch Worker armed (`POST /check` gives the next 12:00 UTC); a test alert lands in the inbox, not Junk. [O]
- [ ] **3.9.6** The laptop that holds the only copy outside Cloudflare is itself backed up. [O]

### 3.10 Monitoring and alerting

- [ ] **3.10.1** An external uptime check on `https://api.keptapp.net/health` that alerts someone. None exists today. [O]
- [ ] **3.10.2** Decide, cover or accept each unmonitored failure: 5xx rate, process death after boot, tunnel down (530), database outage, Anthropic outage, export failures, revocation failures, VM disk full, subscription lapse. [O]
- [ ] **3.10.3** Budget or spend alerts on every paid or credit-limited account. [O]
- [ ] **3.10.4** A renewals calendar: Apple Developer membership, the `keptapp.net` domain, the hosting subscription, any free-tier limits. The app disappears from the store if the membership lapses. [O]

### 3.11 Incidents

- [ ] **3.11.1** A written breach procedure: assess real risk of significant harm, notify the regulator and the people affected, and keep a record of every breach. [O]
- [ ] **3.11.2** How users hear about an outage, and how a support request is answered. [O]
- [ ] **3.11.3** Key-compromise steps for each secret in 3.2.4 (Runbook §0, "Change a secret"). [A]

## Phase 4 · Build and upload

- [ ] **4.1** Bump `CURRENT_PROJECT_VERSION` on the Kept target's Debug and Release configurations so the pair exceeds every earlier upload; commit. [A]
- [ ] **4.2** Archive (`ios/CLAUDE.md`). In `Products/Applications/Kept.app/Info.plist`: the new version pair, `DTSDKName` at or above Apple's current minimum (see developer.apple.com/support/upcoming-requirements), `MinimumOSVersion` 17.0, no `NSAppTransportSecurity`, no `NSLocalNetworkUsageDescription`, `ITSAppUsesNonExemptEncryption` false, `UIDeviceFamily` `[1]`, `CFBundleIconName` present; `PrivacyInfo.xcprivacy` in the bundle and `Info-Debug.plist` not. [A]
- [ ] **4.3** `strings` on the binary finds no dev-only server address in use and no debug UI strings. [A]
- [ ] **4.4** Export with `destination=upload`; then a `destination=export` sibling: `codesign -dvvv` shows `Authority=Apple Distribution`, the profile has `get-task-allow=false` and no `ProvisionedDevices`. Record that it is a sibling. [A]
- [ ] **4.5** Processing complete in App Store Connect; the build shows in TestFlight with no compliance question; Internal Testers have it. [ASC]
- [ ] **4.6** Every existing tester's phone updated; each opens and shows its receipts. [O]

## Phase 5 · Physical devices, on the TestFlight install of the build to be submitted

⚠ **Run deletion only on a spare Apple ID.** Sign in with Apple maps one Apple ID to one Kept account; deleting "the test account" while signed in with a real person's Apple ID deletes their receipts.
Screen-record the reviewer pass (5.11); it is the recording App Review asked for.
Use every device available: the owner's iPhone, a second iPhone, the smallest screen, an iPad (iPhone apps run there in compatibility mode and reviewers use them), and an iOS 17 device if one exists.
The case-by-case script, written from the code, is the device test matrix kept with the release record; every case in it is part of this phase.

- [ ] **5.1 Sign-in:** first sign-in sharing email and name; Hide My Email; returning user; cancel; airplane mode; double tap; relaunch; reboot before first unlock; session expiry on Home and with a form open; renewal with the same and with a different Apple ID; sign-out with and without queued receipts, and signing back in as the same and as a different Apple ID. [O]
- [ ] **5.2 Account deletion** (spare Apple ID): the dialog's text; Keep my account; cancelling Apple's re-authorisation; completing it; with queued receipts on the phone; airplane mode between sheet and request; double tap; signing in again gives an empty account; 3.8.1's Settings check. [O]
- [ ] **5.3 Capture:** first camera prompt and its text; allow; deny, then 1.5's message, then re-enable in Settings; cancel; retake; one page; three pages as one receipt and as three; a full-length grocery slip; poor light and a crumpled slip; 30 pages in one session; background while reading; Later with and without edits; an invalid amount then Later; swipe-down does not dismiss; low storage. [O]
- [ ] **5.4 PDF import:** one text PDF; ten at once; cancel; a scanned PDF with no text layer; a PDF that is not a receipt; a 50 MB PDF (watch memory); a password-protected PDF; a corrupt file mid-batch; an iCloud file not downloaded while offline; the same PDF twice; PDF zoom. [O]
- [ ] **5.5 Confirm form:** blank total; invalid and oversized amounts; Done and the sign button; scroll dismisses the keyboard; total follows parts until typed; date and HST disagreement notes; no date found; HST chip; derived-fill and tip/fees buttons; the server's second opinion after a few seconds, never changing a value by itself; the arithmetic warning and Save anyway; withheld total; possible duplicate; past-value menus and the searchable sheet; vendor defaults; over-long text; Save for later; Delete; offline Save; Edit then Cancel; image zoom and page chevrons. Values the OCR suggested save only when Save is tapped. [O]
- [ ] **5.6 Confirm queue:** the pending badge; confirm all; set one aside; offline while loading; close midway. [O]
- [ ] **5.7 Home:** brand-new empty state; search; every sort, order and filter; date range with earliest after latest; clear filters; pull to refresh offline; paging past 50; month headers; pending rows; summary per currency; swipe delete and Undo; swipe confirm and its 409; detail for pending, confirmed and imageless receipts; a presigned image left open past five minutes; delete from detail; replace a page; add a page offline; Manage values rename, merge, remove and blank rename. [O]
- [ ] **5.8 Outbox:** two captures in airplane mode, then back online with the app open; force-quit mid-upload; lock straight after capture; background for ten minutes; server 5xx and 429 backoff; a 400 or 409 needing attention, then Edit and Discard; a duplicate after a lost response; a corrupt image on disk. Nothing captured is ever lost. [O]
- [ ] **5.9 Export:** new account; every preset; fiscal year stepper; a range with one end; **zero receipts** (1.8); download and Save to Files; AirDrop and Mail; cancel mid-download; offline download; a second export while one runs; an old expired or failed job; leaving and returning mid-generation. Open the saved zip on a computer. [O]
- [ ] **5.10 System conditions:** airplane mode on every screen; a very slow network (Network Link Conditioner); low storage; backgrounding during every long operation; the largest Dynamic Type sizes; Dark Mode; VoiceOver on every control (tappable images announced as buttons, swipe actions in the rotor); Reduce Motion; fr-CA region with a comma decimal; 24-hour time; a non-Gregorian calendar (1.7); a time zone west of UTC late at night; delete and reinstall (the keychain session survives, queued receipts do not); iPad compatibility mode; iOS 17. [O]
- [ ] **5.11 The reviewer's pass, recorded:** fresh install on a spare Apple ID, no data, a US-style receipt (sales tax, USD) and a Canadian one, plus a sample PDF for a reviewer without paper; the privacy link (1.1); consent (1.3); capture, confirm, list, detail, export, sign out and in, delete account. [O]
- [ ] **5.12 Upgrade path:** an older build with queued receipts updated to this one keeps its session and uploads the queue. Before the App Store release, drain every tester's outbox. [O]
- [ ] **5.13 Instruments on a device:** no leaks over a capture-confirm-export session; memory during a 30-page scan and a large PDF; launch time. [A][O]

## Phase 6 · App Store Connect

- [ ] **6.1 App information:** name (30 characters), subtitle, primary category Finance, content rights, the standard licence agreement or a custom one. [ASC]
- [ ] **6.2 Age rating:** the current questionnaire, every question answered, including any added since the last submission. [ASC]
- [ ] **6.3 App Privacy:** matches `PrivacyInfo.xcprivacy` type for type (seven since 2026-08-28; Product Interaction for Analytics is the one most easily missed), linked to identity, none for tracking; consider whether receipts also count as Purchase History; the privacy policy URL is the new page. [ASC]
- [ ] **6.4 Pricing and availability:** Free; countries as decided; untick availability on Apple silicon Macs and Apple Vision Pro (the document scanner is not there); distribution method per 0.1. [ASC]
- [ ] **6.5 Screenshots** at the size App Store Connect currently requires for iPhone, showing the app in use (Guideline 2.3.3, not only the sign-in screen), with fictional receipts only (2.3.9), no alpha channel. [ASC][A]
- [ ] **6.6 Text:** description, promotional text and keywords accurate, with no claim the app cannot back (no promise of CRA compliance or of replacing the paper); version and copyright. [ASC]
- [ ] **6.7 URLs:** support URL is the real page (1.13); marketing URL optional. [ASC]
- [ ] **6.8 App Review information:** contact name, phone and email; sign-in explained (Sign in with Apple only, so no demo account; any Apple ID works); where Delete account is; the AI consent and where it appears; that any paper receipt works and a sample PDF is attached; the unlisted intent if 0.1 chose it; the recording attached. [ASC]
- [ ] **6.9 Accessibility Nutrition Labels:** filled in or knowingly left for later. [ASC]
- [ ] **6.10 Compliance:** export compliance answered by the plist; EU trader status irrelevant while not in the EU; agreements, tax and banking show nothing outstanding. [ASC]
- [ ] **6.11 Build selected** is the one phase 5 tested. Release: manual. [ASC]

## Phase 7 · Submission

- [ ] **7.1** Final gate: every box above ticked or explicitly accepted, the owner has read the open-risk list, and nothing changed since phase 5. [O]
- [ ] **7.2** Attach the new build to the version that has unresolved issues and resubmit it from there; in the App Review message, answer each of Apple's earlier questions and list what changed, with the recording. [O][ASC]
- [ ] **7.3** If 0.1 chose unlisted, file or refile the unlisted request as Account Holder once the build is submitted. [O]
- [ ] **7.3a** If 0.1 chose public and an unlisted request was ever filed, ask Apple to withdraw it and say so in the Review Notes: an unlisted conversion is permanent for the app record. [O]
- [ ] **7.4** Watch for App Review messages and answer the same day; any requested change goes back through the phases it touches. [O]

## Phase 8 · Release and after

- [ ] **8.1** Release by hand when ready; if unlisted, confirm the link works logged out and that the app does not appear in search. [O][ASC]
- [ ] **8.2** Install from the store over a TestFlight install, with the outbox drained first: session and receipts intact. [O]
- [ ] **8.3** Give testers the store link; move them off TestFlight. [O]
- [ ] **8.4** Watch the request log for the first store sign-ins and any 4xx/5xx pattern for 72 hours (Runbook §7). [R]
- [ ] **8.5** A backup taken and verified after release. [A]
- [ ] **8.6** Record the release: DECISIONS entry and spec amendment, the run record outside the repo, memory. [A]
- [ ] **8.7** Diary dates: Apple's next SDK and minimum-iOS requirement, new App Store Connect declarations with deadlines, TestFlight expiry of any beta build, every renewal in 3.10.4. [O]
- [ ] **8.8** Keep the privacy policy, the manifest and the App Store label in step on every later release (Phase 1.12, 1.15, 6.3). [A]
