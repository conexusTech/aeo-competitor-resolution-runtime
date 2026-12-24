import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  bhAdapter,
  parseProductPage,
  parseSearchResults,
  readListingPage,
} from "../src/adapters/bh.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  RetailerAdapter,
} from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import { READ_FAILURE, readListing } from "../src/read-run.js";
import { DEFAULT_OPTIONS, resolveItem } from "../src/resolve.js";

/**
 * B&H's discontinued-item page (`bh-reads-discontinued-items`).
 *
 * 🔴 **Measured in production on 2026-12-21: about 7% of B&H items ended in
 * `error` and were retried every run**, all from one B&H behaviour. When B&H
 * stops selling an item it serves a page saying so — "No Longer Available",
 * with a suggested replacement — in place of a results list for an exact
 * part-number search, and in place of the product page at the item's own url.
 * Both were read as pages nobody answered.
 *
 * 🔑 Every B&H page here is a real capture, distilled
 * (`scripts/distil-bh.mjs`). The two one-marker pages are the real
 * discontinued page with one marker removed, built where they are used.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const SEARCH_DISCONTINUED = raw("bh-search-discontinued-sdsquab-128g-an");
const PDP_DISCONTINUED = raw("bh-pdp-discontinued-ct2000t705ssd5");
const SEARCH_T705 = raw("bh-search-mfr-ct2000t705ssd5");
const NO_RESULTS = raw("bh-search-no-results-cf-08lb");
const SEARCH_TEXT_M310 = raw("bh-search-text-m310");
const PDP_M310 = raw("bh-pdp-m310");
const PDP_Z623 = raw("bh-pdp-z623-discontinued");
/** The investigation's replacement page, distilled before its block was kept. */
const PDP_REPLACEMENT = raw("bh-pdp-replacement");
const REFUSAL =
  "<html><head><title>Access Denied</title></head><body></body></html>";

/**
 * The discontinued page with only its status line, no block marker — the
 * shape a results page shows on a discontinued card (the raw T705 results
 * page renders that line; its distilled fixture keeps only the state).
 */
const STATUS_ONLY = PDP_DISCONTINUED.replace(
  'data-selenium="discontinuedItem"',
  'data-selenium="productItem"',
);
/** The discontinued page with only its block: the status says something else. */
const BLOCK_ONLY = PDP_DISCONTINUED.replace("No Longer Available", "In Stock");
/** The discontinued page's whole marking, as it renders. */
const DISCONTINUED_MARKUP =
  '<div data-selenium="discontinuedItem"><span data-selenium="stockStatus">No Longer Available</span></div>';
/** The block and its status, further apart than any capture puts them. */
const STATUS_FAR_FROM_BLOCK = PDP_DISCONTINUED.replace(
  '<div data-selenium="discontinuedItem">',
  `<div data-selenium="discontinuedItem"><span>${"x".repeat(2_100)}</span>`,
);
/** A page carrying its own item AND the discontinued marking. */
const withMarking = (page: string): string =>
  page.replace("</body>", `${DISCONTINUED_MARKUP}</body>`);

const noLongerSold = (html: string): boolean =>
  bhAdapter.isNoLongerSoldPage?.(html) ?? false;

