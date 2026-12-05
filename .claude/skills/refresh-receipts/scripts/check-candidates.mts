/**
 * Checks a refresh run's candidate sidecars before anything is imported:
 * each is validated against sidecar.md, its document hashed, and the whole
 * set sorted into classes against what Kept already holds and what this run
 * already imported. Nothing here imports or writes to Kept.
 *
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/check-candidates.mts <workspace> [--user <id>]
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/check-candidates.mts --self-test
 *
 * The findings go to check.json, review-table.md and import-queue.json in the
 * workspace, mode 600: they carry vendors and amounts, and the workspace is
 * private. The terminal gets counts only, because a transcript is kept.
 *
 * Like freshness.mts it reads the scratch restore that scratch-db.sh made,
 * never production: a database URL that is not on this machine is refused,
 * the session is READ ONLY, and every query names the one user from --user
 * or "userId" in ~/.kept/refresh/config.json.
 *
 * Exit 0: no sidecar has a problem. 1: at least one does. 2: a usage error,
 * a refused database or workspace, or a ledger it cannot read.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CLASSES,
  SECTIONS,
  compareByDate,
  compareInSection,
  compareText,
  displayVendor,
  errnoCode,
  findSidecars,
  formatCents,
  insideRepository,
  isDirectory,
  moneyText,
  sectionOf,
  shownValue,
  sortable,
  subdirectories,
  totalText,
  writePrivate,
  type CandidateClass,
  type SectionId,
} from "./lib.mjs";

// `pg` is the server's dependency; a skill script resolves modules from its
// own folder, so it is loaded through the server's package.
const pg: typeof import("pg") = createRequire(
  new URL("../../../../server/package.json", import.meta.url),
)("pg");

const DEFAULT_URL = "postgres://kept@localhost:5441/kept_scratch";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const USAGE = `usage: check-candidates.mts <workspace dir> [--user <id>]
       check-candidates.mts --self-test`;

// ---------------------------------------------------------------------------
// The sidecar format (sidecar.md)

const KINDS = ["purchase", "payment-notice", "deposit"] as const;
// Best first: the order decides which of two duplicates is kept.
const CONFIDENCES = ["high", "medium", "low"] as const;
const FLAGS = [
  "arithmetic",
  "currency-assumed",
  "date-from-email",
  "amount-in-attachment-unread",
  "possible-duplicate",
  "shared-document",
  "not-paid-yet",
  "low-confidence",
  "other-person",
] as const;
const MONEY_FIELDS = [
  "subtotalCents",
  "hstCents",
  "tipCents",
  "otherFeesCents",
  "totalCents",
] as const;

type Kind = (typeof KINDS)[number];
type Confidence = (typeof CONFIDENCES)[number];
type Flag = (typeof FLAGS)[number];

interface Sidecar {
  source: string;
  sourceRef: string;
  evidence: string[];
  sourceFrom: string | null;
  sourceSubject: string | null;
  sourceDate: string | null;
  kind: Kind;
  vendor: string | null;
  purchasedAt: string;
  subtotalCents: number | null;
  hstCents: number | null;
  tipCents: number | null;
  otherFeesCents: number | null;
  totalCents: number | null;
  currency: string;
  currencyStated: boolean;
  category: string | null;
  paymentMethod: string | null;
  orderNumber: string | null;
  notes: string | null;
  confidence: Confidence;
  extractionNotes: string | null;
  flags: Flag[];
  documentFile: string;
}

// Every field of sidecar.md's example. A sidecar names each one, null when
// the evidence does not print it, so a missing key is a slip in extraction
// rather than an absent value.
const FIELDS = [
  "source",
  "sourceRef",
  "evidence",
  "sourceFrom",
  "sourceSubject",
  "sourceDate",
  "kind",
  "vendor",
  "purchasedAt",
  "subtotalCents",
  "hstCents",
  "tipCents",
  "otherFeesCents",
  "totalCents",
  "currency",
  "currencyStated",
  "category",
  "paymentMethod",
  "orderNumber",
  "notes",
  "confidence",
  "extractionNotes",
  "flags",
  "documentFile",
] as const satisfies readonly (keyof Sidecar)[];
// Fails to compile if Sidecar gains a field FIELDS does not list.
const fieldsCoverSidecar: Exclude<keyof Sidecar, (typeof FIELDS)[number]> extends never
  ? true
  : never = true;
void fieldsCoverSidecar;

// The bytes each accepted type starts with. Kept stores what it is sent, so
// a .pdf that is really a saved HTML page would import as a broken document.
const DOCUMENT_MAGIC: Record<string, readonly number[]> = {
  ".pdf": [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  ".jpg": [0xff, 0xd8, 0xff],
  ".jpeg": [0xff, 0xd8, 0xff],
  ".png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
};

// The receipts money columns are Postgres integer.
const INT4_MAX = 2_147_483_647;

// ---------------------------------------------------------------------------
// Validation: pure, given the sidecar's text and a way to read its document

type DocumentRead =
  | { found: true; bytes: Uint8Array }
  | { found: false; reason: string };

interface Candidate {
  /** Relative to the workspace, "/"-separated. */
  path: string;
  /** The parsed object, kept for display even when it is invalid. */
  raw: Record<string, unknown> | null;
  /** Set only when there is no validation problem. */
  sidecar: Sidecar | null;
  sha256: string | null;
  problems: string[];
  advisories: string[];
}

const isNonBlank = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return (list as readonly unknown[]).includes(value);
}

function isRealDate(day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) return false;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const parsed = new Date(Date.UTC(year, month - 1, date));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === date
  );
}

function fieldProblems(raw: Record<string, unknown>, today: string): string[] {
  const problems: string[] = [];
  const known = new Set<string>(FIELDS);
  for (const key of Object.keys(raw))
    if (!known.has(key)) problems.push(`unknown field "${key}"`);
  for (const key of FIELDS)
    if (!Object.hasOwn(raw, key)) problems.push(`missing field "${key}"`);
  const present = (key: string) => Object.hasOwn(raw, key);

  for (const key of ["source", "sourceRef"] as const)
    if (present(key) && !isNonBlank(raw[key]))
      problems.push(`"${key}" must be a non-empty string`);

  for (const key of ["sourceFrom", "sourceSubject", "extractionNotes"] as const)
    if (present(key) && raw[key] !== null && typeof raw[key] !== "string")
      problems.push(`"${key}" must be a string or null`);
  if (present("sourceDate")) {
    const value = raw.sourceDate;
    if (value !== null && (typeof value !== "string" || Number.isNaN(Date.parse(value))))
      problems.push(`"sourceDate" must be a date-time string or null`);
  }

  // Text the API stores. Absent is null (rule 4), so "" is a slip.
  for (const key of ["vendor", "category", "paymentMethod", "orderNumber", "notes"] as const)
    if (present(key) && raw[key] !== null && !isNonBlank(raw[key]))
      problems.push(`"${key}" must be a non-empty string or null`);
  if (isNonBlank(raw.paymentMethod) && /\d(?:[ -]?\d){11,}/.test(raw.paymentMethod))
    problems.push(`"paymentMethod" looks like a full card number; keep the brand and last four digits`);

  if (present("evidence")) {
    const value = raw.evidence;
    if (!Array.isArray(value) || value.length === 0 || !value.every(isNonBlank))
      problems.push(`"evidence" must list at least one store file`);
  }

  if (present("kind") && !isOneOf(KINDS, raw.kind))
    problems.push(`unknown kind ${JSON.stringify(raw.kind)}`);
  if (present("confidence") && !isOneOf(CONFIDENCES, raw.confidence))
    problems.push(`unknown confidence ${JSON.stringify(raw.confidence)}`);
  const flags: Flag[] = [];
  if (present("flags")) {
    if (!Array.isArray(raw.flags)) problems.push(`"flags" must be a list`);
    else
      for (const flag of raw.flags as unknown[]) {
        if (isOneOf(FLAGS, flag)) flags.push(flag);
        else problems.push(`unknown flag ${JSON.stringify(flag)}`);
      }
  }

  for (const key of MONEY_FIELDS) {
    if (!present(key) || raw[key] === null) continue;
    const value = raw[key];
    if (typeof value !== "number" || !Number.isInteger(value))
      problems.push(`"${key}" must be integer cents or null, not ${JSON.stringify(value)}`);
    else if (value < 0) problems.push(`"${key}" is negative`);
    else if (value > INT4_MAX) problems.push(`"${key}" is larger than Kept can store`);
  }
  // A null total imports as pending (rule 1); the flag says why it is null.
  if (present("totalCents") && raw.totalCents === null && !flags.includes("amount-in-attachment-unread"))
    problems.push(`"totalCents" is null without the flag amount-in-attachment-unread`);

  if (present("purchasedAt")) {
    const value = raw.purchasedAt;
    if (typeof value !== "string" || !isRealDate(value))
      problems.push(`"purchasedAt" must be a real YYYY-MM-DD date, not ${JSON.stringify(value)}`);
    else if (value > today) problems.push(`"purchasedAt" ${value} is in the future`);
  }

  if (present("currency") && (typeof raw.currency !== "string" || !/^[A-Z]{3}$/.test(raw.currency)))
    problems.push(`"currency" must be three capital letters, not ${JSON.stringify(raw.currency)}`);
  if (present("currencyStated")) {
    if (typeof raw.currencyStated !== "boolean")
      problems.push(`"currencyStated" must be true or false`);
    else if (!raw.currencyStated && !flags.includes("currency-assumed"))
      problems.push(`"currencyStated" is false without the flag currency-assumed`);
    else if (raw.currencyStated && flags.includes("currency-assumed"))
      problems.push(`the flag currency-assumed contradicts "currencyStated": true`);
  }

  if (present("documentFile")) {
    const value = raw.documentFile;
    if (typeof value !== "string") problems.push(`"documentFile" must name the document`);
    else {
      const problem = documentNameProblem(value);
      if (problem !== undefined) problems.push(problem);
    }
  }
  return problems;
}

