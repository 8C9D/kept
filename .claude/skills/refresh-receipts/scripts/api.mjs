// api.mjs
//
// What import-one.mjs, import-approved.mjs and correct-one.mjs share about
// writing to the Kept API: the refusal that ends a run, the API base, the
// session token, the configured user and the check that the token is that
// user's, and the document types the API accepts. One copy, so the three
// cannot drift on where they write or whose token they accept.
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
