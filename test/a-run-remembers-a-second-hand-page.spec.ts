import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import type {
  ParsedCandidate,
  RetailerAdapter,
} from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import type { ResolveRequest } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **A run remembered a page's barcodes and forgot that it said "(Renewed)".**
 * Where only the listing's own page says so, the next reader of that memory, the
 * item's own retry or a later item, proved the listing with its card's price.
 *
 * ⚠️ Real pages of new listings, retitled, and read by the real parsers. The
 * search results are given: no such pair of cards was captured.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const REFURB_CENTS = 23349;
const NEW_CENTS = 33999;
const OTHER_UPC = "036000291452";

interface Shop {
  readonly adapter: RetailerAdapter;
  readonly item: ResolveRequest;
  readonly url: (id: string) => string;
  /** The page of a listing publishing the item's barcode. */
  readonly page: string;
  readonly secondHandPage: string;
}

const BESTBUY_PAGE = raw("bestbuy-pdp-m310").replaceAll("16.99", "339.99");
const AMAZON_PAGE = raw("amazon-pdp-265kf-upc");
const SHOPS: readonly [string, Shop][] = [
  [
    "Best Buy",
    {
      adapter: bestbuyAdapter,
      item: {
        barcode: "097855066237",
        clientSku: "SKU-1",
        partNumber: "910-001675",
        brand: "Logitech",
      },
      url: (id) => `https://www.bestbuy.com/product/x/AAAA/sku/${id}`,
      page: BESTBUY_PAGE,
      secondHandPage: BESTBUY_PAGE.replaceAll(
        "Logitech - M310",
        "Logitech - Refurbished Excellent - M310",
      ),
    },
  ],
  [
    "Amazon",
    {
      adapter: amazonAdapter,
      item: {
        barcode: "735858550444",
        clientSku: "SKU-1",
        partNumber: "BX80768265KF",
        brand: "Intel",
      },
      url: (id) => `https://www.amazon.com/dp/${id}`,
      page: AMAZON_PAGE,
      secondHandPage: AMAZON_PAGE.replace(
        "Intel Core Ultra 7",
        "(Renewed) Intel Core Ultra 7",
      ),
    },
  ],
];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "remembers-second-hand-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Runs `items`, one at a time, against the cards each barcode search returns and
 * each listing's answers in turn, `null` a page that fails and the last repeating.
 */
async function run(
  shop: Shop,
  results: Readonly<Record<string, readonly ParsedCandidate[]>>,
  pages: Readonly<Record<string, readonly (string | null)[]>>,
  items: readonly ResolveRequest[] = [shop.item],
) {
  const asked: string[] = [];
  const times = (id: string): number =>
    asked.filter((u) => u === shop.url(id)).length;
  const fetcher: Fetcher = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch: (url): Promise<FetchResult> => {
      asked.push(url);
      const id = Object.keys(pages).find((p) => shop.url(p) === url);
      const answers = id === undefined ? [url] : (pages[id] ?? []);
      const n = id === undefined ? 1 : times(id);
      const body = answers[Math.min(n, answers.length) - 1] ?? null;
      return body === null
        ? Promise.reject(new FetchFailed(url, undefined, null, 1))
        : Promise.resolve({ url, body, cached: false, attempts: 1 });
    },
  };
  const resolutions = await runList(
    items,
    {
      ...shop.adapter,
      buildSearchUrl: (q) => `https://search.test/${q}`,
      parseSearchResults: (body) => [
        ...(results[body.split("/")[3] ?? ""] ?? []),
      ],
    },
    fetcher,
    { ...RUN_DEFAULTS, concurrency: 1, runDir: dir },
  );
  return { r: resolutions.at(-1), times };
}

