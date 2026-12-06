/**
 * Rehearse the import without sending anything.
 *
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/rehearse.mts <workspace> [--decisions <file>]
 *
 * For every candidate that would be imported (the owner's saved decisions, or
 * the whole import queue when none is given) it builds the request body with
 * the importer's own --dry-run and validates it against the server's
 * createReceiptSchema. That schema is a strict object: one key the running
 * build does not know rejects the whole write, so run this from a checkout of
 * the DEPLOYED commit, or after confirming `git log <deployed>..HEAD --
 * server/src/http server/src/routes` is empty.
 *
 * With decisions it takes the very list import-approved.mjs takes and runs the
 * importer with the same arguments (approved.mjs): a decision marked asPending
 * is rehearsed as pending, and what check.json classes as imported, or a
 * ledger records, is skipped.
 *
 * What a pass proves: every body is one the API would accept. What it does
 * not prove: that the document upload works, or that the session token is
 * valid. Those are first exercised by the real import, one receipt at a time.
 *
 * Exit 0: every body was accepted. 1: at least one was refused. 2: a usage
 * error, or decisions import-approved.mjs would refuse.
 *
 * Prints paths and field names, never amounts.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createReceiptSchema } from "../../../../server/src/http/schemas.js";
import { approvedQueue, importOneArgs } from "./approved.mjs";
import { ledgerSuccess } from "./ledger.mjs";

const MARKER = "Would POST to /api/receipts:\n";

interface Queued {
  path: string;
  asPending: boolean;
}

/** What would be imported, and the ticked paths check.json already classes
 * as imported. */
async function queued(
  workspace: string,
  decisionsFile: string | undefined,
): Promise<{ queue: Queued[]; imported: string[] }> {
  if (decisionsFile !== undefined) return approvedQueue(workspace, decisionsFile);
  const queue = JSON.parse(
    readFileSync(path.join(workspace, "import-queue.json"), "utf8"),
  ) as { clean: string[]; flagged: string[] };
  return {
    queue: [...queue.clean, ...queue.flagged].map((relative) => ({ path: relative, asPending: false })),
    imported: [],
  };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const at = args.indexOf("--decisions");
  const decisionsFile = at === -1 ? undefined : args[at + 1];
  const workspace = args.find(
    (a, i) => !a.startsWith("--") && (at === -1 || i !== at + 1),
  );
  if (workspace === undefined || (at !== -1 && decisionsFile === undefined)) {
    console.error("usage: rehearse.mts <workspace> [--decisions <file>]");
    return 2;
  }

  let selected: { queue: Queued[]; imported: string[] };
  try {
    selected = await queued(workspace, decisionsFile);
  } catch (error) {
    // The words import-approved.mjs would refuse these decisions with.
    console.error(`Error: ${(error as Error).message}`);
    return 2;
  }
  let skipped = 0;
  for (const relative of selected.imported) {
    skipped++;
    console.log(`skip  ${relative}: check.json classes it as imported`);
  }

  let rehearsed = 0;
  let failed = 0;
  let pending = 0;
  for (const item of selected.queue) {
    let recorded: unknown;
    try {
      recorded = await ledgerSuccess(path.join(workspace, item.path));
    } catch (error) {
      // A ledger that cannot be read: the import stops here. The message
      // names the file and line, never the line.
      rehearsed++;
      failed++;
      console.log(`FAIL  ${item.path}: ${(error as Error).message}`);
      continue;
    }
    if (recorded !== undefined) {
      skipped++;
      console.log(`skip  ${item.path}: its ledger already records a successful import`);
      continue;
    }
    rehearsed++;
    let output: string;
    try {
      output = execFileSync("node", [...importOneArgs(workspace, item), "--dry-run"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      failed++;
      // The importer's own message names the problem; it carries no amounts.
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      console.log(`FAIL  ${item.path}: importer refused: ${stderr.trim().split("\n")[0]}`);
      continue;
    }
    const start = output.indexOf(MARKER);
    if (start === -1) {
      failed++;
      console.log(`FAIL  ${item.path}: the dry run printed no request body`);
      continue;
    }
    const body = JSON.parse(output.slice(start + MARKER.length));
    // The object key exists only after a real upload; any well-formed key
    // stands in for it here.
    body.image.objectKey = "rehearsal/placeholder";
    const result = createReceiptSchema.safeParse(body);
    if (!result.success) {
      failed++;
      const where = result.error.issues
        .map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`)
        .join("; ");
      console.log(`FAIL  ${item.path}: ${where}`);
      continue;
    }
    if (body.status === "pending") pending++;
  }
  console.log(
    `Rehearsed ${rehearsed} candidate(s): ${rehearsed - failed} accepted by the schema (${pending} would import as pending), ${failed} refused; ${skipped} already imported, skipped.`,
  );
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
