import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EVENTS_PRUNE_INTERVAL_MS,
  createEventsPruneJob,
  pruneExpiredEvents,
  type EventsPruneResult,
} from "../../src/db/eventRetention.js";
import { userEvents } from "../../src/db/schema.js";
import { EVENT_RETENTION_DAYS } from "../../src/domain/userEvents.js";
import { createTestHarness } from "../helpers/testApp.js";

/**
 * `user_events` retention (2026-12-01): the privacy policy promises 180
 * days, and the server now keeps that promise itself, hourly, instead of
 * relying on a script that refuses production. What is pinned here: the
 * boundary, measured on `received_at`; that a run reports one line with a
 * count and nothing from a row; and that a failing run is logged, never
 * thrown, and simply tried again the next hour.
 */

const harness = createTestHarness();
afterAll(() => harness.close());

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-01T12:00:00.000Z");
const daysBefore = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let owners: string[];

beforeEach(async () => {
  await harness.resetDatabase();
  owners = [
    (await harness.signIn("retention-a")).userId,
    (await harness.signIn("retention-b")).userId,
  ];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One event per owner per age, received `days` before NOW. */
async function insertEventsAged(...ages: number[]): Promise<void> {
  await harness.db.insert(userEvents).values(
    owners.flatMap((userId) =>
      ages.map((days) => ({
        userId,
        occurredAt: daysBefore(days),
        receivedAt: daysBefore(days),
        client: "ios" as const,
        action: "confirm_opened" as const,
      })),
    ),
  );
}

async function remainingAges(): Promise<number[]> {
  const rows = await harness.db.select().from(userEvents);
  return rows
    .map((row) => Math.round((NOW.getTime() - row.receivedAt.getTime()) / DAY_MS))
    .sort((a, b) => a - b);
}

describe("pruneExpiredEvents", () => {
  it("is the shared 180-day window, enforced hourly", () => {
    expect(EVENT_RETENTION_DAYS).toBe(180);
    // The cadence is how far past "up to 180 days" a row can live: an hour,
    // not the day a daily run allowed.
    expect(EVENTS_PRUNE_INTERVAL_MS).toBe(60 * 60 * 1000);
  });

  it("deletes a row within one run of it crossing the cutoff", async () => {
    // 180 days and 30 minutes old: past the window, and gone at the very next
    // hourly run - the longest any row can outlive the promise is one interval.
    await harness.db.insert(userEvents).values({
      userId: owners[0]!,
      occurredAt: daysBefore(180),
      receivedAt: new Date(daysBefore(180).getTime() - 30 * 60 * 1000),
      client: "ios",
      action: "confirm_opened",
    });
    const result = await pruneExpiredEvents(harness.db, NOW);
    expect(result.deleted).toBe(1);
    expect(await harness.db.select().from(userEvents)).toHaveLength(0);
  });

  it("deletes rows received more than 180 days ago, keeps 180 and 179, for every owner", async () => {
    await insertEventsAged(179, 180, 181);

    const result = await pruneExpiredEvents(harness.db, NOW);

    expect(result).toEqual({ deleted: 2, cutoff: daysBefore(180) });
    // Exactly 180 days is the edge, not past it: strictly older goes.
    expect(await remainingAges()).toEqual([179, 179, 180, 180]);
  });

  it("measures age by when the server received a row, not when it happened", async () => {
    // An offline batch: it happened 200 days ago but arrived 10 days ago,
    // and is exactly the evidence this log exists to keep.
    await harness.db.insert(userEvents).values({
      userId: owners[0]!,
      occurredAt: daysBefore(200),
      receivedAt: daysBefore(10),
      client: "ios",
      action: "confirm_opened",
    });

    expect((await pruneExpiredEvents(harness.db, NOW)).deleted).toBe(0);
    expect(await harness.db.select().from(userEvents)).toHaveLength(1);
  });
});

describe("the hourly prune job", () => {
  it("reports one line with the count and the cutoff, and nothing from a row", async () => {
    await insertEventsAged(181, 10);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });

    await createEventsPruneJob({ db: harness.db, now: () => NOW }).runOnce();

    expect(lines).toEqual([
      `Pruned 2 user_events row(s) received before ${daysBefore(180).toISOString()} (retention 180 days).`,
    ]);
    for (const owner of owners) {
      expect(lines.join("\n")).not.toContain(owner);
    }
    expect(await remainingAges()).toEqual([10, 10]);
  });

  it("logs a failed run, never throws, and tries again the next hour", async () => {
    vi.useFakeTimers();
    const errors: string[] = [];
    const logs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.map(String).join(" "));
    });
    let calls = 0;
    const prune = async (): Promise<EventsPruneResult> => {
      calls += 1;
      if (calls === 1) {
        throw new Error("connection terminated unexpectedly");
      }
      return { deleted: 3, cutoff: daysBefore(180) };
    };
    const job = createEventsPruneJob({ db: harness.db, now: () => NOW, prune });

    job.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("user_events prune failed; the next hourly run retries it");
    expect(errors[0]).toContain("connection terminated unexpectedly");
    expect(logs).toEqual([]);

    // Nothing more until an hour has passed...
    await vi.advanceTimersByTimeAsync(EVENTS_PRUNE_INTERVAL_MS - 1);
    expect(calls).toBe(1);
    // ...and then the retry, which succeeds and says so.
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(logs).toEqual([
      `Pruned 3 user_events row(s) received before ${daysBefore(180).toISOString()} (retention 180 days).`,
    ]);

    job.stop();
    await vi.advanceTimersByTimeAsync(EVENTS_PRUNE_INTERVAL_MS * 3);
    expect(calls).toBe(2);
  });

  it("keeps running hourly after failures that keep happening, and starts only once", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const job = createEventsPruneJob({
      db: harness.db,
      now: () => NOW,
      prune: async () => {
        calls += 1;
        throw new Error("still down");
      },
    });

    job.start();
    job.start();
    await vi.advanceTimersByTimeAsync(EVENTS_PRUNE_INTERVAL_MS * 2);
    expect(calls).toBe(3);
    job.stop();
  });
});