function documentNameProblem(name: string): string | undefined {
  if (name.trim() === "") return `"documentFile" is empty`;
  // Sidecars sit beside their document; a path could reach outside the run.
  if (/[\\/]/.test(name) || name === "." || name === "..")
    return `"documentFile" must be a file name beside the sidecar, not a path`;
  if (!Object.hasOwn(DOCUMENT_MAGIC, path.extname(name).toLowerCase()))
    return `"documentFile" must be .pdf, .jpg, .jpeg or .png`;
  return undefined;
}

function documentBytesProblem(name: string, bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return `"documentFile" is an empty file`;
  const extension = path.extname(name).toLowerCase();
  const magic = DOCUMENT_MAGIC[extension];
  if (magic === undefined) return `"documentFile" must be .pdf, .jpg, .jpeg or .png`;
  if (magic.every((byte, at) => bytes[at] === byte)) return undefined;
  const head = Buffer.from(bytes.subarray(0, 8)).toString("hex");
  return `"documentFile" does not start like a ${extension} file (first bytes ${head})`;
}

function arithmeticAdvisory(sidecar: Sidecar): string | undefined {
  if (sidecar.subtotalCents === null || sidecar.totalCents === null) return undefined;
  if (sidecar.flags.includes("arithmetic")) return undefined;
  // A part the document does not print adds nothing to the sum.
  const parts =
    sidecar.subtotalCents +
    (sidecar.hstCents ?? 0) +
    (sidecar.tipCents ?? 0) +
    (sidecar.otherFeesCents ?? 0);
  if (parts === sidecar.totalCents) return undefined;
  return `subtotal + HST + tip + other fees come to ${formatCents(parts)}, the total is ${formatCents(sidecar.totalCents)}: fix a value, or add the flag arithmetic if the document itself differs`;
}

