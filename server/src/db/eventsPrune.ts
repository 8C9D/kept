import { LOCAL_DEV_DATABASE_URL, createDb } from "./client.js";
import { assertLocalDatabase } from "./databaseUrl.js";
import { describeEventsPrune, pruneExpiredEvents } from "./eventRetention.js";

/**
 * `npm run events:prune` - delete `user_events` rows older than the
 * retention window (domain/userEvents.ts, `EVENT_RETENTION_DAYS`: 180
 * days), on demand, against a local database. These rows are diagnostic,
 * not tax records - spec §10B's six-year retention is about `receipts` and
 * `receipt_images` and does not apply here.
 *
 * Since 2026-12-01 this is no longer how retention is kept: the server
 * prunes by itself once a day (eventRetention.ts, `createEventsPruneJob`),
 * because the privacy policy promises the 180 days and a script that refuses
 * production cannot keep a promise about production. This stays for a local
 * database - a restored backup, a long-lived dev database - and runs the
 * very same `pruneExpiredEvents`, so the two cannot disagree on the window.
 *
 * Local-database-only, same guard as db:seed: an unconditional DELETE
 * pointed at production by an exported DATABASE_URL should be a decision
 * someone makes deliberately, not an accident of a leftover shell variable.
 */
const databaseUrl = process.env.DATABASE_URL ?? LOCAL_DEV_DATABASE_URL;
assertLocalDatabase(
  databaseUrl,
  "DATABASE_URL",
  "events:prune deletes every user_events row older than the retention window",
);

const { db, pool } = createDb(databaseUrl);

async function prune() {
  console.log(describeEventsPrune(await pruneExpiredEvents(db, new Date())));
  await pool.end();
}

prune().catch((err) => {
  console.error(err);
  process.exit(1);
});
