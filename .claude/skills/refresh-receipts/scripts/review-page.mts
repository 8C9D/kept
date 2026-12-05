/**
 * Builds the page on which the owner approves a run's candidates: one
 * self-contained review.html in the workspace, made from check.json and the
 * sidecars beside it. It reads no database, and the page loads nothing: no
 * fonts, images or scripts from anywhere, and a Content-Security-Policy that
 * forbids every fetch. Decisions leave the page only as a file the owner
 * saves (kept-refresh-decisions.json).
 *
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/review-page.mts <workspace>
 *   cd server && npx tsx ../.claude/skills/refresh-receipts/scripts/review-page.mts --self-test
 *
 * The page carries vendors and amounts, so it is written mode 600 beside the
 * sidecars; the terminal gets the path and row counts only.
 *
 * Sidecar text comes from email subjects and merchant pages. Every string is
 * escaped on the way into the HTML, and the page script only ever sets
 * textContent and form values, never markup.
 *
 * Exit 0: written. 2: a usage error, a refused workspace, or no usable
 * check.json.
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
  CLASSES,
  SECTIONS,
  compareInSection,
  displayVendor,
  errnoCode,
  findSidecars,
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

const USAGE = `usage: review-page.mts <workspace dir>
       review-page.mts --self-test`;

/** A state the page refuses to be built from; printed, exit 2. */
class Refused extends Error {}

// ---------------------------------------------------------------------------
// Input: check.json and the sidecars it names

interface CheckEntry {
  path: string;
  class: CandidateClass;
  rule: string | null;
  matchedReceiptId: string | null;
  duplicateOf: string | null;
  problems: string[];
  advisories: string[];
}

interface CheckFile {
  checkedAt: string;
  sidecars: CheckEntry[];
}

const isStringOrNull = (value: unknown) => value === null || typeof value === "string";
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function parseCheck(text: string): CheckFile {
  const refuse = (why: string) =>
    new Refused(`Refused: check.json ${why}. Run check-candidates.mts on the workspace again.`);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // The parser's message quotes the text, which can hold an amount.
    throw refuse("is not JSON");
  }
  if (typeof data !== "object" || data === null) throw refuse("is not a JSON object");
  const { checkedAt, sidecars } = data as Record<string, unknown>;
  if (typeof checkedAt !== "string" || Number.isNaN(Date.parse(checkedAt)))
    throw refuse("has no checkedAt time");
  if (!Array.isArray(sidecars)) throw refuse("has no sidecars list");
  const entries = sidecars.map((item: unknown, at): CheckEntry => {
    const e = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const ok =
      typeof e.path === "string" &&
      // The page reads each named file: a path must stay inside the workspace.
      /^[^/\\]+\/\d{3}-[^/\\]*\.json$/.test(e.path) &&
      !e.path.startsWith("..") &&
      (CLASSES as readonly unknown[]).includes(e.class) &&
      isStringOrNull(e.rule) &&
      isStringOrNull(e.matchedReceiptId) &&
      isStringOrNull(e.duplicateOf) &&
      isStringList(e.problems) &&
      isStringList(e.advisories);
    if (!ok) throw refuse(`entry ${at + 1} is not one check-candidates.mts writes`);
    return e as unknown as CheckEntry;
  });
  return { checkedAt, sidecars: entries };
}

interface Row {
  entry: CheckEntry;
  raw: Record<string, unknown> | null;
  /** Why the row cannot be decided on now; null when it can. */
  stale: string | null;
}

// A sidecar written after the check began is not what was checked: its row
// is shown but cannot be ticked until the check runs again.
function loadRow(workspace: string, entry: CheckEntry, checkedAtMs: number): Row {
  const file = path.join(workspace, entry.path);
  let text: string;
  let modified: number;
  try {
    text = readFileSync(file, "utf8");
    modified = statSync(file).mtimeMs;
  } catch (error) {
    const code = errnoCode(error);
    return { entry, raw: null, stale: code === "ENOENT" ? "missing since the check" : `cannot be read now (${code})` };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // An invalid sidecar's problems are already in check.json; any other
    // sidecar that does not parse now is caught as stale just below.
  }
  const raw = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
  if (modified > checkedAtMs) return { entry, raw, stale: "changed since the check" };
  if (raw === null && entry.class !== "invalid") return { entry, raw, stale: "unreadable now" };
  return { entry, raw, stale: null };
}

// ---------------------------------------------------------------------------
// Decisions: pure

const flagsOf = (row: Row) =>
  Array.isArray(row.raw?.flags) ? row.raw.flags.filter((f): f is string => typeof f === "string") : [];

