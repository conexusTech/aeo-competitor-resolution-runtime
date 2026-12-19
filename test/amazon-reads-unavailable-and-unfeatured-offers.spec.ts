import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { readListingPage } from "../src/adapters/amazon.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * 🔴 **Amazon pages with no featured offer, or none in stock, are readings —
 * not `unreadable-offer`.**
 *
 * Production's daily monitoring of Micro Center's Amazon list priced 80 to
 * 82% of 188 listings for three days. 32 to 38 listings a day failed with
 * "the featured offer shows neither a price nor an availability", and after
 * three failed cycles the gateway marks a listing lost and sends it to a
 * person: good pairings were dropped. Three pages were fetched live
 * (2026-12-19); each is a real, readable state:
 *
 * - **No featured offer.** The buy box holds only a "See All Buying Options"
 *   button — no price, no availability line — and the page never says "No
 *   featured offers available".
 * - **Currently unavailable.** The buy box is an `outOfStock` box whose text
 *   begins "Currently unavailable.", with no `primary-availability-message`.
 */

const dir = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url));
const raw = (name: string): string =>
  gunzipSync(readFileSync(dir(`./raw/${name}.html.gz`))).toString("utf8");

const SEE_ALL_A =
  "amazon-pdp-no-featured-offer-see-all-buying-options-b089fwwn62";
const SEE_ALL_B =
  "amazon-pdp-no-featured-offer-see-all-buying-options-b0gkr64ny8";
const UNAVAILABLE = "amazon-pdp-currently-unavailable-b0d2v4vh2c";

const CAPTURES = [
  {
    name: SEE_ALL_A,
    asin: "B089FWWN62",
    barcode: "889523022986",
    inStock: null,
  },
  {
    name: SEE_ALL_B,
    asin: "B0GKR64NY8",
    barcode: "199291392045",
    inStock: null,
  },
  {
    name: UNAVAILABLE,
    asin: "B0D2V4VH2C",
    barcode: "889523042793",
    inStock: false,
  },
] as const;

const MOTHERBOARDS = {
  id: "1048424",
  name: "Motherboards",
  url: "https://www.amazon.com/b?node=1048424",
};

/** A product page around a buy box, with the markup the reader needs. */
const pageWith = (buybox: string, outside = ""): string =>
  '<html><body><span id="productTitle">Widget</span>' +
  '<input type="hidden" id="ASIN" value="B0TESTPAGE">' +
  `${buybox}${outside}</body></html>`;

const SEE_ALL_BUTTON =
  '<span id="buybox-see-all-buying-choices"><a href="/gp/offer-listing/B0TESTPAGE" title="See All Buying Options">See All Buying Options</a></span>';

describe("the committed pages", () => {
  it("are listed in the manifest", () => {
    const names = manifest.fixtures.map((f) => f.name);
    for (const { name } of CAPTURES) expect(names).toContain(name);
  });

  it("🔴 carry no session value or delivery location", () => {
    const markers = [
      /session-id|session-token|ubid-main|csrf|rsid/i,
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      /x-forwarded-for|cookie|brightdata/i,
      /Delivering to/i,
    ];
    for (const { name } of CAPTURES) {
      const leaks = markers.filter((m) => m.test(raw(name))).map(String);
      expect([name, leaks]).toEqual([name, []]);
    }
  });
});

describe("a buy box offering only 'See All Buying Options'", () => {
  it.each([SEE_ALL_A, SEE_ALL_B])(
    "reads %s as a page with no price and no stock figure",
    (name) => {
      const capture = CAPTURES.find((c) => c.name === name);
      expect(readListingPage(raw(name))).toEqual({
        kind: "page",
        page: {
          pageItemId: capture?.asin,
          barcode: capture?.barcode,
          additionalBarcodes: [],
          priceCents: null,
          inStock: null,
          category: MOTHERBOARDS,
        },
      });
    },
  );

  it("🔴 does not count the button when it is not in the buy box", () => {
    const outside = readListingPage(
      pageWith(
        '<div id="buybox"><div>nothing here</div></div>',
        SEE_ALL_BUTTON,
      ),
    );
    expect(outside.kind).toBe("unreadable-offer");
    // CONTROL: the same button inside the buy box is a reading.
    const inside = readListingPage(
      pageWith(`<div id="buybox"><div>${SEE_ALL_BUTTON}</div></div>`),
    );
    expect(inside.kind).toBe("page");
  });
});

