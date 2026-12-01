import { lt } from "drizzle-orm";
import type { Db } from "./client.js";
import { userEvents } from "./schema.js";
import {
  EVENT_RETENTION_DAYS,
  eventRetentionCutoff,
} from "../domain/userEvents.js";
import { errorSummary } from "../observability/errorSummary.js";

/**
 * `user_events` retention, enforced (2026-12-01). The privacy policy tells
 * people their usage data is kept up to `EVENT_RETENTION_DAYS` (180) days,
 * and until now only `npm run events:prune` deleted anything - a script that
 * refuses every non-local database, so production never pruned at all. A
 * promise kept only by a script nobody can point at production is not kept.
 *
 * So the server prunes by itself (`createEventsPruneJob`, started by the
 * entrypoint beside the parse sweep's interval), and the script stays for
 * local use. Both go through `pruneExpiredEvents` below, so the window, the
 * column it is measured on and the boundary are one piece of code and cannot
 * drift apart.
 *
 * Hourly, not daily, because the promise is "up to 180 days" and the
 * cadence is how far past it a row can get: a row is deleted at the first
 * run after it crosses the cutoff, so a daily run let rows live to almost
 * 181 days, and a failed daily run to almost 182. Hourly bounds it at 180
 * days and an hour, and a failure costs one more hour, not one more day.
 */

export interface EventsPruneResult {
  deleted: number;
  /** Rows received strictly before this instant were deleted. */
  cutoff: Date;
}

/**
 * Delete every `user_events` row received more than the retention window
 * before `now`. Keyed to `received_at`, for the reason
 * `eventRetentionCutoff` gives; strictly older, so a row exactly at the
 * window's edge is kept until the next run.
 */
export async function pruneExpiredEvents(
  db: Db,
  now: Date,
): Promise<EventsPruneResult> {
  const cutoff = eventRetentionCutoff(now);
  // The driver's row count, not a RETURNING list: the first run against a
  // table that has never been pruned may delete months of rows, and nothing
  // here needs their ids in memory.
  const outcome = await db
    .delete(userEvents)
    .where(lt(userEvents.receivedAt, cutoff));
  if (outcome.rowCount === null) {
    // pg reports a count for every DELETE; a null would mean the count is
    // unknown, and reporting it as zero would be a guess written down as fact.
    throw new Error("The user_events prune ran but the database reported no row count");
  }
  return { deleted: outcome.rowCount, cutoff };
}

/**
 * The one line a prune reports, for the job and the script alike: a count
 * and the cutoff, never a user id or anything else from a row.
 */
export function describeEventsPrune(result: EventsPruneResult): string {
  return (
    `Pruned ${result.deleted} user_events row(s) received before ` +
    `${result.cutoff.toISOString()} (retention ${EVENT_RETENTION_DAYS} days).`
  );
}

/** Hourly - why not daily is in the file header. */
export const EVENTS_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface EventsPruneJob {
  /**
   * Run once now, then every `EVENTS_PRUNE_INTERVAL_MS`. Fire-and-forget
   * like the sweep's kick: never throws, never blocks the caller.
   */
  start(): void;
  /** Clear the interval. A run already in flight finishes on its own. */
  stop(): void;
  /** One run, resolved when it has finished or failed - never rejected. */
  runOnce(): Promise<void>;
}

export function createEventsPruneJob(deps: {
  db: Db;
  /** Injected for tests; the entrypoint passes nothing. */
  now?: () => Date;
  /** Injected for tests, to make a run fail on demand. */
  prune?: (db: Db, now: Date) => Promise<EventsPruneResult>;
}): EventsPruneJob {
  const now = deps.now ?? (() => new Date());
  const prune = deps.prune ?? pruneExpiredEvents;
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  async function runOnce(): Promise<void> {
    if (running) {
      // One DELETE an hour should never take an hour; if it ever does, saying so
      // beats stacking a second one on top of it.
      console.error(
        "user_events prune skipped: the previous run has not finished",
      );
      return;
    }
    running = true;
    try {
      console.log(describeEventsPrune(await prune(deps.db, now())));
    } catch (error) {
      // Never rethrown: a prune that fails must not take the API down with
      // it. The next hourly run retries from scratch - the rows it missed are
      // still past the cutoff - and the failure is loud in the log, through
      // errorSummary because a failed query's message carries its bound
      // parameters.
      console.error(
        "user_events prune failed; the next hourly run retries it:",
        errorSummary(error),
      );
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer !== undefined) {
        return;
      }
      void runOnce();
      timer = setInterval(() => void runOnce(), EVENTS_PRUNE_INTERVAL_MS);
      // Unref'd for the sweep timer's reason (index.ts): an hourly interval
      // must never be the only thing holding the process open.
      timer.unref();
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    runOnce,
  };
}
