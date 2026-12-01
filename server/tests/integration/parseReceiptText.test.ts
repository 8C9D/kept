import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { receipts } from "../../src/db/schema.js";
import { RECEIPT_PARSE_PROMPT_VERSION } from "../../src/domain/llmSuggestions.js";
import type { OcrFieldSuggestions } from "../../src/domain/ocrSuggestions.js";
import { LlmParseError } from "../../src/parse/claudeReceiptParser.js";
import type { ParseOcrText } from "../../src/routes/receipts.js";
import {
  createTestHarness,
  imageFor,
  receiptBody,
} from "../helpers/testApp.js";

/**
 * `POST /api/receipts/parse` (2026-09-01) - the capture-time parse the iOS
 * confirm screen calls while the person is still holding the paper. The
 * model is faked; what is under test is the route: what it accepts, what it
 * answers, what it does when no key is configured, and - the load-bearing
 * one - that it writes nothing.
 *
 * Why this endpoint exists at all is in the route's own comment: 51 of 54
 * confirmations in the parse diagnosis happened at capture time, and the
 * model read the vendor right 63% of the time against the heuristic's 39%.
 * A suggestion that arrives with the sweep, minutes later, is a suggestion
 * nobody sees.
 */

const FAKE_MODEL = "claude-sonnet-5-fake";

const calls: { text: string; capturedAt: Date }[] = [];
let currentParse: (text: string) => Promise<OcrFieldSuggestions> = () =>
  Promise.reject(new Error("test did not configure a parse"));

const parseOcrText: ParseOcrText = {
  model: FAKE_MODEL,
  parse(text, capturedAt) {
    calls.push({ text, capturedAt });
    return currentParse(text);
  },
};

const harness = createTestHarness({ parseOcrText });
/** A second app with no key configured at all - the local-dev shape. */
const unconfigured = createTestHarness();

afterAll(async () => {
  await harness.close();
  await unconfigured.close();
});

let token: string;
let userId: string;

const OCR_TEXT = [
  "food",
  "Basics",
  "SUBTOTAL 9.86",
  "TOTAL 9-86",
  "Total of your savings 3.25",
  "DateTime: 26/07/11 12:03:44",
  "MASTERCARD",
].join("\n");

const SUGGESTIONS: OcrFieldSuggestions = {
  vendor: "Food Basics",
  purchasedAt: "2026-07-11",
  totalCents: 986,
  hstCents: null,
  subtotalCents: 986,
  tipCents: null,
  otherFeesCents: null,
  paymentMethod: "MASTERCARD",
  vendorTaxNumber: null,
};

beforeEach(async () => {
  await harness.resetDatabase();
  calls.length = 0;
  currentParse = () => Promise.resolve(SUGGESTIONS);
  ({ token, userId } = await harness.signIn("parse-route-user"));
  // The suite's default person has allowed AI suggestions, so the cases
  // below are about what the route does once it may call the model. The
  // consent gate itself has its own describe block at the bottom.
  await harness.setPrivacy(token, { aiParseAllowed: true });
});

function body(overrides: Record<string, unknown> = {}) {
  return {
    ocrRawText: OCR_TEXT,
    capturedAt: "2026-08-30T02:51:00Z",
    ...overrides,
  };
}

