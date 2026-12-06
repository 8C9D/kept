#!/usr/bin/env node
// correct-one.mjs
//
// Applies ONE approved correction to a receipt Kept already holds, with a
// precondition: the receipt must still have the values the correction was
// written against, or nothing is sent. It then reads the receipt back and
// checks every changed field.
//
//   KEPT_SESSION_TOKEN=... node correct-one.mjs --file <correction.json> [--dry-run]
//
// correction.json, in the run's workspace:
//   {
//     "receiptId": "<uuid>",
//     "reason": "why, in a sentence",
//     "expect": { "status": "pending", "totalCents": null, "currency": "CAD" },
//     "set":    { "totalCents": 1234, "status": "confirmed" },
//     "addDocument": "batch-01/001-vendor-2026-01-02.pdf"   // optional
//   }
//
// "expect" and "set" use the API's field names. "addDocument" attaches a
// further page (the invoice that prints the amount) before the fields change;
// its path is relative to the correction file.
//
// A correction changes data a person may already have confirmed, so each one
// is the owner's own decision. This tool never chooses values. It appends
// what the receipt held before and after to corrections.jsonl beside the
// file. It prints field names, never values, and never the token.

import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const API_BASE = process.env.KEPT_API_BASE ?? "https://api.keptapp.net";
const CONTENT_TYPES = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
const SETTABLE = new Set([
  "purchasedAt", "vendor", "subtotalCents", "hstCents", "tipCents", "otherFeesCents",
  "totalCents", "currency", "category", "paymentMethod", "notes", "status",
]);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

async function api(method, route, token, body) {
  const response = await fetch(`${API_BASE}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) fail(`${method} ${route.replace(/[0-9a-f-]{36}/, ":id")} answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const at = argv.indexOf("--file");
  const file = at === -1 ? undefined : argv[at + 1];
  if (file === undefined) fail("usage: correct-one.mjs --file <correction.json> [--dry-run]");

  const correction = JSON.parse(await readFile(file, "utf8"));
  const { receiptId, expect, set, addDocument, reason } = correction;
  if (typeof receiptId !== "string" || typeof reason !== "string" || reason.length === 0) fail("the correction needs a receiptId and a reason");
  if (typeof expect !== "object" || expect === null || Object.keys(expect).length === 0) fail('the correction needs "expect": the values it was written against');
  if (typeof set !== "object" || set === null || Object.keys(set).length === 0) fail('the correction needs "set"');
  for (const key of Object.keys(set)) if (!SETTABLE.has(key)) fail(`"${key}" is not a field this tool changes`);
  for (const key of Object.keys(set)) {
    if (key.endsWith("Cents") && set[key] !== null && !Number.isInteger(set[key])) fail(`"${key}" must be whole cents or null`);
  }

  let document;
  if (addDocument !== undefined) {
    const documentPath = path.resolve(path.dirname(file), addDocument);
    const contentType = CONTENT_TYPES[path.extname(documentPath).toLowerCase()];
    if (contentType === undefined) fail("addDocument must be a .pdf, .jpg or .png");
    const bytes = await readFile(documentPath);
    document = { bytes, contentType, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  if (dryRun) {
    console.log(`DRY RUN: would check ${Object.keys(expect).join(", ")}; ${document ? "attach one document; " : ""}set ${Object.keys(set).join(", ")}. No request was made.`);
    return;
  }

  const token = process.env.KEPT_SESSION_TOKEN;
  if (token === undefined || token.length === 0) fail("KEPT_SESSION_TOKEN is not set.");
  const configFile = path.join(process.env.KEPT_REFRESH_DIR ?? path.join(homedir(), ".kept", "refresh"), "config.json");
  const expectedUser = JSON.parse(await readFile(configFile, "utf8")).userId;
  if (typeof expectedUser !== "string") fail(`${configFile} has no string "userId".`);
  const me = await api("GET", "/api/me", token);
  if (me.id !== expectedUser) fail("The token belongs to a different user than the one this refresh is for. Nothing was written.");

  const before = await api("GET", `/api/receipts/${receiptId}`, token);
  const drifted = Object.keys(expect).filter((key) => before[key] !== expect[key]);
  if (drifted.length > 0) {
    fail(`The receipt no longer holds the expected ${drifted.join(", ")}. Nothing was written; look at it again before deciding.`);
  }

  if (document) {
    const issued = await api("POST", "/api/receipts/upload-url", token, { contentType: document.contentType });
    const put = await fetch(issued.uploadUrl, { method: "PUT", headers: { "Content-Type": document.contentType }, body: document.bytes });
    if (!put.ok) fail(`The document upload answered HTTP ${put.status}. The receipt's fields were not changed.`);
    await api("POST", `/api/receipts/${receiptId}/images`, token, { objectKey: issued.objectKey, sha256: document.sha256 });
  }

  await api("PATCH", `/api/receipts/${receiptId}`, token, set);
  const after = await api("GET", `/api/receipts/${receiptId}`, token);
  const wrong = Object.keys(set).filter((key) => after[key] !== set[key]);

  const fields = [...new Set([...Object.keys(expect), ...Object.keys(set)])];
  await appendFile(
    path.join(path.dirname(file), "corrections.jsonl"),
    JSON.stringify({
      timestamp: new Date().toISOString(),
      correctionFile: path.basename(file),
      receiptId,
      reason,
      documentSha256: document?.sha256 ?? null,
      before: Object.fromEntries(fields.map((key) => [key, before[key]])),
      after: Object.fromEntries(fields.map((key) => [key, after[key]])),
      ok: wrong.length === 0,
    }) + "\n",
    "utf8",
  );
  if (wrong.length > 0) fail(`The write was sent but the read-back differs on ${wrong.join(", ")}. Look at the receipt now.`);
  console.log(`ok  ${receiptId.slice(0, 8)}: ${Object.keys(set).join(", ")} set${document ? ", one document attached" : ""}; read back and matched.`);
}

main().catch((error) => fail(error.message ?? String(error)));
