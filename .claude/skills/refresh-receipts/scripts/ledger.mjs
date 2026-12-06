// ledger.mjs
//
// Reading the ledger import-one.mjs keeps beside each sidecar: one JSON line
// per run, and a line with "ok": true is the record of an import. import-one
// reads it to refuse a second import, import-approved and rehearse.mts to skip
// what is already in. One reader, so all three apply the rule
// check-candidates.mts applies: a ledger line that cannot be read may be the
// record of an import, so it stops everything rather than being skipped.
//
// Plain .mjs: import-one and import-approved run under plain node, and
// rehearse.mts imports it through tsx.

import { readFile } from "node:fs/promises";
import path from "node:path";

/** The ledger beside a sidecar. */
export function ledgerFor(sidecarFile) {
  return path.join(path.dirname(sidecarFile), "ledger.jsonl");
}

/**
 * The latest success line for the sidecar in the ledger beside it, or
 * undefined when there is none. Only a ledger that does not exist means
 * nothing was imported. One that cannot be read, or a line in it that is not
 * a JSON object, is thrown as a refusal: skipping it could import a receipt a
 * second time. The refusal names the file and the line, never the line's
 * content, because the parser's message quotes it and it can hold an amount.
 */
export async function ledgerSuccess(sidecarFile) {
  const ledger = ledgerFor(sidecarFile);
  let text;
  try {
    text = await readFile(ledger, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Error(
      `${ledger} cannot be read (${error.code ?? error.message}), and it may hold the record of an import. Fix the ledger and run again.`,
    );
  }
  const sourceFile = path.basename(sidecarFile);
  let found;
  text.split("\n").forEach((line, at) => {
    if (line.trim() === "") return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = undefined;
    }
    if (typeof entry !== "object" || entry === null) {
      throw new Error(
        `line ${at + 1} of ${ledger} is not a JSON object, and it may be the record of an import. Fix the ledger and run again.`,
      );
    }
    if (entry.ok === true && entry.sourceFile === sourceFile) found = entry;
  });
  return found;
}
