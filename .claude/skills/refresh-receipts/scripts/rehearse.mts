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
 * What a pass proves: every body is one the API would accept. What it does
 * not prove: that the document upload works, or that the session token is
 * valid. Those are first exercised by the real import, one receipt at a time.
 *
 * Prints paths and field names, never amounts.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReceiptSchema } from "../../../../server/src/http/schemas.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const MARKER = "Would POST to /api/receipts:\n";

function queuedPaths(workspace: string, decisionsFile: string | undefined): string[] {
  if (decisionsFile !== undefined) {
    const saved = JSON.parse(readFileSync(decisionsFile, "utf8")) as {
      decisions: { path: string; include: boolean }[];
    };
    return saved.decisions.filter((d) => d.include).map((d) => d.path);
  }
  const queue = JSON.parse(
    readFileSync(path.join(workspace, "import-queue.json"), "utf8"),
  ) as { clean: string[]; flagged: string[] };
  return [...queue.clean, ...queue.flagged];
}

function main(): number {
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

  const paths = queuedPaths(workspace, decisionsFile);
  let failed = 0;
  let pending = 0;
  for (const relative of paths) {
    let output: string;
    try {
      output = execFileSync(
        "node",
        [path.join(here, "import-one.mjs"), "--file", path.join(workspace, relative), "--dry-run"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      failed++;
      // The importer's own message names the problem; it carries no amounts.
      const stderr = (error as { stderr?: string }).stderr ?? String(error);
      console.log(`FAIL  ${relative}: importer refused: ${stderr.trim().split("\n")[0]}`);
      continue;
    }
    const start = output.indexOf(MARKER);
    if (start === -1) {
      failed++;
      console.log(`FAIL  ${relative}: the dry run printed no request body`);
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
      console.log(`FAIL  ${relative}: ${where}`);
      continue;
    }
    if (body.status === "pending") pending++;
  }
  console.log(
    `Rehearsed ${paths.length} candidate(s): ${paths.length - failed} accepted by the schema (${pending} would import as pending), ${failed} refused.`,
  );
  return failed === 0 ? 0 : 1;
}

process.exitCode = main();
