// approved.mjs
//
// Which candidates the owner's saved decisions send to import-one.mjs, in
// what order, and with which arguments. import-approved.mjs imports them and
// rehearse.mts dry-runs the very same list, so a rehearsal cannot pass a
// candidate the import treats differently: an asPending decision is rehearsed
// as pending, and what check.json already classes as imported is skipped in
// both. Each then skips what a ledger records (ledger.mjs) as it reaches it.
//
// Nothing here prints or writes. A refusal is thrown, and each caller reports
// it its own way.
//
// Plain .mjs: import-approved runs under plain node, and rehearse.mts imports
// it through tsx.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IMPORT_ONE = path.join(path.dirname(fileURLToPath(import.meta.url)), "import-one.mjs");
const IMPORTABLE = new Set(["new", "possible-duplicate"]);

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

/**
 * The ticked candidates check.json does not already class as imported, by
 * purchase date, as { path, purchasedAt, asPending }; and the ticked paths it
 * does class as imported. Decisions made against an earlier check, a ticked
 * path check.json does not know, and a ticked candidate that is not
 * importable are refused.
 */
export async function approvedQueue(workspace, decisionsFile) {
  const check = await readJson(path.join(workspace, "check.json"));
  const saved = await readJson(decisionsFile);
  if (saved.generatedFrom !== check.checkedAt) {
    throw new Error(
      "These decisions were made against an earlier check. Run check-candidates and review-page again, or the ticks may point at candidates that have changed.",
    );
  }
  const classOf = new Map(check.sidecars.map((s) => [s.path, s]));

  const queue = [];
  const imported = [];
  for (const decision of saved.decisions) {
    if (!decision.include) continue;
    const checked = classOf.get(decision.path);
    if (checked === undefined) throw new Error(`${decision.path} is in the decisions but not in check.json.`);
    if (checked.class === "imported") {
      imported.push(decision.path);
      continue;
    }
    if (!IMPORTABLE.has(checked.class) || checked.problems.length > 0) {
      throw new Error(
        `${decision.path} is ticked but its class is "${checked.class}" with ${checked.problems.length} problem(s). Untick it or fix it.`,
      );
    }
    const sidecar = await readJson(path.join(workspace, decision.path));
    queue.push({ path: decision.path, purchasedAt: sidecar.purchasedAt, asPending: decision.asPending === true });
  }
  queue.sort((a, b) => (a.purchasedAt < b.purchasedAt ? -1 : a.purchasedAt > b.purchasedAt ? 1 : a.path < b.path ? -1 : 1));
  return { queue, imported };
}

/** The arguments to `node` that import one queued candidate. A decision
 * marked asPending goes in unconfirmed, for the owner to confirm in the app. */
export function importOneArgs(workspace, item) {
  const args = [IMPORT_ONE, "--file", path.join(workspace, item.path)];
  if (item.asPending) args.push("--pending");
  return args;
}
