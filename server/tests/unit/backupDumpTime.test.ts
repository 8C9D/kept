import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timestampKey } from "../../src/db/backupConfig.js";
import { freeDumpTime } from "../../src/db/backupRun.js";

/**
 * The redo after a count mismatch used to rename its dump over the first one
 * whenever both started inside the same second, because the key has one-second
 * resolution. Flaky in the integration suite (1 run in 8); deterministic here.
 */
describe("freeDumpTime", () => {
  let localDir: string;
  const at = (iso: string) => new Date(iso);
  const occupy = (time: Date) => writeFileSync(join(localDir, timestampKey(time)), "first dump");

  beforeEach(() => {
    localDir = mkdtempSync(join(tmpdir(), "kept-dump-time-"));
    mkdirSync(join(localDir, "pg"));
  });

  afterEach(() => {
    rmSync(localDir, { recursive: true, force: true });
  });

  it("takes the time as it is when its key is free, without waiting", async () => {
    const wait = vi.fn(async () => {});
    const time = at("2026-12-05T07:00:21.400Z");

    await expect(freeDumpTime(localDir, () => time, wait)).resolves.toBe(time);
    expect(wait).not.toHaveBeenCalled();
  });

  it("waits into the next second when the first dump holds this second's key", async () => {
    const times = [at("2026-12-05T07:00:21.400Z"), at("2026-12-05T07:00:22.010Z")];
    occupy(times[0]!);
    const wait = vi.fn(async () => {});

    const chosen = await freeDumpTime(localDir, () => times.shift()!, wait);

    expect(wait).toHaveBeenCalledWith(610);
    expect(timestampKey(chosen)).toBe("pg/kept-20261205-070022.dump");
  });

  it("refuses rather than overwrite when the key is still taken after the wait", async () => {
    const frozen = at("2026-12-05T07:00:21.400Z");
    occupy(frozen);

    await expect(freeDumpTime(localDir, () => frozen, async () => {})).rejects.toThrow(
      "pg/kept-20261205-070021.dump already exists; refusing to overwrite a dump",
    );
  });
});