const sectionOfRow = (row: Row): SectionId =>
  sectionOf({
    class: row.entry.class,
    problems: row.entry.problems,
    advisories: row.entry.advisories,
    flags: flagsOf(row),
  });

// Classes Kept or this run already accounts for: nothing to decide.
const SETTLED: Partial<Record<CandidateClass, string>> = {
  held: "already in Kept",
  imported: "already imported",
  "deleted-in-kept": "deleted in Kept",
  "duplicate-in-run": "duplicate in this run",
  invalid: "invalid",
};

interface Box {
  checked: boolean;
  enabled: boolean;
}

interface Controls {
  include: Box;
  /** Only for a held-pending candidate. */
  fill: Box | null;
  /** Why nothing can be ticked; null when the row is open. */
  blocked: string | null;
}

/** Flags that leave a new candidate unticked until the owner ticks it. */
const WAITS_FOR_OWNER = new Set(["not-paid-yet", "low-confidence"]);

function controlsFor(row: Row): Controls {
  const pending = row.entry.class === "held-pending";
  const blocked =
    row.stale ?? (row.entry.problems.length > 0 ? "has problems" : SETTLED[row.entry.class] ?? null);
  if (blocked !== null)
    return {
      include: { checked: false, enabled: false },
      fill: pending ? { checked: false, enabled: false } : null,
      blocked,
    };
  // Only a new candidate starts ticked; a possible duplicate or a pending
  // fill waits for the owner's own tick. So does a new candidate whose own
  // evidence does not show the money was taken, or whose reader doubted it:
  // importing those by default would confirm what nobody has seen.
  const waits = flagsOf(row).some((flag) => WAITS_FOR_OWNER.has(flag));
  return {
    include: { checked: row.entry.class === "new" && !waits, enabled: true },
    fill: pending ? { checked: false, enabled: true } : null,
    blocked: null,
  };
}

// ---------------------------------------------------------------------------
// The page

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ENTITIES[char]!);

// Each segment encoded, so a file name cannot become a scheme or a query.
const documentHref = (sidecarPath: string, file: string) =>
  [...path.posix.dirname(sidecarPath).split("/"), file].map(encodeURIComponent).join("/");

const COLUMNS = [
  "decision",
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
  "why",
  "check",
];

function renderRow(row: Row, section: SectionId): string {
  const raw = row.raw ?? {};
  const entry = row.entry;
  const controls = controlsFor(row);
  const flags = flagsOf(row);
  const vendor = displayVendor(row.raw);
  const kind = shownValue(raw.kind);
  const text = (value: unknown) => escapeHtml(shownValue(value));

  const box = (name: string, label: string, state: Box) =>
    `<label class="decide"><input type="checkbox" class="${name}"${state.checked ? " checked" : ""}${state.enabled ? "" : " disabled"}> ${label}</label>`;
  const decision = [
    box("include", "Include", controls.include),
    controls.fill === null ? "" : box("fill", "Use to fill the pending receipt", controls.fill),
    controls.blocked === null
      ? `<input type="text" class="note" maxlength="300" placeholder="change or reason" aria-label="change or reason">`
      : `<span class="reason">${escapeHtml(controls.blocked)}</span>`,
  ].join("");

  const file = raw.documentFile;
  const link =
    typeof file === "string" && /^[^/\\]+$/.test(file) && file !== "." && file !== ".."
      ? ` <a class="doc" href="${escapeHtml(documentHref(entry.path, file))}" target="_blank" rel="noopener noreferrer">document</a>`
      : "";
  const why =
    typeof raw.extractionNotes === "string" && raw.extractionNotes.trim() !== ""
      ? `<details><summary>why</summary>${escapeHtml(raw.extractionNotes)}</details>`
      : "-";
  const check = [
    section === "problems" ? `<div>class: ${escapeHtml(entry.class)}</div>` : "",
    ...entry.problems.map((p) => `<div class="problem">${escapeHtml(p)}</div>`),
    ...entry.advisories.map((a) => `<div class="advisory">${escapeHtml(a)}</div>`),
    entry.matchedReceiptId === null
      ? ""
      : `<div class="match">Kept ${escapeHtml(entry.matchedReceiptId.slice(0, 8))} (${escapeHtml(entry.rule ?? "-")})</div>`,
    entry.duplicateOf === null
      ? ""
      : `<div class="match">duplicate of ${escapeHtml(entry.duplicateOf)} (${escapeHtml(entry.rule ?? "-")})</div>`,
  ].join("");

  const cells: [string, string][] = [
    [decision, "decision"],
    [escapeHtml(kind), ""],
    [
      `<span class="vendor">${escapeHtml(vendor)}</span><span class="path">${escapeHtml(entry.path)}${link}</span>` +
        (row.stale === null ? "" : `<span class="stale">${escapeHtml(row.stale)}: run check-candidates.mts again</span>`),
      "",
    ],
    [text(raw.purchasedAt), "nowrap"],
    [escapeHtml(totalText(raw.totalCents, raw.currency)), "money"],
    [escapeHtml(moneyText(raw.hstCents)), "money"],
    [escapeHtml(moneyText(raw.tipCents)), "money"],
    [escapeHtml(moneyText(raw.otherFeesCents)), "money"],
    [text(raw.category), ""],
    [text(raw.paymentMethod), ""],
    [text(raw.confidence), ""],
    [flags.length === 0 ? "-" : flags.map((f) => `<span class="chip">${escapeHtml(f)}</span>`).join(" "), ""],
    [text(raw.notes), "wide"],
    [why, "wide"],
    [check === "" ? "-" : check, "wide"],
  ];
  const flagged = flags.length > 0 || entry.advisories.length > 0;
  return (
    `<tr data-path="${escapeHtml(entry.path)}" data-vendor="${escapeHtml(vendor.toLowerCase())}" data-kind="${escapeHtml(kind)}" data-flagged="${flagged ? "1" : "0"}">` +
    cells.map(([html, cls]) => (cls === "" ? `<td>${html}</td>` : `<td class="${cls}">${html}</td>`)).join("") +
    "</tr>"
  );
}