describe("POST /api/receipts/parse", () => {
  it("refuses without a session: the endpoint spends money per call", async () => {
    const response = await harness.request(null, "POST", "/api/receipts/parse", body());
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("answers the suggestions with the stamps a stored record carries", async () => {
    const response = await harness.request(
      token,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      suggestions: SUGGESTIONS,
      model: FAKE_MODEL,
      promptVersion: RECEIPT_PARSE_PROMPT_VERSION,
    });
  });

  it("hands the parse the text and the capture instant, and nothing else", async () => {
    await harness.request(token, "POST", "/api/receipts/parse", body());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe(OCR_TEXT);
    expect(calls[0]?.capturedAt.toISOString()).toBe("2026-08-30T02:51:00.000Z");
  });

  /**
   * The clause this route had to be built around: `llm_suggestions` is
   * written once, by the sweep, and never updated (spec §7.3). A second
   * caller that also wrote would make the stored record's model and prompt
   * stamps meaningless. Re-reading the table is the only assertion that
   * actually proves it - an exit code would not.
   */
  it("writes nothing at all: the receipts table is untouched afterwards", async () => {
    await harness.request(token, "POST", "/api/receipts/upload-url", {
      contentType: "image/jpeg",
    });
    const created = await harness.request(token, "POST", "/api/receipts", {
      ...receiptBody({ ocrRawText: "SUBTOTAL 1.00" }),
      image: imageFor(userId, "b".repeat(64)),
    });
    expect(created.status).toBe(201);

    const before = await harness.db.select().from(receipts);
    const response = await harness.request(
      token,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(200);
    const after = await harness.db.select().from(receipts);

    expect(after).toEqual(before);
    expect(after).toHaveLength(1);
    // Named separately from the deep-equality above: a future column that
    // this route started filling in would have to survive both.
    expect(after[0]?.llmSuggestions).toBeNull();
  });

  it("is not shadowed by the /:id route it is registered above", async () => {
    // Hono matches in registration order, so a `/parse` declared after
    // `/:id` would be answered as a lookup of the receipt whose id is
    // "parse" - a 404 that looks like a missing route.
    const response = await harness.request(
      token,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).not.toBe(404);
  });

  it("answers 503 when no key is configured, rather than faking an empty parse", async () => {
    const { token: otherToken } = await unconfigured.signIn("parse-unconfigured");
    await unconfigured.setPrivacy(otherToken, { aiParseAllowed: true });
    const response = await unconfigured.request(
      otherToken,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: "parse_unavailable",
        message: expect.any(String),
      },
    });
  });

  it("answers 502 on a parse failure, with our message and nothing of the model's", async () => {
    currentParse = () =>
      Promise.reject(
        new LlmParseError("Model response was not parseable JSON", {
          cause: new Error("SyntaxError [message withheld] at position 41"),
        }),
      );
    const response = await harness.request(
      token,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(502);
    const payload = (await response.json()) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe("parse_failed");
    expect(payload.error.message).toBe("Model response was not parseable JSON");
    // The cause chain never reaches the wire: it is where a sanitized-but-
    // still-model-shaped fragment would live.
    expect(JSON.stringify(payload)).not.toContain("position 41");
  });

  it("answers 500, not 502, when the failure is not a parse failure", async () => {
    // A network or SDK error is not "the model said something wrong", and
    // rendering it as a parse failure would hide an outage behind a
    // client-facing explanation.
    currentParse = () => Promise.reject(new Error("connect ECONNREFUSED"));
    const response = await harness.request(
      token,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("ECONNREFUSED");
  });

  describe("the body it accepts", () => {
    it("refuses text past the 100 000-character bound", async () => {
      const response = await harness.request(
        token,
        "POST",
        "/api/receipts/parse",
        body({ ocrRawText: "x".repeat(100_001) }),
      );
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it("refuses an empty text: parsing nothing is not a request", async () => {
      const response = await harness.request(
        token,
        "POST",
        "/api/receipts/parse",
        body({ ocrRawText: "" }),
      );
      expect(response.status).toBe(400);
    });

    it("refuses a capture timestamp without an offset", async () => {
      const response = await harness.request(
        token,
        "POST",
        "/api/receipts/parse",
        body({ capturedAt: "2026-08-30" }),
      );
      expect(response.status).toBe(400);
    });

    it("refuses an unexpected key, a receipt id most of all", async () => {
      // Strict, like every schema here. This route is deliberately not
      // about a row, and a key it silently ignored would be an invitation
      // to make it one.
      const response = await harness.request(
        token,
        "POST",
        "/api/receipts/parse",
        body({ receiptId: "00000000-0000-4000-8000-000000000000" }),
      );
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

/**
 * The AI-suggestions choice (2026-12-01, Guideline 5.1.2(i)): the receipt
 * text this route forwards is the person's data, and it goes to Anthropic
 * only with their explicit yes. `calls` is the fake parser's own record of
 * every request it was handed, so "no call" below is the model never being
 * asked, not a response that happens to look like a refusal.
 */
describe("POST /api/receipts/parse without the person's yes", () => {
  async function expectConsentRequired(as: string) {
    const response = await harness.request(as, "POST", "/api/receipts/parse", body());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "ai_consent_required", message: expect.any(String) },
    });
    expect(calls).toHaveLength(0);
  }

  it("answers 409 for a person who was never asked, and never calls the model", async () => {
    const unasked = await harness.signIn("parse-never-asked");
    await expectConsentRequired(unasked.token);
  });

  it("answers 409 for a person who said no, and never calls the model", async () => {
    await harness.setPrivacy(token, { aiParseAllowed: false });
    await expectConsentRequired(token);
  });

  it("stops at the moment the yes is withdrawn, and resumes with a new one", async () => {
    const first = await harness.request(token, "POST", "/api/receipts/parse", body());
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(1);

    await harness.setPrivacy(token, { aiParseAllowed: false });
    calls.length = 0;
    await expectConsentRequired(token);

    await harness.setPrivacy(token, { aiParseAllowed: true });
    const again = await harness.request(token, "POST", "/api/receipts/parse", body());
    expect(again.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("is not opened by the other choice: allowing usage data sends nothing", async () => {
    const usageOnly = await harness.signIn("parse-usage-only");
    await harness.setPrivacy(usageOnly.token, {
      aiParseAllowed: false,
      usageDataAllowed: true,
    });
    await expectConsentRequired(usageOnly.token);
  });

  it("is not opened by another person's yes", async () => {
    // The default person has said yes; a second account that has not must
    // still be refused - the choice is read for the session's own user.
    const other = await harness.signIn("parse-other-account");
    await expectConsentRequired(other.token);
  });

  it("still answers a malformed body with a 400, whatever the choice", async () => {
    const unasked = await harness.signIn("parse-never-asked-malformed");
    const response = await harness.request(
      unasked.token,
      "POST",
      "/api/receipts/parse",
      body({ ocrRawText: "" }),
    );
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("answers 409 before 503: the refusal does not depend on whether a key is configured", async () => {
    const { token: unaskedToken } = await unconfigured.signIn("parse-unconfigured-unasked");
    const response = await unconfigured.request(
      unaskedToken,
      "POST",
      "/api/receipts/parse",
      body(),
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "ai_consent_required",
    );
  });
});
