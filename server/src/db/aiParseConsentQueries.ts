import type { Pool } from "pg";
import type { LlmSuggestionRecord } from "../domain/llmSuggestions.js";

/**
 * The row selections of the two hand-run scripts that send stored receipt
 * text to Anthropic - `npm run parse-llm-reparse` and `npm run
 * parse-llm-probe` - held to the same consent rule as the parse sweep
 * (2026-12-01, Guideline 5.1.2(i); domain/privacyChoices.ts): a receipt is
 * selected only when its owner's `ai_parse_allowed` is true.
 *
 * Both scripts already refuse a non-local database. That guard is not
 * enough on its own, because a local database can be a restore of
 * production (Runbook §4 restores into exactly that), holding real people's
 * receipts and real people's answers. The rule therefore lives in the SQL,
 * where no restored row can bypass it, and each selection also counts what
 * the rule left out so a run states it rather than quietly reporting less.
 *
 * Kept apart from the scripts, which run on import, so the selections can be
 * tested against a real database without an API key or a network.
 */

/** The consent rule as a predicate over a `receipts` row aliased `r`. */
const OWNER_ALLOWS_AI_PARSE =
  "exists (select 1 from users u where u.id = r.user_id and u.ai_parse_allowed = true)";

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
  pool: Pool,
): Promise<ConsentFilteredRows<ReparseRow>> {
  const filter =
    "from receipts r where r.status = 'confirmed' and r.llm_suggestions is not null " +
    "and r.deleted_at is null";
  const selected = await pool.query<ReparseRow>(
    `select r.id, r.vendor, r.ocr_raw_text, r.captured_at, r.llm_suggestions ` +
      `${filter} and ${OWNER_ALLOWS_AI_PARSE} order by r.created_at`,
  );
  return {
    rows: selected.rows,
    skippedForConsent: await countSkipped(pool, filter, []),
  };
}

/**
 * The probe's row: the live receipt whose id starts with `idPrefix` - and
 * whose owner allows AI suggestions. The caller still insists on exactly
 * one, as it always did.
 */
export async function selectProbeRows(
  pool: Pool,
  idPrefix: string,
): Promise<ConsentFilteredRows<ProbeRow>> {
  const filter =
    "from receipts r where r.id::text like $1 || '%' and r.deleted_at is null";
  const selected = await pool.query<ProbeRow>(
    `select r.id, r.vendor, r.ocr_raw_text, r.captured_at ` +
      `${filter} and ${OWNER_ALLOWS_AI_PARSE}`,
    [idPrefix],
  );
  return {
    rows: selected.rows,
    skippedForConsent: await countSkipped(pool, filter, [idPrefix]),
  };
}

async function countSkipped(
  pool: Pool,
  filter: string,
  params: unknown[],
): Promise<number> {
  const counted = await pool.query<{ skipped: string }>(
    `select count(*) as skipped ${filter} and not ${OWNER_ALLOWS_AI_PARSE}`,
    params,
  );
  const row = counted.rows[0];
  if (row === undefined) {
    // count(*) always answers one row; reaching this means the query broke.
    throw new Error("The consent skip count returned no row");
  }
  // pg hands bigint back as a string.
  return Number(row.skipped);
}

/** The sentence both scripts print, so the count is always stated. */
export function consentSkipLine(skipped: number): string {
  return (
    `Skipped ${skipped} receipt${skipped === 1 ? "" : "s"} whose owner has not ` +
    `allowed AI suggestions (never sent).`
  );
}
