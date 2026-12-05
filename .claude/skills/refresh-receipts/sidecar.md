# Candidate sidecars

One candidate receipt is two files side by side in the run's workspace: the document Kept will hold (`NNN-vendor-YYYY-MM-DD.pdf`, or `.jpg`/`.png`) and a JSON sidecar of the same name. The sidecar is what a person reviews and what `import-one.mjs` sends.

## Fields

```json
{
  "source": "outlook",
  "sourceRef": "<Message-ID, order number, or store-relative file path>",
  "evidence": ["email-eml/vendor/2026-01-02-subject.eml"],
  "sourceFrom": "billing@vendor.example",
  "sourceSubject": "Your receipt",
  "sourceDate": "2026-01-02T15:04:05Z",
  "kind": "purchase",
  "vendor": "Vendor Inc.",
  "purchasedAt": "2026-01-02",
  "subtotalCents": 1000,
  "hstCents": 130,
  "tipCents": null,
  "otherFeesCents": null,
  "totalCents": 1130,
  "currency": "CAD",
  "currencyStated": true,
  "category": "Software",
  "paymentMethod": "Visa 1234",
  "orderNumber": "INV-0001",
  "notes": "Invoice INV-0001: one month of the Pro plan.",
  "confidence": "high",
  "extractionNotes": "Total and tax read from the PDF invoice attached to the email.",
  "flags": [],
  "documentFile": "001-vendor-2026-01-02.pdf"
}
```

- `kind` is `purchase` (a merchant issued it), `payment-notice` (a bank or payment system says money was sent: an e-Transfer, a bill payment) or `deposit` (money put into a betting, gaming or stored-value account). Whether the last two are imported is the owner's ruling for the run; record the kind either way.
- `sourceRef` must be stable across runs: a re-read of the same message or order yields the same value. It is how a second run knows a candidate was already imported.
- `evidence` lists every store file the values were read from, relative to the receipt store.
- `orderNumber`, `currencyStated`, `kind`, `confidence`, `extractionNotes`, `flags`, `evidence` and the `source*` fields are for review and matching. The API never sees them; anything the owner should keep goes in `notes`.

## Rules for the values

These come from the project's constraints and the owner's standing rulings. They are not style.

1. **Nothing is invented.** Every value is printed in the evidence. A value the evidence does not print is `null`. A total that cannot be read makes `totalCents` null, which imports the receipt as pending so the owner fills it in; it is never estimated, converted from another currency, or inferred from a card statement.
2. **Money is integer cents.** `1130`, never `11.30`.
3. **HST is its own field.** `hstCents` is Canadian GST/HST/PST as printed, split lines summed. Tax of any other country, shipping, service and delivery fees, bag fees and deposits go in `otherFeesCents`. A tip goes in `tipCents`. None of them is folded into another field.
4. **Absent is null, printed zero is zero.** A receipt with no tax line has `hstCents: null`; one that prints `Tax 0.00` has `0`.
5. **Record the cash charged.** When the invoice gross and the amount actually charged differ (store credit, a gift card, a partial refund), `totalCents` is what was charged, and `notes` and `extractionNotes` say how the two figures relate. The parts may then not add up to the total; say so in `flags` (`arithmetic`).
6. **A fully refunded or cancelled order is not a receipt.** Skip it and say so in the skip log. A refund notice on its own is never a receipt.
7. **A zero total is a receipt** when it is a real billing event (a promo month of a subscription). It is not one when nothing was ordered.
8. **Currency is what the document prints.** A code or a symbol that names it (`CA$`, `US$`, `USD`) sets `currencyStated: true`. A bare `$` takes the currency the merchant bills in and sets `currencyStated: false` with flag `currency-assumed`.
9. **`purchasedAt` is the day of the purchase** as the document prints it (order date, invoice date, ride date), not the day the email arrived, unless the email is the only date there is (flag `date-from-email`).
10. **`vendor` is the merchant's name as the owner would recognise it,** matching the spelling Kept already holds for that merchant when it holds one (the freshness report lists them). A marketplace or delivery order names the store: `Store (DoorDash)`.
11. **`category` is free text.** Reuse a category the owner already uses when one fits; never build a taxonomy.
12. **`paymentMethod`** is the card brand and last four digits if printed, otherwise null. Never a full card number.
13. **`notes`** is one or two lines: the order or invoice number and what was bought. No addresses, no other people's contact details.
14. **One document, one receipt.** Kept refuses a document whose bytes are already attached to another receipt of the same user. An email that lists several orders needs a separate document for each (the saved order page, or a per-order rendering); flag `shared-document` when that is not yet solved.

## Flags

`arithmetic`, `currency-assumed`, `date-from-email`, `amount-in-attachment-unread`, `possible-duplicate`, `shared-document`, `not-paid-yet` (an invoice that says "amount due"), `low-confidence`, `other-person` (the document names someone other than the owner as the buyer).

A flagged candidate is shown to the owner on its own; an unflagged one is shown in a batch.

## The skip log

Every file opened and not turned into a candidate gets one line in `skips.jsonl` beside the sidecars:

```json
{"evidence": "email-eml/vendor/2026-01-03-shipped.eml", "reason": "shipping-notice", "detail": "Repeats order INV-0001; no new charge."}
```

Reasons: `not-a-receipt`, `shipping-notice`, `refund`, `fully-refunded`, `cancelled`, `duplicate-of` (name the sidecar), `incoming-money`, `own-account-transfer`, `statement`, `nothing-charged`, `unreadable`, `test-message`.