describe.each(SHOPS)(
  "at %s, a listing only its own page calls second-hand",
  (_, shop) => {
    const { barcode, partNumber, brand } = shop.item;
    const card = (id: string, priceCents: number): ParsedCandidate => ({
      itemId: id,
      url: shop.url(id),
      title: `${brand ?? ""} ${partNumber ?? ""}`,
      brand: brand ?? null,
      model: null,
      priceCents,
      inStock: true,
      isFirstParty: null,
      sellerName: null,
      imageUrl: null,
      partialMatch: false,
    });
    const UNMARKED = card("UNMARKED", REFURB_CENTS);
    const FRESH = card("FRESH", NEW_CENTS);
    const disagrees = shop.page.replaceAll(barcode, OTHER_UPC);
    /** Another item of the list, whose search found the unmarked listing first. */
    const EARLIER: ResolveRequest = { barcode: OTHER_UPC, clientSku: "SKU-0" };

    it("the pages are what they say", () => {
      for (const [page, title] of [
        [shop.page, /^(?!.*(?:Refurb|Renewed))/],
        [shop.secondHandPage, /Refurbished|Renewed/],
      ] as const) {
        const parsed = shop.adapter.parseProductPage(page);
        expect(parsed?.barcode).toBe(barcode);
        expect(parsed?.title).toMatch(title);
      }
    });

    it("🔴 is not proven by the retry: the new listing is asked for again, and proven", async () => {
      const { r, times } = await run(
        shop,
        { [barcode]: [UNMARKED, FRESH] },
        { UNMARKED: [shop.secondHandPage], FRESH: [null, shop.page] },
      );
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: "FRESH", priceCents: NEW_CENTS },
      });
      expect(times("FRESH")).toBe(2);
    });

    it("🔴 has no price where the retry proves it, the new one having disagreed", async () => {
      const { r } = await run(
        shop,
        { [barcode]: [UNMARKED, FRESH] },
        { UNMARKED: [shop.secondHandPage], FRESH: [null, disagrees] },
      );
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: "UNMARKED", priceCents: null, inStock: null },
      });
    });

    it.each([
      ["first", 1],
      ["last", 3],
    ])(
      "🔴 is proven with no price where its own page failed and then said so, on the %s attempt",
      async (_name, failures) => {
        const answers = Array.from({ length: failures }, () => null);
        const { r, times } = await run(
          shop,
          { [barcode]: [UNMARKED] },
          { UNMARKED: [...answers, shop.secondHandPage] },
        );
        // Proven by the read that said so, and nothing asked after it.
        expect(times("UNMARKED")).toBe(failures + 1);
        expect(r).toMatchObject({
          outcome: "verified",
          failure: null,
          match: { itemId: "UNMARKED", priceCents: null, inStock: null },
        });
      },
    );

    it("🔴 read by an earlier item, still has the new listing opened and proven", async () => {
      const { r, times } = await run(
        shop,
        { [OTHER_UPC]: [UNMARKED], [barcode]: [UNMARKED, FRESH] },
        { UNMARKED: [shop.secondHandPage], FRESH: [shop.page] },
        [EARLIER, shop.item],
      );
      expect(r?.match).toMatchObject({
        itemId: "FRESH",
        priceCents: NEW_CENTS,
      });
      expect(times("UNMARKED")).toBe(1);
    });

    it("🔴 read by an earlier item, is proven with no price and no second read", async () => {
      const { r, times } = await run(
        shop,
        { [OTHER_UPC]: [UNMARKED], [barcode]: [UNMARKED] },
        { UNMARKED: [shop.secondHandPage] },
        [EARLIER, shop.item],
      );
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: "UNMARKED", priceCents: null, inStock: null },
      });
      expect(times("UNMARKED")).toBe(1);
      // The item's own barcode search, and nothing to identify it.
      expect(r?.requests).toBe(1);
    });

    it("🔴 read by an earlier item, is not opened again after the part number's new listing disagrees", async () => {
      const { r, times } = await run(
        shop,
        {
          [OTHER_UPC]: [UNMARKED],
          [`${brand ?? ""} ${partNumber ?? ""}`]: [UNMARKED, FRESH],
        },
        { UNMARKED: [shop.secondHandPage], FRESH: [disagrees] },
        [EARLIER, shop.item],
      );
      expect(r?.match).toMatchObject({ itemId: "UNMARKED", priceCents: null });
      expect([times("FRESH"), times("UNMARKED")]).toEqual([1, 1]);
    });

    it("🔴 read by an earlier item and another product's, takes no page from the new ones", async () => {
      const SECOND = card("SECOND", NEW_CENTS);
      const { r } = await run(
        shop,
        { [OTHER_UPC]: [UNMARKED], [barcode]: [UNMARKED, SECOND, FRESH] },
        {
          UNMARKED: [shop.secondHandPage.replaceAll(barcode, "012345678905")],
          SECOND: [disagrees],
          FRESH: [shop.page],
        },
        [EARLIER, shop.item],
      );
      expect(r?.match).toMatchObject({
        itemId: "FRESH",
        priceCents: NEW_CENTS,
      });
      // The barcode search and its two pages, both of them new listings'.
      expect(r?.requests).toBe(3);
    });

    it("CONTROL: a new listing read by an earlier item keeps its card's price", async () => {
      const { r, times } = await run(
        shop,
        { [OTHER_UPC]: [FRESH], [barcode]: [FRESH] },
        { FRESH: [shop.page] },
        [EARLIER, shop.item],
      );
      expect(r?.match).toMatchObject({
        itemId: "FRESH",
        priceCents: NEW_CENTS,
      });
      expect(times("FRESH")).toBe(1);
    });
  },
);
