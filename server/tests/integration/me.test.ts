import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { users } from "../../src/db/schema.js";
import { createTestHarness } from "../helpers/testApp.js";

const harness = createTestHarness();
afterAll(() => harness.close());

describe("/api/me", () => {
  let token: string;

  beforeEach(async () => {
    await harness.resetDatabase();
    ({ token } = await harness.signIn("me-user", "Me User"));
  });

  it("returns the profile with the default Dec 31 fiscal year end", async () => {
    const response = await harness.request(token, "GET", "/api/me");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.displayName).toBe("Me User");
    expect(body.fiscalYearEndMonth).toBe(12);
    expect(body.fiscalYearEndDay).toBe(31);
    expect(body).not.toHaveProperty("appleSub");
    expect(body).not.toHaveProperty("apple_sub");
  });

  it("updates the fiscal year end", async () => {
    const response = await harness.request(token, "PATCH", "/api/me", {
      fiscalYearEndMonth: 3,
      fiscalYearEndDay: 31,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.fiscalYearEndMonth).toBe(3);
    expect(body.fiscalYearEndDay).toBe(31);
  });

  it("rejects a fiscal year end that names no real day", async () => {
    const response = await harness.request(token, "PATCH", "/api/me", {
      fiscalYearEndMonth: 2,
      fiscalYearEndDay: 30,
    });
    expect(response.status).toBe(400);
  });

  it("validates a partial update against the stored other half", async () => {
    // Stored default is day 31; June has no 31st, so month alone must fail.
    const response = await harness.request(token, "PATCH", "/api/me", {
      fiscalYearEndMonth: 6,
    });
    expect(response.status).toBe(400);
  });

  it("rejects out-of-range values outright", async () => {
    const response = await harness.request(token, "PATCH", "/api/me", {
      fiscalYearEndMonth: 13,
      fiscalYearEndDay: 1,
    });
    expect(response.status).toBe(400);
  });
});

/**
 * The privacy choices (2026-12-01, domain/privacyChoices.ts): `GET` reports
 * them, `PATCH` sets them, and each one set is stamped with when. Null and
 * false are different answers here - null is what makes a client ask - so
 * every assertion below names the exact value, never a falsy one.
 */