describe("a buy box saying 'Currently unavailable'", () => {
  it("reads the captured page as a page, out of stock, with no price", () => {
    expect(readListingPage(raw(UNAVAILABLE))).toEqual({
      kind: "page",
      page: {
        pageItemId: "B0D2V4VH2C",
        barcode: "889523042793",
        additionalBarcodes: [],
        priceCents: null,
        inStock: false,
        category: MOTHERBOARDS,
      },
    });
  });

  it("🔴 does not take the phrase from anywhere but the buy box", () => {
    const elsewhere = readListingPage(
      pageWith(
        '<div id="buybox"><div>nothing here</div></div>',
        '<div id="outOfStock"><span>Currently unavailable.</span></div>',
      ),
    );
    expect(elsewhere.kind).toBe("unreadable-offer");
    // CONTROL: the same box inside the buy box is a reading.
    const inside = readListingPage(
      pageWith(
        '<div id="buybox"><div id="outOfStock"><span>Currently unavailable.</span></div></div>',
      ),
    );
    expect(inside).toMatchObject({ kind: "page", page: { inStock: false } });
  });
});

describe("🔴 a button beside offer evidence is a buy box that moved, not no offer", () => {
  const ADD_TO_CART =
    '<input type="submit" id="add-to-cart-button" name="submit.add-to-cart" value="Add to Cart">';
  const MOVED_PRICE =
    '<span class="a-price"><span class="a-offscreen">$199.99</span></span>';
  const BUY_NOW = '<input type="submit" id="buy-now-button">';
  const inBox = (inner: string): string =>
    pageWith(`<div id="buybox"><div>${SEE_ALL_BUTTON}${inner}</div></div>`);
  const inRow = (inner: string): string =>
    pageWith(
      `<div id="buybox"><div data-a-accordion-row-name="x">${SEE_ALL_BUTTON}${inner}</div></div>`,
    );

  it.each([
    ["moved price markup", MOVED_PRICE],
    ["an Add to Cart button", ADD_TO_CART],
    ["a Buy Now button", BUY_NOW],
  ])(
    "the button beside %s is unreadable, with or without rows",
    (_n, inner) => {
      expect(readListingPage(inBox(inner)).kind).toBe("unreadable-offer");
      expect(readListingPage(inRow(inner)).kind).toBe("unreadable-offer");
    },
  );

  it("CONTROL: the button alone is a reading, with or without rows", () => {
    expect(readListingPage(inBox("")).kind).toBe("page");
    expect(readListingPage(inRow("")).kind).toBe("page");
  });

  it("'Currently unavailable' beside offer evidence is unreadable too", () => {
    const unavailable =
      '<div id="outOfStock"><span>Currently unavailable.</span></div>';
    expect(
      readListingPage(
        pageWith(`<div id="buybox">${unavailable}${ADD_TO_CART}</div>`),
      ).kind,
    ).toBe("unreadable-offer");
    // CONTROL: the box alone is out of stock.
    expect(
      readListingPage(pageWith(`<div id="buybox">${unavailable}</div>`)),
    ).toMatchObject({ kind: "page", page: { inStock: false } });
  });
});

describe("what still fails", () => {
  it("an in-stock offer with no readable price", () => {
    const page = pageWith(
      '<div id="buybox"><div data-a-accordion-row-name="x">' +
        '<span class="primary-availability-message"> In Stock </span></div></div>',
    );
    expect(readListingPage(page).kind).toBe("unreadable-offer");
  });

  it("a buy box with neither figure and nothing saying there is no offer", () => {
    const page = pageWith('<div id="buybox"><div>Add to cart</div></div>');
    expect(readListingPage(page)).toEqual({
      kind: "unreadable-offer",
      detail: "the featured offer shows neither a price nor an availability",
    });
  });
});
