#!/usr/bin/env node
// import-one.mjs
//
// Standalone operator tool: imports ONE already-extracted receipt (a JSON
// sidecar plus its document file) into the Kept production API. This is
// NOT part of the shipped app and does not touch app/server source.
//
// Usage:
//   node import-one.mjs --file <path/to/NNN-vendor-date.json> [--dry-run] [--force] [--pending]
//   node import-one.mjs --help
//
// The session token is read from KEPT_SESSION_TOKEN and is never printed,
// logged, or written to the ledger.

import { createHash } from "node:crypto";
import { readFile, appendFile, access } from "node:fs/promises";
import path from "node:path";

const HELP_TEXT = `\
import-one.mjs - import one already-extracted receipt into Kept

Usage:
  node import-one.mjs --file <path/to/NNN-vendor-date.json> [--dry-run] [--force] [--pending]
  node import-one.mjs --help

Options:
  --file <path>   Path to the receipt JSON sidecar (required).
  --dry-run       Validate, hash, and print the exact POST /api/receipts body
                   that would be sent. Makes ZERO network calls and does not
                   require KEPT_SESSION_TOKEN.
  --force         Re-import even if the ledger already shows this source
                   file was imported successfully.
  --pending       Import as pending even when the sidecar has a total, so
                   the owner confirms it in the app. Pending never reaches
                   an export.
  --help          Show this message and exit.

Environment:
  KEPT_SESSION_TOKEN   Bearer token for the Kept API. Required for a real
                        (non-dry-run) import. Never printed or logged.
  KEPT_API_BASE         Overrides the default API base
                        (https://api.keptapp.net).

Behaviour:
  - documentFile in the JSON is resolved relative to the JSON's own
    directory, not the current working directory.
  - Only .pdf, .jpg/.jpeg, .png documents are accepted.
  - Every money field must be an integer number of cents, or null.
  - A ledger.jsonl file is appended next to the --file JSON, recording the
    outcome of every run (success or failure). It never contains the token.
  - Re-running against a source file that already has a successful ledger
    line refuses to run unless --force is passed.
`;

/** Money fields that must be integers-or-null per the project's money rule. */
const MONEY_FIELDS = [
  "subtotalCents",
  "hstCents",
  "tipCents",
  "otherFeesCents",
  "totalCents",
];

/** Fields copied verbatim from the input JSON into the create-receipt body
 * when their value is not null. Order here is cosmetic only. */
const COPY_FIELDS = [
  "vendor",
  "subtotalCents",
  "hstCents",
  "tipCents",
  "otherFeesCents",
  "totalCents",
  "currency",
  "category",
  "paymentMethod",
  "notes",
];

const CONTENT_TYPE_BY_EXT = {
  ".pdf": "application/pdf",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

function parseArgs(argv) {
  const args = { file: undefined, dryRun: false, force: false, pending: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--force":
        args.force = true;
        break;
      case "--pending":
        args.pending = true;
        break;
      case "--file":
        args.file = argv[++i];
        if (args.file === undefined) {
          fail("--file requires a path argument");
        }
        break;
      default:
        fail(`Unrecognized argument: ${arg}`);
    }
  }
  return args;
}

/** Print an error to stderr and exit(1). Never used for control flow that
 * should continue - this always terminates the process. */
function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates the parsed sidecar JSON. Aborts loudly (via fail()) on the
 * first problem found rather than collecting all problems, per the "fail
 * loudly" instruction - an operator fixes one file at a time here.
 */
function validateInput(data, sourcePath) {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail(`${sourcePath}: expected a JSON object at the top level`);
  }
  if (typeof data.purchasedAt !== "string" || data.purchasedAt.length === 0) {
    fail(`${sourcePath}: "purchasedAt" must be a non-empty string`);
  }
  if (typeof data.documentFile !== "string" || data.documentFile.length === 0) {
    fail(`${sourcePath}: "documentFile" must be a non-empty string`);
  }
  if (typeof data.sourceRef !== "string" || data.sourceRef.length === 0) {
    fail(`${sourcePath}: "sourceRef" must be a non-empty string`);
  }

  // Hard project rule: money is integer cents, never floats. Reject any
  // money field that is a number but not an integer; null is fine; missing
  // is fine (treated the same as null downstream).
  for (const field of MONEY_FIELDS) {
    if (!(field in data)) continue;
    const value = data[field];
    if (value === null || value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      fail(
        `${sourcePath}: field "${field}" must be an integer number of cents or null, got ${JSON.stringify(value)}`,
      );
    }
  }
}

