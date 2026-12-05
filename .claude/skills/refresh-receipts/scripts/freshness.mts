/**
 * How stale are one user's receipts? Dates, counts and vendor names only:
 * this prints no amount, so its output is safe to keep in a transcript.
 *
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/freshness.mts
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/freshness.mts --vocabulary
 *
 * --vocabulary prints the vendor, category and payment-method spellings the
 * user already has, for whoever writes candidate sidecars to reuse. Redirect
 * it into the run's workspace, not the repository.
 *
 * It reads the scratch restore that scratch-db.sh made, never production: a
 * database URL that is not on this machine is refused, and the session is
 * READ ONLY, so Postgres refuses a write whatever this file does.
 *
 * Every query names the one user (`user_id = $1`). The user id comes from
 * --user, or from "userId" in ~/.kept/refresh/config.json. It is never
 * guessed: with neither, the script prints per-user counts and stops.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";

// `pg` is the server's dependency; a skill script resolves modules from its
// own folder, so it is loaded through the server's package.
const pg: typeof import("pg") = createRequire(
  new URL("../../../../server/package.json", import.meta.url),
)("pg");

const DEFAULT_URL = "postgres://kept@localhost:5441/kept_scratch";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function argValue(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

function configuredUser(): string | undefined {
  const file = path.join(
    process.env.KEPT_REFRESH_DIR ?? path.join(homedir(), ".kept", "refresh"),
    "config.json",
  );
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const userId: unknown = JSON.parse(raw).userId;
  if (typeof userId !== "string")
    throw new Error(`${file} has no string "userId".`);
  return userId;
}

const today = new Date().toISOString().slice(0, 10);
const daysSince = (day: string) =>
  Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) /
      86_400_000,
  );
const cell = (value: string | number | null, width: number) =>
  String(value ?? "-").padEnd(width);

async function main(): Promise<number> {
  const url = process.env.KEPT_SCRATCH_URL ?? DEFAULT_URL;
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) {
    console.error(
      "Refused: the freshness report reads a local restore, and this database URL is not on this machine.",
    );
    return 2;
  }
  const client = new pg.Client({
    connectionString: url,
    options: "-c default_transaction_read_only=on",
  });
  await client.connect();
  try {
    const user = argValue("--user") ?? configuredUser();
    if (user === undefined) {
      const users = await client.query(
        `select u.id, u.created_at::date::text as created,
                count(r.id) filter (where r.deleted_at is null)::int as live,
                max(r.purchased_at)::text as newest
           from users u left join receipts r on r.user_id = u.id
          group by u.id order by u.created_at`,
      );
      console.error(
        "No user named. Pass --user <id> or set userId in ~/.kept/refresh/config.json. Users in this restore:",
      );
      for (const row of users.rows)
        console.error(
          `  ${row.id}  created ${row.created}  ${row.live} live receipts, newest ${row.newest ?? "-"}`,
        );
      return 2;
    }

    const known = await client.query("select 1 from users where id = $1", [
      user,
    ]);
    if (known.rowCount !== 1) {
      console.error("Refused: that id is not a user in this restore.");
      return 2;
    }

    if (process.argv.includes("--vocabulary")) {
      const spellings = async (column: string, label: string) => {
        // The column name is one of three literals below, never input.
        const rows = await client.query(
          `select ${column} as value, count(*)::int as n from receipts
            where user_id = $1 and deleted_at is null and ${column} is not null
            group by 1 order by 2 desc, 1`,
          [user],
        );
        for (const row of rows.rows) console.log(`${label}: ${row.value}  (${row.n})`);
      };
      await spellings("category", "CATEGORY");
      await spellings("vendor", "VENDOR");
      await spellings("payment_method", "PAYMENT");
      return 0;
    }

    const summary = (
      await client.query(
        `select count(*) filter (where deleted_at is null)::int as live,
                count(*) filter (where deleted_at is null and status = 'confirmed')::int as confirmed,
                count(*) filter (where deleted_at is null and status = 'pending')::int as pending,
                count(*) filter (where deleted_at is null and total_cents is null)::int as no_total,
                count(*) filter (where deleted_at is not null)::int as deleted,
                min(purchased_at) filter (where deleted_at is null)::text as oldest,
                max(purchased_at) filter (where deleted_at is null)::text as newest,
                max(created_at)::date::text as last_write
           from receipts where user_id = $1`,
        [user],
      )
    ).rows[0];

    console.log(`Kept receipt freshness, ${today} (local restore)\n`);
    console.log(
      `Live ${summary.live} (confirmed ${summary.confirmed}, pending ${summary.pending}, without a total ${summary.no_total}); soft-deleted ${summary.deleted}`,
    );
    if (summary.newest === null) {
      console.log("No live receipts.");
      return 0;
    }
    console.log(
      `Purchases ${summary.oldest} to ${summary.newest} (newest is ${daysSince(summary.newest)} days old); last receipt row written ${summary.last_write}\n`,
    );

    const years = await client.query(
      `select extract(year from purchased_at)::int as year, count(*)::int as n,
              count(*) filter (where currency <> 'CAD')::int as non_cad
         from receipts where user_id = $1 and deleted_at is null
        group by 1 order by 1`,
      [user],
    );
    console.log("By year:");
    for (const row of years.rows)
      console.log(`  ${row.year}  ${cell(row.n, 5)}${row.non_cad ? `(${row.non_cad} not CAD)` : ""}`);

    // Grouped by the vendor as typed, case and spacing folded: spelling
    // variants of one merchant show as separate lines, which is itself a
    // finding and not something this report papers over.
    const vendors = await client.query(
      `select lower(regexp_replace(trim(coalesce(vendor, '(no vendor)')), '\\s+', ' ', 'g')) as vendor,
              count(*)::int as n,
              count(*) filter (where status = 'pending')::int as pending,
              min(purchased_at)::text as oldest, max(purchased_at)::text as newest
         from receipts where user_id = $1 and deleted_at is null
        group by 1 order by max(purchased_at) desc, 1`,
      [user],
    );
    console.log(
      `\n${cell("vendor", 34)}${cell("receipts", 10)}${cell("pending", 9)}${cell("oldest", 12)}${cell("newest", 12)}days`,
    );
    for (const row of vendors.rows)
      console.log(
        `${cell(row.vendor.slice(0, 32), 34)}${cell(row.n, 10)}${cell(row.pending || "", 9)}${cell(row.oldest, 12)}${cell(row.newest, 12)}${daysSince(row.newest)}`,
      );
    return 0;
  } finally {
    await client.end();
  }
}

process.exitCode = await main();
