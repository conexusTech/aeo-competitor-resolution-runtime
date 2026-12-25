import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import { PER_LOOK_UP } from "../src/look-up-limit.js";
import { estimateRun } from "../src/run.js";
import measured from "./fixtures/requests-per-product.json" with { type: "json" };

/**
 * Each store's figure, derived from the data it claims to be measured from.
 *
 * 🔴 **A constant recomputed from committed data cannot drift silently.** It was
 * once 42 % low, because its note assumed one search a row. The data is what one
 * look-up asks for each of 300 Micro Center products at that store, replayed
 * from saved pages on 2026-12-25: `[searches, product pages, products]`.
 */
describe.each([
  { store: neweggAdapter, rows: measured.newegg },
  { store: amazonAdapter, rows: measured.amazon },
  { store: bestbuyAdapter, rows: measured.bestbuy },
  { store: bhAdapter, rows: measured.bh },
  { store: costcoAdapter, rows: measured.costco },
])("what a product costs at $store.slug", ({ store, rows }) => {
  const most = store.pacing.perLookUp ?? PER_LOOK_UP;

  it("is the mean the run quotes", () => {
    let products = 0;
    let requests = 0;
    for (const [searches = NaN, pages = NaN, count = NaN] of rows) {
      products += count;
      requests += (searches + pages) * count;
    }
    expect(products).toBeGreaterThan(290);
    expect(Number((requests / products).toFixed(2))).toBe(
      store.requestsPerProduct,
    );
  });

  it("was measured within what one look-up may ask today", () => {
    for (const [searches, pages] of rows) {
      expect(searches).toBeLessThanOrEqual(most.searches);
      expect(pages).toBeLessThanOrEqual(most.pages);
    }
  });

  it("🔴 is a MEAN and can be exceeded: it is not a ceiling", () => {
    const { requests } = estimateRun(3, store.requestsPerProduct);
    expect(requests).toBeCloseTo(3 * store.requestsPerProduct, 5);
    expect(store.requestsPerProduct).toBeLessThan(most.searches + most.pages);
    expect(Number.isInteger(store.requestsPerProduct)).toBe(false);
  });
});
