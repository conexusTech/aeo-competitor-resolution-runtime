import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type { ListingReader, RetailerAdapter } from "../src/adapters/types.js";
import type { CategoryReading } from "../src/adapters/types.js";
import { settleWalk, walkCategory } from "../src/category-walk.js";
import type { Fetcher } from "../src/fetcher/types.js";
import { readListing } from "../src/read-run.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * 🔴 **A price in another currency is not a dollar price.** Asked for with no
 * country, one Newegg search of 2026-12-24 was answered by Newegg Thailand, and
 * a $454 processor was filed at $18,791.86: its price in baht. A page saying it
 * is another country's shop, or priced in another currency, is one nobody read.
 *
 * ⚠️ Two real pages, distilled. The statements put on the others are made up,
 * in the form all 316 saved Newegg pages and 398 Amazon ones carry them, and
 * Best Buy's, B&H's and Costco's whole pages theirs: their distilled pages
 * state no currency.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const THAILAND = raw("newegg-search-thailand");
const NEW_ZEALAND = raw("newegg-pdp-new-zealand");

/** What every reader makes of a store's pages, each saying `statement`. */
const readAll = (
  adapter: RetailerAdapter & ListingReader & CategoryReading,
  [search, product, category]: readonly [string, string, string],
  statement: string,
) => ({
  search: adapter.parseSearchResults(statement + raw(search)),
  product: adapter.parseProductPage(statement + raw(product)),
  daily: adapter.readListingPage(statement + raw(product)),
  category: adapter.categoryReader?.readCategoryPage(
    statement + raw(category),
    1,
  ),
});
const unread = (why: string) => ({
  search: null,
  product: null,
  daily: { kind: "not-a-product-page", detail: why },
  category: { kind: "not-a-category-page", detail: why },
});