describe("/api/me privacy choices", () => {
  let token: string;
  let userId: string;

  beforeEach(async () => {
    await harness.resetDatabase();
    ({ token, userId } = await harness.signIn("privacy-user", "Privacy User"));
  });

  async function storedRow() {
    const rows = await harness.db.select().from(users).where(eq(users.id, userId));
    const row = rows[0];
    if (row === undefined) {
      throw new Error("The test user row is gone");
    }
    return row;
  }

  async function profile(as: string = token): Promise<Record<string, unknown>> {
    const response = await harness.request(as, "GET", "/api/me");
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  it("reports both as never asked for a new account, alongside the existing fields", async () => {
    // The whole body, so a key added or lost is a failure here rather than
    // something a client discovers.
    expect(await profile()).toEqual({
      id: userId,
      displayName: "Privacy User",
      email: null,
      fiscalYearEndMonth: 12,
      fiscalYearEndDay: 31,
      privacy: { aiParse: null, usageData: null },
    });
    const row = await storedRow();
    expect(row.aiParseAllowed).toBeNull();
    expect(row.aiParseDecidedAt).toBeNull();
    expect(row.usageDataAllowed).toBeNull();
    expect(row.usageDataDecidedAt).toBeNull();
  });

  it("sets either choice alone, stamps only that one, and answers the same body GET does", async () => {
    const response = await harness.request(token, "PATCH", "/api/me", {
      aiParseAllowed: true,
    });
    expect(response.status).toBe(200);
    const patched = (await response.json()) as Record<string, unknown>;
    expect(patched.privacy).toEqual({ aiParse: true, usageData: null });
    expect(patched).toEqual(await profile());

    const afterAi = await storedRow();
    expect(afterAi.aiParseDecidedAt).toBeInstanceOf(Date);
    expect(afterAi.usageDataDecidedAt).toBeNull();

    const second = await harness.request(token, "PATCH", "/api/me", {
      usageDataAllowed: false,
    });
    expect(second.status).toBe(200);
    expect(((await second.json()) as Record<string, unknown>).privacy).toEqual({
      aiParse: true,
      usageData: false,
    });
    const afterBoth = await storedRow();
    expect(afterBoth.usageDataAllowed).toBe(false);
    expect(afterBoth.usageDataDecidedAt).toBeInstanceOf(Date);
    // Setting the second choice left the first one's record alone.
    expect(afterBoth.aiParseDecidedAt).toEqual(afterAi.aiParseDecidedAt);
  });

  it("sets both at once, as the first-run screen does, and leaves the other profile fields alone", async () => {
    const response = await harness.request(token, "PATCH", "/api/me", {
      aiParseAllowed: false,
      usageDataAllowed: true,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: userId,
      displayName: "Privacy User",
      email: null,
      fiscalYearEndMonth: 12,
      fiscalYearEndDay: 31,
      privacy: { aiParse: false, usageData: true },
    });
  });

  it("re-stamps a choice each time it is made, and can change it either way", async () => {
    await harness.setPrivacy(token, { aiParseAllowed: true });
    const first = (await storedRow()).aiParseDecidedAt;
    // A JavaScript Date holds milliseconds; two PATCHes inside one would
    // read as equal stamps without anything being wrong.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await harness.setPrivacy(token, { aiParseAllowed: false });
    const second = await storedRow();
    expect(second.aiParseAllowed).toBe(false);
    expect(second.aiParseDecidedAt).toBeInstanceOf(Date);
    expect(second.aiParseDecidedAt!.getTime()).toBeGreaterThan(first!.getTime());
    await harness.setPrivacy(token, { aiParseAllowed: true });
    expect((await storedRow()).aiParseAllowed).toBe(true);
  });

  describe("what PATCH refuses, changing nothing", () => {
    async function expectRefusedUnchanged(body: unknown) {
      await harness.setPrivacy(token, { aiParseAllowed: false });
      const before = await storedRow();
      const response = await harness.request(token, "PATCH", "/api/me", body);
      expect(response.status).toBe(400);
      expect(await storedRow()).toEqual(before);
    }

    it("refuses an unknown key beside a valid choice", async () => {
      await expectRefusedUnchanged({ aiParseAllowed: true, aiParse: true });
    });

    it("refuses the GET shape sent back as a PATCH", async () => {
      // A plausible client mistake: echoing `privacy` rather than naming the
      // writable fields. Strict means it is a 400, not a silent no-op.
      await expectRefusedUnchanged({ privacy: { aiParse: true, usageData: true } });
    });

    it.each([
      ["a string", "true"],
      ["a number", 1],
      ["null, which would mean un-asking", null],
      ["an object", { allowed: true }],
    ])("refuses %s where a boolean belongs", async (_label, value) => {
      await expectRefusedUnchanged({ aiParseAllowed: value });
      await expectRefusedUnchanged({ usageDataAllowed: value });
    });

    it("refuses a body naming a user id, top-level or as a choice's owner", async () => {
      // A consent given for somebody else is the one thing this endpoint must
      // never record. The id is a real, live account's.
      const other = await harness.signIn("privacy-other");
      await expectRefusedUnchanged({ aiParseAllowed: true, userId: other.userId });
      await expectRefusedUnchanged({ aiParseAllowed: true, user_id: other.userId });
      await expectRefusedUnchanged({ aiParseAllowed: true, id: other.userId });
      expect(await profile(other.token)).toMatchObject({
        id: other.userId,
        privacy: { aiParse: null, usageData: null },
      });
    });

    it("refuses an empty body: a choice has to be made to be recorded", async () => {
      await expectRefusedUnchanged({});
    });
  });

  describe("kicking the parse sweep when AI suggestions are turned on", () => {
    // A harness of its own, carrying a sweep handle that only counts kicks:
    // what is under test is when PATCH asks for a sweep, not the sweep
    // (llmParse.test.ts runs the real one end to end from this PATCH).
    let kicks = 0;
    const kicking = createTestHarness({
      llmParseSweep: {
        kick() {
          kicks += 1;
        },
      },
    });
    afterAll(() => kicking.close());

    let kickingToken: string;
    beforeEach(async () => {
      await kicking.resetDatabase();
      kicks = 0;
      ({ token: kickingToken } = await kicking.signIn("privacy-kick-user"));
    });

    const patch = (body: Record<string, unknown>) =>
      kicking.request(kickingToken, "PATCH", "/api/me", body);

    it("kicks once on never-asked to yes, and not again for a repeated yes", async () => {
      expect((await patch({ aiParseAllowed: true })).status).toBe(200);
      expect(kicks).toBe(1);
      expect((await patch({ aiParseAllowed: true })).status).toBe(200);
      expect(kicks).toBe(1);
    });

    it("kicks on declined to yes, and never for a no", async () => {
      await patch({ aiParseAllowed: false });
      expect(kicks).toBe(0);
      await patch({ aiParseAllowed: true });
      expect(kicks).toBe(1);
      await patch({ aiParseAllowed: false });
      expect(kicks).toBe(1);
    });

    it("does not kick for any other change, or for a refused PATCH", async () => {
      await patch({ usageDataAllowed: true });
      await patch({ fiscalYearEndMonth: 3, fiscalYearEndDay: 31 });
      expect((await patch({ aiParseAllowed: "true" })).status).toBe(400);
      expect(kicks).toBe(0);
    });
  });

  it("sets only the session's own account's choices", async () => {
    const other = await harness.signIn("privacy-neighbour");
    await harness.setPrivacy(token, { aiParseAllowed: true, usageDataAllowed: true });
    expect(await profile(other.token)).toMatchObject({
      privacy: { aiParse: null, usageData: null },
    });
    await harness.setPrivacy(other.token, { aiParseAllowed: false });
    expect(await profile()).toMatchObject({
      privacy: { aiParse: true, usageData: true },
    });
  });
});
