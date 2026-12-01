import { and, count, isNotNull, isNull, not, sql, eq, type SQL } from "drizzle-orm";
import type { Db } from "./client.js";
import { receipts, users } from "./schema.js";
import type { LlmSuggestionRecord } from "../domain/llmSuggestions.js";

/**
 * The AI-suggestions consent rule (2026-12-01, Guideline 5.1.2(i);
 * domain/privacyChoices.ts) as SQL, written once.
 *
 * Every path that sends stored receipt text to Anthropic selects through
 * `ownerAllowsAiParse()`: the parse sweep's selection and its re-check just
 * before each request (parse/llmParseSweep.ts), and the two hand-run scripts
 * below. One fragment means the gates cannot drift apart - a fix to the rule
 * is a fix to all of them - while each stays its own query at its own moment,
 * and each has its own tests.
 *
 * `= true` rather than `IS NOT FALSE`: never-asked is a no.
 */
export function ownerAllowsAiParse(): SQL {
  return sql`exists (select 1 from ${users} where ${users.id} = ${receipts.userId} and ${users.aiParseAllowed} = true)`;
}

/*
 * The row selections of the two hand-run scripts that send stored receipt
 * text to Anthropic - `npm run parse-llm-reparse` and `npm run
 * parse-llm-probe`. Both already refuse a non-local database. That guard is
 * not enough on its own, because a local database can be a restore of
 * production (Runbook §4 restores into exactly that), holding real people's
 * receipts and real people's answers. The rule therefore lives in the SQL,
 * where no restored row can bypass it, and each selection also counts what
 * the rule left out so a run states it rather than quietly reporting less.
 *
 * Kept apart from the scripts, which run on import, so the selections can be
 * tested against a real database without an API key or a network.
 */

export interface ConsentFilteredRows<Row> {
  rows: Row[];
  /** Rows the script's own filter matched but the consent rule excluded. */
  skippedForConsent: number;
}

export interface ReparseRow {
  id: string;
  vendor: string | null;
  ocr_raw_text: string | null;
  // Selected since 2026-09-01: the parse request states the capture date,
  // and a reparse that invented one would not be reparsing the same request
  // the stored record came from.
  captured_at: Date;
  llm_suggestions: LlmSuggestionRecord;
}

export interface ProbeRow {
  id: string;
  vendor: string | null;
  ocr_raw_text: string | null;
  // The parse takes the capture date since 2026-09-01, so the probe has to
  // select it. Deliberately NOT rotated with the digits: it is request
  // metadata, not receipt text, and corrupting it would test something other
  // than "does the output track the raw text".
  captured_at: Date;
}

/**
 * The reparse's rows: confirmed, live, already carrying a record from an
 * older prompt - and owned by someone who allows AI suggestions.
 */
export async function selectReparseRows(
  db: Db,
): Promise<ConsentFilteredRows<ReparseRow>> {
  const filter = and(
    eq(receipts.status, "confirmed"),
    isNotNull(receipts.llmSuggestions),
    isNull(receipts.deletedAt),
  );
  const selected = await db
    .select({
      id: receipts.id,
      vendor: receipts.vendor,
      ocr_raw_text: receipts.ocrRawText,
      captured_at: receipts.capturedAt,
      llm_suggestions: receipts.llmSuggestions,
    })
    .from(receipts)
    .where(and(filter, ownerAllowsAiParse()))
    .orderBy(receipts.createdAt);
  const rows = selected.map((row) => {
    if (row.llm_suggestions === null) {
      // Filtered to non-null above; reaching this means the query broke.
      throw new Error(`Receipt ${row.id} lost its llm_suggestions between query and read`);
    }
    return { ...row, llm_suggestions: row.llm_suggestions };
  });
  return { rows, skippedForConsent: await countSkipped(db, filter) };
}

/**
 * The probe's row: the live receipt whose id starts with `idPrefix` - and
 * whose owner allows AI suggestions. The caller still insists on exactly
 * one, as it always did.
 */
export async function selectProbeRows(
  db: Db,
  idPrefix: string,
): Promise<ConsentFilteredRows<ProbeRow>> {
  const filter = and(
    sql`${receipts.id}::text like ${idPrefix} || '%'`,
    isNull(receipts.deletedAt),
  );
  const rows = await db
    .select({
      id: receipts.id,
      vendor: receipts.vendor,
      ocr_raw_text: receipts.ocrRawText,
      captured_at: receipts.capturedAt,
    })
    .from(receipts)
    .where(and(filter, ownerAllowsAiParse()));
  return { rows, skippedForConsent: await countSkipped(db, filter) };
}

async function countSkipped(db: Db, filter: SQL | undefined): Promise<number> {
  const counted = await db
    .select({ skipped: count() })
    .from(receipts)
    .where(and(filter, not(ownerAllowsAiParse())));
  const row = counted[0];
  if (row === undefined) {
    // count(*) always answers one row; reaching this means the query broke.
    throw new Error("The consent skip count returned no row");
  }
  return row.skipped;
}

/** The sentence both scripts print, so the count is always stated. */
export function consentSkipLine(skipped: number): string {
  return (
    `Skipped ${skipped} receipt${skipped === 1 ? "" : "s"} whose owner has not ` +
    `allowed AI suggestions (never sent).`
  );
}
