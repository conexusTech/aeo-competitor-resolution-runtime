import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseProductPage, readListingPage } from "../src/adapters/amazon.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * 🔴 **An Amazon page whose buy box offers only a used copy is a reading —
 * not `unreadable-offer`, and never Amazon's price.**
 *
 * Production's daily monitoring failed 16 of 182 Amazon listings with "the
 * featured offer is in stock with no readable price". Fifteen of those pages
 * were fetched live (2026-12-21): 14 are used-only buy boxes. Amazon has no new
 * offer; the buy box is `<div id="usedOnlyBuybox">` reading "Buy Used : $…",
 * and the availability line ("Only 2 left in stock") sits INSIDE it, so the
 * old reader saw stock with no `apex-pricetopay-value` price and gave up.
 *
 * The used price is not Amazon's price and that line is the used copy's own
 * stock, not new stock, so
 * the reading is a page with `priceCents: null` and `inStock: null` — the
 * same shape as "See All Buying Options".
 */

const dir = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url));
const raw = (name: string): string =>
  gunzipSync(readFileSync(dir(`./raw/${name}.html.gz`))).toString("utf8");

const SOLD_BY_BRAND = "amazon-pdp-used-only-buy-box-b0dfp2q3tm";
const THIRD_PARTY = "amazon-pdp-used-only-buy-box-b0bhbt5bd3";

const CAPTURES = [
  {
    name: SOLD_BY_BRAND,
    asin: "B0DFP2Q3TM",
    barcode: "04710483947421",
    extra: [],
  },
  {
    name: THIRD_PARTY,
    asin: "B0BHBT5BD3",
    barcode: "824142301050",
    extra: ["04711377010177"],
  },
] as const;

const MOTHERBOARDS = {
  id: "1048424",
  name: "Motherboards",
  url: "https://www.amazon.com/b?node=1048424",
};

const STOCK_LINE =
  '<span class="primary-availability-message"> Only 2 left in stock - order soon. </span>';
/** As on the real pages: the availability line is inside the used box. */
const USED_BOX =
  '<div id="usedOnlyBuybox" class="a-section a-spacing-medium"><span>Buy Used :</span> <span class="offer-price">$281.94</span> <strong>Used: Like New</strong> ' +
  STOCK_LINE +
  ' <input type="submit" id="add-to-cart-button" value="Add to Cart"></div>';
const NEW_PRICE =
  '<span class="a-price apex-pricetopay-value"><span class="a-offscreen">$139.99</span></span>';

/** A product page around a buy box, with the markup the reader needs. */
const pageWith = (buybox: string, outside = ""): string =>
  '<html><body><span id="productTitle">Widget</span>' +
  '<input type="hidden" id="ASIN" value="B0TESTPAGE">' +
  `${buybox}${outside}</body></html>`;

/** The list `scripts/distil-category.mjs` refuses to emit past. */
const SESSION_MARKERS: readonly RegExp[] = [
  /session-id|session-token|ubid-main|csrf/i,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, // a uuid
  /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/, // an IPv4 address
  /x-forwarded-for/i,
  /brd-customer|hl_[0-9a-f]{6,}|brightdata/i,
  /cookie/i,
];

describe("the committed pages", () => {
  it("are listed in the manifest", () => {
    const names = manifest.fixtures.map((f) => f.name);
    for (const { name } of CAPTURES) expect(names).toContain(name);
  });

  it("🔴 carry no session value or delivery location", () => {
    const markers = [...SESSION_MARKERS, /Delivering to/i];
    for (const { name } of CAPTURES) {
      const leaks = markers.filter((m) => m.test(raw(name))).map(String);
      expect([name, leaks]).toEqual([name, []]);
    }
  });
});

describe("a buy box offering only a used copy", () => {
  it.each(CAPTURES)(
    "🔴 reads $name as a page with no price (never the used one) and no stock figure (never the used copy's)",
    ({ name, asin, barcode, extra }) => {
      expect(readListingPage(raw(name))).toEqual({
        kind: "page",
        page: {
          pageItemId: asin,
          barcode,
          additionalBarcodes: extra,
          priceCents: null,
          inStock: null,
          category: MOTHERBOARDS,
        },
      });
    },
  );

  it.each(CAPTURES)(
    "the resolution parse never takes a price or stock from a product page, $name included",
    ({ name, barcode }) => {
      expect(parseProductPage(raw(name))).toMatchObject({
        barcode,
        priceCents: null,
        inStock: null,
      });
    },
  );

  it("a hand-built used box holding a stock line is a page", () => {
    expect(
      readListingPage(pageWith(`<div id="buybox">${USED_BOX}</div>`)),
    ).toMatchObject({
      kind: "page",
      page: { pageItemId: "B0TESTPAGE", priceCents: null, inStock: null },
    });
  });

  it("🔴 a new offer's price beside the used box is still read as a price", () => {
    const withNew = readListingPage(
      pageWith(`<div id="buybox"><div>${NEW_PRICE}</div>${USED_BOX}</div>`),
    );
    expect(withNew).toMatchObject({
      kind: "page",
      page: { priceCents: 13999, inStock: true },
    });
    // CONTROL: the same box without the new price is the used-only reading.
    expect(
      readListingPage(pageWith(`<div id="buybox">${USED_BOX}</div>`)),
    ).toMatchObject({
      kind: "page",
      page: { priceCents: null, inStock: null },
    });
  });

  it("🔴 does not count a used box that is not in the buy box", () => {
    const outside = readListingPage(
      pageWith(`<div id="buybox"><div>${STOCK_LINE}</div></div>`, USED_BOX),
    );
    expect(outside).toEqual({
      kind: "unreadable-offer",
      detail: "the featured offer is in stock with no readable price",
    });
  });
});
