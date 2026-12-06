// api.mjs
//
// What import-one.mjs, import-approved.mjs and correct-one.mjs share about
// writing to the Kept API: the refusal that ends a run, the API base, the
// session token, the configured user and the check that the token is that
// user's, the document types the API accepts, and reading an answer without
// ever quoting it. One copy, so the three cannot drift on where they write or
// whose token they accept.
//
// A refusal's wording stays with the script that makes it: where two of them
// word one differently, the caller passes its own.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** Production, unless KEPT_API_BASE names another API. */
export const API_BASE = process.env.KEPT_API_BASE ?? "https://api.keptapp.net";

/** The only document types the API accepts, by file extension. */
export const CONTENT_TYPES = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

/** Print an error to stderr and exit(1). Never used for control flow that
 * should continue - this always terminates the process. */
export function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

/** The token in KEPT_SESSION_TOKEN, or a refusal in the caller's words. The
 * token is never printed, logged or written anywhere. */
export function sessionToken(missing = "KEPT_SESSION_TOKEN is not set.") {
  const token = process.env.KEPT_SESSION_TOKEN;
  if (token === undefined || token.length === 0) fail(missing);
  return token;
}

/** The `userId` in the refresh folder's config.json: the one user a run is for. */
export async function configuredUser() {
  const configFile = path.join(
    process.env.KEPT_REFRESH_DIR ?? path.join(homedir(), ".kept", "refresh"),
    "config.json",
  );
  const userId = JSON.parse(await readFile(configFile, "utf8")).userId;
  if (typeof userId !== "string") fail(`${configFile} has no string "userId".`);
  return userId;
}

/** Refuses unless GET /api/me answered with the configured user: the token
 * decides whose receipts these become, and nothing else does. */
export function refuseOtherUser(me, expectedUser) {
  if (me.id !== expectedUser) {
    fail("The token belongs to a different user than the one this refresh is for. Nothing was written.");
  }
}

/** The JSON body of an answer. One that does not parse is thrown by route and
 * status only: the parser's message can quote the body, and an answer's body
 * can hold a signed URL or an amount. */
export async function answerJson(response, label) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} answered HTTP ${response.status} with a body that is not JSON`);
  }
}

/** The error code in a storage service's XML error body (`<Code>...</Code>`).
 * Only the code is ever reported, never the body: S3's SignatureDoesNotMatch
 * body repeats the request's signature and its string to sign. */
export function storageErrorCode(bodyText) {
  const match = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(bodyText);
  return match === null ? "storage error with no code in its body" : `storage error ${match[1]}`;
}

/** What is wrong with an answer from POST /api/receipts/upload-url, or null
 * when it holds an objectKey string and an uploadUrl that is a URL. In key
 * names only, never a value: the URL's signature is the upload's credential,
 * and fetch() quotes a URL it cannot parse, so that is checked here first. */
export function uploadAnswerProblem(answer) {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return "the answer is not a JSON object";
  const wrong = [];
  for (const key of ["objectKey", "uploadUrl"]) {
    if (!Object.hasOwn(answer, key)) wrong.push(`${key} is missing`);
    else if (typeof answer[key] !== "string") wrong.push(`${key} is not a string`);
  }
  if (typeof answer.uploadUrl === "string" && !URL.canParse(answer.uploadUrl)) wrong.push("uploadUrl is not a URL");
  if (wrong.length === 0) return null;
  const keys = Object.keys(answer);
  return `${wrong.join(", ")}; the answer's keys are ${keys.length > 0 ? keys.join(", ") : "none"}`;
}