describe("B&H's discontinued-item page, read by the adapter", () => {
  it("🔴 the fixtures are what they claim: the block and its status, no product", () => {
    for (const page of [SEARCH_DISCONTINUED, PDP_DISCONTINUED]) {
      expect(page).toContain('data-selenium="discontinuedItem"');
      expect(page).toContain("No Longer Available");
    }
    expect(STATUS_ONLY).not.toContain('data-selenium="discontinuedItem"');
    expect(BLOCK_ONLY).not.toContain("No Longer Available");
  });

  it("🔴 a search answered with it is answered, with no candidates", () => {
    expect(parseSearchResults(SEARCH_DISCONTINUED)).toEqual([]);
    expect(parseSearchResults(PDP_DISCONTINUED)).toEqual([]);
  });

  it("🔴 a product url answered with it says its listing is no longer sold", () => {
    expect(noLongerSold(PDP_DISCONTINUED)).toBe(true);
    expect(noLongerSold(SEARCH_DISCONTINUED)).toBe(true);
    // Still not a product page: nothing on it is the listing's.
    expect(parseProductPage(PDP_DISCONTINUED)).toBeNull();
  });

  it("🔴 a watched listing whose page is now it is gone", () => {
    expect(readListingPage(PDP_DISCONTINUED)).toEqual({
      kind: "gone",
      detail: "B&H's discontinued-item page: No Longer Available",
    });
  });

  it("CONTROL: a body with only one of the two markers is read as today", () => {
    for (const page of [STATUS_ONLY, BLOCK_ONLY]) {
      expect(parseSearchResults(page)).toBeNull();
      expect(noLongerSold(page)).toBe(false);
      expect(readListingPage(page).kind).toBe("not-a-product-page");
    }
  });

  it("🔴 the block's status further than 2,000 characters away is not its own", () => {
    expect(STATUS_FAR_FROM_BLOCK).toContain(DISCONTINUED_MARKUP.slice(0, 32));
    expect(STATUS_FAR_FROM_BLOCK).toContain("No Longer Available");
    expect(parseSearchResults(STATUS_FAR_FROM_BLOCK)).toBeNull();
    expect(noLongerSold(STATUS_FAR_FROM_BLOCK)).toBe(false);
    expect(readListingPage(STATUS_FAR_FROM_BLOCK).kind).toBe(
      "not-a-product-page",
    );
  });

  it("🔴 a page still carrying its item wins over the marking (SYNTHETIC)", () => {
    const m310 = withMarking(PDP_M310);
    expect(m310).toContain(DISCONTINUED_MARKUP);
    expect(noLongerSold(m310)).toBe(false);
    expect(readListingPage(m310)).toEqual(readListingPage(PDP_M310));
    expect(readListingPage(m310)).toMatchObject({
      kind: "page",
      page: { pageItemId: "731610", priceCents: 2299 },
    });
    const t705 = withMarking(SEARCH_T705);
    expect(t705).toContain(DISCONTINUED_MARKUP);
    expect(parseSearchResults(t705)).toEqual(parseSearchResults(SEARCH_T705));
    expect(parseSearchResults(t705)).toHaveLength(7);
  });

  it("CONTROL: refusals, empty bodies and the old replacement page stay unanswered", () => {
    for (const page of [REFUSAL, "", PDP_REPLACEMENT]) {
      expect(parseSearchResults(page)).toBeNull();
      expect(parseProductPage(page)).toBeNull();
      expect(noLongerSold(page)).toBe(false);
      expect(readListingPage(page).kind).toBe("not-a-product-page");
    }
  });

  it("CONTROL: ordinary results, no-results and product pages are read as today", () => {
    expect(parseSearchResults(NO_RESULTS)).toEqual([]);
    expect(parseSearchResults(SEARCH_TEXT_M310)?.length).toBeGreaterThan(0);
    // A results page whose state lists a discontinued card (NO_LONGER_AVAILABLE)
    // is still a results page, and that card is still a card.
    const t705 = parseSearchResults(SEARCH_T705);
    expect(t705?.map((c) => c.itemId)).toEqual([
      "1810944",
      "1949511",
      "1726550",
      "1876000",
      "1876001",
      "1949504",
      "1870768",
    ]);
    expect(t705?.[0]).toMatchObject({
      model: "CT2000T705SSD5",
      priceCents: null,
      inStock: false,
    });
    for (const page of [NO_RESULTS, SEARCH_T705, PDP_M310, PDP_Z623]) {
      expect(noLongerSold(page)).toBe(false);
    }
    expect(readListingPage(PDP_M310).kind).toBe("page");
    // A discontinued item whose page still carries its product: a page, and
    // still a listing for a person (`DISCONTINUED_NO_UPC`), never ruled out.
    expect(readListingPage(PDP_Z623).kind).toBe("page");
    expect(parseProductPage(PDP_Z623)?.unverifiableReason).toBe(
      "discontinued at B&H, no UPC published",
    );
  });
});

