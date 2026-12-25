import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { NEWEGG_PER_LOOK_UP } from "../src/adapters/newegg.js";
import { COST, estimateRun } from "../src/run.js";

/**
 * The estimate, derived from the data it claims to be measured from.
 *
 * 🔴 **A constant recomputed from committed data cannot drift silently.** It was
 * once 42 % low, because its note assumed one retailer search a row where the
 * fixture records 2.98. Since 2026-12-25 a look-up is held to a limit, so each
 * row counts what it would buy within it: Newegg's, where the rows were measured.
 */

interface MeasuredRow {
  readonly queriesTried: readonly string[];
  readonly probes: number;
}

const measured = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "measured-run-53.json"), "utf8"),
) as { readonly rows: readonly MeasuredRow[] };

describe("what a row costs, derived from the measured run", () => {
  it("matches the constant the product quotes", () => {
    const rows = measured.rows;
    expect(rows.length).toBe(53);

    // One search-engine lookup per row to work out what the item is, then
    // the retailer searches, then the product pages those searches turned up.
    const spent = rows.reduce(
      (n, r) =>
        n +
        Math.min(NEWEGG_PER_LOOK_UP.searches, 1 + r.queriesTried.length) +
        Math.min(NEWEGG_PER_LOOK_UP.pages, r.probes),
      0,
    );

    // 🔑 Rounded to the constant's own precision, two decimals, because the
    // constant is a published figure, not a float.
    expect(Number((spent / rows.length).toFixed(2))).toBe(
      COST.requestsPerItemDerivedIdentity,
    );
  });

  it("CONTROL: the limit binds on these rows, so the figure is not theirs without it", () => {
    const rows = measured.rows;
    const without = rows.reduce(
      (n, r) => n + 1 + r.queriesTried.length + r.probes,
      0,
    );
    expect(Number((without / rows.length).toFixed(1))).toBe(6.7);
  });

  it("assumes MORE than one retailer search per row, which is where 4.7 went wrong", () => {
    const rows = measured.rows;
    const perRow =
      rows.reduce((n, r) => n + r.queriesTried.length, 0) / rows.length;
    // The old arithmetic used 1. If this ever really is 1, the constant
    // should come down — and this check says so out loud.
    expect(perRow).toBeGreaterThan(1);
  });

  it("leaves the with-part-number figure alone, because nothing measures it", () => {
    // ⚠️ The 53 rows carry NO part numbers, so every one took the derived
    // path. Bumping this alongside its sibling would launder an unmeasured
    // number into a measured-looking one.
    expect(COST.requestsPerItemWithPartNumber).toBe(2);
  });

  it("prices a mixed list from both figures rather than a blended rate", () => {
    // 10 items, 4 with a part number: 4*2 + 6*5.49 = 8 + 32.94 = 40.94
    const { requests } = estimateRun(10, 4);
    expect(requests).toBeCloseTo(40.94, 5);
  });
});