/** Resolves the document's content type from its file extension, or aborts
 * with a clear message for anything the API cannot accept. */
function resolveContentType(documentFile) {
  const ext = path.extname(documentFile).toLowerCase();
  const contentType = CONTENT_TYPE_BY_EXT[ext];
  if (contentType === undefined) {
    fail(
      `Document "${documentFile}" has extension "${ext || "(none)"}", which the API does not accept. ` +
        `The API accepts only PDF, JPEG, or PNG (.pdf, .jpg/.jpeg, .png) - this file needs converting first.`,
    );
  }
  return contentType;
}

/** Builds the exact JSON body for POST /api/receipts. Omits any key whose
 * source value is null, per the API's create-schema semantics (an omitted
 * nullable field means null; an explicit null is not what this route
 * expects for optional fields, and omitting also keeps the body itself
 * smaller and more legible). */
function buildCreateBody(data, image, capturedAtIso, forcePending = false) {
  const body = {
    purchasedAt: data.purchasedAt,
    capturedAt: capturedAtIso,
  };
  for (const field of COPY_FIELDS) {
    const value = data[field] ?? null;
    if (value !== null) {
      body[field] = value;
    }
  }
  // The API refuses a "confirmed" receipt with no total (createReceiptSchema's
  // superRefine, and a database check constraint), and a "pending" receipt is
  // deliberately excluded from every export. So a receipt whose totalCents is
  // null/absent must go in as pending rather than confirmed; totalCents is
  // already omitted for it by the COPY_FIELDS loop above.
  const hasTotal = data.totalCents !== null && data.totalCents !== undefined;
  // --pending leaves a receipt that has a total for the owner to confirm in
  // the app: nobody has vouched for its values yet.
  body.status = hasTotal && !forcePending ? "confirmed" : "pending";
  body.image = image;
  // CRITICAL: never set ocrRawText or ocrSuggestions here. Those columns
  // are an immutable record of what a parser suggested at camera capture
  // and feed the §7.3 parse-accuracy measurement. These receipts were
  // never camera-captured or OCR'd, so writing anything there - even null,
  // if the key changes meaning later - would corrupt that measurement.
  // The keys are simply never added to `body`.
  return body;
}

/** Redacts a presigned URL to its origin only, since the full URL carries a
 * signature that must never be printed or logged. */
function redactPresignedUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}/... [redacted signed URL]`;
  } catch {
    return "[unparseable URL, redacted]";
  }
}

async function appendLedgerLine(ledgerPath, entry) {
  const line = JSON.stringify(entry) + "\n";
  await appendFile(ledgerPath, line, "utf8");
}

/**
 * Reads ledger.jsonl (if present) and returns the most recent successful
 * entry for the given source file name, or undefined if none exists.
 * Malformed lines are skipped rather than crashing the whole read - an
 * operator ledger can accumulate odd lines over time and that must not
 * block every future run.
 */
async function findExistingSuccess(ledgerPath, sourceFileName) {
  if (!(await fileExists(ledgerPath))) {
    return undefined;
  }
  const contents = await readFile(ledgerPath, "utf8");
  let found;
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // Skip malformed lines rather than aborting the whole read.
    }
    if (entry.sourceFile === sourceFileName && entry.ok === true) {
      found = entry;
    }
  }
  return found;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }

  if (args.file === undefined) {
    fail("--file <path> is required. Run with --help for usage.");
  }

  const sourcePath = path.resolve(args.file);
  const sourceDir = path.dirname(sourcePath);
  const sourceFileName = path.basename(sourcePath);
  const ledgerPath = path.join(sourceDir, "ledger.jsonl");

  // --- Idempotency check (before doing anything else) ---
  const existing = await findExistingSuccess(ledgerPath, sourceFileName);
  if (existing !== undefined && !args.force) {
    fail(
      `"${sourceFileName}" was already imported successfully as receipt ${existing.receiptId} ` +
        `(at ${existing.timestamp}). Pass --force to re-import anyway.`,
    );
  }

  // --- Step 1: read and validate the JSON ---
  let raw;
  try {
    raw = await readFile(sourcePath, "utf8");
  } catch (error) {
    fail(`Could not read "${sourcePath}": ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    fail(`"${sourcePath}" is not valid JSON: ${error.message}`);
  }
  validateInput(data, sourcePath);

  // --- Step 2: resolve and read the document file ---
  const documentPath = path.resolve(sourceDir, data.documentFile);
  const contentType = resolveContentType(data.documentFile);
  if (!(await fileExists(documentPath))) {
    fail(`Document file "${documentPath}" (from documentFile) does not exist`);
  }
  let documentBytes;
  try {
    documentBytes = await readFile(documentPath);
  } catch (error) {
    fail(`Could not read document "${documentPath}": ${error.message}`);
  }

  // --- Step 3: sha256 of the document bytes ---
  const sha256 = createHash("sha256").update(documentBytes).digest("hex");

  const capturedAtIso = new Date().toISOString();

  // --- Dry run: stop here, print what would be sent, touch no network. ---
  if (args.dryRun) {
    // The dry-run body uses a placeholder objectKey since that value only
    // exists after a real upload-url call, which dry-run must not make.
    const placeholderImage = {
      objectKey: "<not requested - dry run>",
      sha256,
    };
    const body = buildCreateBody(data, placeholderImage, capturedAtIso, args.pending);
    console.log("--- DRY RUN: no network calls were made ---");
    console.log(`Document: ${documentPath}`);
    console.log(`Content-Type: ${contentType}`);
    console.log(`Document size: ${documentBytes.length} bytes`);
    console.log(`SHA-256: ${sha256}`);
    console.log(`Status: ${body.status}`);
    console.log("Would POST to /api/receipts:");
    console.log(JSON.stringify(body, null, 2));
    return;
  }

  // --- Real run from here: require the session token. ---
  const token = process.env.KEPT_SESSION_TOKEN;
  if (token === undefined || token.length === 0) {
    fail(
      "KEPT_SESSION_TOKEN is not set. Export it before running a real import " +
        "(dry-run does not require it).",
    );
  }

  const apiBase = process.env.KEPT_API_BASE ?? "https://api.keptapp.net";

  try {
    // --- Step 4: request a presigned upload URL ---
    const uploadUrlResponse = await fetch(`${apiBase}/api/receipts/upload-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ contentType }),
    });
    if (!uploadUrlResponse.ok) {
      await failWithHttpError(
        "POST /api/receipts/upload-url",
        uploadUrlResponse,
        ledgerPath,
        sourceFileName,
        data,
        sha256,
      );
    }
    const uploadUrlBody = await uploadUrlResponse.json();
    const objectKey = uploadUrlBody.objectKey;
    const presignedUrl = uploadUrlBody.uploadUrl;
    if (typeof objectKey !== "string" || typeof presignedUrl !== "string") {
      await writeFailureLedgerLine(
        ledgerPath,
        sourceFileName,
        data,
        sha256,
        undefined,
        "upload-url response did not contain the expected objectKey/uploadUrl strings",
      );
      fail(
        `Unexpected response shape from POST /api/receipts/upload-url: ${JSON.stringify(uploadUrlBody)}`,
      );
    }
    console.log(`Object key: ${objectKey}`);
    console.log(`Presigned upload URL: ${redactPresignedUrl(presignedUrl)}`);

    // --- Step 5: PUT the document bytes to the presigned URL ---
    // No Authorization header here - the signature in the URL itself is
    // the storage layer's credential, and the presigned scheme (SigV4-style)
    // typically rejects requests carrying extra unsigned headers.
    const putResponse = await fetch(presignedUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: documentBytes,
    });
    if (!putResponse.ok) {
      await failWithHttpError(
        "PUT to presigned upload URL",
        putResponse,
        ledgerPath,
        sourceFileName,
        data,
        sha256,
        objectKey,
      );
    }

    // --- Step 6: create the receipt ---
    const image = { objectKey, sha256 };
    const createBody = buildCreateBody(data, image, capturedAtIso, args.pending);
    const createResponse = await fetch(`${apiBase}/api/receipts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(createBody),
    });

    if (!createResponse.ok) {
      const bodyText = await createResponse.text();
      let parsedError;
      try {
        parsedError = JSON.parse(bodyText);
      } catch {
        parsedError = undefined;
      }
      if (
        createResponse.status === 409 &&
        parsedError?.error?.code === "duplicate_image"
      ) {
        await writeFailureLedgerLine(
          ledgerPath,
          sourceFileName,
          data,
          sha256,
          objectKey,
          "duplicate_image: this exact document is already attached to a receipt",
        );
        fail(
          "This exact document is already attached to a receipt (duplicate_image). " +
            `Server said: ${bodyText}`,
        );
      }
      console.error(`POST /api/receipts failed: HTTP ${createResponse.status}`);
      console.error(bodyText);
      await writeFailureLedgerLine(
        ledgerPath,
        sourceFileName,
        data,
        sha256,
        objectKey,
        `HTTP ${createResponse.status}: ${bodyText}`,
      );
      process.exit(1);
    }

    const created = await createResponse.json();

    // --- Step 7: confirmation ---
    console.log("Receipt created:");
    console.log(`  id:          ${created.id}`);
    console.log(`  vendor:      ${created.vendor ?? "(none)"}`);
    console.log(`  purchasedAt: ${created.purchasedAt}`);
    console.log(`  status:      ${createBody.status}`);
    console.log(`  totalCents:  ${created.totalCents}`);
    console.log(`  currency:    ${created.currency}`);

    // --- Step 8: ledger (success) ---
    await appendLedgerLine(ledgerPath, {
      timestamp: new Date().toISOString(),
      sourceFile: sourceFileName,
      sourceRef: data.sourceRef,
      receiptId: created.id,
      objectKey,
      sha256,
      totalCents: created.totalCents,
      currency: created.currency,
      ok: true,
    });
  } catch (error) {
    // A genuinely unexpected failure (network error, etc). Still record it
    // in the ledger so the operator has a trail, then fail loudly.
    if (!(error instanceof LedgerRecordedError)) {
      await writeFailureLedgerLine(
        ledgerPath,
        sourceFileName,
        data,
        sha256,
        undefined,
        error.message ?? String(error),
      );
    }
    fail(`Import failed: ${error.message ?? String(error)}`);
  }
}

