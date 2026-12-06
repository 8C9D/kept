---
name: refresh-receipts
description: "Bring one user's Kept receipts up to date from online sources: receipt mail and merchant accounts, as opposed to paper receipts scanned on the phone. Reports what Kept holds and how old it is, collects what the mailboxes and sites hold, turns it into reviewable candidates, checks them against Kept for duplicates, and imports only what the owner approves. Use when the owner asks to refresh, catch up or backfill Kept's online or digital receipts. Takes an optional `status` (report only: no sites, no writes) or source names to narrow the run. Not for fixing receipts already in Kept, and not for refreshing memory."
argument-hint: "[status | <source> ...]"
---

# Refresh Kept's online receipts

Kept's success test is that a receipt is captured in under a minute and never thought about again. Paper receipts get that from the phone. Receipts that arrive by email or sit in a merchant account never pass a camera, so they pile up outside Kept until someone collects them. This skill is that collection.

It reads a **local restore** of a Kept backup, the owner's mailboxes and merchant accounts, and the receipt store on disk. It writes the store and a private workspace. It writes **production** in one step only, step 8, and only what the owner approved in this session.

Per-source behaviour (which sites exist, how each one signs in and lists orders, what broke last time) is private: it lives in `~/.kept/refresh/sources.md`, not in this public repository. Read it before opening a browser, and update it in the same run when a source behaved differently.

## Hard rules

- The owner signs in. Never type, read or store a password or a one-time code. Terms pages, two-factor prompts and account creation are the owner's.
- Every site stays read-only: no orders, returns, cancellations, reviews, address or payment changes, no "resend by email", nothing that records an answer on the account. Downloading the owner's own receipt is the only thing that leaves a site.
- If the browser extension refuses a site, say so and ask. Do not change its settings or work around the refusal.
- Nothing is invented. A value the evidence does not print is null (`sidecar.md`). Constraint 2 of the project holds: no extracted value is saved without a person confirming it, and the review in step 7 is that confirmation.
- One user only. The user id comes from `~/.kept/refresh/config.json`; every query names it; another user's rows are never listed, and their count is the same before and after.
- No amount, card number, address or person's name goes into the repository, a commit message, or a message to another session. Scripts here print dates, counts and paths.
- Production is written only through the API, with the owner's own session token, after a backup, after the owner's yes in this session. No direct database writes.
- A refused candidate is a finding. Never edit a document to make it pass, and never force a duplicate through.

## 1. Report what is stale

    S=.claude/skills/refresh-receipts/scripts
    $S/scratch-db.sh start                      # newest dump under ~/.kept/backups/pg into a throwaway local Postgres
    cd server && npx tsx ../$S/freshness.mts    # dates, counts and vendor names; never amounts

`scratch-db.sh` prints row counts after the restore, because `pg_restore` exiting 0 proves nothing. The report shows, for the configured user, live, confirmed and pending counts, purchases by year, and per vendor the newest receipt and its age.

If the newest dump is more than a day old, say so: the report describes Kept as of that dump. A fresh one is a production read (`npm run db:backup`), which the owner approves.

With `status`, stop here, run `$S/scratch-db.sh stop`, and report.

## 2. Prepare

- **Workspace.** `~/.kept/imports/<YYYY-MM-DD>-online-refresh/`, mode 700. Real purchase records live there, never in the repository.
- **Vocabulary.** `npx tsx ../$S/freshness.mts --vocabulary > <workspace>/vocabulary.txt`, for the readers in step 5.
- **Scope.** Settle with the owner, before collecting, which sources are in, how far back, and which kinds of document count (`purchase` only, or also `payment-notice` and `deposit`). These change the work several-fold.
- **Targets.** If a ledger of card charges is available, list the charges that have no receipt by merchant. It says which sites are worth a sign-in and which are not.

## 3. Collect mail

The store is the folder of saved receipt files (`sources.md` names it). Check what it already holds before fetching anything.

1. List each mailbox's messages (metadata only) and compare with the store by **Internet Message-ID**, not by a provider's own id: those change when a message is moved.
2. Review what is not in the store by sender and subject, newer than the last pull first, then older mail the last pull's selection missed. Receipt words in a subject are a hint; a sender the owner buys from is a better one.
3. Save exact `.eml` copies of the receipt-like ones into the store. A connector that cannot give raw mail gives an HTML body and attachments instead; save those.

Reading a mailbox uses the owner's existing sign-in to their own mail tool. It never sends, moves, deletes or marks anything.

## 4. Collect from merchant accounts

1. Open several sign-in pages at once, one per tab, say which by audio, and ask one question listing them, so the owner signs in once per round and ticks the ones that worked. A site whose session expires in minutes gets a round to itself and is read first.
2. Go straight to a signed-in site: order or purchase history, as far back as it lists.
3. Compare its list with what Kept and the store hold. Fetch only what is missing: the site's own receipt PDF where it offers one, otherwise the order page saved with `scripts/save-page.js`.
4. Move each download into the store under a folder for the site, named `YYYY-MM-DD-site-what.ext`. Print names and sizes only.
5. Say the site is done. The owner never signs back in to a finished site.