function validateSidecar(
  relPath: string,
  text: string,
  readDocument: (name: string) => DocumentRead,
  today: string,
): Candidate {
  const invalid = (problem: string): Candidate => ({
    path: relPath,
    raw: null,
    sidecar: null,
    sha256: null,
    problems: [problem],
    advisories: [],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return invalid(`not valid JSON: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return invalid("not a JSON object");
  const raw = parsed as Record<string, unknown>;

  const problems = fieldProblems(raw, today);
  let sha256: string | null = null;
  const name = raw.documentFile;
  if (typeof name === "string" && documentNameProblem(name) === undefined) {
    const document = readDocument(name);
    if (!document.found) problems.push(`"documentFile" ${name} ${document.reason}`);
    else {
      sha256 = createHash("sha256").update(document.bytes).digest("hex");
      const problem = documentBytesProblem(name, document.bytes);
      if (problem !== undefined) problems.push(problem);
    }
  }

  // Every check above passed, so the object has the Sidecar shape.
  const sidecar = problems.length === 0 ? (raw as unknown as Sidecar) : null;
  const advisories: string[] = [];
  if (sidecar !== null) {
    const advisory = arithmeticAdvisory(sidecar);
    if (advisory !== undefined) advisories.push(advisory);
  }
  return { path: relPath, raw, sidecar, sha256, problems, advisories };
}

// ---------------------------------------------------------------------------
// Classification: pure, given the user's Kept rows and the run's ledger

interface KeptReceipt {
  id: string;
  purchasedAt: string;
  vendor: string | null;
  totalCents: number | null;
  currency: string;
  status: string;
  notes: string | null;
  deleted: boolean;
}

interface KeptImage {
  receiptId: string;
  sha256: string;
  deleted: boolean;
}

/** One successful line of an import-one.mjs ledger. */
interface LedgerEntry {
  /** The ledger's folder, relative to the workspace ("" for the top). */
  dir: string;
  sourceFile: string;
  sourceRef: string;
  receiptId: string;
}

interface Checked extends Candidate {
  class: CandidateClass;
  rule: string | null;
  matchedReceiptId: string | null;
  duplicateOf: string | null;
}

type ValidChecked = Checked & { sidecar: Sidecar };

interface Match {
  class: CandidateClass;
  rule: string;
  receiptId: string | null;
}

const STOP_WORDS = new Set(["the", "inc", "ltd", "pbc", "via", "canada", "and", "com", "www"]);

// The words of a vendor name that tie two spellings of one merchant
// together. Accents are folded so "Café" meets "Cafe"; short words, the stop
// list and bare numbers (store numbers, years) are dropped because they tie
// unrelated merchants together.
function vendorWords(vendor: string | null): Set<string> {
  if (vendor === null) return new Set();
  const folded = vendor.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const words = folded.match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words.filter((word) => word.length >= 3 && /\p{L}/u.test(word) && !STOP_WORDS.has(word)),
  );
}

const sharesWord = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].some((word) => b.has(word));

// Whole days between two YYYY-MM-DD dates; both are UTC midnights, so the
// difference is an exact multiple of a day.
const daysApart = (a: string, b: string) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

// Short or digitless "order numbers" (a name, "1") match too much text.
function usableOrderNumber(orderNumber: string | null): string | null {
  if (orderNumber === null) return null;
  const trimmed = orderNumber.trim();
  return trimmed.length >= 6 && /\d/.test(trimmed) ? trimmed.toLowerCase() : null;
}

// The order number as a whole token, so "123456" is not found in "91234567".
function mentions(notes: string | null, needle: string): boolean {
  if (notes === null) return false;
  const haystack = notes.toLowerCase();
  const isWordChar = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1))
    if (!isWordChar(haystack[at - 1]) && !isWordChar(haystack[at + needle.length])) return true;
  return false;
}

function closest(receipts: readonly KeptReceipt[], day: string): KeptReceipt | undefined {
  return [...receipts].sort(
    (a, b) => daysApart(a.purchasedAt, day) - daysApart(b.purchasedAt, day) || compareText(a.id, b.id),
  )[0];
}

// Two look-alike candidates the readers kept apart: each carries its own
// invoice number, or one document was read into two candidates with their
// own sourceRefs (two fares on one statement, two rows of one CSV).
function keptApart(a: Sidecar, b: Sidecar): boolean {
  const order = (s: Sidecar) => (s.orderNumber === null ? null : s.orderNumber.trim().toLowerCase());
  const orderA = order(a);
  const orderB = order(b);
  if (orderA !== null && orderB !== null && orderA !== orderB) return true;
  return a.sourceRef !== b.sourceRef && a.evidence.some((file) => b.evidence.includes(file));
}

/** The tests that say Kept already holds this purchase, against one set of receipts. */
function keptMatch(
  candidate: ValidChecked,
  receipts: readonly KeptReceipt[],
  imageReceipt: ReadonlyMap<string, string>,
): { rule: string; receiptId: string } | undefined {
  const sidecar = candidate.sidecar;
  const bySha = candidate.sha256 === null ? undefined : imageReceipt.get(candidate.sha256);
  if (bySha !== undefined) return { rule: "document-sha256", receiptId: bySha };

  const words = vendorWords(sidecar.vendor);
  const same = closest(
    receipts.filter(
      (r) =>
        sidecar.totalCents !== null &&
        r.totalCents === sidecar.totalCents &&
        r.currency === sidecar.currency &&
        daysApart(r.purchasedAt, sidecar.purchasedAt) <= 1 &&
        sharesWord(words, vendorWords(r.vendor)),
    ),
    sidecar.purchasedAt,
  );
  if (same !== undefined) return { rule: "total-date-vendor", receiptId: same.id };

  const order = usableOrderNumber(sidecar.orderNumber);
  if (order !== null) {
    const byOrder = closest(
      receipts.filter((r) => mentions(r.notes, order)),
      sidecar.purchasedAt,
    );
    if (byOrder !== undefined) return { rule: "order-number", receiptId: byOrder.id };
  }
  return undefined;
}

function classify(
  candidates: readonly Candidate[],
  receipts: readonly KeptReceipt[],
  images: readonly KeptImage[],
  ledger: readonly LedgerEntry[],
): Checked[] {
  const checked: Checked[] = candidates.map((candidate) => ({
    ...candidate,
    problems: [...candidate.problems],
    advisories: [...candidate.advisories],
    class: "invalid",
    rule: null,
    matchedReceiptId: null,
    duplicateOf: null,
  }));
  const valid = checked.filter((c): c is ValidChecked => c.sidecar !== null);

  const live = receipts.filter((r) => !r.deleted);
  const deleted = receipts.filter((r) => r.deleted);
  const deletedIds = new Set(deleted.map((r) => r.id));
  // A live image holds Kept's (user, sha256) slot, so Kept would refuse the
  // same bytes; an image of a deleted receipt was let go with it.
  const liveImages = new Map(
    images.filter((i) => !i.deleted && !deletedIds.has(i.receiptId)).map((i) => [i.sha256, i.receiptId]),
  );
  const deletedImages = new Map(
    images.filter((i) => deletedIds.has(i.receiptId)).map((i) => [i.sha256, i.receiptId]),
  );

  const earlier = new Map<ValidChecked, Match>();
  for (const candidate of valid) {
    const sidecar = candidate.sidecar;
    const dir = path.posix.dirname(candidate.path);
    const file = path.posix.basename(candidate.path);
    const byRef = ledger.find((e) => e.sourceRef === sidecar.sourceRef);
    // import-one.mjs itself refuses a re-run by file name, so a sidecar whose
    // sourceRef was edited after its import still counts as imported.
    const byFile = ledger.find((e) => e.dir === dir && e.sourceFile === file);
    const held = keptMatch(candidate, live, liveImages);
    const words = vendorWords(sidecar.vendor);
    const pending = closest(
      live.filter(
        (r) =>
          r.status === "pending" &&
          r.totalCents === null &&
          daysApart(r.purchasedAt, sidecar.purchasedAt) <= 3 &&
          sharesWord(words, vendorWords(r.vendor)),
      ),
      sidecar.purchasedAt,
    );
    const gone = keptMatch(candidate, deleted, deletedImages);
    const match: Match | undefined =
      byRef !== undefined
        ? { class: "imported", rule: "ledger-source-ref", receiptId: byRef.receiptId }
        : byFile !== undefined
          ? { class: "imported", rule: "ledger-source-file", receiptId: byFile.receiptId }
          : held !== undefined
            ? { class: "held", ...held }
            : pending !== undefined
              ? { class: "held-pending", rule: "pending-without-total", receiptId: pending.id }
              : gone !== undefined
                ? { class: "deleted-in-kept", ...gone }
                : undefined;
    if (match !== undefined) earlier.set(candidate, match);
  }

  // Candidates of one purchase, joined pairwise into groups.
  type Edge = { a: number; b: number; rule: string };
  const parent = valid.map((_, at) => at);
  const root = (at: number): number => {
    let top = at;
    while (parent[top] !== top) top = parent[top]!;
    return top;
  };
  const pairKey = (x: number, y: number) => (x < y ? `${x},${y}` : `${y},${x}`);
  const lookAlike = (a: ValidChecked, b: ValidChecked) => {
    const message = (other: string) => `same vendor, total and day as ${other}: confirm both are real`;
    a.advisories.push(message(b.path));
    b.advisories.push(message(a.path));
  };
  const strong: Edge[] = [];
  const similar: Edge[] = [];
  const keptApartPairs = new Set<string>();
  for (let i = 0; i < valid.length; i++)
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i]!;
      const b = valid[j]!;
      const sameAmount =
        a.sidecar.totalCents === b.sidecar.totalCents && a.sidecar.currency === b.sidecar.currency;
      const exact = sameAmount && a.sidecar.purchasedAt === b.sidecar.purchasedAt;
      const sameDocument = a.sha256 === b.sha256;
      const sameRef = a.sidecar.sourceRef === b.sidecar.sourceRef;
      // One document or one source with two amounts or dates is two
      // purchases sharing it: Kept refuses the second copy of the bytes, and
      // the ledger would mark both imported after the first.
      if (!exact && (sameDocument || sameRef)) {
        const both = (problem: (other: string) => string) => {
          a.problems.push(problem(b.path));
          b.problems.push(problem(a.path));
        };
        if (sameDocument)
          both((other) => `shared-document: same bytes as ${other}, which is a different purchase; Kept refuses one document twice`);
        if (sameRef)
          both((other) => `shared-source-ref: same sourceRef as ${other}, which is a different purchase; each purchase needs its own`);
        continue;
      }
      if (sameDocument || sameRef) {
        strong.push({ a: i, b: j, rule: sameDocument ? "same-document" : "same-source-ref" });
        continue;
      }
      const looksAlike =
        a.sidecar.totalCents !== null &&
        sameAmount &&
        daysApart(a.sidecar.purchasedAt, b.sidecar.purchasedAt) <= 1 &&
        sharesWord(vendorWords(a.sidecar.vendor), vendorWords(b.sidecar.vendor));
      if (!looksAlike) continue;
      if (keptApart(a.sidecar, b.sidecar)) {
        keptApartPairs.add(pairKey(i, j));
        lookAlike(a, b);
      } else similar.push({ a: i, b: j, rule: "same-purchase" });
    }

  // Identical bytes or one source for one purchase always join. A look-alike
  // pair joins only if that does not put two purchases the readers kept apart
  // in one group: a third reading that resembles both is shown to the owner
  // instead of silently taking one of the two with it.
  const edges: Edge[] = [];
  for (const edge of strong) {
    parent[root(edge.b)] = root(edge.a);
    edges.push(edge);
  }
  for (const edge of similar) {
    const rootA = root(edge.a);
    const rootB = root(edge.b);
    if (rootA !== rootB) {
      const groupA = valid.map((_, at) => at).filter((at) => root(at) === rootA);
      const groupB = valid.map((_, at) => at).filter((at) => root(at) === rootB);
      if (groupA.some((x) => groupB.some((y) => keptApartPairs.has(pairKey(x, y))))) {
        lookAlike(valid[edge.a]!, valid[edge.b]!);
        continue;
      }
      parent[rootB] = rootA;
    }
    edges.push(edge);
  }

  const moneyCount = (s: Sidecar) => MONEY_FIELDS.filter((key) => s[key] !== null).length;
  const groups = new Map<number, number[]>();
  valid.forEach((_, at) => groups.set(root(at), [...(groups.get(root(at)) ?? []), at]));
  const duplicateOf = new Map<ValidChecked, { keeper: ValidChecked; rule: string }>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    // A member Kept or the ledger already accounts for is kept first, or the
    // others would import a purchase Kept already holds.
    const [keeperAt] = [...members].sort((x, y) => {
      const a = valid[x]!;
      const b = valid[y]!;
      return (
        Number(!earlier.has(a)) - Number(!earlier.has(b)) ||
        CONFIDENCES.indexOf(a.sidecar.confidence) - CONFIDENCES.indexOf(b.sidecar.confidence) ||
        moneyCount(b.sidecar) - moneyCount(a.sidecar) ||
        compareText(a.path, b.path)
      );
    });
    const keeper = valid[keeperAt!]!;
    for (const at of members) {
      if (at === keeperAt) continue;
      const edge =
        edges.find((e) => (e.a === at && e.b === keeperAt) || (e.b === at && e.a === keeperAt)) ??
        edges.find((e) => e.a === at || e.b === at);
      if (edge === undefined) throw new Error("A grouped candidate has no edge.");
      duplicateOf.set(valid[at]!, { keeper, rule: edge.rule });
    }
  }

  for (const candidate of valid) {
    const sidecar = candidate.sidecar;
    const match = earlier.get(candidate);
    const duplicate = duplicateOf.get(candidate);
    if (match !== undefined) {
      candidate.class = match.class;
      candidate.rule = match.rule;
      candidate.matchedReceiptId = match.receiptId;
      continue;
    }
    if (duplicate !== undefined) {
      candidate.class = "duplicate-in-run";
      candidate.rule = duplicate.rule;
      candidate.duplicateOf = duplicate.keeper.path;
      continue;
    }
    const words = vendorWords(sidecar.vendor);
    // Same money close by, whatever the vendor: two spellings of one
    // merchant, or a statement name against a store name.
    const nearAmount = closest(
      live.filter(
        (r) =>
          sidecar.totalCents !== null &&
          r.totalCents === sidecar.totalCents &&
          r.currency === sidecar.currency &&
          daysApart(r.purchasedAt, sidecar.purchasedAt) <= 3,
      ),
      sidecar.purchasedAt,
    );
    const sameDayVendor = closest(
      live.filter(
        (r) =>
          r.purchasedAt === sidecar.purchasedAt &&
          sharesWord(words, vendorWords(r.vendor)) &&
          !(r.totalCents === sidecar.totalCents && r.currency === sidecar.currency),
      ),
      sidecar.purchasedAt,
    );
    const possible =
      nearAmount !== undefined
        ? { rule: "total-currency-near-date", receiptId: nearAmount.id }
        : sameDayVendor !== undefined
          ? { rule: "vendor-date-other-total", receiptId: sameDayVendor.id }
          : undefined;
    if (possible !== undefined) {
      candidate.class = "possible-duplicate";
      candidate.rule = possible.rule;
      candidate.matchedReceiptId = possible.receiptId;
    } else candidate.class = "new";
  }
  return checked;
}

// ---------------------------------------------------------------------------
// Output: pure renderers

const byDate = (a: Candidate, b: Candidate) =>
  compareByDate(sortable(a.path, a.raw), sortable(b.path, b.raw));
// An invalid sidecar has no flags to read; its problems decide its section.
const sectionFor = (c: Checked): SectionId =>
  sectionOf({
    class: c.class,
    problems: c.problems,
    advisories: c.advisories,
    flags: c.sidecar === null ? [] : c.sidecar.flags,
  });

function importQueue(checked: readonly Checked[]): { clean: string[]; flagged: string[] } {
  const ready = checked.filter((c) => c.class === "new" && c.problems.length === 0).sort(byDate);
  return {
    clean: ready.filter((c) => sectionFor(c) === "clean").map((c) => c.path),
    flagged: ready.filter((c) => sectionFor(c) === "flagged").map((c) => c.path),
  };
}

interface Counts {
  sidecars: number;
  byClass: Record<CandidateClass, number>;
  withProblems: number;
  withAdvisories: number;
  queue: { clean: number; flagged: number };
}

function countChecked(checked: readonly Checked[]): Counts {
  const byClass = Object.fromEntries(CLASSES.map((k) => [k, 0])) as Record<CandidateClass, number>;
  for (const c of checked) byClass[c.class] += 1;
  const queue = importQueue(checked);
  return {
    sidecars: checked.length,
    byClass,
    withProblems: checked.filter((c) => c.problems.length > 0).length,
    withAdvisories: checked.filter((c) => c.advisories.length > 0).length,
    queue: { clean: queue.clean.length, flagged: queue.flagged.length },
  };
}

function checkReport(checked: readonly Checked[], checkedAt: string) {
  return {
    checkedAt,
    counts: countChecked(checked),
    sidecars: checked.map((c) => ({
      path: c.path,
      class: c.class,
      rule: c.rule,
      matchedReceiptId: c.matchedReceiptId,
      duplicateOf: c.duplicateOf,
      sha256: c.sha256,
      problems: c.problems,
      advisories: c.advisories,
    })),
  };
}

const COLUMNS = [
  "sidecar",
  "kind",
  "vendor",
  "purchasedAt",
  "total",
  "HST",
  "tip",
  "other fees",
  "category",
  "payment method",
  "confidence",
  "flags",
  "notes",
];

function rowCells(c: Checked): string[] {
  const raw = c.raw ?? {};
  const shown = shownValue;
  const flags = [
    ...(Array.isArray(raw.flags) ? raw.flags.map(shown) : []),
    ...c.advisories.map((a) => `advisory: ${a}`),
  ];
  const notes = shown(raw.notes);
  return [
    c.path,
    shown(raw.kind),
    shown(raw.vendor),
    shown(raw.purchasedAt),
    totalText(raw.totalCents, raw.currency),
    moneyText(raw.hstCents),
    moneyText(raw.tipCents),
    moneyText(raw.otherFeesCents),
    shown(raw.category),
    shown(raw.paymentMethod),
    shown(raw.confidence),
    flags.length === 0 ? "-" : flags.join(", "),
    notes.length > 80 ? `${notes.slice(0, 77)}...` : notes,
  ];
}

const markdownCell = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");

interface Extra {
  header: string;
  cell: (c: Checked) => string;
}

function table(rows: readonly Checked[], extras: readonly Extra[]): string[] {
  if (rows.length === 0) return ["None.", ""];
  const header = [...COLUMNS, ...extras.map((e) => e.header)];
  return [
    `| ${header.join(" | ")} |`,
    `|${header.map(() => "---").join("|")}|`,
    ...rows.map(
      (c) => `| ${[...rowCells(c), ...extras.map((e) => e.cell(c))].map(markdownCell).join(" | ")} |`,
    ),
    "",
  ];
}

function renderReviewTable(
  checked: readonly Checked[],
  receipts: readonly KeptReceipt[],
  checkedAt: string,
): string {
  const counts = countChecked(checked);
  const byId = new Map(receipts.map((r) => [r.id, r]));
  const keptColumn: Extra = {
    header: "Kept match",
    cell: (c) => {
      if (c.matchedReceiptId === null) return "-";
      const head = `${c.rule}: ${c.matchedReceiptId.slice(0, 8)}`;
      const r = byId.get(c.matchedReceiptId);
      if (r === undefined) return `${head} (not in this restore)`;
      const total = r.totalCents === null ? "no total" : `${formatCents(r.totalCents)} ${r.currency}`;
      return `${head} ${r.vendor ?? "-"} / ${r.purchasedAt} / ${total}${r.status === "pending" ? " (pending)" : ""}${r.deleted ? " (deleted)" : ""}`;
    },
  };

  const extras: Record<SectionId, Extra[]> = {
    problems: [
      { header: "class", cell: (c) => c.class },
      { header: "problems", cell: (c) => c.problems.join("; ") },
    ],
    flagged: [keptColumn],
    clean: [],
    pending: [keptColumn],
    held: [keptColumn],
    deleted: [keptColumn],
    duplicates: [{ header: "duplicate of", cell: (c) => `${c.rule}: ${c.duplicateOf ?? "-"}` }],
  };
  const vendorKey = (c: Checked) => displayVendor(c.raw).trim().toLowerCase();

  const lines = [
    "# Candidate check",
    "",
    `Checked ${checkedAt} against the local restore of Kept. ${counts.sidecars} sidecars.`,
    "",
    "| class | sidecars |",
    "|---|---|",
    ...CLASSES.map((k) => `| ${k} | ${counts.byClass[k]} |`),
    "",
    `With problems: ${counts.withProblems}. With advisories: ${counts.withAdvisories}. Import queue: ${counts.queue.clean} clean, ${counts.queue.flagged} flagged.`,
    "",
  ];
  // Each sidecar appears once, in the section sectionOf gives it.
  for (const section of SECTIONS) {
    lines.push(`## ${section.title}`, "");
    if (section.note !== null) lines.push(section.note, "");
    const rows = checked
      .filter((c) => sectionFor(c) === section.id)
      .sort((a, b) => compareInSection(section.id, sortable(a.path, a.raw), sortable(b.path, b.raw)));
    if (section.id !== "clean") {
      lines.push(...table(rows, extras[section.id]));
      continue;
    }
    // The clean batch is read vendor by vendor, a heading for each.
    if (rows.length === 0) lines.push("None.", "");
    const vendors = new Map<string, Checked[]>();
    for (const c of rows) vendors.set(vendorKey(c), [...(vendors.get(vendorKey(c)) ?? []), c]);
    for (const group of vendors.values())
      lines.push(`### ${displayVendor(group[0]!.raw)} (${group.length})`, "", ...table(group, []));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Reading the workspace and Kept

/** A state the check refuses to work from; printed, exit 2. */
class Refused extends Error {}

function loadCandidate(workspace: string, relPath: string, today: string): Candidate {
  const file = path.join(workspace, relPath);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return {
      path: relPath,
      raw: null,
      sidecar: null,
      sha256: null,
      problems: [`sidecar cannot be read (${errnoCode(error)})`],
      advisories: [],
    };
  }
  const readDocument = (name: string): DocumentRead => {
    try {
      return { found: true, bytes: readFileSync(path.join(path.dirname(file), name)) };
    } catch (error) {
      const code = errnoCode(error);
      return { found: false, reason: code === "ENOENT" ? "does not exist" : `cannot be read (${code})` };
    }
  };
  return validateSidecar(relPath, text, readDocument, today);
}

// Successful import-one.mjs lines from the ledgers beside the sidecars (and
// one at the top, should an operator keep it there). A line that cannot be
// read may be an import, so it stops the check rather than being skipped.
function readLedgers(workspace: string, dirs: readonly string[]): LedgerEntry[] {
  const entries: LedgerEntry[] = [];
  for (const dir of ["", ...dirs]) {
    const relPath = dir === "" ? "ledger.jsonl" : `${dir}/ledger.jsonl`;
    let text: string;
    try {
      text = readFileSync(path.join(workspace, relPath), "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") continue;
      throw error;
    }
    text.split("\n").forEach((line, at) => {
      if (line.trim() === "") return;
      const refuse = (why: string) =>
        new Refused(`Refused: line ${at + 1} of ${relPath} ${why}. Fix the ledger and check again.`);
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        // The parser's message quotes the line, which can hold an amount.
        throw refuse("is not JSON");
      }
      if (typeof entry !== "object" || entry === null) throw refuse("is not a JSON object");
      const e = entry as Record<string, unknown>;
      if (e.ok !== true) return;
      if (typeof e.sourceFile !== "string" || typeof e.sourceRef !== "string" || typeof e.receiptId !== "string")
        throw refuse("records a success without sourceFile, sourceRef and receiptId");
      entries.push({ dir, sourceFile: e.sourceFile, sourceRef: e.sourceRef, receiptId: e.receiptId });
    });
  }
  return entries;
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

// Type aliases, not interfaces: pg's row type wants an index signature.
type ReceiptRow = {
  id: string;
  purchased_at: string;
  vendor: string | null;
  total_cents: number | null;
  currency: string;
  status: string;
  notes: string | null;
  deleted: boolean;
};

type ImageRow = {
  receipt_id: string;
  sha256: string;
  deleted: boolean;
};

async function readKept(
  url: string,
  user: string,
): Promise<{ receipts: KeptReceipt[]; images: KeptImage[] }> {
  const client = new pg.Client({
    connectionString: url,
    options: "-c default_transaction_read_only=on",
  });
  await client.connect();
  try {
    const known = await client.query("select 1 from users where id = $1", [user]);
    if (known.rowCount !== 1) throw new Refused("Refused: that id is not a user in this restore.");
    const receipts = await client.query<ReceiptRow>(
      `select id, purchased_at::text as purchased_at, vendor, total_cents, currency,
              status::text as status, notes, deleted_at is not null as deleted
         from receipts where user_id = $1`,
      [user],
    );
    const images = await client.query<ImageRow>(
      `select receipt_id, sha256, deleted_at is not null as deleted
         from receipt_images where user_id = $1`,
      [user],
    );
    return {
      receipts: receipts.rows.map((r) => ({
        id: r.id,
        purchasedAt: r.purchased_at,
        vendor: r.vendor,
        totalCents: r.total_cents,
        currency: r.currency,
        status: r.status,
        notes: r.notes,
        deleted: r.deleted,
      })),
      images: images.rows.map((i) => ({ receiptId: i.receipt_id, sha256: i.sha256, deleted: i.deleted })),
    };
  } finally {
    await client.end();
  }
}

// A purchase dated today is not in the future wherever the merchant is: the
// later of this machine's date and the UTC date is the bound.
function latestToday(now: Date): string {
  const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const utc = now.toISOString().slice(0, 10);
  return local > utc ? local : utc;
}

function parseArgs(argv: readonly string[]): { selfTest: boolean; workspace?: string; user?: string } | string {
  let selfTest = false;
  let workspace: string | undefined;
  let user: string | undefined;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === "--self-test") selfTest = true;
    else if (arg === "--user") {
      user = argv[++at];
      if (user === undefined || user.startsWith("--")) return "--user needs an id";
    } else if (arg.startsWith("--")) return `unknown option ${arg}`;
    else if (workspace === undefined) workspace = arg;
    else return "one workspace only";
  }
  if (selfTest) return workspace === undefined && user === undefined ? { selfTest } : "--self-test takes no other argument";
  if (workspace === undefined) return "name the workspace";
  return { selfTest, workspace, user };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    console.error(`${args}\n${USAGE}`);
    return 2;
  }
  if (args.selfTest) return selfTest();

  const workspace = path.resolve(args.workspace!);
  if (!isDirectory(workspace)) {
    console.error(`Refused: ${workspace} is not a directory.\n${USAGE}`);
    return 2;
  }
  if (insideRepository(workspace)) {
    console.error("Refused: the workspace is inside the repository. Keep runs under ~/.kept/.");
    return 2;
  }

  const url = process.env.KEPT_SCRATCH_URL ?? DEFAULT_URL;
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) {
    console.error(
      "Refused: the check reads a local restore, and this database URL is not on this machine.",
    );
    return 2;
  }
  const user = args.user ?? configuredUser();
  if (user === undefined) {
    console.error(
      "No user named. Pass --user <id> or set userId in ~/.kept/refresh/config.json (freshness.mts lists the users in the restore).",
    );
    return 2;
  }

  try {
    // Taken before any sidecar is read: review-page.mts treats a sidecar
    // written after this moment as not what was checked.
    const started = new Date();
    const checkedAt = started.toISOString();
    const today = latestToday(started);
    const dirs = subdirectories(workspace);
    const ledger = readLedgers(workspace, dirs);
    const candidates = findSidecars(workspace, dirs).map((rel) => loadCandidate(workspace, rel, today));
    const kept = await readKept(url, user);
    const checked = classify(candidates, kept.receipts, kept.images, ledger);

    const files = {
      check: path.join(workspace, "check.json"),
      review: path.join(workspace, "review-table.md"),
      queue: path.join(workspace, "import-queue.json"),
    };
    writePrivate(files.check, `${JSON.stringify(checkReport(checked, checkedAt), null, 2)}\n`);
    writePrivate(files.review, `${renderReviewTable(checked, kept.receipts, checkedAt)}\n`);
    writePrivate(files.queue, `${JSON.stringify(importQueue(checked), null, 2)}\n`);

    const counts = countChecked(checked);
    console.log(`Checked ${counts.sidecars} sidecars against the local restore.`);
    console.log(`  ${CLASSES.map((k) => `${k} ${counts.byClass[k]}`).join(", ")}`);
    console.log(`  with problems ${counts.withProblems}, with advisories ${counts.withAdvisories}`);
    console.log(`  import queue: ${counts.queue.clean} clean, ${counts.queue.flagged} flagged`);
    console.log(`Wrote\n  ${files.check}\n  ${files.review}\n  ${files.queue}`);
    return counts.withProblems > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof Refused) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Self-test: synthetic sidecars and synthetic Kept rows, no Postgres