function renderSection(section: (typeof SECTIONS)[number], rows: readonly Row[]): string {
  // "tick all" in the pending section answers its own question: fill.
  const primary = section.id === "pending" ? "fill" : "include";
  const tickable = rows.some((row) => {
    const controls = controlsFor(row);
    return primary === "fill" ? controls.fill?.enabled === true : controls.include.enabled;
  });
  const buttons = tickable
    ? ` <button type="button" data-tick="all" title="Visible rows of this section">tick all</button> <button type="button" data-tick="none" title="Visible rows of this section">untick all</button>`
    : "";
  return [
    `<section data-section="${section.id}" data-primary="${primary}">`,
    `<h2>${escapeHtml(section.title)} <span class="count">${rows.length}</span><span class="shown"></span>${buttons}</h2>`,
    section.note === null ? "" : `<p class="note">${escapeHtml(section.note)}</p>`,
    rows.length === 0
      ? `<p class="none">None.</p>`
      : `<div class="scroll"><table><thead><tr>${COLUMNS.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => renderRow(row, section.id)).join("")}</tbody></table></div>`,
    "</section>",
  ].join("\n");
}

function groupRows(rows: readonly Row[]): Map<SectionId, Row[]> {
  const groups = new Map<SectionId, Row[]>(SECTIONS.map((s) => [s.id, []]));
  for (const row of rows) groups.get(sectionOfRow(row))!.push(row);
  for (const [id, list] of groups)
    list.sort((a, b) => compareInSection(id, sortable(a.entry.path, a.raw), sortable(b.entry.path, b.raw)));
  return groups;
}

const STYLE = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1d1d1f; --muted: #6e6e73; --line: #d2d2d7;
  --chip: #eceef2; --warn-bg: #fff4e0; --warn-fg: #7a4a00; --bad: #b3261e; --accent: #0a5fb4; --head: #f5f5f7; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #1c1c1e; --fg: #f2f2f7; --muted: #a1a1a6; --line: #3a3a3c; --chip: #2f2f33;
    --warn-bg: #3a2b12; --warn-fg: #ffd59a; --bad: #ff8a80; --accent: #6cb4ff; --head: #26262a; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
header, main { padding: 0 16px; }
h1 { font-size: 20px; margin: 16px 0 4px; }
h2 { font-size: 16px; margin: 28px 0 8px; display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.count { color: var(--muted); font-weight: normal; }
.shown { color: var(--muted); font-weight: normal; font-size: 13px; }
.meta, .note, .none { color: var(--muted); margin: 4px 0; }
.warning { background: var(--warn-bg); color: var(--warn-fg); padding: 8px 12px; border-radius: 6px; }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 12px 0; }
#filter { min-width: 16em; padding: 4px 8px; }
button { font: inherit; padding: 2px 10px; border: 1px solid var(--line); border-radius: 12px;
  background: var(--bg); color: var(--fg); cursor: pointer; }