A site that cannot be reached, shows nothing, or holds the orders under a login the owner no longer has is recorded as not read, with the reason. It is never filled in from memory or from a card statement.

## 5. Turn files into candidates

A candidate is a document plus a JSON sidecar (`sidecar.md`). Reading several hundred files is parallel work:

1. Split the unheld files into batches of about 35, related files together (an order's confirmation, shipping notice and saved page are one unit). Each batch is a folder in the workspace with a `worklist.json`.
2. Give each batch to a reader with `reader-brief.md`, the batch path, and the owner's ruling on kinds. Readers do not see this session.
3. A receipt read from a site in step 4 gets its sidecar from whoever read the site, in a `sites/` folder.

Do not hand a reader another extractor's totals. Two independent reads that agree are evidence; a reader shown the answer returns it.

## 6. Check

    cd server && npx tsx ../$S/check-candidates.mts <workspace>

It validates every sidecar, hashes every document, and classes each candidate against the local restore: `new`, `held`, `held-pending` (it could supply the total of a pending receipt), `deleted-in-kept` (the owner deleted it once), `duplicate-in-run`, `possible-duplicate`, `imported`, `invalid`. It writes `check.json`, `review-table.md` and `import-queue.json` into the workspace and prints counts.

Then read the result yourself. The checker matches on vendor words, totals and dates; it cannot know that a payment processor and a merchant are the same purchase, or that two readers named one store differently. Move a candidate that should not be offered into `_superseded/` inside its batch, add a `duplicate-of` line to that batch's `skips.jsonl`, and run the check again. Exit code 1 means a sidecar has a problem; fix the sidecar from its evidence, never the evidence.

## 7. Review with the owner

    cd server && npx tsx ../$S/review-page.mts <workspace> && open <workspace>/review.html

The page lists every candidate with its document one click away. The owner ticks what goes in, notes changes, and saves `kept-refresh-decisions.json`. Flagged candidates and possible duplicates are theirs to rule on one by one; clean ones can be approved by section.

Apply the notes to the sidecars, run the check and the page again if anything changed, and rehearse:

    cd server && npx tsx ../$S/rehearse.mts <workspace> --decisions <decisions file>

It builds each request with the importer's dry run and validates it against the server's own `createReceiptSchema`. Run it against the **deployed** commit's schema: the schema is strict, and a key the running build does not know rejects the write.

If the owner leaves the choice to you instead of ticking rows, do not confirm on a single read. Write the decisions file yourself from evidence: a candidate is confirmed only when a second independent source agrees with its reader on total and currency (another extractor's reading of the same file, a second reader who was not shown the first reading, or a card or bank statement line of that amount within a few days). Anything with one read, a doubtful flag, or no proof the money was taken goes in with `"asPending": true`, so it waits in the app's confirm queue, or stays out with the reason noted. Say which rule put each candidate where.

Three things are not imports and are put to the owner separately, item by item: filling a pending receipt's total from a `held-pending` candidate, correcting a receipt Kept already holds, and removing duplicates found in Kept. Those change data a person may have confirmed. Write one correction file per item and apply each approved one with `correct-one.mjs`, which refuses unless the receipt still holds the values the correction was written against, and reads it back afterwards.

## 8. Import

Only with the owner's yes in this session, in this order:

1. **Backup.** `cd server && npm run db:backup`, and name the dump.
2. **Token.** The owner supplies their own session token. It is read out of a browser for them only when they say so in that session, each time it is needed; it then goes from the browser to the command through the clipboard and is never displayed. Either way it sits where the command can read it without it appearing in the conversation, and it is removed afterwards.
3. **One first.** `node $S/import-approved.mjs <workspace> --decisions <file> --limit 1`. It asks the API whose token it is and refuses if that is not the configured user. Read the one receipt back before going on.
4. **The rest.** The same command without `--limit`. It stops at the first failure; a rerun skips what the ledgers record.
5. **Corrections.** `node $S/correct-one.mjs --file <correction.json>` for each one the owner approved, one at a time.

`ocrRawText` and `ocrSuggestions` are never sent: those columns record what a parser suggested at a camera capture, and these were never captured.

## 9. Verify

- Take a fresh backup, restore it (`scratch-db.sh stop`, then `start`), and run the freshness report and the check again. Every imported candidate should now class as `imported` or `held`, and the user's live count should have risen by exactly the number imported.
- The other users' receipt counts are unchanged.
- Open two imported receipts in the app and look at the document.
- Say what each check proves. A count that rose by the right number shows the writes landed; it does not show the values are right. The owner's review is what vouched for the values.

## 10. Report and clean up

- Per source: collected, already held, could not be reached and why.
- Per class: imported, left for the owner (with the reason), skipped.
- What is still stale and what would fix it: a sign-in the owner skipped, a site that refused the browser, an account under an old login.
- The backup's name and the workspace path.
- `$S/scratch-db.sh stop`: the scratch cluster holds real records and does not outlive the run.
- Update `~/.kept/refresh/sources.md`.
