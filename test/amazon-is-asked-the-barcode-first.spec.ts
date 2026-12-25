import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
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
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  type ProbeMemory,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * 🔴 **Amazon answers a barcode search, and the adapter said it did not.**
 *
 * Measured 2026-12-23 against the live site: of 19 products proven on
 * 2026-12-20 and lost on 2026-12-23, `/s?k=<12-digit UPC>` returned the right
 * listing first for 17. The pages here are that measurement's own, distilled.
 *
 * ⚠️ **Amazon sometimes answers a barcode it does not know with 48 unrelated
 * listings.** They prove nothing, and must not reach a person because the
 * barcode search returned them.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const FIXTURES = ["amazon-search-upc-265kf", "amazon-pdp-265kf-upc"] as const;
const NO_RESULTS = raw("amazon-search-no-results");

const CPU: ResolveRequest = {
  barcode: "735858550444",
  clientSku: "681007",
  partNumber: "BX80768265KF",
  brand: "Intel",
};
const OPTIONS = { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null };
const searchUrl = (query: string): string =>
  amazonAdapter.buildSearchUrl(query);
const dp = (asin: string): string => `https://www.amazon.com/dp/${asin}`;

/** Serves pages by url; a search with no page of its own finds nothing. */
class Pages implements Fetcher {
  liveRequestCount = 0;
  get pagesDelivered(): number {
    return this.liveRequestCount;
  }
  readonly asked: string[] = [];
  constructor(private readonly page: (url: string) => string | undefined) {}
  fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    this.liveRequestCount++;
    const body =
      this.page(url) ??
      (url.startsWith("https://www.amazon.com/s?") ? NO_RESULTS : undefined);
    return body === undefined
      ? Promise.reject(new FetchFailed(url, undefined, null, 1))
      : Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
}

// ── Amazon's own markup, for pages no capture was kept of ───────────────

const results = (cards: readonly (readonly [string, string])[]): string =>
  '<span data-component-type="s-search-results"></span>' +
  cards
    .map(
      ([asin, title]) =>
        `<div data-asin="${asin}" data-component-type="s-search-result">` +
        `<h2 aria-label="${title}"></h2></div>`,
    )
    .join("");
const product = (barcode: string | null): string =>
  '<html><body><span id="productTitle">Widget</span><table>' +
  (barcode === null
    ? ""
    : '<tr><th class="prodDetSectionEntry"> UPC </th>' +
      `<td class="prodDetAttrValue"> ${barcode} </td></tr>`) +
  "</table></body></html>";

const UNRELATED = Array.from(
  { length: 48 },
  (_, i) =>
    [`B0UNREL${String(i).padStart(3, "0")}`, `Garden Hose ${i}`] as const,
);
const isUnrelated = (url: string): boolean => url.includes("/dp/B0UNREL");

describe("the committed pages", () => {
  it("are listed in the manifest", () => {
    const names = manifest.fixtures.map((f) => f.name);
    for (const name of FIXTURES) expect(names).toContain(name);
  });
});

describe("Amazon is asked the barcode first", () => {
  it("🔑 proves the 265KF with one search and one page, and identifies nothing", async () => {
    const fetcher = new Pages(
      (url) =>
        ({
          [searchUrl(CPU.barcode)]: raw("amazon-search-upc-265kf"),
          [dp("B0DFK2WHF8")]: raw("amazon-pdp-265kf-upc"),
        })[url],
    );
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);

    expect(fetcher.asked).toEqual([
      "https://www.amazon.com/s?k=735858550444",
      dp("B0DFK2WHF8"),
    ]);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B0DFK2WHF8");
    expect(r.match?.retailerBarcode).toBe("735858550444");
    expect(r.identity).toBeNull();
  });

  it("goes on to the part number when Amazon has no result for the barcode", async () => {
    const fetcher = new Pages(
      (url) =>
        ({
          [searchUrl("Intel BX80768265KF")]: raw("amazon-search-upc-265kf"),
          [dp("B0DFK2WHF8")]: raw("amazon-pdp-265kf-upc"),
        })[url],
    );
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.queriesTried.slice(0, 2)).toEqual([
      CPU.barcode,
      "Intel BX80768265KF",
    ]);
  });
});

