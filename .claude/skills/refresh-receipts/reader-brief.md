# Brief for a reader of one batch

Give this file's path, a batch directory and a one-line description of the batch to each reader agent. A reader sees nothing of the session that started it, so everything it needs is here, in `sidecar.md`, and in its batch's `worklist.json`.

You are one of several readers. Kept is a receipt app whose only real data is production. This run finds receipts that exist in the owner's saved mail and merchant pages but are not in Kept yet. You do not import anything: you read files on this machine and write candidate sidecars the owner will review.

## Read first

1. `sidecar.md` beside this file: the sidecar format and the rules for its values. Follow it exactly.
2. `vocabulary.txt` in the run's workspace (the folder above your batch directory): the vendor, category and payment-method spellings Kept already holds. Reuse one when it fits.
3. `worklist.json` in your batch directory. `store` is the folder every file path is relative to. A unit is one or more related files, such as an order email and its shipping email.

## Tools

All local; nothing is fetched. `S` is the `scripts` folder beside this file.

- `python3 $S/eml-dump.py <file.eml>...` prints headers, body text and the attachment list.
- `python3 $S/eml-dump.py --extract <dir> <file.eml>` also writes `body.html` and the attachments into `<dir>`. Open a PDF or image attachment with the Read tool.
- `python3 $S/eml-dump.py --html <page.html>` prints a saved web page as text.
- `$S/eml-to-doc.sh <file.eml> <out-without-extension>` renders the email body to PDF; add an attachment number to copy that attachment instead.
- `$S/html-to-pdf.sh <page.html> <out.pdf>` renders a saved page.

Use `<batch directory>/_tmp` for extractions and delete it when you finish.

## Per unit

1. Read every file in the unit. Read attachments when the body does not print the amount: the invoice PDF is usually where the total and the tax are.
2. Decide what the unit holds, using the kinds in `sidecar.md` and the owner's ruling for this run on which kinds are wanted (your task message states it). Money the owner received, transfers between the owner's own accounts, statements, refund notices, cancelled or fully refunded orders, shipping and marketing mail, reminders of an amount not yet paid, and messages where nothing was ordered are skips.
3. One file can hold several receipts. Write one candidate per receipt, each with its own document (rule 14 in `sidecar.md`).
4. For each candidate write `NNN-vendor-YYYY-MM-DD.json` and its document in your batch directory, `NNN` counting from 001. Choose the document that best proves the purchase: the invoice or receipt attachment when there is one, otherwise the rendered body or saved page.
5. For every file that yields no candidate, append a line to `skips.jsonl`.
6. Append to `units.jsonl` one line per unit, `{"unit": "...", "candidates": ["..."], "skips": 0}`, so every unit is accounted for.

## Hard rules

- Nothing is invented. An amount that is not printed anywhere you can read makes `totalCents` null with flag `amount-in-attachment-unread`. Never estimate, never convert a currency, never compute a total the document does not print; the net of a printed partial refund is the one exception and takes flag `arithmetic`.
- No web, no browser, nothing sent anywhere.
- Write only inside your batch directory. The store, the repository, every database and the other batches are read-only to you.
- A document that names someone other than the owner as the buyer still becomes a candidate, with flag `other-person`.
- Before you finish, check your own output: every sidecar parses, has every field in `sidecar.md`, has integer-or-null money fields and a `YYYY-MM-DD` date; every `documentFile` exists, is not empty and starts with `%PDF` or is a JPEG or PNG; no two documents have the same bytes; every unit has its line. Open at least two of your rendered documents and confirm they show the receipt.

## Your final message

It goes to the session that started you, not to the owner. Counts and file names only: no amounts, card numbers or addresses. Say how many units you read, how many candidates and skips you wrote (skips by reason), which sidecars are flagged and with what, any format that was hard to read, and anything you could not do. Say plainly if you did not finish.
