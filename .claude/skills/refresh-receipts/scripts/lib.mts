/**
 * What check-candidates.mts and review-page.mts share: the classes, the
 * sections a sidecar is shown in, money formatting, the workspace layout and
 * the private atomic write. One copy, so the review page groups and formats
 * exactly as review-table.md does. freshness.mts shares the scratch-database
 * address and the configured user with check-candidates.mts.
 */
import {
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type CandidateClass =
  | "new"
  | "possible-duplicate"
  | "held-pending"
  | "held"
  | "imported"
  | "deleted-in-kept"
  | "duplicate-in-run"
  | "invalid";
// The order counts are reported in.
export const CLASSES: readonly CandidateClass[] = [
  "new",
  "possible-duplicate",
  "held-pending",
  "held",
  "imported",
  "deleted-in-kept",
  "duplicate-in-run",
  "invalid",
];

export type SectionId = "problems" | "flagged" | "clean" | "pending" | "held" | "deleted" | "duplicates";
export const SECTIONS: readonly { id: SectionId; title: string; note: string | null }[] = [
  { id: "problems", title: "Problems (must be fixed before anything imports)", note: null },
  { id: "flagged", title: "Flagged or possible duplicates", note: "One at a time: each needs the owner's own look." },
  { id: "clean", title: "New and clean", note: null },
  { id: "pending", title: "Would fill a pending receipt", note: null },
  { id: "held", title: "Already held", note: null },
  {
    id: "deleted",
    title: "Deleted in Kept",
    note: "The owner deleted these once; they are not re-imported without the owner saying so.",
  },
  { id: "duplicates", title: "Duplicates within the run", note: null },
];

/**
 * The one section a sidecar is shown in. A problem outranks the class; a new
 * candidate with a flag or an advisory is shown on its own, not in the batch.
 */
export function sectionOf(entry: {
  class: CandidateClass;
  problems: readonly string[];
  advisories: readonly string[];
  flags: readonly string[];
}): SectionId {
  if (entry.problems.length > 0) return "problems";
  switch (entry.class) {
    case "new":
      return entry.flags.length > 0 || entry.advisories.length > 0 ? "flagged" : "clean";
    case "possible-duplicate":
      return "flagged";
    case "held-pending":
      return "pending";
    case "held":
    case "imported":
      return "held";
    case "deleted-in-kept":
      return "deleted";
    case "duplicate-in-run":
      return "duplicates";
    case "invalid":
      return "problems";
  }
}

/** Cents as dollars, by string arithmetic so no float touches the amount. */
export function formatCents(cents: number): string {
  const digits = String(Math.abs(cents)).padStart(3, "0");
  return `${cents < 0 ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

// A value that is not cents is labelled, or 123.45 would read as dollars.
export function moneyText(value: unknown): string {
  if (value === null || value === undefined) return "-";
  return typeof value === "number" && Number.isInteger(value)
    ? formatCents(value)
    : `not cents: ${JSON.stringify(value)}`;
}

export function totalText(total: unknown, currency: unknown): string {
  const amount = moneyText(total);
  if (amount === "-" || amount.startsWith("not cents")) return amount;
  return `${amount} ${typeof currency === "string" ? currency : JSON.stringify(currency)}`;
}

// A sidecar value as text. Read from the raw object so an invalid sidecar
// still shows what it holds; a value of the wrong type is shown as written
// rather than hidden.
export function shownValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function displayVendor(raw: Record<string, unknown> | null): string {
  return typeof raw?.vendor === "string" ? raw.vendor : "(no vendor)";
}

export const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface Sortable {
  path: string;
  purchasedAt: string;
  vendor: string;
}

export const compareByDate = (a: Sortable, b: Sortable) =>
  compareText(a.purchasedAt, b.purchasedAt) || compareText(a.path, b.path);

/** Rows by date; the clean batch is read vendor by vendor. */
export function compareInSection(section: SectionId, a: Sortable, b: Sortable): number {
  if (section !== "clean") return compareByDate(a, b);
  return compareText(a.vendor.trim().toLowerCase(), b.vendor.trim().toLowerCase()) || compareByDate(a, b);
}

export function sortable(entryPath: string, raw: Record<string, unknown> | null): Sortable {
  return {
    path: entryPath,
    purchasedAt: typeof raw?.purchasedAt === "string" ? raw.purchasedAt : "",
    vendor: displayVendor(raw),
  };
}

export function errnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code !== "string") throw error;
  return code;
}

/** The copy scratch-db.sh restores; KEPT_SCRATCH_URL overrides it. */
export const DEFAULT_SCRATCH_URL = "postgres://kept@localhost:5441/kept_scratch";
/** The only hosts a script here will read receipts from. */
export const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** The `userId` in the refresh folder's config.json; undefined when there is no such file. */
export function configuredUser(): string | undefined {
  const file = path.join(
    process.env.KEPT_REFRESH_DIR ?? path.join(homedir(), ".kept", "refresh"),
    "config.json",
  );
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return undefined;
    throw error;
  }
  const userId: unknown = JSON.parse(raw).userId;
  if (typeof userId !== "string")
    throw new Error(`${file} has no string "userId".`);
  return userId;
}

export function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

export function subdirectories(workspace: string): string[] {
  return readdirSync(workspace, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareText);
}

/** Sidecars are `NNN-*.json` directly inside the workspace's folders. */
export function findSidecars(workspace: string, dirs: readonly string[]): string[] {
  const found: string[] = [];
  for (const dir of dirs)
    for (const entry of readdirSync(path.join(workspace, dir), { withFileTypes: true }))
      if (entry.isFile() && /^\d{3}-.*\.json$/.test(entry.name)) found.push(`${dir}/${entry.name}`);
  return found.sort(compareText);
}

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

// The outputs carry vendors and amounts; the repository is public.
export function insideRepository(dir: string): boolean {
  const fromRepo = path.relative(realpathSync(REPO_ROOT), realpathSync(dir));
  return !fromRepo.startsWith("..") && !path.isAbsolute(fromRepo);
}

// Written beside and renamed over: never half-written, and never left with
// an older copy's wider mode, which an in-place overwrite would keep.
export function writePrivate(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
