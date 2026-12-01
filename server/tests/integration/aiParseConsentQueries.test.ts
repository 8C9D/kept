import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/client.js";
import {
  consentSkipLine,
  selectProbeRows,
  selectReparseRows,
} from "../../src/db/aiParseConsentQueries.js";
import { receipts } from "../../src/db/schema.js";
import type { LlmSuggestionRecord } from "../../src/domain/llmSuggestions.js";
import { createTestHarness } from "../helpers/testApp.js";
import { resolveTestDatabaseUrl } from "../helpers/testDatabase.js";

/**
 * The selections behind `npm run parse-llm-reparse` and `npm run
 * parse-llm-probe` (2026-12-01). Both scripts send stored receipt text to
 * Anthropic and refuse a non-local database, but a local database can be a
 * restore of production, so the consent rule has to hold in their SQL too.
 * The scripts run on import and need an API key, so their selections are
 * tested here directly, against the real test database, through the same
 * raw-SQL pool the scripts use.
 */

const harness = createTestHarness();
const { pool } = createDb(resolveTestDatabaseUrl(process.env));
afterAll(async () => {
  await pool.end();
  await harness.close();
});

const RECORD: LlmSuggestionRecord = {
  model: "earlier-model",
  requestedAt: "2026-08-07T00:00:00.000Z",
  suggestions: {
    vendor: "Earlier",
    purchasedAt: null,
    totalCents: null,
    hstCents: null,
    subtotalCents: null,
    tipCents: null,
    otherFeesCents: null,
    paymentMethod: null,
    vendorTaxNumber: null,
  },
};

async function insertReceipt(
  userId: string,
  overrides: Partial<typeof receipts.$inferInsert> = {},
): Promise<string> {
  const rows = await harness.db
    .insert(receipts)
    .values({
      userId,
      purchasedAt: "2026-03-15",
      capturedAt: new Date("2026-03-15T18:30:00Z"),
      ocrRawText: "TOTAL 1.00",
      status: "confirmed",
      totalCents: 100,
      llmSuggestions: RECORD,
      ...overrides,
    })
    .returning({ id: receipts.id });
  const id = rows[0]?.id;
  if (id === undefined) {
    throw new Error("Insert returned no row");
  }
  return id;
}

let allowed: string;
let declined: string;
let unasked: string;

beforeEach(async () => {
  await harness.resetDatabase();
  const yes = await harness.signIn("consent-query-yes");
  const no = await harness.signIn("consent-query-no");
  const never = await harness.signIn("consent-query-never");
  await harness.setPrivacy(yes.token, { aiParseAllowed: true });
  await harness.setPrivacy(no.token, { aiParseAllowed: false });
  // A yes to the other question is not a yes to this one.
  await harness.setPrivacy(never.token, { usageDataAllowed: true });

  allowed = await insertReceipt(yes.userId);
  // Outside the reparse's own filter, so neither selected nor counted as
  // skipped: a pending row, and a tombstoned one.
  await insertReceipt(yes.userId, { status: "pending", totalCents: null });
  await insertReceipt(yes.userId, { deletedAt: new Date() });
  declined = await insertReceipt(no.userId);
  unasked = await insertReceipt(never.userId);
});

describe("selectReparseRows", () => {
  it("selects only receipts whose owner said yes, and counts the rest its filter matched", async () => {
    const result = await selectReparseRows(pool);
    expect(result.rows.map((row) => row.id)).toEqual([allowed]);
    expect(result.skippedForConsent).toBe(2);
    // The whole row the script reads, so a dropped column is caught here.
    expect(result.rows[0]).toMatchObject({
      vendor: null,
      ocr_raw_text: "TOTAL 1.00",
      llm_suggestions: RECORD,
    });
    expect(result.rows[0]?.captured_at).toBeInstanceOf(Date);
  });

  it("selects nothing and still counts when nobody has said yes", async () => {
    await harness.db.update(receipts).set({ deletedAt: new Date() });
    await insertReceipt((await harness.signIn("consent-query-late")).userId);
    const result = await selectReparseRows(pool);
    expect(result.rows).toEqual([]);
    expect(result.skippedForConsent).toBe(1);
  });
});

describe("selectProbeRows", () => {
  it("finds a consenting owner's receipt by its id prefix", async () => {
    const result = await selectProbeRows(pool, allowed.slice(0, 8));
    expect(result.rows.map((row) => row.id)).toEqual([allowed]);
    expect(result.skippedForConsent).toBe(0);
  });

  it("refuses a declined owner's receipt even named exactly, and says why", async () => {
    const result = await selectProbeRows(pool, declined);
    expect(result.rows).toEqual([]);
    expect(result.skippedForConsent).toBe(1);
  });

  it("refuses a never-asked owner's receipt the same way", async () => {
    const result = await selectProbeRows(pool, unasked);
    expect(result.rows).toEqual([]);
    expect(result.skippedForConsent).toBe(1);
  });

  it("splits a prefix matching everyone's receipts by consent", async () => {
    // An empty prefix matches every live receipt: the consenting owner's two
    // live ones are selected, the other two owners' are counted.
    const result = await selectProbeRows(pool, "");
    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => row.id)).toContain(allowed);
    expect(result.rows.map((row) => row.id)).not.toContain(declined);
    expect(result.skippedForConsent).toBe(2);
  });
});

describe("consentSkipLine", () => {
  it("states the count, zero included", () => {
    expect(consentSkipLine(0)).toBe(
      "Skipped 0 receipts whose owner has not allowed AI suggestions (never sent).",
    );
    expect(consentSkipLine(1)).toBe(
      "Skipped 1 receipt whose owner has not allowed AI suggestions (never sent).",
    );
  });
});
