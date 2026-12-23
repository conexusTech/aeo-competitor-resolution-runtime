import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import {
  DEFAULT_OPTIONS,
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
  '<span id="productTitle">Widget</span><table>' +
  (barcode === null
    ? ""
    : '<tr><th class="prodDetSectionEntry"> UPC </th>' +
      `<td class="prodDetAttrValue"> ${barcode} </td></tr>`) +
  "</table>";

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
});