function selfTest(): number {
  let passed = 0;
  let failed = 0;
  const test = (name: string, body: () => void) => {
    try {
      body();
      passed += 1;
      console.log(`ok    ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").join("\n      ")}`);
    }
  };

  const today = "2026-09-30";
  const pdf = (tag: string) => new TextEncoder().encode(`%PDF-1.4\n%${tag}\n`);
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const base = (stem: string): Record<string, unknown> => ({
    source: "outlook",
    sourceRef: `<${stem}@example.test>`,
    evidence: [`email-eml/synthetic/${stem}.eml`],
    sourceFrom: "billing@example.test",
    sourceSubject: "Your receipt",
    sourceDate: "2026-08-15T15:04:05Z",
    kind: "purchase",
    vendor: "Juniper Stationery",
    purchasedAt: "2026-08-15",
    subtotalCents: 2000,
    hstCents: 260,
    tipCents: null,
    otherFeesCents: null,
    totalCents: 2260,
    currency: "CAD",
    currencyStated: true,
    category: "Office",
    paymentMethod: "Visa 0000",
    orderNumber: null,
    notes: "Invoice J-1: notebooks.",
    confidence: "high",
    extractionNotes: "Synthetic.",
    flags: [],
    documentFile: `${stem}.pdf`,
  });
  // A sidecar in folder b1, its document stored under its documentFile name
  // (null: no document on disk).
  const make = (
    stem: string,
    fields: Record<string, unknown>,
    options: { bytes?: Uint8Array | null; drop?: string[] } = {},
  ): Candidate => {
    const sidecar = { ...base(stem), ...fields };
    for (const key of options.drop ?? []) delete sidecar[key];
    const bytes = options.bytes === undefined ? pdf(stem) : options.bytes;
    const stored = typeof sidecar.documentFile === "string" ? sidecar.documentFile : "";
    return validateSidecar(
      `b1/${stem}.json`,
      JSON.stringify(sidecar),
      (name) =>
        bytes !== null && name === stored
          ? { found: true, bytes }
          : { found: false, reason: "does not exist" },
      today,
    );
  };

  // --- validation
  const problemCases: [string, Record<string, unknown>, string, { bytes?: Uint8Array | null; drop?: string[] }?][] = [
    ["v01-float", { totalCents: 22.6, subtotalCents: null, hstCents: null }, "must be integer cents"],
    ["v02-negative", { tipCents: -100 }, '"tipCents" is negative'],
    ["v03-not-a-date", { purchasedAt: "2026-02-30" }, "real YYYY-MM-DD"],
    ["v04-future", { purchasedAt: "2026-10-01" }, "in the future"],
    ["v05-currency", { currency: "cad" }, "three capital letters"],
    ["v06-kind", { kind: "refund" }, "unknown kind"],
    ["v07-confidence", { confidence: "certain" }, "unknown confidence"],
    ["v08-flag", { flags: ["maybe"] }, "unknown flag"],
    ["v09-unknown-field", { colour: "blue" }, 'unknown field "colour"'],
    ["v10-missing-field", {}, 'missing field "evidence"', { drop: ["evidence"] }],
    ["v11-extension", { documentFile: "v11-extension.gif" }, "must be .pdf, .jpg, .jpeg or .png"],
    ["v12-no-document", {}, "does not exist", { bytes: null }],
    ["v13-magic", { documentFile: "v13-magic.png" }, "does not start like a .png file"],
    ["v14-empty-name", { documentFile: "" }, '"documentFile" is empty'],
    ["v15-total-null", { totalCents: null, subtotalCents: null, hstCents: null }, "without the flag amount-in-attachment-unread"],
    ["v16-no-source-ref", {}, 'missing field "sourceRef"', { drop: ["sourceRef"] }],
    ["v17-blank-source-ref", { sourceRef: " " }, '"sourceRef" must be a non-empty string'],
    ["v18-currency-assumed", { currencyStated: false }, "without the flag currency-assumed"],
    ["v19-card-number", { paymentMethod: "Visa 4000 0000 0000 0002" }, "full card number"],
    ["v20-empty-file", {}, "is an empty file", { bytes: new Uint8Array() }],
    ["v21-path", { documentFile: "../v21-path.pdf" }, "not a path"],
    ["v22-blank-vendor", { vendor: "" }, '"vendor" must be a non-empty string or null'],
  ];
  const invalid: Candidate[] = [];
  for (const [stem, fields, expected, options] of problemCases)
    test(`validation: ${stem} has exactly the one problem`, () => {
      const candidate = make(stem, fields, options);
      invalid.push(candidate);
      assert.equal(candidate.problems.length, 1, candidate.problems.join("; "));
      assert.ok(candidate.problems[0]!.includes(expected), candidate.problems[0]);
      assert.equal(candidate.sidecar, null);
    });
  test("validation: text that is not JSON", () => {
    const candidate = validateSidecar("b1/v23-json.json", "{ not json", () => ({ found: false, reason: "unused" }), today);
    invalid.push(candidate);
    assert.equal(candidate.problems.length, 1);
    assert.ok(candidate.problems[0]!.startsWith("not valid JSON"));
  });
  test("validation: the base sidecar is clean and hashed", () => {
    const candidate = make("v24-clean", {});
    assert.deepEqual(candidate.problems, []);
    assert.deepEqual(candidate.advisories, []);
    assert.equal(candidate.sha256, sha(pdf("v24-clean")));
  });
  test("validation: a null total with amount-in-attachment-unread is valid", () => {
    const candidate = make("v25-unread", {
      totalCents: null,
      subtotalCents: null,
      hstCents: null,
      flags: ["amount-in-attachment-unread"],
    });
    assert.deepEqual(candidate.problems, []);
  });
  test("validation: parts that miss the total are an advisory, not a problem", () => {
    const off = make("v26-off", { subtotalCents: 1000, hstCents: 130, totalCents: 1200 });
    assert.deepEqual(off.problems, []);
    assert.equal(off.advisories.length, 1);
    assert.ok(off.advisories[0]!.includes("11.30"), off.advisories[0]);
    const flagged = make("v27-off-flagged", { subtotalCents: 1000, hstCents: 130, totalCents: 1200, flags: ["arithmetic"] });
    assert.deepEqual(flagged.advisories, []);
    const noSubtotal = make("v28-no-subtotal", { subtotalCents: null, hstCents: 130, totalCents: 1200 });
    assert.deepEqual(noSubtotal.advisories, []);
  });
  test("helpers: formatCents uses no floats", () => {
    assert.equal(formatCents(0), "0.00");
    assert.equal(formatCents(5), "0.05");
    assert.equal(formatCents(130), "1.30");
    assert.equal(formatCents(123456), "1234.56");
    assert.equal(formatCents(-250), "-2.50");
  });
  test("helpers: vendor words fold accents and drop stop words and numbers", () => {
    assert.deepEqual([...vendorWords("The Café Lumière Inc. #1234")], ["cafe", "lumiere"]);
    assert.deepEqual([...vendorWords("www.example.com")], ["example"]);
    assert.deepEqual([...vendorWords(null)], []);
  });

  // --- classification
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const receipt = (n: number, fields: Partial<KeptReceipt>): KeptReceipt => ({
    id: id(n),
    purchasedAt: "2026-01-01",
    vendor: null,
    totalCents: null,
    currency: "CAD",
    status: "confirmed",
    notes: null,
    deleted: false,
    ...fields,
  });
  const receipts = [
    receipt(1, { vendor: "Northwind Coffee Roasters", purchasedAt: "2026-03-10", totalCents: 1850, notes: "Order NW-448812: two bags of beans." }),
    receipt(2, { vendor: "Harbour Light Pharmacy", purchasedAt: "2026-04-02", status: "pending" }),
    receipt(3, { vendor: "Maple Lantern Books", purchasedAt: "2026-02-14", totalCents: 4299, deleted: true }),
    receipt(4, { vendor: "Quarry Street Hardware", purchasedAt: "2026-05-20", totalCents: 7725 }),
    receipt(5, { vendor: "Bluefin Transit", purchasedAt: "2026-06-01", totalCents: 315 }),
    receipt(6, { vendor: "Cobalt Cloud Hosting", purchasedAt: "2026-07-01", totalCents: 2000, currency: "USD" }),
  ];
  const heldBytes = pdf("held-by-hash");
  const sharedBytes = pdf("one-document-two-orders");
  const sameBytes = pdf("one-document-twice");
  const images: KeptImage[] = [
    { receiptId: id(6), sha256: sha(heldBytes), deleted: false },
    { receiptId: id(3), sha256: sha(pdf("deleted-image")), deleted: true },
  ];
  const ledger: LedgerEntry[] = [
    { dir: "b1", sourceFile: "elsewhere.json", sourceRef: "<c01-imported@example.test>", receiptId: id(7) },
    { dir: "b1", sourceFile: "c02-ledger-file.json", sourceRef: "<edited-after-import@example.test>", receiptId: id(8) },
  ];
  const at = (vendor: string, purchasedAt: string, totalCents: number, more: Record<string, unknown> = {}) => ({
    vendor,
    purchasedAt,
    totalCents,
    subtotalCents: null,
    hstCents: null,
    ...more,
  });
  const valid = [
    make("c01-imported", at("Driftwood Records", "2026-05-05", 1500)),
    make("c02-ledger-file", at("Ashgrove Cinema", "2026-05-06", 2400)),
    make("c03-held-sha", at("Cobalt Cloud", "2026-07-01", 2000, { currency: "USD" }), { bytes: heldBytes }),
    make("c04-held-total", at("Northwind Coffee", "2026-03-11", 1850, { confidence: "medium" })),
    make("c05-dup-of-held", at("Northwind Coffee Roasters", "2026-03-12", 1850, { subtotalCents: 1850, hstCents: 0 })),
    make("c06-held-order", at("NW Roasting Co", "2026-01-20", 990, { orderNumber: "NW-448812" })),
    make("c07-held-pending", at("Harbour Light Pharmacy", "2026-04-04", 1299)),
    make("c08-deleted", at("Maple Lantern Books Inc.", "2026-02-14", 4299)),
    make("c09-dup-high", at("Fernbrook Bakery", "2026-08-02", 640)),
    make("c10-dup-medium", at("Fernbrook Bakery", "2026-08-02", 640, { confidence: "medium" })),
    make("c11-ref-a", at("Tidewater Books", "2026-08-10", 3150, { subtotalCents: 2788, hstCents: 362, sourceRef: "<shared-order@example.test>" })),
    // One sourceRef for one purchase stays a duplicate even though both
    // readings share an evidence file.
    make("c12-ref-b", at("Tidewater Books", "2026-08-10", 3150, { sourceRef: "<shared-order@example.test>", evidence: ["email-eml/synthetic/c11-ref-a.eml"] })),
    make("c13-shared-a", at("Lakeside Market", "2026-08-12", 1100), { bytes: sharedBytes }),
    make("c14-shared-b", at("Lakeside Market", "2026-08-12", 2200), { bytes: sharedBytes }),
    make("c15-possible-total", at("Saltmarsh Ferries", "2026-06-02", 315)),
    make("c16-possible-vendor", at("Quarry Street Hardware", "2026-05-20", 1200)),
    make("c17-new-clean", {}),
    make("c18-new-flagged", at("Lindenwood Tea", "2026-07-20", 1480, { currencyStated: false, flags: ["currency-assumed"] })),
    make("c19-new-advisory", at("Orchard Lane Florist", "2026-07-05", 1200, { subtotalCents: 1000, hstCents: 130 })),
    // Identical bytes for one purchase stay a duplicate even with two
    // different order numbers read from them.
    make("c20-same-doc-a", at("Pinecrest Gym", "2026-08-20", 4500, { orderNumber: "PG-500001" }), { bytes: sameBytes }),
    make("c21-same-doc-b", at("Pinecrest Gym", "2026-08-20", 4500, { orderNumber: "PG-500002" }), { bytes: sameBytes }),
    // Look-alikes the readers kept apart: two invoice numbers ...
    make("c22-order-a", at("Granite Ridge Print", "2026-08-25", 5000, { orderNumber: "GR-100231" })),
    make("c23-order-b", at("Granite Ridge Print", "2026-08-25", 5000, { orderNumber: "GR-100232" })),
    // ... and two rows of one CSV, each with its own sourceRef.
    make("c24-fare-a", at("Copperline Transit", "2026-08-27", 325, { evidence: ["store/synthetic/fares.csv"] })),
    make("c25-fare-b", at("Copperline Transit", "2026-08-27", 325, { evidence: ["store/synthetic/fares.csv"] })),
    // The same order number twice is one purchase read twice.
    make("c26-same-order-a", at("Birchwood Bikes", "2026-08-28", 8800, { orderNumber: "BW-77001" })),
    make("c27-same-order-b", at("Birchwood Bikes", "2026-08-28", 8800, { orderNumber: " bw-77001" })),
    // Two kept apart, and a third reading like both: it joins the first and
    // is not allowed to pull the second in with it.
    make("c28-apart-a", at("Elmstead Parking", "2026-08-29", 1250, { orderNumber: "EP-000101" })),
    make("c29-apart-b", at("Elmstead Parking", "2026-08-29", 1250, { orderNumber: "EP-000102" })),
    make("c30-like-both", at("Elmstead Parking", "2026-08-29", 1250)),
  ];
  const lookAlike = (other: string) => `same vendor, total and day as b1/${other}.json: confirm both are real`;
  test("classification: every synthetic candidate is valid", () => {
    for (const c of valid) assert.deepEqual(c.problems, [], c.path);
  });
  const checked = classify([...valid, ...invalid], receipts, images, ledger);
  const find = (stem: string) => {
    const c = checked.find((x) => x.path === `b1/${stem}.json`);
    assert.ok(c, stem);
    return c;
  };
  const expect = (
    stem: string,
    cls: CandidateClass,
    rule: string | null,
    receiptId: string | null,
    duplicateOf: string | null = null,
  ) =>
    test(`classification: ${stem} is ${cls}${rule === null ? "" : ` by ${rule}`}`, () => {
      const c = find(stem);
      assert.deepEqual(
        { class: c.class, rule: c.rule, matchedReceiptId: c.matchedReceiptId, duplicateOf: c.duplicateOf },
        { class: cls, rule, matchedReceiptId: receiptId, duplicateOf },
      );
    });
  expect("c01-imported", "imported", "ledger-source-ref", id(7));
  expect("c02-ledger-file", "imported", "ledger-source-file", id(8));
  expect("c03-held-sha", "held", "document-sha256", id(6));
  expect("c04-held-total", "held", "total-date-vendor", id(1));
  expect("c05-dup-of-held", "duplicate-in-run", "same-purchase", null, "b1/c04-held-total.json");
  expect("c06-held-order", "held", "order-number", id(1));
  expect("c07-held-pending", "held-pending", "pending-without-total", id(2));
  expect("c08-deleted", "deleted-in-kept", "total-date-vendor", id(3));
  expect("c09-dup-high", "new", null, null);
  expect("c10-dup-medium", "duplicate-in-run", "same-purchase", null, "b1/c09-dup-high.json");
  expect("c11-ref-a", "new", null, null);
  expect("c12-ref-b", "duplicate-in-run", "same-source-ref", null, "b1/c11-ref-a.json");
  expect("c15-possible-total", "possible-duplicate", "total-currency-near-date", id(5));
  expect("c16-possible-vendor", "possible-duplicate", "vendor-date-other-total", id(4));
  expect("c17-new-clean", "new", null, null);
  expect("c20-same-doc-a", "new", null, null);
  expect("c21-same-doc-b", "duplicate-in-run", "same-document", null, "b1/c20-same-doc-a.json");
  expect("v01-float", "invalid", null, null);
  expect("c22-order-a", "new", null, null);
  expect("c23-order-b", "new", null, null);
  expect("c24-fare-a", "new", null, null);
  expect("c25-fare-b", "new", null, null);
  expect("c26-same-order-a", "new", null, null);
  expect("c27-same-order-b", "duplicate-in-run", "same-purchase", null, "b1/c26-same-order-a.json");
  expect("c28-apart-a", "new", null, null);
  expect("c29-apart-b", "new", null, null);
  expect("c30-like-both", "duplicate-in-run", "same-purchase", null, "b1/c28-apart-a.json");
  test("classification: look-alikes kept apart each name the other in an advisory", () => {
    const advisories = (stem: string) => find(stem).advisories;
    assert.deepEqual(advisories("c22-order-a"), [lookAlike("c23-order-b")]);
    assert.deepEqual(advisories("c23-order-b"), [lookAlike("c22-order-a")]);
    assert.deepEqual(advisories("c24-fare-a"), [lookAlike("c25-fare-b")]);
    assert.deepEqual(advisories("c25-fare-b"), [lookAlike("c24-fare-a")]);
    assert.deepEqual(advisories("c28-apart-a"), [lookAlike("c29-apart-b")]);
    assert.deepEqual(advisories("c29-apart-b"), [lookAlike("c28-apart-a"), lookAlike("c30-like-both")]);
    assert.deepEqual(advisories("c30-like-both"), [lookAlike("c29-apart-b")]);
    for (const stem of ["c10-dup-medium", "c12-ref-b", "c21-same-doc-b", "c27-same-order-b"])
      assert.deepEqual(advisories(stem), [], stem);
  });
  test("classification: one document for two purchases is a problem on both, not a duplicate", () => {
    for (const stem of ["c13-shared-a", "c14-shared-b"]) {
      const c = find(stem);
      assert.equal(c.class, "new");
      assert.equal(c.problems.length, 1);
      assert.ok(c.problems[0]!.startsWith("shared-document"), c.problems[0]);
    }
  });
  test("classification: the input candidates are not mutated", () => {
    assert.deepEqual(valid.find((c) => c.path === "b1/c13-shared-a.json")!.problems, []);
  });
  test("output: import queue holds clean and flagged new candidates in date order", () => {
    assert.deepEqual(importQueue(checked), {
      clean: [
        "b1/c09-dup-high.json",
        "b1/c11-ref-a.json",
        "b1/c17-new-clean.json",
        "b1/c20-same-doc-a.json",
        "b1/c26-same-order-a.json",
      ],
      flagged: [
        "b1/c19-new-advisory.json",
        "b1/c18-new-flagged.json",
        "b1/c22-order-a.json",
        "b1/c23-order-b.json",
        "b1/c24-fare-a.json",
        "b1/c25-fare-b.json",
        "b1/c28-apart-a.json",
        "b1/c29-apart-b.json",
      ],
    });
  });
  test("output: counts add up", () => {
    const counts = countChecked(checked);
    assert.equal(counts.sidecars, checked.length);
    assert.equal(CLASSES.reduce((sum, k) => sum + counts.byClass[k], 0), checked.length);
    assert.equal(counts.byClass.invalid, invalid.length);
    assert.equal(counts.withProblems, invalid.length + 2);
    // c19's arithmetic, and the look-alikes c22-c25 and c28-c30.
    assert.equal(counts.withAdvisories, 8);
    assert.equal(checkReport(checked, "now").sidecars.length, checked.length);
  });
  test("output: review table has its sections in order and each sidecar once", () => {
    const text = renderReviewTable(checked, receipts, "2026-09-30T12:00:00.000Z");
    const headings = [
      "## Problems",
      "## Flagged or possible duplicates",
      "## New and clean",
      "## Would fill a pending receipt",
      "## Already held",
      "## Deleted in Kept",
      "## Duplicates within the run",
    ].map((h) => text.indexOf(h));
    assert.ok(headings.every((p, i) => p !== -1 && (i === 0 || p > headings[i - 1]!)), String(headings));
    for (const c of checked) {
      const rows = text.split("\n").filter((line) => line.startsWith(`| ${c.path} |`));
      assert.equal(rows.length, 1, c.path);
    }
    assert.ok(text.includes("| b1/c16-possible-vendor.json |"));
    assert.ok(text.includes("Quarry Street Hardware / 2026-05-20 / 77.25 CAD"), "Kept match shown for comparison");
    assert.ok(text.includes("### Fernbrook Bakery (1)"));
    const floatRow = text.split("\n").find((line) => line.startsWith("| b1/v01-float.json |"));
    assert.ok(floatRow?.includes("| not cents: 22.6 |"), "a float total is labelled, not shown as dollars");
  });

  console.log(`\nself-test: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

// Anything unforeseen (Postgres not running, a file that cannot be written)
// exits 2 with the error in full, so exit 1 keeps meaning "a sidecar has a
// problem".
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error);
  process.exitCode = 2;
}