describe("a read of a watched B&H listing B&H has discontinued", () => {
  it("🔴 is the page gone, never a failed reading", async () => {
    const url =
      "https://www.bhphotovideo.com/c/product/1810944-REG/crucial_ct2000t705ssd5_2tb_t705_nvme_pcie.html";
    const fetcher: Fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch: (asked) =>
        Promise.resolve({
          url: asked,
          body: PDP_DISCONTINUED,
          cached: false,
          attempts: 1,
        }),
    };
    const reading = await readListing(
      { itemId: "1810944", url },
      bhAdapter,
      fetcher,
      () => new Date("2026-12-21T06:00:00Z"),
    );
    expect(reading).toMatchObject({
      itemId: "1810944",
      pageFound: false,
      pageItemId: null,
      barcode: null,
      priceCents: null,
      inStock: null,
    });
    expect(reading.failure?.startsWith(`${READ_FAILURE.notFound}: `)).toBe(
      true,
    );
  });
});

/** Serves every B&H search by `search(query)`, other pages by url. */
class BhPages implements Fetcher {
  liveRequestCount = 0;
  get pagesDelivered(): number {
    return this.liveRequestCount;
  }
  readonly asked: string[] = [];
  constructor(
    private readonly search: (query: string) => string,
    private readonly byUrl: Readonly<Record<string, string>>,
  ) {}
  fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    this.liveRequestCount++;
    const prefix = bhAdapter.buildSearchUrl("");
    const body = url.startsWith(prefix)
      ? this.search(decodeURIComponent(url.slice(prefix.length)))
      : this.byUrl[url];
    if (body === undefined) {
      return Promise.reject(new FetchFailed(url, 502, null, 1));
    }
    return Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
}

const CATALOGUE_URL = "https://client.test/p/SKU-1";
const catalogue = (mpn: string, brand: string): string =>
  `<script type="application/ld+json">${JSON.stringify({
    "@type": "Product",
    sku: "SKU-1",
    mpn,
    brand: { "@type": "Brand", name: brand },
  })}</script>`;
const WITH_CATALOGUE = {
  ...DEFAULT_OPTIONS,
  clientCatalogueUrlTemplate: "https://client.test/p/{sku}",
};

describe("resolving an item B&H no longer sells", () => {
  it("🔴 a part-number search landing on the discontinued page is answered: not carried, no error", async () => {
    const fetcher = new BhPages(
      (q) => (q.includes("SDSQUAB") ? SEARCH_DISCONTINUED : NO_RESULTS),
      { [CATALOGUE_URL]: catalogue("SDSQUAB-128G-AN", "SanDisk") },
    );
    const r = await resolveItem(
      { barcode: "619659184957", clientSku: "SKU-1" },
      bhAdapter,
      fetcher,
      WITH_CATALOGUE,
    );
    expect(r.queriesTried).toContain("SDSQUAB-128G-AN");
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
    expect(r.searchesNotResultsPage).toBe(0);
    expect(r.searchesUnfetched).toBe(0);
    expect(r.probes).toBe(0);
    expect(r.match).toBeNull();
  });

  it("🔴 the item's own listing serving the discontinued page rules it out: not carried, no error, no proposal", async () => {
    const t705 = parseSearchResults(SEARCH_T705)?.[0];
    if (t705 === undefined) throw new Error("fixture has moved");
    const fetcher = new BhPages(
      (q) => (q.includes("CT2000T705") ? SEARCH_T705 : NO_RESULTS),
      {
        [CATALOGUE_URL]: catalogue("CT2000T705SSD5", "Crucial"),
        [t705.url]: PDP_DISCONTINUED,
      },
    );
    const r = await resolveItem(
      { barcode: "649528940309", clientSku: "SKU-1" },
      bhAdapter,
      fetcher,
      WITH_CATALOGUE,
    );
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
    expect(r.probesUnanswered).toBe(0);
    expect(r.match).toBeNull();
    expect(r.alternatives).toEqual([]);
    // Bought once, and never again to "read the best candidate once more".
    expect(r.probes).toBe(1);
    expect(fetcher.asked.filter((u) => u === t705.url)).toHaveLength(1);
  });
});

