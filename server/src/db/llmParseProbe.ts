import Anthropic from "@anthropic-ai/sdk";
import { LOCAL_DEV_DATABASE_URL, createDb } from "./client.js";
import { assertLocalDatabase } from "./databaseUrl.js";
import type { OcrFieldSuggestions } from "../domain/ocrSuggestions.js";
import { consentSkipLine, selectProbeRows } from "./aiParseConsentQueries.js";
import {
  resolveReceiptParseModel,
  parseReceiptText,
} from "../parse/claudeReceiptParser.js";

// Resolved once per run, and handed to every call, so a configured
// RECEIPT_PARSE_MODEL cannot have one model do the work while another
// name is recorded (2026-08-28).
const receiptParseModel = resolveReceiptParseModel(process.env);

/**
 * `npm run parse-llm-probe <receipt-id>` - a one-off check, not a test, that
 * the parse pipeline's output tracks the receipt's raw text and nothing else
 * (run Aug 7, 2026). It sends the receipt's ocr_raw_text to the real API
 * twice: once intact, once with every digit rotated (0->1 ... 9->0), which
 * scrambles amounts, dates, and the tax number while leaving the layout
 * alone. If the corrupted run comes back with the same values as the intact
 * run, the pipeline is reading something other than the text it claims to.
 *
 * A script rather than a test because it costs money and is nondeterministic:
 * it runs once and its outcome gets recorded, rather than sitting in CI.
 * It never writes to the database - the only query is a SELECT.
 */
const databaseUrl = process.env.DATABASE_URL ?? LOCAL_DEV_DATABASE_URL;
assertLocalDatabase(
  databaseUrl,
  "DATABASE_URL",
  "this probe sends stored receipt text to the Anthropic API",
);

const apiKey = process.env.ANTHROPIC_API_KEY;
if (apiKey === undefined || apiKey === "") {
  console.error("ANTHROPIC_API_KEY is not set. Add it to server/.env.local, then re-run.");
  process.exit(1);
}

const idArg: string = process.argv[2] ?? "";
if (idArg === "") {
  console.error("Usage: npm run parse-llm-probe -- <receipt-id or unique prefix>");
  process.exit(1);
}

function rotateDigits(text: string): string {
  return text.replace(/[0-9]/g, (d) => String((Number(d) + 1) % 10));
}

const FIELDS = [
  "vendor",
  "purchasedAt",
  "totalCents",
  "subtotalCents",
  "hstCents",
  // Asked for since prompt v4 (2026-08-28) like every other amount here -
  // stored and scored, never served (mergedSuggestions.ts stays
  // heuristic-only for money), which is exactly why the corruption probe
  // still wants to see it move: a tip that fails to change under digit
  // rotation would be as suspicious as any other field.
  "tipCents",
  // Prompt v5 (2026-09-01). otherFeesCents rotates like every other amount;
  // paymentMethod deliberately does NOT have to - "MASTERCARD" carries no
  // digits, so a stable payment method under digit rotation is the correct
  // answer, not a suspicious one. It is listed because the exhaustiveness
  // check below demands every suggestion field appear, and printed because
  // seeing it unchanged beside four changed amounts is itself the evidence.
  "otherFeesCents",
  "paymentMethod",
  "vendorTaxNumber",
] as const;

// The drizzle handle runs the consent-gated selection (aiParseConsentQueries.ts);
// the pool is held only to be ended.
const { db, pool } = createDb(databaseUrl);
const client = new Anthropic({ apiKey });

async function probe() {
  // Consent-gated in the selection itself (aiParseConsentQueries.ts): a
  // local restore of production holds real people's receipts, and only one
  // whose owner said yes may be sent. The skip count is stated before the
  // exactly-one check, so a refusal names consent as its reason when it is.
  const result = await selectProbeRows(db, idArg);
  console.log(consentSkipLine(result.skippedForConsent));
  if (result.rows.length !== 1) {
    throw new Error(
      `Expected exactly one live receipt matching "${idArg}" whose owner ` +
        `allows AI suggestions, found ${result.rows.length}` +
        (result.skippedForConsent > 0
          ? ` (${result.skippedForConsent} more matched, skipped for no consent)`
          : ""),
    );
  }
  const row = result.rows[0]!;
  if (row.ocr_raw_text === null) {
    throw new Error(`Receipt ${row.id} has no stored OCR text to probe with`);
  }

  const corruptedText = rotateDigits(row.ocr_raw_text);
  console.log(
    `Probing ${row.vendor ?? "no vendor"} · ${row.id.slice(0, 8)} with ${receiptParseModel}`,
  );
  console.log("Corruption: every digit rotated +1 (0->1 ... 9->0)\n");

  const intact = await parseReceiptText(
    client,
    row.ocr_raw_text,
    row.captured_at,
    receiptParseModel,
  );
  const corrupted = await parseReceiptText(
    client,
    corruptedText,
    row.captured_at,
    receiptParseModel,
  );

  const width = Math.max(
    ...FIELDS.map((f) => String(intact[f] ?? "null").length),
    "intact".length,
  );
  console.log(`${"field".padEnd(16)}${"intact".padEnd(width + 2)}corrupted`);
  const differing: string[] = [];
  for (const field of FIELDS) {
    const a = intact[field] ?? null;
    const b = corrupted[field] ?? null;
    if (a !== b) differing.push(field);
    console.log(
      `${field.padEnd(16)}${String(a ?? "null").padEnd(width + 2)}${String(b ?? "null")}`,
    );
  }

  console.log(
    differing.length === 0
      ? "\nSUSPICIOUS: the corrupted run returned the same values as the intact run - the pipeline is not tracking the raw text"
      : `\nOK: corrupted run differs on ${differing.length}/${FIELDS.length} fields (${differing.join(", ")}) - the output tracks the raw text`,
  );

  await pool.end();
}

probe().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Referenced so the FIELDS list stays welded to the suggestion shape: a field
// added to OcrFieldSuggestions without a row here fails the type below.
type ProbedFields = (typeof FIELDS)[number];
const _exhaustive: keyof OcrFieldSuggestions extends ProbedFields ? true : never = true;
void _exhaustive;