describe("Newegg", () => {
  const PAGES = [
    "search-many-results",
    "pdp-barcode-12",
    "newegg-category-desktop-memory-p1",
  ] as const;
  const shop = (state: unknown): string =>
    `<script>window.__neweggState__ = ${JSON.stringify(state)};</script>`;
  const stating = (alpha3: string, currencyCode: string): string =>
    shop({ country: { alpha3 }, currency: { currencyCode } });
  const today = readAll(neweggAdapter, PAGES, "");

  it("🔴 Thailand's answer to a search, and New Zealand's page, are pages nobody read", () => {
    expect(manifest.fixtures.map((f) => f.name)).toEqual(
      expect.arrayContaining([
        "newegg-search-thailand",
        "newegg-pdp-new-zealand",
      ]),
    );
    expect(neweggAdapter.parseSearchResults(THAILAND)).toBeNull();
    expect(neweggAdapter.parseProductPage(NEW_ZEALAND)).toBeNull();
    expect(neweggAdapter.readListingPage(NEW_ZEALAND)).toEqual({
      kind: "not-a-product-page",
      detail: "not Newegg's US shop in dollars: NZL, NZD",
    });

    // CONTROL: said to be the US shop's, the same bodies are read, and priced.
    const asUs = (html: string): string =>
      html
        .replace(/"(?:THA|NZL)"/g, '"USA"')
        .replace(/"(?:THB|NZD)"/g, '"USD"');
    expect(neweggAdapter.parseSearchResults(asUs(THAILAND))).toMatchObject([
      { model: "100-100001973WOF", priceCents: 1_879_186 },
    ]);
    expect(neweggAdapter.readListingPage(asUs(NEW_ZEALAND))).toMatchObject({
      kind: "page",
      page: { priceCents: 9_999_900 },
    });
  });

  it.each([
    ["THA", "THB"],
    ["CAN", "USD"],
    ["USA", "CAD"],
  ])("🔴 a page of %s, in %s, is read as nothing at all", (country, money) => {
    const why = `not Newegg's US shop in dollars: ${country}, ${money}`;
    expect(readAll(neweggAdapter, PAGES, stating(country, money))).toEqual(
      unread(why),
    );
  });

  it.each([
    ["the US shop's", stating("USA", "USD")],
    ["one naming neither", shop({ user: {}, country: null })],
    [
      "one whose statement cannot be read",
      "window.__neweggState__ = {</script>",
    ],
  ])("%s is read as before", (_, statement) => {
    expect(today.search).not.toBeNull();
    expect(today.product).not.toBeNull();
    expect(today.daily.kind).toBe("page");
    expect(today.category?.kind).toBe("page");
    expect(readAll(neweggAdapter, PAGES, statement)).toEqual(today);
  });

  const answering = (body: string): Fetcher => ({
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch: (url) => Promise.resolve({ url, body, cached: false, attempts: 1 }),
  });
  const now = () => new Date("2026-12-24T06:00:00.000Z");
  const LISTING = {
    listingId: "00000000-0000-4000-8000-000000000001",
    itemId: "N82E16820982179",
    url: "https://www.newegg.com/p/N82E16820982179",
  };

  it("🔴 a daily read of one is a failed reading, with no price and no barcode", async () => {
    const reading = await readListing(
      LISTING,
      neweggAdapter,
      answering(NEW_ZEALAND),
      now,
    );
    expect(reading).toMatchObject({
      pageFound: null,
      barcode: null,
      priceCents: null,
    });
    expect(reading.failure).toMatch(/^not-a-product-page: .*NZL, NZD/);
  });

  it("🔴 a category walk that meets one prices nothing, and its listings are read from their own pages", async () => {
    const category = {
      categoryId: "00000000-0000-4000-8000-000000000002",
      url: "https://www.newegg.com/Desktop-Memory/SubCategory/ID-147",
      kind: "walk" as const,
      lastPage: null,
      listings: [LISTING],
    };
    const walk = await walkCategory(category, neweggAdapter.categoryReader, {
      fetcher: answering(stating("NZL", "NZD") + raw(PAGES[2])),
      hosts: neweggAdapter.hosts,
      profile: neweggAdapter.fetchProfile,
      now,
      rereadDelaysMs: [],
      takeReread: () => false,
      takePage: () => true,
      wait: () => Promise.resolve(),
      shouldStop: () => false,
    });
    expect(walk?.report).toMatchObject({ status: "failed", pagesRead: 0 });
    expect(walk?.report.error).toMatch(/NZL, NZD/);
    expect(walk && settleWalk(category, walk)).toEqual({
      priced: [],
      fallback: [LISTING],
    });
  });
});

describe("Amazon", () => {
  const PAGES = [
    "amazon-search-results",
    "amazon-pdp-265kf-upc",
    "amazon-grid-desktop-memory-p1",
  ] as const;
  const stating = (code: string): string =>
    `<script>{"countryCode":"us"},"currencyInfo":{"code":"${code}","x":""}</script>`;
  const today = readAll(amazonAdapter, PAGES, "");

  it("🔴 a page priced in another currency is read as nothing at all", () => {
    expect(readAll(amazonAdapter, PAGES, stating("THB"))).toEqual(
      unread("priced in THB, not in dollars"),
    );
  });

  it("one priced in dollars is read as before", () => {
    expect(today.search).not.toBeNull();
    expect(today.product).not.toBeNull();
    expect(today.daily.kind).toBe("page");
    expect(today.category?.kind).toBe("page");
    expect(readAll(amazonAdapter, PAGES, stating("USD"))).toEqual(today);
  });
});

/** A real page with `statement` put just inside `at`, where its store states it. */
const stating = (name: string, at: string, statement: string): string => {
  const html = raw(name);
  expect(html).toContain(at);
  return html.replace(at, at + statement);
};
const bhShop = (name: string, code: string): string =>
  stating(
    name,
    'data-data="{',
    `&quot;UserStore&quot;:{&quot;state&quot;:{&quot;user&quot;:{&quot;currencyCode&quot;:&quot;${code}&quot;}}},`,
  );