/** The seam on its own, with a retailer double. */
describe("a probe answered by a page saying the listing is no longer sold", () => {
  const BARCODE = "812348010548";
  const GONE = "GONE";
  const card = (id: string): ParsedCandidate => ({
    itemId: id,
    url: `https://r.test/p/${id}`,
    model: "CF-08LB",
    title: "Kingwin CF-08LB 80mm Fan",
    brand: "Kingwin",
    priceCents: 899,
    inStock: true,
    isFirstParty: true,
    sellerName: null,
    imageUrl: null,
    partialMatch: false,
  });
  const page = (barcode: string | null): ParsedProduct => ({
    barcode,
    additionalBarcodes: [],
    priceCents: 899,
    inStock: true,
    title: null,
    sellerName: null,
    isFirstParty: null,
    unverifiableReason: null,
    category: null,
  });

  /** Search answers `ids`; each listing's page is `pages[id]`, or "gone". */
  function retailer(
    ids: readonly string[],
    pages: Readonly<Record<string, ParsedProduct | typeof GONE>>,
    barcodeIsSearchable = false,
  ): { adapter: RetailerAdapter; fetcher: Fetcher & { asked: string[] } } {
    const adapter: RetailerAdapter = {
      slug: "fake",
      querySupport: {
        maxNumericQueryDigits: null,
        barcodeIsSearchable,
        partNumberNeedsBrand: false,
        partNumberPunctuationMatters: false,
      },
      pacing: { pagesAtOnce: 3 },
      fetchProfile: { country: null, timeoutMs: null },
      maxProbes: 3,
      productIndex: null,
      hosts: ["r.test"],
      buildSearchUrl: (q) => `https://r.test/s?q=${encodeURIComponent(q)}`,
      parseSearchResults: () => ids.map(card),
      parseProductPage: (html) => {
        const found = pages[html.replace(/^page:/, "")];
        return found === undefined || found === GONE ? null : found;
      },
      isNoLongerSoldPage: (html) => pages[html.replace(/^page:/, "")] === GONE,
    };
    const asked: string[] = [];
    const fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      asked,
      fetch(url: string): Promise<FetchResult> {
        asked.push(url);
        const id = /\/p\/([^/]+)$/.exec(url)?.[1];
        const body = url.includes("google.com")
          ? `<h3>Kingwin CF-08LB Fan</h3><h3>Kingwin CF-08LB 80mm</h3><p>CF-08LB CF-08LB</p>`
          : id === undefined
            ? `search:${url}`
            : `page:${id}`;
        return Promise.resolve({ url, body, cached: false, attempts: 1 });
      },
    };
    return { adapter, fetcher };
  }
  const request = { barcode: BARCODE, clientSku: "SKU-1" };

  it("🔴 rules out the only candidate: not carried, no failure, never unverifiable", async () => {
    const { adapter, fetcher } = retailer(["A"], { A: GONE });
    const r = await resolveItem(request, adapter, fetcher);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
    expect(r.probesUnanswered).toBe(0);
    expect(r.match).toBeNull();
    expect(fetcher.asked.filter((u) => u.endsWith("/p/A"))).toHaveLength(1);
  });

  it("🔴 is never offered as an alternative to the listing that verifies", async () => {
    const { adapter, fetcher } = retailer(["A", "B"], {
      A: GONE,
      B: page(BARCODE),
    });
    const r = await resolveItem(request, adapter, fetcher);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B");
    expect(r.alternatives.map((a) => a.itemId)).not.toContain("A");
  });

  it("🔴 found by the barcode search, it is never bought again by the searches after", async () => {
    const { adapter, fetcher } = retailer(["A"], { A: GONE }, true);
    const r = await resolveItem(request, adapter, fetcher);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
    expect(r.queriesTried.length).toBeGreaterThan(1);
    expect(fetcher.asked.filter((u) => u.endsWith("/p/A"))).toHaveLength(1);
  });

  it("CONTROL: a real page publishing no barcode beside it still goes to a person", async () => {
    const { adapter, fetcher } = retailer(["A", "B"], {
      A: GONE,
      B: page(null),
    });
    const r = await resolveItem(request, adapter, fetcher);
    expect(r.outcome).toBe("unverifiable");
    expect(r.match?.itemId).toBe("B");
  });
});
