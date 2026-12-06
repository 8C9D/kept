import { describe, expect, it } from "vitest";
import type { ListFilters } from "../src/types.js";
import { classifyFilterChange } from "../src/views/ReceiptsTable.js";

/**
 * The table re-fetches on any `filters` change, and this is the one place
 * that decides which telemetry event (events.ts's list_searched /
 * list_sorted / list_filtered) that change was: each control has to land on
 * its own event, and a new object that changes nothing has to log none.
 */
const BASE: ListFilters = { sort: "purchasedAt", order: "desc" };

describe("classifyFilterChange", () => {
  it("calls typing in or clearing the search box a search", () => {
    expect(classifyFilterChange(BASE, { ...BASE, q: "coffee" })).toBe(
      "list_searched",
    );
    expect(classifyFilterChange({ ...BASE, q: "coffee" }, BASE)).toBe(
      "list_searched",
    );
  });

  it("calls a new sort key or a flipped direction a sort", () => {
    expect(classifyFilterChange(BASE, { ...BASE, sort: "total" })).toBe(
      "list_sorted",
    );
    expect(classifyFilterChange(BASE, { ...BASE, order: "asc" })).toBe(
      "list_sorted",
    );
  });

  it.each<ListFilters>([
    { from: "2026-01-01" },
    { to: "2026-12-31" },
    { status: "pending" },
    { category: "Meals" },
    { paymentMethod: "Visa" },
  ])("calls setting or clearing %o a filter", (change) => {
    const filtered = { ...BASE, ...change };
    expect(classifyFilterChange(BASE, filtered)).toBe("list_filtered");
    expect(classifyFilterChange(filtered, BASE)).toBe("list_filtered");
  });

  it("logs nothing for a fresh object holding the same values", () => {
    expect(
      classifyFilterChange({ ...BASE, q: "coffee" }, { ...BASE, q: "coffee" }),
    ).toBeNull();
  });
});