describe("a barcode Amazon answers with 48 unrelated listings", () => {
  it.each([
    ["publish another barcode", "036000291452"],
    ["publish no barcode", null],
  ])("🔴 is a clean miss when their pages %s", async (_, barcode) => {
    const fetcher = new Pages((url) =>
      url === searchUrl(CPU.barcode)
        ? results(UNRELATED)
        : isUnrelated(url)
          ? product(barcode)
          : undefined,
    );
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r).toMatchObject({
      outcome: "not-found",
      match: null,
      alternatives: [],
      failure: null,
    });
    // The barcode stage's two pages, and no more: they are not the item's.
    expect(fetcher.asked.filter(isUnrelated)).toHaveLength(2);
  });

  it("🔴 never sends one to a person in place of the listing that names the part number", async () => {
    // The part-number search finds a listing whose title names the part and
    // whose barcode disagrees; the unrelated pages publish none.
    const fetcher = new Pages((url) => {
      if (url === searchUrl(CPU.barcode)) return results(UNRELATED);
      if (url === searchUrl("Intel BX80768265KF"))
        return results([["B0NAMESIT0", "Intel BX80768265KF Processor"]]);
      if (url === dp("B0NAMESIT0")) return product("036000291452");
      return isUnrelated(url) ? product(null) : undefined;
    });
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("unconfirmed");
    expect(r.match?.itemId).toBe("B0NAMESIT0");
    expect(r.alternatives).toEqual([]);
  });

  it("🔴 does not end the part-number searches early", async () => {
    // The brand-scoped query finds 16 other listings; only the bare part
    // number finds the item. 48 + 16 is past the limit that stops a generic
    // query running away, and none of the 48 came from one.
    const others = Array.from(
      { length: 16 },
      (_, i) =>
        [`B0OTHER${String(i).padStart(3, "0")}`, `Desk Lamp ${i}`] as const,
    );
    const fetcher = new Pages((url) => {
      if (url === searchUrl(CPU.barcode)) return results(UNRELATED);
      if (url === searchUrl("Intel BX80768265KF")) return results(others);
      if (url === searchUrl("BX80768265KF"))
        return results([["B0DFK2WHF8", "Intel BX80768265KF Processor"]]);
      if (url === dp("B0DFK2WHF8")) return raw("amazon-pdp-265kf-upc");
      return url.includes("/dp/") ? product(null) : undefined;
    });
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B0DFK2WHF8");
  });

  it("🔴 leaves the item's pages to what the part-number search finds", async () => {
    // The right listing's title names neither the brand nor the part number, so
    // nothing but its place in line gets it opened.
    const fetcher = new Pages((url) => {
      if (url === searchUrl(CPU.barcode)) return results(UNRELATED);
      if (url === searchUrl("Intel BX80768265KF"))
        return results([["B0RIGHT001", "Desktop Processor, 20 Cores"]]);
      if (url === dp("B0RIGHT001")) return product(CPU.barcode);
      return isUnrelated(url) ? product(null) : undefined;
    });
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B0RIGHT001");
    expect(fetcher.asked.filter(isUnrelated)).toHaveLength(2);
  });

  it("lets one compete that a later search returns as well", async () => {
    const [asin, title] = UNRELATED[30] ?? ["", ""];
    const fetcher = new Pages((url) => {
      if (url === searchUrl(CPU.barcode)) return results(UNRELATED);
      if (url === searchUrl("Intel BX80768265KF"))
        return results([[asin, title]]);
      if (url === dp(asin)) return product(CPU.barcode);
      return isUnrelated(url) ? product(null) : undefined;
    });
    const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe(asin);
  });

  it.each([
    ["its title names", "Intel BX80768265KF Processor", ""],
    [
      "its own page states",
      "Desktop Processor, 20 Cores",
      '<tr><th class="prodDetSectionEntry"> Item model number </th>' +
        '<td class="prodDetAttrValue"> BX80768265KF </td></tr>',
    ],
  ])(
    "keeps one for a person where %s the part number",
    async (_, title, row) => {
      const fetcher = new Pages((url) => {
        if (url === searchUrl(CPU.barcode))
          return results([["B0NAMESIT0", title], ...UNRELATED]);
        if (url === dp("B0NAMESIT0"))
          return product(null).replace("<table>", `<table>${row}`);
        return isUnrelated(url) ? product(null) : undefined;
      });
      const r = await resolveItem(CPU, amazonAdapter, fetcher, OPTIONS);
      expect(r.outcome).toBe("unverifiable");
      expect(r.match?.itemId).toBe("B0NAMESIT0");
    },
  );
});

