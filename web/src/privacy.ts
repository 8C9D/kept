import type { PrivacyChoice, PrivacyChoices, PrivacyPatch, Profile } from "./types.js";

/**
 * The per-user privacy choices (2026-12-01, docs/DECISIONS.md): whether the
 * server may send this person's receipt text to Anthropic for suggestions,
 * and whether the app may record their usage events. Both live on the
 * server, so iOS and the web agree, and both start `null` - never asked.
 *
 * The rules are here, as pure functions, so they have tests that need no
 * DOM; `views/Privacy.tsx` renders them and `App.tsx` wires them.
 */

/** Where the policy and the support page are served from, beside the app. */
export const PRIVACY_POLICY_PATH = "/privacy/";
export const SUPPORT_PATH = "/support/";

/**
 * The `privacy` object out of a GET or PATCH /api/me body, or null when the
 * server did not send a well-formed one.
 *
 * Null is deliberately not "both never asked": a server older than the
 * 2026-12-01 contract sends no `privacy` at all and its strict PATCH schema
 * refuses the two keys, so asking would trap the person behind a dialog
 * that cannot save. The caller treats null as a failed load instead, which
 * fails closed - no usage events, no uploads - without trapping anyone.
 */
export function readPrivacy(profile: Profile): PrivacyChoices | null {
  const privacy: unknown = profile.privacy;
  if (typeof privacy !== "object" || privacy === null) {
    return null;
  }
  const { aiParse, usageData } = privacy as Record<string, unknown>;
  if (!isChoice(aiParse) || !isChoice(usageData)) {
    return null;
  }
  return { aiParse, usageData };
}

function isChoice(value: unknown): value is PrivacyChoice {
  return value === true || value === false || value === null;
}

/**
 * Whether the one-time choices dialog must be shown: either choice never
 * made. One made on iOS and one not is still a question to ask.
 */
export function needsPrivacyChoices(choices: PrivacyChoices): boolean {
  return choices.aiParse === null || choices.usageData === null;
}

/**
 * Only an explicit `true` allows anything. `false` and `null` are the same
 * answer here, and so is an unloaded state - the caller passes `undefined`
 * for that, and it gets the same `false`.
 */
export function allows(choice: PrivacyChoice | undefined): boolean {
  return choice === true;
}

/**
 * The dialog's selection. It starts with nothing selected, whatever the
 * server holds (the 2026-12-01 contract: "nothing preselected") - so the
 * person makes both choices on this screen, and both are sent.
 */
export interface PrivacyDraft {
  aiParse: boolean | null;
  usageData: boolean | null;
}

export const EMPTY_PRIVACY_DRAFT: PrivacyDraft = {
  aiParse: null,
  usageData: null,
};

/**
 * The PATCH body for a completed draft, or null while either choice is still
 * open - which is also what keeps Continue disabled. Both keys, always: the
 * person answered both questions on this screen.
 */
export function privacyDraftPatch(
  draft: PrivacyDraft,
): Required<PrivacyPatch> | null {
  if (draft.aiParse === null || draft.usageData === null) {
    return null;
  }
  return { aiParseAllowed: draft.aiParse, usageDataAllowed: draft.usageData };
}

/** One choice, as the later Privacy screen changes it: that key alone. */
export type PrivacyKey = keyof PrivacyChoices;

export function privacyChangePatch(
  key: PrivacyKey,
  allowed: boolean,
): PrivacyPatch {
  return key === "aiParse"
    ? { aiParseAllowed: allowed }
    : { usageDataAllowed: allowed };
}

/** Where the choices stand for the signed-in session. */
export type PrivacyLoad =
  | { state: "loading" }
  | { state: "ready"; choices: PrivacyChoices }
  | { state: "failed"; detail: string };

/**
 * What the upload screen may do. Uploading creates receipts whose text the
 * server's parse sweep may send to Anthropic, so it waits until the choices
 * are known AND made - the contract's "before the user can capture/upload".
 * A load that failed blocks it too: not knowing is not consent.
 */
export type UploadGate =
  | { state: "open" }
  | { state: "waiting" }
  | { state: "failed"; detail: string }
  | { state: "undecided" };

export function uploadGate(load: PrivacyLoad): UploadGate {
  switch (load.state) {
    case "loading":
      return { state: "waiting" };
    case "failed":
      return { state: "failed", detail: load.detail };
    case "ready":
      return needsPrivacyChoices(load.choices)
        ? { state: "undecided" }
        : { state: "open" };
  }
}
