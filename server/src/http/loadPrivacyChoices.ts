import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { users } from "../db/schema.js";
import {
  privacyChoicesOf,
  type PrivacyChoices,
} from "../domain/privacyChoices.js";
import { ApiError } from "./errors.js";

/**
 * The session user's privacy choices, read fresh on every request that is
 * gated by one: a choice withdrawn a moment ago must already hold.
 *
 * A missing row answers 401, the same as `routes/me.ts`'s `loadUser`, rather
 * than defaulting to "not allowed": sessionAuth has just proved the row
 * exists, so its absence means the account was deleted mid-request, and the
 * honest answer is that the session is gone - not a 409 asking a deleted
 * person for consent.
 */
export async function loadPrivacyChoices(
  db: Db,
  userId: string,
): Promise<PrivacyChoices> {
  const rows = await db
    .select({
      aiParseAllowed: users.aiParseAllowed,
      usageDataAllowed: users.usageDataAllowed,
    })
    .from(users)
    .where(eq(users.id, userId));
  const row = rows[0];
  if (row === undefined) {
    throw new ApiError(401, "unauthorized", "Session user no longer exists");
  }
  return privacyChoicesOf(row);
}