describe("a product Amazon's barcode search finds only as renewed", () => {
  const RENEWED = ["B0RENEWED1", "Desktop Processor (Renewed)"] as const;
  const RENEWED_2 = ["B0RENEWED2", "Desktop Processor (Renewed)"] as const;
  const PRICE =
    '<span class="a-price"><span class="a-offscreen">$339.99</span></span>';
  type Cards = Parameters<typeof results>[0];
  /** Every card priced, so a second-hand price would show. */
  const priced = (cards: Cards): string =>
    results(cards).replaceAll("</h2>", `</h2>${PRICE}`);
  const resolve = async (
    searches: Readonly<Record<string, string>>,
    barcodes: Readonly<Record<string, string>>,
    memory?: ProbeMemory,
    lastAttempt = false,
  ) => {
    const fetcher = new Pages((url) => {
      for (const [q, body] of Object.entries(searches))
        if (url === searchUrl(q)) return body;
      return url.includes("/dp/")
        ? product(barcodes[url.split("/dp/")[1] ?? ""] ?? null)
        : undefined;
    });
    const r = await resolveItem(
      CPU,
      amazonAdapter,
      fetcher,
      OPTIONS,
      memory,
      undefined,
      lastAttempt,
    );
    return { r, asked: fetcher.asked };
  };
  const PROVEN_RENEWED = {
    outcome: "verified",
    failure: null,
    match: { itemId: RENEWED[0], priceCents: null, inStock: null },
  };

  it("🔴 is proven without a price behind two unrelated new listings, for one page more", async () => {
    const [a, b] = UNRELATED;
    if (a === undefined || b === undefined) throw new Error("two listings");
    const { r, asked } = await resolve(
      { [CPU.barcode]: priced([a, b, RENEWED]) },
      { [RENEWED[0]]: CPU.barcode },
    );
    expect(r).toMatchObject(PROVEN_RENEWED);
    expect(asked).toEqual([
      searchUrl(CPU.barcode),
      dp(a[0]),
      dp(b[0]),
      dp(RENEWED[0]),
    ]);
  });

  it("opens one renewed listing past those two, never a second", async () => {
    const { asked } = await resolve(
      { [CPU.barcode]: priced([...UNRELATED, RENEWED, RENEWED_2]) },
      { [RENEWED_2[0]]: CPU.barcode },
    );
    expect(asked.filter(isUnrelated)).toHaveLength(2);
    expect(asked.filter((u) => u.includes("RENEWED"))).toHaveLength(1);
  });

  it("CONTROL: with no new listing, the two pages are the renewed ones'", async () => {
    const { r } = await resolve(
      { [CPU.barcode]: priced([RENEWED_2, RENEWED]) },
      { [RENEWED[0]]: CPU.barcode },
    );
    expect(r).toMatchObject(PROVEN_RENEWED);
  });

  it("🔴 is still proven after the pages left went to unrelated ones", async () => {
    const { r } = await resolve(
      { [CPU.barcode]: priced([...UNRELATED, RENEWED]) },
      { [RENEWED[0]]: CPU.barcode },
    );
    expect(r).toMatchObject(PROVEN_RENEWED);
  });

  it.each<[string, Readonly<Record<string, Cards>>]>([
    [
      // Only its place ahead of the unrelated ones gets it opened.
      "whose title names nothing",
      { "Intel BX80768265KF": [["B0RIGHT001", "Processor, 20 Cores"]] },
    ],
    [
      // 48 unrelated and these 16 are past the limit on a runaway query.
      "found by the bare part number, after 16 others",
      {
        "Intel BX80768265KF": Array.from({ length: 16 }, (_, i) => [
          `B0OTHER${String(i).padStart(3, "0")}`,
          "Desk Lamp",
        ]),
        BX80768265KF: [["B0RIGHT001", "Intel BX80768265KF Processor"]],
      },
    ],
  ])(
    "🔴 never takes the place of the new listing a part-number search finds, %s",
    async (_, searches) => {
      const asking = [
        {
          [CPU.barcode]: priced([...UNRELATED, RENEWED]),
          ...Object.fromEntries(
            Object.entries(searches).map(([q, cards]) => [q, priced(cards)]),
          ),
        },
        { [RENEWED[0]]: CPU.barcode, B0RIGHT001: CPU.barcode },
      ] as const;
      // The barcode's own results took the three pages, so a second try is owed.
      const memory = createProbeMemory();
      const first = await resolve(...asking, memory);
      expect(first.r).toMatchObject({ outcome: "not-found", match: null });
      expect(first.r.failure).toMatch(
        /^only a second-hand listing's barcode agrees, .* not opened$/,
      );
      // It remembers the renewed one, whose page goes to the new one.
      const { r } = await resolve(...asking, memory, true);
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: "B0RIGHT001", priceCents: 33999 },
      });
    },
  );

  it("🔴 and stands on the second try, where the new listing is another product", async () => {
    const asking = [
      {
        [CPU.barcode]: priced([...UNRELATED, RENEWED]),
        "Intel BX80768265KF": priced([["B0OTHER001", "Processor, 20 Cores"]]),
      },
      { [RENEWED[0]]: CPU.barcode },
    ] as const;
    const memory = createProbeMemory();
    expect((await resolve(...asking, memory)).r.failure).not.toBeNull();
    const { r } = await resolve(...asking, memory, true);
    expect(r).toMatchObject(PROVEN_RENEWED);
  });
});