/** Marker so the outer catch doesn't double-write a ledger line for errors
 * that already wrote one on their own path (e.g. failWithHttpError). */
class LedgerRecordedError extends Error {}

async function writeFailureLedgerLine(
  ledgerPath,
  sourceFileName,
  data,
  sha256,
  objectKey,
  errorMessage,
) {
  await appendLedgerLine(ledgerPath, {
    timestamp: new Date().toISOString(),
    sourceFile: sourceFileName,
    sourceRef: data.sourceRef,
    receiptId: null,
    objectKey: objectKey ?? null,
    sha256,
    totalCents: data.totalCents ?? null,
    currency: data.currency ?? null,
    ok: false,
    error: errorMessage,
  });
}

/** Any non-2xx response not otherwise handled: print status + body, record
 * the ledger failure, and exit non-zero. No automatic retry. */
async function failWithHttpError(
  label,
  response,
  ledgerPath,
  sourceFileName,
  data,
  sha256,
  objectKey,
) {
  const bodyText = await response.text();
  console.error(`${label} failed: HTTP ${response.status}`);
  console.error(bodyText);
  if (sha256 !== undefined) {
    await writeFailureLedgerLine(
      ledgerPath,
      sourceFileName,
      data,
      sha256,
      objectKey,
      `${label}: HTTP ${response.status}: ${bodyText}`,
    );
  }
  throw new LedgerRecordedError(`${label}: HTTP ${response.status}`);
}

main().catch((error) => {
  fail(error.message ?? String(error));
});
