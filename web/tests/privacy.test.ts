import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ORIGIN, ApiError, KeptApi, type UnauthorizedAttempt } from "../src/api.js";
import {
  EMPTY_PRIVACY_DRAFT,
  allows,
  needsPrivacyChoices,
  privacyChangePatch,
  privacyDraftPatch,
  readPrivacy,
  uploadGate,
} from "../src/privacy.js";
import type { Profile } from "../src/types.js";

/**
 * The privacy choices (2026-12-01 contract): the rules the one-time dialog,
 * the Privacy screen and the upload gate are built on, and the request the
 * client sends. No DOM, like every other suite here - views/Privacy.tsx
 * renders exactly these functions, and the click-through covers the rest.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A profile as the server might send it; `privacy` is deliberately
 * untyped so malformed bodies can be written down. */
function profile(privacy?: unknown): Profile {
  const base: Profile = {
    id: "user-1",
    displayName: null,
    email: null,
    fiscalYearEndMonth: 12,
    fiscalYearEndDay: 31,
  };
  return privacy === undefined
    ? base
    : ({ ...base, privacy } as unknown as Profile);
}

describe("readPrivacy", () => {
  it("reads all three states of each choice", () => {
    expect(readPrivacy(profile({ aiParse: true, usageData: false }))).toEqual({
      aiParse: true,
      usageData: false,
    });
    expect(readPrivacy(profile({ aiParse: null, usageData: null }))).toEqual({
      aiParse: null,
      usageData: null,
    });
  });

  it("is null for a server that predates the choices - not 'never asked'", () => {
    // An older server's strict PATCH refuses the two keys, so treating its
    // silence as "ask" would trap the person behind a dialog that cannot
    // save. Null fails closed instead (no uploads, no events).
    expect(readPrivacy(profile())).toBeNull();
  });

  it("refuses a malformed object rather than guessing a value from it", () => {
    expect(readPrivacy(profile(null))).toBeNull();
    expect(readPrivacy(profile({ aiParse: true }))).toBeNull();
    expect(readPrivacy(profile({ aiParse: "true", usageData: true }))).toBeNull();
    expect(readPrivacy(profile({ aiParse: 1, usageData: 0 }))).toBeNull();
  });
});

describe("needsPrivacyChoices - when the one-time dialog shows", () => {
  it("shows while either choice is unmade", () => {
    expect(needsPrivacyChoices({ aiParse: null, usageData: null })).toBe(true);
    expect(needsPrivacyChoices({ aiParse: true, usageData: null })).toBe(true);
    expect(needsPrivacyChoices({ aiParse: null, usageData: false })).toBe(true);
  });

  it("never shows again once both are made, whichever way", () => {
    expect(needsPrivacyChoices({ aiParse: false, usageData: false })).toBe(false);
    expect(needsPrivacyChoices({ aiParse: true, usageData: true })).toBe(false);
    expect(needsPrivacyChoices({ aiParse: false, usageData: true })).toBe(false);
  });
});

describe("allows - only an explicit true", () => {
  it("treats declined, never asked and not loaded alike", () => {
    expect(allows(true)).toBe(true);
    expect(allows(false)).toBe(false);
    expect(allows(null)).toBe(false);
    expect(allows(undefined)).toBe(false);
  });
});

describe("the dialog's draft", () => {
  it("starts with nothing selected", () => {
    expect(EMPTY_PRIVACY_DRAFT).toEqual({ aiParse: null, usageData: null });
  });

  it("keeps Continue disabled until both are chosen", () => {
    expect(privacyDraftPatch(EMPTY_PRIVACY_DRAFT)).toBeNull();
    expect(privacyDraftPatch({ aiParse: true, usageData: null })).toBeNull();
    expect(privacyDraftPatch({ aiParse: null, usageData: false })).toBeNull();
  });

  it("sends both answers, including two refusals", () => {
    expect(privacyDraftPatch({ aiParse: false, usageData: false })).toEqual({
      aiParseAllowed: false,
      usageDataAllowed: false,
    });
    expect(privacyDraftPatch({ aiParse: true, usageData: false })).toEqual({
      aiParseAllowed: true,
      usageDataAllowed: false,
    });
  });
});

describe("privacyChangePatch - the Privacy screen changes one choice", () => {
  it("sends that key alone, so the other choice is never rewritten", () => {
    expect(privacyChangePatch("aiParse", false)).toEqual({ aiParseAllowed: false });
    expect(privacyChangePatch("usageData", true)).toEqual({ usageDataAllowed: true });
  });
});

describe("uploadGate - no upload before the choices are known and made", () => {
  it("waits while loading", () => {
    expect(uploadGate({ state: "loading" })).toEqual({ state: "waiting" });
  });

  it("stays shut on a failed load, with the reason", () => {
    expect(uploadGate({ state: "failed", detail: "offline" })).toEqual({
      state: "failed",
      detail: "offline",
    });
  });

  it("stays shut while either choice is unmade", () => {
    expect(
      uploadGate({ state: "ready", choices: { aiParse: null, usageData: true } }),
    ).toEqual({ state: "undecided" });
  });

  it("opens once both are made - a refusal is a decision too", () => {
    expect(
      uploadGate({ state: "ready", choices: { aiParse: false, usageData: false } }),
    ).toEqual({ state: "open" });
  });
});

describe("KeptApi.updatePrivacy", () => {
  function stubFetch(response: () => Response): { calls: [string, RequestInit][] } {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push([url, init]);
      return response();
    });
    return { calls };
  }

  it("PATCHes /api/me with exactly the given keys and returns the profile", async () => {
    const served = profile({ aiParse: false, usageData: true });
    const { calls } = stubFetch(
      () => new Response(JSON.stringify(served), { status: 200 }),
    );

    const answered = await new KeptApi("session-jwt", vi.fn()).updatePrivacy({
      aiParseAllowed: false,
      usageDataAllowed: true,
    });

    expect(calls).toHaveLength(1);
    const [url, init] = calls[0] as [string, RequestInit];
    expect(url).toBe(`${API_ORIGIN}/api/me`);
    expect(init.method).toBe("PATCH");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer session-jwt",
      "Content-Type": "application/json",
    });
    // The server's schema is strict: no user id, no other field.
    expect(JSON.parse(init.body as string)).toEqual({
      aiParseAllowed: false,
      usageDataAllowed: true,
    });
    expect(readPrivacy(answered)).toEqual({ aiParse: false, usageData: true });
  });

  it("is a write: a 401 keeps the screen and asks for a new sign-in", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({ error: { code: "unauthorized", message: "expired" } }),
          { status: 401 },
        ),
    );
    const attempts: UnauthorizedAttempt[] = [];
    const api = new KeptApi("session-jwt", (attempt) => attempts.push(attempt));
    await expect(api.updatePrivacy({ usageDataAllowed: false })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(attempts).toEqual(["write"]);
  });

  it("surfaces an older server's refusal in its own words", async () => {
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            error: { code: "invalid_request", message: "Unrecognized key: aiParseAllowed" },
          }),
          { status: 400 },
        ),
    );
    const error = await new KeptApi("session-jwt", vi.fn())
      .updatePrivacy({ aiParseAllowed: true })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).message).toBe("Unrecognized key: aiParseAllowed");
  });
});