button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: var(--bg); }
.scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 6px; }
table { border-collapse: collapse; width: max-content; min-width: 100%; }
th { background: var(--head); font-weight: 600; position: sticky; top: 0; }
th, td { padding: 6px 8px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
td.money { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
td.nowrap { white-space: nowrap; }
td.wide { min-width: 14em; max-width: 30em; }
td.decision { min-width: 15em; }
.decide { display: block; white-space: nowrap; }
input.note { width: 100%; margin-top: 4px; padding: 2px 6px; }
.reason { display: block; color: var(--muted); font-size: 12px; }
.vendor { font-weight: 600; }
.path { display: block; color: var(--muted); font-size: 11px; }
.stale { display: block; color: var(--bad); font-size: 12px; }
.chip { display: inline-block; padding: 0 7px; margin: 1px 0; border-radius: 9px; background: var(--chip); font-size: 11px; white-space: nowrap; }
.problem { color: var(--bad); }
.advisory { color: var(--warn-fg); }
.match { color: var(--muted); font-size: 12px; }
summary { cursor: pointer; color: var(--accent); }
footer { position: sticky; bottom: 0; background: var(--bg); border-top: 1px solid var(--line);
  padding: 10px 16px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; margin-top: 24px; }
footer button { margin-left: auto; padding: 6px 16px; background: var(--accent); border-color: var(--accent); color: var(--bg); }
[hidden] { display: none !important; }
`;

// The page's pure functions, kept apart so the self-test can run the very
// text the page carries in a vm.
const PAGE_PURE_JS = `
function decisionsPayload(generatedFrom, savedAt, rows) {
  return {
    generatedFrom: generatedFrom,
    savedAt: savedAt,
    decisions: rows.map(function (row) {
      return { path: row.path, include: row.include, fillPending: row.fillPending, note: row.note.trim() };
    })
  };
}
function decisionCounts(rows) {
  var included = 0;
  var fillPending = 0;
  rows.forEach(function (row) {
    if (row.include) included += 1;
    else if (row.fillPending) fillPending += 1;
  });
  return { included: included, excluded: rows.length - included - fillPending, fillPending: fillPending };
}
function rowVisible(row, filterText, chips) {
  var text = filterText.trim().toLowerCase();
  if (text !== "" && row.vendor.indexOf(text) === -1) return false;
  if (!chips.flagged && !chips.paymentNotice && !chips.deposit) return true;
  return (chips.flagged && row.flagged) ||
    (chips.paymentNotice && row.kind === "payment-notice") ||
    (chips.deposit && row.kind === "deposit");
}
`;

const PAGE_DOM_JS = `
(function () {
  "use strict";
  var checkedAt = document.body.getAttribute("data-checked-at");
  var storageKey = "kept-refresh-decisions:" + checkedAt;
  var rows = Array.prototype.slice.call(document.querySelectorAll("tr[data-path]"));
  var notice = document.getElementById("storage-notice");
  var filter = document.getElementById("filter");
  var chips = { flagged: false, paymentNotice: false, deposit: false };

  function warn(message) {
    notice.textContent = message;
    notice.hidden = false;
  }
  function parts(tr) {
    return {
      include: tr.querySelector("input.include"),
      fill: tr.querySelector("input.fill"),
      note: tr.querySelector("input.note")
    };
  }
  function state(tr) {
    var p = parts(tr);
    return {
      path: tr.getAttribute("data-path"),
      include: p.include !== null && !p.include.disabled && p.include.checked,
      fillPending: p.fill !== null && !p.fill.disabled && p.fill.checked,
      note: p.note === null ? "" : p.note.value
    };
  }
  function each(selector, root, action) {
    Array.prototype.forEach.call((root || document).querySelectorAll(selector), action);
  }

  // Ticks survive a reload through localStorage, keyed by the check they
  // answer; a browser that refuses storage is told about, not ignored.
  function restore() {
    var text;
    try {
      text = window.localStorage.getItem(storageKey);
    } catch (error) {
      warn("This browser keeps no ticks across a reload (" + error.name + "): save decisions before closing the page.");
      return;
    }
    if (text === null) return;
    var saved;
    try {
      saved = JSON.parse(text);
    } catch (error) {
      warn("Ticks kept from an earlier visit could not be read (" + error.name + ") and were not applied.");
      return;
    }
    if (typeof saved !== "object" || saved === null) {
      warn("Ticks kept from an earlier visit were not in the expected form and were not applied.");
      return;
    }
    rows.forEach(function (tr) {
      var key = tr.getAttribute("data-path");
      if (!Object.prototype.hasOwnProperty.call(saved, key)) return;
      var s = saved[key];
      var p = parts(tr);
      if (p.include !== null && !p.include.disabled) p.include.checked = s.include === true;
      if (p.fill !== null && !p.fill.disabled) p.fill.checked = s.fillPending === true;
      if (p.note !== null && typeof s.note === "string") p.note.value = s.note;
    });
  }
  function persist() {
    var map = {};
    rows.forEach(function (tr) {
      var s = state(tr);
      map[s.path] = { include: s.include, fillPending: s.fillPending, note: s.note };
    });
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(map));
    } catch (error) {
      warn("Ticks are not being kept across a reload (" + error.name + "): save decisions before closing the page.");
    }
  }
  function refreshCounts() {
    var counts = decisionCounts(rows.map(state));
    document.getElementById("count-included").textContent = String(counts.included);
    document.getElementById("count-excluded").textContent = String(counts.excluded);
    document.getElementById("count-fill").textContent = String(counts.fillPending);
  }
  function applyFilter() {
    rows.forEach(function (tr) {
      tr.hidden = !rowVisible({
        vendor: tr.getAttribute("data-vendor"),
        kind: tr.getAttribute("data-kind"),
        flagged: tr.getAttribute("data-flagged") === "1"
      }, filter.value, chips);
    });
    each("section[data-section]", null, function (section) {
      var all = section.querySelectorAll("tr[data-path]").length;
      var shown = section.querySelectorAll("tr[data-path]:not([hidden])").length;
      section.querySelector(".shown").textContent = shown === all ? "" : "(" + shown + " shown)";
    });
  }

  document.addEventListener("change", function (event) {
    var target = event.target;
    var tr = typeof target.closest === "function" ? target.closest("tr[data-path]") : null;
    if (tr === null) return;
    var p = parts(tr);
    // Importing as new and filling the pending receipt are two answers to
    // one question; ticking one clears the other.
    if (target === p.include && target.checked && p.fill !== null) p.fill.checked = false;
    if (target === p.fill && target.checked && p.include !== null) p.include.checked = false;
    persist();
    refreshCounts();
  });
  document.addEventListener("input", function (event) {
    if (event.target.classList && event.target.classList.contains("note")) persist();
  });
  filter.addEventListener("input", applyFilter);
  each("button[data-chip]", null, function (button) {
    button.addEventListener("click", function () {
      var name = button.getAttribute("data-chip");
      chips[name] = !chips[name];
      button.setAttribute("aria-pressed", String(chips[name]));
      applyFilter();
    });
  });
  each("button[data-tick]", null, function (button) {
    button.addEventListener("click", function () {
      var section = button.closest("section");
      var primary = section.getAttribute("data-primary");
      var on = button.getAttribute("data-tick") === "all";
      each("tr[data-path]:not([hidden])", section, function (tr) {
        var p = parts(tr);
        var box = primary === "fill" ? p.fill : p.include;
        var other = primary === "fill" ? p.include : p.fill;
        if (box === null || box.disabled) return;
        box.checked = on;
        if (on && other !== null) other.checked = false;
      });
      persist();
      refreshCounts();
    });
  });
  document.getElementById("save").addEventListener("click", function () {
    var payload = decisionsPayload(checkedAt, new Date().toISOString(), rows.map(state));
    var url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2) + "\\n"], { type: "application/json" }));
    var link = document.createElement("a");
    link.href = url;
    link.download = "kept-refresh-decisions.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  restore();
  applyFilter();
  refreshCounts();
})();
`;

// Nothing may be fetched: no source is allowed for anything but the page's
// own inline style and script, and forms and <base> are switched off.
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function renderPage(check: CheckFile, rows: readonly Row[], notInCheck: number): string {
  const groups = groupRows(rows);
  const stale = rows.filter((row) => row.stale !== null).length;
  const sidecars = (n: number) => (n === 1 ? "1 sidecar" : `${n} sidecars`);
  const warnings = [
    stale > 0
      ? `${sidecars(stale)} changed or went missing since the check; ${stale === 1 ? "its row" : "their rows"} cannot be ticked.`
      : "",
    notInCheck > 0
      ? `${sidecars(notInCheck)} in the workspace ${notInCheck === 1 ? "is" : "are"} newer than the check and not on this page.`
      : "",
  ].filter((w) => w !== "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kept refresh review</title>
<style>${STYLE}</style>
</head>
<body data-checked-at="${escapeHtml(check.checkedAt)}">
<header>
<h1>Kept refresh review</h1>
<p class="meta">From the check of ${escapeHtml(check.checkedAt)}: ${sidecars(rows.length)}. Ticks are kept in this browser until you save; Save decisions downloads kept-refresh-decisions.json.</p>
${warnings.length === 0 ? "" : `<p class="warning">${escapeHtml(warnings.join(" "))} Run check-candidates.mts and review-page.mts again.</p>`}
<p id="storage-notice" class="warning" hidden></p>
<div class="filters">
<input id="filter" type="search" placeholder="Filter by vendor" aria-label="Filter by vendor" autocomplete="off">
<span class="meta">show only:</span>
<button type="button" data-chip="flagged" aria-pressed="false">flagged</button>
<button type="button" data-chip="paymentNotice" aria-pressed="false">payment-notice</button>
<button type="button" data-chip="deposit" aria-pressed="false">deposit</button>
</div>
</header>
<main>
${SECTIONS.map((section) => renderSection(section, groups.get(section.id)!)).join("\n")}
</main>
<footer>
<span><strong id="count-included">-</strong> included</span>
<span><strong id="count-excluded">-</strong> excluded</span>
<span><strong id="count-fill">-</strong> fill a pending receipt</span>
<button id="save" type="button">Save decisions</button>
</footer>
<script>${PAGE_PURE_JS}${PAGE_DOM_JS}</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Entry

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length === 1 && argv[0] === "--self-test") return selfTest();
  if (argv.length !== 1 || argv[0]!.startsWith("--")) {
    console.error(USAGE);
    return 2;
  }
  const workspace = path.resolve(argv[0]!);
  if (!isDirectory(workspace)) {
    console.error(`Refused: ${workspace} is not a directory.\n${USAGE}`);
    return 2;
  }
  if (insideRepository(workspace)) {
    console.error("Refused: the workspace is inside the repository. Keep runs under ~/.kept/.");
    return 2;
  }
  try {
    let text: string;
    try {
      text = readFileSync(path.join(workspace, "check.json"), "utf8");
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
      throw new Refused("Refused: the workspace has no check.json. Run check-candidates.mts on it first.");
    }
    const check = parseCheck(text);
    const checkedAtMs = Date.parse(check.checkedAt);
    const rows = check.sidecars.map((entry) => loadRow(workspace, entry, checkedAtMs));
    const named = new Set(check.sidecars.map((entry) => entry.path));
    const notInCheck = findSidecars(workspace, subdirectories(workspace)).filter((p) => !named.has(p)).length;

    const file = path.join(workspace, "review.html");
    writePrivate(file, renderPage(check, rows, notInCheck));

    const groups = groupRows(rows);
    console.log(`Wrote ${file}`);
    console.log(`  ${rows.length} rows: ${SECTIONS.map((s) => `${s.id} ${groups.get(s.id)!.length}`).join(", ")}`);
    console.log(
      `  ticked by default ${rows.filter((row) => controlsFor(row).include.checked).length}, changed since the check ${rows.filter((row) => row.stale !== null).length}, not in check.json ${notInCheck}`,
    );
    return 0;
  } catch (error) {
    if (error instanceof Refused) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Self-test: synthetic rows, no files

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

  const sidecar = (stem: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind: "purchase",
    vendor: "Juniper Stationery",
    purchasedAt: "2026-08-15",
    subtotalCents: 2000,
    hstCents: 260,
    tipCents: null,
    otherFeesCents: null,
    totalCents: 2260,
    currency: "CAD",
    category: "Office",
    paymentMethod: "Visa 0000",
    confidence: "high",
    notes: "Invoice J-1: notebooks.",
    extractionNotes: "Read from the synthetic PDF.",
    flags: [],
    documentFile: `${stem}.pdf`,
    ...fields,
  });
  const row = (
    stem: string,
    cls: CandidateClass,
    fields: Record<string, unknown> = {},
    entry: Partial<CheckEntry> = {},
    stale: string | null = null,
  ): Row => ({
    entry: {
      path: `b1/${stem}.json`,
      class: cls,
      rule: null,
      matchedReceiptId: null,
      duplicateOf: null,
      problems: [],
      advisories: [],
      ...entry,
    },
    raw: sidecar(stem, fields),
    stale,
  });
  const hostile = `<img src=x onerror="alert(1)"> & 'quoted' </script>`;
  const rows: Row[] = [
    row("001-new", "new"),
    row("002-hostile", "new", { vendor: hostile, notes: hostile, extractionNotes: hostile, flags: [hostile], documentFile: "a b#1.pdf" }),
    row("003-flagged", "new", { vendor: "Lindenwood Tea", flags: ["currency-assumed"] }),
    row("004-possible", "possible-duplicate", { vendor: "Saltmarsh Ferries" }, { rule: "total-currency-near-date", matchedReceiptId: "00000000-0000-4000-8000-000000000005" }),
    row("005-pending", "held-pending", { vendor: "Harbour Light Pharmacy" }, { rule: "pending-without-total", matchedReceiptId: "00000000-0000-4000-8000-000000000002" }),
    row("006-held", "held", { vendor: "Northwind Coffee" }, { rule: "total-date-vendor", matchedReceiptId: "00000000-0000-4000-8000-000000000001" }),
    row("007-imported", "imported", { vendor: "Driftwood Records" }, { rule: "ledger-source-ref", matchedReceiptId: "00000000-0000-4000-8000-000000000007" }),
    row("008-deleted", "deleted-in-kept", { vendor: "Maple Lantern Books" }, { rule: "total-date-vendor", matchedReceiptId: "00000000-0000-4000-8000-000000000003" }),
    row("009-duplicate", "duplicate-in-run", {}, { rule: "same-purchase", duplicateOf: "b1/001-new.json" }),
    row("010-invalid", "invalid", { totalCents: 22.6 }, { problems: [`"totalCents" must be integer cents or null, not 22.6`] }),
    row("011-shared", "new", { vendor: "Lakeside Market" }, { problems: ["shared-document: same bytes as b1/012.json"] }),
    row("012-stale", "new", { vendor: "Pinecrest Gym" }, {}, "changed since the check"),
    row("013-deposit", "new", { vendor: "Copperline Arcade", kind: "deposit" }),
    row("014-notice", "new", { vendor: "Granite Ridge Print", kind: "payment-notice" }, { advisories: ["same vendor, total and day as b1/015.json: confirm both are real"] }),
  ];
  const check: CheckFile = { checkedAt: "2026-09-30T12:00:00.000Z", sidecars: rows.map((r) => r.entry) };
  const html = renderPage(check, rows, 0);
  const rowHtml = (stem: string) => {
    const start = html.indexOf(`<tr data-path="b1/${stem}.json"`);
    assert.ok(start !== -1, stem);
    return html.slice(start, html.indexOf("</tr>", start));
  };

  test("escaping: sidecar text never reaches the page as markup", () => {
    assert.ok(!html.includes("<img"), "an <img> from sidecar text");
    assert.ok(!html.includes('onerror="'), "an attribute from sidecar text");
    assert.equal(html.split("</script>").length, 2, "only the page's own </script>");
    assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;quoted&#39; &lt;/script&gt;"));
  });
  test("escaping: the document link is a relative, encoded path that opens a new tab", () => {
    assert.ok(rowHtml("002-hostile").includes(`href="b1/a%20b%231.pdf" target="_blank" rel="noopener noreferrer"`));
    assert.ok(rowHtml("001-new").includes(`href="b1/001-new.pdf"`));
  });
  test("network: the page names no remote resource and forbids every fetch", () => {
    for (const needle of ["http://", "https://", "<link", "@import", "url(", "<img", "<iframe", "<object", "<embed"])
      assert.ok(!html.includes(needle), needle);
    // A src attribute name on any tag, quoted attribute values set aside
    // (escaped sidecar text sits inside them).
    const tags = html.match(/<[a-z][^<>]*>/gi) ?? [];
    assert.ok(tags.length > 100, "tags found");
    for (const tag of tags) assert.ok(!/\ssrc\s*=/i.test(tag.replace(/"[^"]*"/g, '""')), tag.slice(0, 60));
    assert.ok(html.includes(`content="default-src 'none';`));
  });
  test("defaults: a new candidate with no problem starts ticked", () => {
    assert.ok(rowHtml("001-new").includes(`class="include" checked>`));
    assert.ok(rowHtml("003-flagged").includes(`class="include" checked>`));
    assert.ok(rowHtml("001-new").includes(`class="note"`));
  });
  test("defaults: settled classes, problems and stale rows are unticked and disabled", () => {
    for (const stem of ["006-held", "007-imported", "008-deleted", "009-duplicate", "010-invalid", "011-shared", "012-stale"]) {
      assert.ok(rowHtml(stem).includes(`class="include" disabled>`), stem);
      assert.ok(!rowHtml(stem).includes(`class="note"`), stem);
    }
    assert.ok(rowHtml("012-stale").includes("changed since the check: run check-candidates.mts again"));
  });
  test("defaults: a possible duplicate is unticked but can be ticked", () => {
    assert.ok(rowHtml("004-possible").includes(`class="include">`));
    assert.ok(rowHtml("004-possible").includes("Kept 00000000 (total-currency-near-date)"));
  });
  test("defaults: a held-pending row has its own unticked fill box", () => {
    const pending = rowHtml("005-pending");
    assert.ok(pending.includes(`class="include">`));
    assert.ok(pending.includes(`<input type="checkbox" class="fill"> Use to fill the pending receipt`));
    assert.ok(pending.includes("Kept 00000000 (pending-without-total)"));
  });
  test("layout: sections in review-table order, each row once, with counts", () => {
    const positions = SECTIONS.map((s) => html.indexOf(`data-section="${s.id}"`));
    assert.ok(positions.every((p, i) => p !== -1 && (i === 0 || p > positions[i - 1]!)), String(positions));
    for (const r of rows)
      assert.equal(html.split(`<tr data-path="${r.entry.path}"`).length, 2, r.entry.path);
    const counts = Object.fromEntries([...groupRows(rows)].map(([id, list]) => [id, list.length]));
    // A stale row stays in its class's section (012 in clean), only locked.
    assert.deepEqual(counts, { problems: 2, flagged: 4, clean: 3, pending: 1, held: 2, deleted: 1, duplicates: 1 });
    assert.ok(html.includes(`Problems (must be fixed before anything imports) <span class="count">2</span>`));
  });
  test("layout: flags are chips and the extraction notes sit behind a why toggle", () => {
    assert.ok(rowHtml("003-flagged").includes(`<span class="chip">currency-assumed</span>`));
    assert.ok(rowHtml("001-new").includes("<details><summary>why</summary>Read from the synthetic PDF.</details>"));
    assert.ok(rowHtml("010-invalid").includes("not cents: 22.6"));
    assert.ok(rowHtml("001-new").includes(`<td class="money">22.60 CAD</td>`));
  });
  test("layout: the filter attributes are set", () => {
    assert.ok(rowHtml("013-deposit").includes(`data-kind="deposit" data-flagged="0"`));
    assert.ok(rowHtml("014-notice").includes(`data-kind="payment-notice" data-flagged="1"`));
    assert.ok(rowHtml("003-flagged").includes(`data-vendor="lindenwood tea"`));
  });

  // The page's own script text, run in a vm.
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(PAGE_PURE_JS, sandbox);
  type Fn = (...args: unknown[]) => unknown;
  const pure = (name: string) => sandbox[name] as Fn;
  test("page script: the DOM part compiles", () => {
    new vm.Script(PAGE_PURE_JS + PAGE_DOM_JS);
  });
  test("page script: decisions JSON has the agreed shape, one entry per row", () => {
    const states = [
      { path: "b1/001-new.json", include: true, fillPending: false, note: " fine " },
      { path: "b1/005-pending.json", include: false, fillPending: true, note: "" },
      { path: "b1/006-held.json", include: false, fillPending: false, note: "" },
    ];
    const payload = JSON.parse(JSON.stringify(pure("decisionsPayload")("2026-09-30T12:00:00.000Z", "2026-10-01T08:00:00.000Z", states)));
    assert.deepEqual(payload, {
      generatedFrom: "2026-09-30T12:00:00.000Z",
      savedAt: "2026-10-01T08:00:00.000Z",
      decisions: [
        { path: "b1/001-new.json", include: true, fillPending: false, note: "fine" },
        { path: "b1/005-pending.json", include: false, fillPending: true, note: "" },
        { path: "b1/006-held.json", include: false, fillPending: false, note: "" },
      ],
    });
    assert.deepEqual(
      JSON.parse(JSON.stringify(pure("decisionCounts")(states))),
      { included: 1, excluded: 1, fillPending: 1 },
    );
  });
  test("page script: the filter narrows by vendor text and by chip", () => {
    const visible = pure("rowVisible");
    const none = { flagged: false, paymentNotice: false, deposit: false };
    const tea = { vendor: "lindenwood tea", kind: "purchase", flagged: true };
    const arcade = { vendor: "copperline arcade", kind: "deposit", flagged: false };
    assert.equal(visible(tea, "", none), true);
    assert.equal(visible(tea, " WOOD ", none), true);
    assert.equal(visible(tea, "arcade", none), false);
    assert.equal(visible(tea, "", { ...none, deposit: true }), false);
    assert.equal(visible(arcade, "", { ...none, deposit: true }), true);
    assert.equal(visible(arcade, "", { ...none, flagged: true }), false);
    assert.equal(visible(arcade, "", { ...none, flagged: true, deposit: true }), true);
  });
  test("input: check.json paths that leave the workspace are refused", () => {
    const entry = { path: "b1/001-x.json", class: "new", rule: null, matchedReceiptId: null, duplicateOf: null, problems: [], advisories: [] };
    assert.equal(parseCheck(JSON.stringify({ checkedAt: "2026-09-30T12:00:00Z", sidecars: [entry] })).sidecars.length, 1);
    for (const bad of ["../001-x.json", "b1/../../001-x.json", "/etc/001-x.json", "b1/x.json"])
      assert.throws(() => parseCheck(JSON.stringify({ checkedAt: "2026-09-30T12:00:00Z", sidecars: [{ ...entry, path: bad }] })), Refused, bad);
    assert.throws(() => parseCheck("{ not json"), Refused);
  });

  console.log(`\nself-test: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

// Anything unforeseen exits 2 with the error in full.
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error);
  process.exitCode = 2;
}
