import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { userEvents } from "../../src/db/schema.js";
import {
  createTestHarness,
  imageFor,
  receiptBody,
} from "../helpers/testApp.js";

/**
 * POST /api/events - batched behavioural telemetry (the owner's 2026-08-28
 * ask). The one rule this suite exists to prove above every other: userId
 * comes from the session and nowhere else, which is why "a body carrying a
 * userId is refused" gets its own test rather than being folded into the
 * happy-path assertion.
 */

const harness = createTestHarness();
afterAll(() => harness.close());

let token: string;
let userId: string;

beforeEach(async () => {
  await harness.resetDatabase();
  ({ token, userId } = await harness.signIn("events-user"));
  // The suite's default person has allowed usage data, so every case below
  // is about what the route does with a batch it may record. What it does
  // without that yes has its own describe block at the bottom.
  await harness.setPrivacy(token, { usageDataAllowed: true });
});

/**
 * `field`/`count`/`receiptId`/`durationMs`/`appVersion` are `.optional()`
 * only (schemas.ts), never `.nullable()`: there is no PATCH for an event,
 * so "clear this key" has no meaning and an explicit null is refused like
 * any other unexpected shape. That matches what Swift's auto-synthesized
 * `Encodable` actually sends for a nil Optional property - `encodeIfPresent`
 * omits the key rather than writing `null` - so a test override of `null`
 * here means "omit this key", the same thing a real client's encoder means
 * by leaving a property nil.
 */
function validEvent(overrides: Record<string, unknown> = {}) {
  const merged: Record<string, unknown> = {
    action: "field_edited",
    occurredAt: "2026-08-28T10:00:00Z",
    client: "ios",
    field: "total",
    count: 3,
    ...overrides,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (value === null) {
      delete merged[key];
    }
  }
  return merged;
}

describe("POST /api/events", () => {
  it("refuses without a session", async () => {
    const response = await harness.request(null, "POST", "/api/events", {
      events: [validEvent()],
    });
    expect(response.status).toBe(401);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("accepts a batch and stores every row under the session's user id", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [
        validEvent({ action: "confirm_opened", field: null, count: null }),
        validEvent({
          action: "field_edited",
          field: "total",
          count: 4,
          durationMs: 1500,
        }),
      ],
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 2 });

    const rows = await harness.db
      .select()
      .from(userEvents)
      .where(eq(userEvents.userId, userId));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.userId === userId)).toBe(true);

    const edited = rows.find((row) => row.action === "field_edited");
    expect(edited?.field).toBe("total");
    expect(edited?.count).toBe(4);
    expect(edited?.durationMs).toBe(1500);
    expect(edited?.client).toBe("ios");
    expect(edited?.occurredAt.toISOString()).toBe("2026-08-28T10:00:00.000Z");
    // received_at is server-stamped, independent of the client-claimed
    // occurred_at - the whole reason both columns exist.
    expect(edited?.receivedAt).toBeInstanceOf(Date);

    const opened = rows.find((row) => row.action === "confirm_opened");
    expect(opened?.field).toBeNull();
    expect(opened?.count).toBeNull();
  });

  it("stores an optional appVersion and defaults absent optionals to null", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ appVersion: "1.0 (2)", field: null, count: null })],
    });
    expect(response.status).toBe(202);
    const rows = await harness.db.select().from(userEvents);
    expect(rows[0]?.appVersion).toBe("1.0 (2)");
    expect(rows[0]?.receiptId).toBeNull();
  });

  it("refuses a body that tries to carry a userId", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent()],
      userId: "00000000-0000-4000-8000-000000000000",
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("refuses an event whose userId is nested inside the batch", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [
        validEvent({ userId: "00000000-0000-4000-8000-000000000000" }),
      ],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("refuses an unknown action", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ action: "receipt_teleported" })],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("refuses an unknown field", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ field: "socialSecurityNumber" })],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("refuses an empty batch", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [],
    });
    expect(response.status).toBe(400);
  });

  it("refuses a batch over 50 events", async () => {
    const events = Array.from({ length: 51 }, () => validEvent());
    const response = await harness.request(token, "POST", "/api/events", {
      events,
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("accepts exactly 50 events", async () => {
    const events = Array.from({ length: 50 }, () => validEvent());
    const response = await harness.request(token, "POST", "/api/events", {
      events,
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 50 });
  });

  it("refuses an occurredAt far in the future", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ occurredAt: "2099-01-01T00:00:00Z" })],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("refuses an occurredAt from before Kept could have produced one", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ occurredAt: "1970-01-01T00:00:00Z" })],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("accepts a receiptId naming a receipt that does not exist - by design", async () => {
    // The whole point of the missing foreign key (schema.ts): an event log
    // must never refuse to record because the row it mentions is not there.
    const ghostReceiptId = "11111111-2222-4000-8000-333333333333";
    const response = await harness.request(token, "POST", "/api/events", {
      events: [
        validEvent({
          action: "receipt_viewed",
          field: null,
          count: null,
          receiptId: ghostReceiptId,
        }),
      ],
    });
    expect(response.status).toBe(202);
    const rows = await harness.db.select().from(userEvents);
    expect(rows[0]?.receiptId).toBe(ghostReceiptId);
  });

  it("refuses an unexpected top-level key", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent()],
      source: "debugger",
    });
    expect(response.status).toBe(400);
  });

  it("refuses an unexpected key inside one event (no free-form payload)", async () => {
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ value: "$45.00" })],
    });
    expect(response.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("scopes writes to the session's own user, never another's", async () => {
    const other = await harness.signIn("events-other-user");
    await harness.setPrivacy(other.token, { usageDataAllowed: true });

    const mine = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ action: "sign_in", field: null, count: null })],
    });
    const theirs = await harness.request(other.token, "POST", "/api/events", {
      events: [
        validEvent({ action: "sign_in", field: null, count: null }),
        validEvent({ action: "sign_out", field: null, count: null }),
      ],
    });
    expect(mine.status).toBe(202);
    expect(theirs.status).toBe(202);

    const myRows = await harness.db
      .select()
      .from(userEvents)
      .where(eq(userEvents.userId, userId));
    const theirRows = await harness.db
      .select()
      .from(userEvents)
      .where(eq(userEvents.userId, other.userId));

    expect(myRows).toHaveLength(1);
    expect(theirRows).toHaveLength(2);
    expect(myRows.every((row) => row.userId === userId)).toBe(true);
    expect(theirRows.every((row) => row.userId === other.userId)).toBe(true);
  });
});

