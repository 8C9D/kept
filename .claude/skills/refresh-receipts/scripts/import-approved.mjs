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
// It stops at the first failure. Each success is a ledger line beside the
// sidecar, which is what makes a second run skip it. Prints paths and receipt
// ids, never amounts, and never the token.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const API_BASE = process.env.KEPT_API_BASE ?? "https://api.keptapp.net";
// A pause between receipts: each one is three requests, and the rate limiter
// in front of the API is not this tool's to test.
const PAUSE_MS = 1500;
const IMPORTABLE = new Set(["new", "possible-duplicate"]);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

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

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/** True when the ledger beside the sidecar already has a success line for it:
 * check.json may predate an interrupted run. A ledger line that is not JSON
 * stops everything, because it may be the record of an import. */
async function alreadyImported(file) {
  let text;
  try {
    text = await readFile(path.join(path.dirname(file), "ledger.jsonl"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
    .some((entry) => entry.ok === true && entry.sourceFile === path.basename(file));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = process.env.KEPT_SESSION_TOKEN;
  if (token === undefined || token.length === 0) fail("KEPT_SESSION_TOKEN is not set.");

  const configFile = path.join(
    process.env.KEPT_REFRESH_DIR ?? path.join(homedir(), ".kept", "refresh"),
    "config.json",
  );
  const expectedUser = (await readJson(configFile)).userId;
  if (typeof expectedUser !== "string") fail(`${configFile} has no string "userId".`);

  const check = await readJson(path.join(args.workspace, "check.json"));
  const saved = await readJson(args.decisions);
  if (saved.generatedFrom !== check.checkedAt) {
    fail(
      "These decisions were made against an earlier check. Run check-candidates and review-page again, or the ticks may point at candidates that have changed.",
    );
  }
  const classOf = new Map(check.sidecars.map((s) => [s.path, s]));

  const queue = [];
  for (const decision of saved.decisions) {
    if (!decision.include) continue;
    const checked = classOf.get(decision.path);
    if (checked === undefined) fail(`${decision.path} is in the decisions but not in check.json.`);
    if (checked.class === "imported") continue;
    if (!IMPORTABLE.has(checked.class) || checked.problems.length > 0) {
      fail(`${decision.path} is ticked but its class is "${checked.class}" with ${checked.problems.length} problem(s). Untick it or fix it.`);
    }
    const sidecar = await readJson(path.join(args.workspace, decision.path));
    queue.push({ path: decision.path, purchasedAt: sidecar.purchasedAt, asPending: decision.asPending === true });
  }
  queue.sort((a, b) => (a.purchasedAt < b.purchasedAt ? -1 : a.purchasedAt > b.purchasedAt ? 1 : a.path < b.path ? -1 : 1));

  const me = await fetch(`${API_BASE}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
  if (!me.ok) fail(`GET /api/me answered HTTP ${me.status}. The token is missing, expired or not for ${API_BASE}.`);
  const profile = await me.json();
  if (profile.id !== expectedUser) {
    fail("The token belongs to a different user than the one this refresh is for. Nothing was written.");
  }
  console.log(`Token is the configured user's. Importing up to ${Math.min(queue.length, args.limit)} of ${queue.length} approved candidate(s) into ${API_BASE}.`);

  let done = 0;
  let alreadyIn = 0;
  for (const item of queue) {
    if (done >= args.limit) break;
    const file = path.join(args.workspace, item.path);
    if (await alreadyImported(file)) {
      console.log(`skip ${item.path}: its ledger already records a successful import`);
      alreadyIn++;
      continue;
    }
    try {
      const importerArgs = [path.join(here, "import-one.mjs"), "--file", file];
      // A decision marked asPending goes in unconfirmed, for the owner to
      // confirm in the app.
      if (item.asPending) importerArgs.push("--pending");
      await run("node", importerArgs, {
        env: process.env,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      // The importer has already written a failure line to the ledger.
      const reason = String(error.stderr ?? error.message).trim().split("\n").slice(0, 3).join(" | ");
      console.error(`FAILED ${item.path}: ${reason}`);
      console.error(`Stopped after ${done} import(s). Fix the cause, then run again: imported candidates are skipped.`);
      process.exit(1);
    }
    const ledger = (await readFile(path.join(path.dirname(file), "ledger.jsonl"), "utf8")).trim().split("\n");
    const last = JSON.parse(ledger[ledger.length - 1]);
    if (last.ok !== true || last.sourceFile !== path.basename(file)) {
      fail(`${item.path}: the importer exited cleanly but the ledger's last line is not its success. Stop and look.`);
    }
    done++;
    console.log(`ok  ${item.path}  ->  ${String(last.receiptId).slice(0, 8)}${item.asPending ? "  (pending)" : ""}`);
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
  console.log(`Imported ${done} receipt(s); ${alreadyIn} were already in; ${queue.length - done - alreadyIn} approved candidate(s) remain.`);
}

main().catch((error) => fail(error.message ?? String(error)));