describe("a retailer that marks or drops its look-alikes itself", () => {
  // Best Buy: what its barcode search returns IS evidence, with no model shown.
  const card = (
    itemId: string,
    title: string,
    model: string | null,
  ): ParsedCandidate => ({
    itemId,
    url: `https://www.bestbuy.com/product/x/AAAA/sku/${itemId}`,
    title,
    model,
    brand: "Intel",
    priceCents: 33999,
    inStock: true,
    isFirstParty: true,
    sellerName: null,
    imageUrl: null,
    partialMatch: false,
  });
  const HIT = card("1111111", "Desktop Processor, 20 Cores", null);
  const SIBLING = card("2222222", "Intel BX80768265K Processor", "BX80768265K");
  const page = (barcode: string | null): ParsedProduct => ({
    barcode,
    additionalBarcodes: [],
    priceCents: null,
    inStock: null,
    title: null,
    sellerName: null,
    isFirstParty: null,
    unverifiableReason: null,
    category: null,
  });

  it("🔴 sends the barcode's own listing to a person, never a sibling whose barcode disagrees", async () => {
    const adapter: RetailerAdapter = {
      ...bestbuyAdapter,
      parseSearchResults: (body) =>
        body === "barcode" ? [HIT] : body === "part" ? [SIBLING] : [],
      parseProductPage: (body) =>
        page(body === "sibling" ? "036000291452" : null),
    };
    const fetcher: Fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch: (url) =>
        Promise.resolve({
          url,
          body:
            url === adapter.buildSearchUrl(CPU.barcode)
              ? "barcode"
              : url === adapter.buildSearchUrl("Intel BX80768265KF")
                ? "part"
                : url === SIBLING.url
                  ? "sibling"
                  : "none",
          cached: false,
          attempts: 1,
        }),
    };
    const r = await resolveItem(CPU, adapter, fetcher, OPTIONS);
    expect(r.outcome).toBe("unverifiable");
    expect(r.match?.itemId).toBe(HIT.itemId);
  });
});
