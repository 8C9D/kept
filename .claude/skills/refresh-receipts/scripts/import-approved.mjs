#!/usr/bin/env node
// import-approved.mjs
//
// Imports the candidates the owner approved, one at a time, through
// import-one.mjs. It writes to whatever KEPT_API_BASE names (production by
// default), so it runs only after the owner has said yes in the session.
//
//   KEPT_SESSION_TOKEN=... node import-approved.mjs <workspace> --decisions <file> [--limit <n>]
//
// Before the first write it asks the API who the token belongs to and refuses
// unless that is the user in ~/.kept/refresh/config.json: the token decides
// whose receipts these become, and nothing else does.
//
// Which candidates go, in what order and with which arguments is approved.mjs,
// the same selection rehearse.mts dry-runs.
//
// It stops at the first failure. Each success is a ledger line beside the
// sidecar, which is what makes a second run skip it. Prints paths and receipt
// ids, never amounts, and never the token.

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { API_BASE, answerJson, configuredUser, fail, refuseOtherUser, sessionToken } from "./api.mjs";
import { approvedQueue, importOneArgs } from "./approved.mjs";
import { LedgerUnreadable, lastLedgerEntry, ledgerSuccess } from "./ledger.mjs";

const run = promisify(execFile);
// A pause between receipts: each one is three requests, and the rate limiter
// in front of the API is not this tool's to test.
const PAUSE_MS = 1500;

function parseArgs(argv) {
  const args = { workspace: undefined, decisions: undefined, limit: Infinity };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--decisions") args.decisions = argv[++i];
    else if (argv[i] === "--limit") {
      args.limit = Number(argv[++i]);
      if (!Number.isInteger(args.limit) || args.limit < 1) fail("--limit takes a positive whole number");
    } else if (argv[i].startsWith("--")) fail(`Unrecognized argument: ${argv[i]}`);
    else if (args.workspace === undefined) args.workspace = argv[i];
    else fail(`Unexpected argument: ${argv[i]}`);
  }
  if (args.workspace === undefined || args.decisions === undefined) {
    fail("usage: import-approved.mjs <workspace> --decisions <file> [--limit <n>]");
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = sessionToken();
  const expectedUser = await configuredUser();

  // A refusal here is thrown, and main's catch prints it through fail().
  const { queue } = await approvedQueue(args.workspace, args.decisions);

  const me = await fetch(`${API_BASE}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
  if (!me.ok) fail(`GET /api/me answered HTTP ${me.status}. The token is missing, expired or not for ${API_BASE}.`);
  refuseOtherUser(await answerJson(me, "GET /api/me"), expectedUser);
  console.log(`Token is the configured user's. Importing up to ${Math.min(queue.length, args.limit)} of ${queue.length} approved candidate(s) into ${API_BASE}.`);

  let done = 0;
  let alreadyIn = 0;
  for (const item of queue) {
    if (done >= args.limit) break;
    const file = path.join(args.workspace, item.path);
    // check.json may predate an interrupted run, so the ledger is read again
    // here. One that cannot be read stops everything (ledger.mjs).
    if ((await ledgerSuccess(file)) !== undefined) {
      console.log(`skip ${item.path}: its ledger already records a successful import`);
      alreadyIn++;
      continue;
    }
    try {
      await run("node", importOneArgs(args.workspace, item), {
        env: process.env,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      // import-one writes a failure line to the ledger only once it has begun
      // the upload; a refusal before that (a bad sidecar or document, a damaged
      // ledger, no token) writes nothing. Nothing here relies on either: its
      // stderr says what went wrong, and a rerun skips only successes.
      const reason = String(error.stderr ?? error.message).trim().split("\n").slice(0, 3).join(" | ");
      console.error(`FAILED ${item.path}: ${reason}`);
      console.error(`Stopped after ${done} import(s). Fix the cause, then run again: imported candidates are skipped.`);
      process.exit(1);
    }
    // A damaged line here most likely is the import just made, so the refusal
    // says so rather than telling the operator to fix the ledger and rerun.
    let last;
    try {
      last = await lastLedgerEntry(file);
    } catch (error) {
      if (!(error instanceof LedgerUnreadable)) throw error;
      fail(
        `${item.path}: the importer exited cleanly but ${error.where}. Stop and look: it has probably just been imported, and a ledger without that record would import it again.`,
      );
    }
    if (last?.ok !== true || last.sourceFile !== path.basename(file)) {
      fail(`${item.path}: the importer exited cleanly but the ledger's last line is not its success. Stop and look.`);
    }
    done++;
    console.log(`ok  ${item.path}  ->  ${String(last.receiptId).slice(0, 8)}${item.asPending ? "  (pending)" : ""}`);
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
  console.log(`Imported ${done} receipt(s); ${alreadyIn} were already in; ${queue.length - done - alreadyIn} approved candidate(s) remain.`);
}

main().catch((error) => fail(error.message ?? String(error)));