describe.each([
  [
    "Best Buy, by its page's offer",
    bestbuyAdapter,
    "bestbuy-pdp-m310",
    (code: string) =>
      stating("bestbuy-pdp-m310", '"offers":[{', `"priceCurrency":"${code}",`),
  ],
  [
    "B&H, by its shop",
    bhAdapter,
    "bh-pdp-m310",
    (code: string) => bhShop("bh-pdp-m310", code),
  ],
  [
    "B&H, by its page's offer",
    bhAdapter,
    "bh-pdp-m310",
    (code: string) =>
      stating(
        "bh-pdp-m310",
        '<script type="application/ld+json">{"@type":"Product",',
        `"offers":{"priceCurrency":"${code}"},`,
      ),
  ],
  [
    "Costco, by its page's price",
    costcoAdapter,
    "costco-pdp-sl900uc",
    (code: string) =>
      stating(
        "costco-pdp-sl900uc",
        '\\"displayPrice\\":{',
        `\\"currency\\":\\"${code}\\",`,
      ),
  ],
  [
    "Costco, by its page's offer",
    costcoAdapter,
    "costco-pdp-sl900uc",
    (code: string) =>
      stating("costco-pdp-sl900uc", '"offers":{', `"priceCurrency":"${code}",`),
  ],
])("%s", (_, adapter, name, saying) => {
  it("🔴 a product page priced in another currency is one nobody read", () => {
    const html = saying("CAD");
    expect(adapter.parseProductPage(html)).toBeNull();
    expect(adapter.readListingPage(html)).toEqual({
      kind: "not-a-product-page",
      detail: "priced in CAD, not in dollars",
    });
  });

  it("one priced in dollars is read as before", () => {
    const html = saying("USD");
    const today = raw(name);
    expect(adapter.parseProductPage(today)).not.toBeNull();
    expect(adapter.parseProductPage(html)).toEqual(
      adapter.parseProductPage(today),
    );
    expect(adapter.readListingPage(html)).toEqual(
      adapter.readListingPage(today),
    );
  });
});

describe("B&H's results, category and discontinued-item pages", () => {
  const SEARCH = "bh-search-upc-m310";
  const CATEGORY = "bh-category-mice-p1";
  const GONE = "bh-search-discontinued-sdsquab-128g-an";

  it("🔴 priced in another currency, each is a page nobody read", () => {
    expect(bhAdapter.parseSearchResults(bhShop(SEARCH, "CAD"))).toBeNull();
    expect(
      bhAdapter.categoryReader?.readCategoryPage(bhShop(CATEGORY, "CAD"), 1),
    ).toEqual({
      kind: "not-a-category-page",
      detail: "priced in CAD, not in dollars",
    });
    // Nor does it say the listing is no longer sold.
    const gone = bhShop(GONE, "CAD");
    expect(bhAdapter.parseSearchResults(gone)).toBeNull();
    expect(bhAdapter.isNoLongerSoldPage?.(gone)).toBe(false);
    expect(bhAdapter.readListingPage(gone)).toEqual({
      kind: "not-a-product-page",
      detail: "priced in CAD, not in dollars",
    });
  });

  it("priced in dollars, each is read as before", () => {
    for (const name of [SEARCH, GONE]) {
      expect(bhAdapter.parseSearchResults(bhShop(name, "USD"))).toEqual(
        bhAdapter.parseSearchResults(raw(name)),
      );
    }
    expect(
      bhAdapter.categoryReader?.readCategoryPage(bhShop(CATEGORY, "USD"), 1),
    ).toEqual(bhAdapter.categoryReader?.readCategoryPage(raw(CATEGORY), 1));
    expect(bhAdapter.isNoLongerSoldPage?.(bhShop(GONE, "USD"))).toBe(true);
  });
});
