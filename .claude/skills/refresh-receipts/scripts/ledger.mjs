// ledger.mjs
//
// Reading the ledger import-one.mjs keeps beside each sidecar: one JSON line
// per run, and a line with "ok": true is the record of an import. import-one
// reads it to refuse a second import, import-approved and rehearse.mts to skip
// what is already in, and import-approved again to see that an import it ran
// was recorded. One reader, so all of them apply the rule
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

/** A ledger that cannot be read, or a line in it that is not a JSON object.
 * `where` names the file and, for a damaged line, its number; never the
 * line's content, because the parser's message quotes it and it can hold an
 * amount. The message is the refusal for a ledger read before an import. */
export class LedgerUnreadable extends Error {
  constructor(where, message) {
    super(message);
    this.name = "LedgerUnreadable";
    this.where = where;
  }
}

/** Every line of the ledger beside a sidecar, in order; none when there is no
 * ledger. Only a ledger that does not exist means nothing was recorded. */
async function ledgerEntries(sidecarFile) {
  const ledger = ledgerFor(sidecarFile);
  let text;
  try {
    text = await readFile(ledger, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    const where = `${ledger} cannot be read (${error.code ?? error.message})`;
    throw new LedgerUnreadable(where, `${where}, and it may hold the record of an import. Fix the ledger and run again.`);
  }
  const entries = [];
  text.split("\n").forEach((line, at) => {
    if (line.trim() === "") return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = undefined;
    }
    if (typeof entry !== "object" || entry === null) {
      const where = `line ${at + 1} of ${ledger} is not a JSON object`;
      throw new LedgerUnreadable(where, `${where}, and it may be the record of an import. Fix the ledger and run again.`);
    }
    entries.push(entry);
  });
  return entries;
}

/**
 * The latest success line for the sidecar in the ledger beside it, or
 * undefined when there is none. A ledger that cannot be read is thrown as
 * LedgerUnreadable: skipping a line could import a receipt a second time.
 */
export async function ledgerSuccess(sidecarFile) {
  const sourceFile = path.basename(sidecarFile);
  return (await ledgerEntries(sidecarFile)).findLast((entry) => entry.ok === true && entry.sourceFile === sourceFile);
}

/** The ledger's last line, whichever sidecar it is for, or undefined when the
 * ledger is missing or empty. Thrown as LedgerUnreadable like ledgerSuccess. */
export async function lastLedgerEntry(sidecarFile) {
  return (await ledgerEntries(sidecarFile)).at(-1);
}