/**
 * The usage-data choice (2026-12-01, Guideline 5.1.1(ii)). Without the
 * person's yes the route still answers 202 in the usual shape - builds
 * already on phones never ask the question and must keep working - but
 * reports zero accepted and writes nothing. The table is re-read in every
 * case: the response alone would only prove what the route claims.
 */
describe("POST /api/events without the person's yes", () => {
  it("records nothing for a person who was never asked, and answers in the usual shape", async () => {
    const unasked = await harness.signIn("events-never-asked");
    const response = await harness.request(unasked.token, "POST", "/api/events", {
      events: [validEvent(), validEvent({ action: "sign_in", field: null, count: null })],
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 0 });
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("records nothing for a person who said no", async () => {
    await harness.setPrivacy(token, { usageDataAllowed: false });
    const response = await harness.request(token, "POST", "/api/events", {
      events: [validEvent()],
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 0 });
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("stops at the moment the yes is withdrawn, and resumes only with a new one", async () => {
    const post = async () => {
      const response = await harness.request(token, "POST", "/api/events", {
        events: [validEvent()],
      });
      return (await response.json()) as { accepted: number };
    };

    expect(await post()).toEqual({ accepted: 1 });
    await harness.setPrivacy(token, { usageDataAllowed: false });
    expect(await post()).toEqual({ accepted: 0 });
    expect(await harness.db.select().from(userEvents)).toHaveLength(1);
    await harness.setPrivacy(token, { usageDataAllowed: true });
    expect(await post()).toEqual({ accepted: 1 });
    expect(await harness.db.select().from(userEvents)).toHaveLength(2);
  });

  it("still refuses a malformed batch with a 400, whatever the choice", async () => {
    const unasked = await harness.signIn("events-never-asked-malformed");
    const response = await harness.request(unasked.token, "POST", "/api/events", {
      events: [validEvent({ action: "receipt_teleported" })],
    });
    expect(response.status).toBe(400);
  });

  it("is not moved by the other choice: allowing AI suggestions records no events", async () => {
    const aiOnly = await harness.signIn("events-ai-only");
    await harness.setPrivacy(aiOnly.token, {
      aiParseAllowed: true,
      usageDataAllowed: false,
    });
    const response = await harness.request(aiOnly.token, "POST", "/api/events", {
      events: [validEvent()],
    });
    expect(await response.json()).toEqual({ accepted: 0 });
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });
});

/**
 * Release checklist 1.11: a cross-user case for `POST /api/events`. The
 * scoping case above proves each person's batch lands under their own id;
 * these prove the route can neither be made to write another person's id,
 * nor be used to learn anything about another person, nor let one person's
 * choice stand in for another's.
 */
describe("POST /api/events across two accounts", () => {
  async function receiptOf(account: { token: string; userId: string }) {
    const response = await harness.request(account.token, "POST", "/api/receipts", {
      ...receiptBody(),
      image: imageFor(account.userId, "c".repeat(64)),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }

  async function post(as: string): Promise<{ accepted: number }> {
    const response = await harness.request(as, "POST", "/api/events", {
      events: [validEvent()],
    });
    expect(response.status).toBe(202);
    return (await response.json()) as { accepted: number };
  }

  async function countFor(id: string): Promise<number> {
    const rows = await harness.db
      .select()
      .from(userEvents)
      .where(eq(userEvents.userId, id));
    return rows.length;
  }

  it("refuses the other person's real user id, top-level or nested, and records nothing for either", async () => {
    // The cases above smuggle an invented id; this one uses a real, live,
    // consenting account's id, which is the case that would matter.
    const other = await harness.signIn("events-victim");
    await harness.setPrivacy(other.token, { usageDataAllowed: true });

    const topLevel = await harness.request(token, "POST", "/api/events", {
      events: [validEvent()],
      userId: other.userId,
    });
    const nested = await harness.request(token, "POST", "/api/events", {
      events: [validEvent({ userId: other.userId })],
    });

    expect(topLevel.status).toBe(400);
    expect(nested.status).toBe(400);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("answers a receipt id of the other person's exactly as it answers one that does not exist", async () => {
    // receipt_id is a weak reference by design (schema.ts), so the route
    // accepts any uuid. What it must not do is behave differently for a
    // receipt that exists under someone else - that difference would be an
    // oracle for which ids are live. The row is stored under the sender,
    // and nothing of the other person's comes back.
    const other = await harness.signIn("events-receipt-owner");
    const theirReceiptId = await receiptOf(other);
    const ghostReceiptId = "11111111-2222-4000-8000-333333333333";
    const send = (receiptId: string) =>
      harness.request(token, "POST", "/api/events", {
        events: [
          validEvent({ action: "receipt_viewed", field: null, count: null, receiptId }),
        ],
      });

    const theirs = await send(theirReceiptId);
    const ghost = await send(ghostReceiptId);

    expect(theirs.status).toBe(202);
    expect(ghost.status).toBe(202);
    const theirsText = await theirs.text();
    expect(theirsText).toBe(await ghost.text());
    expect(theirsText).not.toContain(other.userId);
    expect(theirsText).not.toContain(theirReceiptId);

    const rows = await harness.db.select().from(userEvents);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.userId === userId)).toBe(true);
    expect(await countFor(other.userId)).toBe(0);
  });

  it("never lets one person's choice stand in for another's", async () => {
    // The default person has said yes and the other was never asked; then
    // the first withdraws and the second says yes. Each batch is recorded or
    // not on its own sender's choice alone.
    const other = await harness.signIn("events-other-choice");

    expect(await post(other.token)).toEqual({ accepted: 0 });
    expect(await post(token)).toEqual({ accepted: 1 });

    await harness.setPrivacy(token, { usageDataAllowed: false });
    await harness.setPrivacy(other.token, { usageDataAllowed: true });
    expect(await post(token)).toEqual({ accepted: 0 });
    expect(await post(other.token)).toEqual({ accepted: 1 });

    expect(await countFor(userId)).toBe(1);
    expect(await countFor(other.userId)).toBe(1);
  });
});
