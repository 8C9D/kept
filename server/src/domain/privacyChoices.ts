/**
 * The person's two privacy choices (2026-12-01, docs/DECISIONS.md that date),
 * stored on `users` (schema.ts) so every client reads the same answer:
 *
 * - `aiParse`: may the server send this person's receipt OCR text, and the
 *   capture date, to Anthropic for vendor and payment suggestions? App Review
 *   Guideline 5.1.2(i) asks for explicit permission before any personal data
 *   reaches a third-party AI, so nothing is sent without it - not by
 *   `POST /api/receipts/parse` and not by the parse sweep.
 * - `usageData`: may the fixed-vocabulary usage events (`user_events`,
 *   `POST /api/events`) be recorded? Guideline 5.1.1(ii): consent for usage
 *   data, and an easy way to withdraw it.
 *
 * Each is true (allowed), false (declined) or null (never asked). The clients
 * ask when either is null; the server never asks anyone anything, it only
 * obeys. That is why the three states are kept apart here and collapsed in
 * exactly one place, `isAllowed`.
 */
export type PrivacyChoice = boolean | null;

/** The API shape: `GET /api/me`'s `privacy` object, key for key. */
export interface PrivacyChoices {
  aiParse: PrivacyChoice;
  usageData: PrivacyChoice;
}

/**
 * Only an explicit yes is a yes. Declined and never-asked both mean no, so a
 * client that predates the question - and therefore never asked it - gets
 * the same treatment as a person who said no.
 */
export function isAllowed(choice: PrivacyChoice): boolean {
  return choice === true;
}

/** The stored columns, read as the API shape. */
export function privacyChoicesOf(user: {
  aiParseAllowed: boolean | null;
  usageDataAllowed: boolean | null;
}): PrivacyChoices {
  return { aiParse: user.aiParseAllowed, usageData: user.usageDataAllowed };
}
