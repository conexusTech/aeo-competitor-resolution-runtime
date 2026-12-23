import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter, readListingPage } from "../src/adapters/bestbuy.js";
import type {
  ParsedCandidate,
  RetailerAdapter,
} from "../src/adapters/types.js";
import { FetchFailed, type FetchResult } from "../src/fetcher/types.js";
import { isPreOwned } from "../src/ranking.js";
import { DEFAULT_OPTIONS, resolveItem } from "../src/resolve.js";

/**
 * 🔴 **Best Buy lists refurbished copies as products of their own, under the
 * new product's UPC.** On 2026-12-23 production filed two as Best Buy's price:
 * item 12506979, "Intel - Refurbished Excellent - Core Ultra 7 265KF …" at
 * $233.49, and 13419554, "ASUS - Refurbished Excellent - TUF GAMING …" at
 * $109.99. The pairing is right, and the price is not the new product's.
 *
 * ⚠️ No refurbished page was captured, so its pages here are the real M310
 * pages retitled the way production's two listings are titled.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const refurbished = (html: string): string =>
  html.replaceAll("Logitech - M310", "Logitech - Refurbished Excellent - M310");

const UPC = "097855066237";
const NEW_SEARCH = raw("bestbuy-search-upc-first-party");
const NEW_PAGE = raw("bestbuy-pdp-m310");
const REFURB_SEARCH = refurbished(NEW_SEARCH);
const REFURB_PAGE = refurbished(NEW_PAGE);

class Pages {
  liveRequestCount = 0;
  readonly pagesDelivered = 0;
  readonly asked: string[] = [];
  constructor(private readonly byUrl: Readonly<Record<string, string>>) {}
  fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    this.liveRequestCount++;
    const body = this.byUrl[url];
    return body === undefined
      ? Promise.reject(new FetchFailed(url, undefined, null, 1))
      : Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
}

const only = (adapter: RetailerAdapter, html: string): ParsedCandidate => {
  const [first] = adapter.parseSearchResults(html) ?? [];
  if (first === undefined) throw new Error("expected a listing");
  return first;
};

describe("a refurbished Best Buy listing is proven, with no price", () => {
  const card = only(bestbuyAdapter, REFURB_SEARCH);
  const search = bestbuyAdapter.buildSearchUrl(UPC);
  const item = { barcode: UPC, clientSku: "SKU-1" };

  it("🔴 a run keeps the pairing, and takes neither the page's price nor the card's", async () => {
    // Not vacuous: both really state one.
    expect(card.priceCents).toBe(1699);
    expect(bestbuyAdapter.parseProductPage(REFURB_PAGE)?.priceCents).toBe(1699);

    const pages = new Pages({
      [search]: REFURB_SEARCH,
      [card.url]: REFURB_PAGE,
    });
    const r = await resolveItem(item, bestbuyAdapter, pages, DEFAULT_OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.match).toMatchObject({
      itemId: "1297054",
      retailerBarcode: UPC,
      priceCents: null,
      priceSource: null,
      inStock: null,
      isFirstParty: true,
    });
  });

  it("🔴 a run believes the page's title where the card's does not say", async () => {
    const pages = new Pages({ [search]: NEW_SEARCH, [card.url]: REFURB_PAGE });
    const r = await resolveItem(item, bestbuyAdapter, pages, DEFAULT_OPTIONS);
    expect(r.outcome).toBe("verified");
    expect(r.match?.priceCents).toBeNull();
  });

  it("🔴 a daily read is a page with no price and no stock figure", () => {
    expect(readListingPage(REFURB_PAGE)).toEqual({
      kind: "page",
      page: {
        pageItemId: "1297054",
        barcode: UPC,
        additionalBarcodes: [],
        priceCents: null,
        inStock: null,
        category: null,
      },
    });
  });

  it("a refurbished page showing no price at all is still a page", () => {
    const unpriced = REFURB_PAGE.replace(
      /"(customerPrice|displayableCustomerPrice)":16\.99/g,
      '"$1":null',
    );
    expect(readListingPage(unpriced)).toEqual(readListingPage(REFURB_PAGE));
  });

  it("CONTROL: the new listing keeps its price and stock, both ways", async () => {
    const pages = new Pages({ [search]: NEW_SEARCH, [card.url]: NEW_PAGE });
    const r = await resolveItem(item, bestbuyAdapter, pages, DEFAULT_OPTIONS);
    expect(r.match).toMatchObject({ priceCents: 1699, inStock: true });
    expect(readListingPage(NEW_PAGE)).toMatchObject({
      page: { priceCents: 1699, inStock: true },
    });
  });
});

describe("the new listing is proven before a refurbished one under the same UPC", () => {
  it("🔴 at Best Buy, listed after it, out of stock, and sold by a third party", async () => {
    const refurb = {
      ...only(bestbuyAdapter, REFURB_SEARCH),
      itemId: "REFURB",
      url: "https://www.bestbuy.com/product/refurb/AAAA/sku/1",
    };
    const fresh = {
      ...only(bestbuyAdapter, NEW_SEARCH),
      inStock: false,
      isFirstParty: false,
    };
    // Two whole cards of this shape were never captured: the results are given.
    const both: RetailerAdapter = {
      ...bestbuyAdapter,
      parseSearchResults: () => [refurb, fresh],
    };
    const pages = new Pages({
      [bestbuyAdapter.buildSearchUrl(UPC)]: "results",
      [refurb.url]: REFURB_PAGE,
      [fresh.url]: NEW_PAGE,
    });
    const r = await resolveItem(
      { barcode: UPC, clientSku: "SKU-1" },
      both,
      pages,
      DEFAULT_OPTIONS,
    );
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("1297054");
    expect(r.match?.priceCents).toBe(1699);
    expect(pages.asked).not.toContain(refurb.url);
  });

  it("🔴 at Amazon, over its real answer: a new listing with no card price, a (Renewed) one with", async () => {
    const WHITEOUT = "836213002049";
    const results = raw("amazon-search-upc-new-and-renewed");
    const cards = amazonAdapter.parseSearchResults(results) ?? [];
    expect(cards.map((c) => [c.itemId, isPreOwned(c.title)])).toEqual([
      ["B014PYGYRE", false],
      ["B07T88Q4ZG", true],
    ]);
    // Both pages publish the UPC: a real page's markup, given this barcode.
    const page = raw("amazon-pdp-265kf-upc").replaceAll(
      "735858550444",
      WHITEOUT,
    );
    // As Amazon listed them, and the other way round.
    for (const listed of [cards, [...cards].reverse()]) {
      const pages = new Pages({
        [amazonAdapter.buildSearchUrl(WHITEOUT)]: results,
        ...Object.fromEntries(cards.map((c) => [c.url, page])),
      });
      const r = await resolveItem(
        { barcode: WHITEOUT, clientSku: "SKU-1" },
        { ...amazonAdapter, parseSearchResults: () => listed },
        pages,
        DEFAULT_OPTIONS,
      );
      expect(r.outcome).toBe("verified");
      expect(r.match?.itemId).toBe("B014PYGYRE");
      // The search and one page: the renewed listing is never opened.
      expect(pages.asked).toHaveLength(2);
    }
  });
});

describe("which titles say a product is not new", () => {
  it.each([
    "Intel - Refurbished Excellent - Core Ultra 7 265KF",
    "Blue Yeti USB Microphone - Whiteout (Renewed)",
    "Dell UltraSharp U2723QE (Certified Refurbished)",
    "Dyson V8, Recertified",
    "Reconditioned Bosch Drill",
    "Open-Box Sony WH-1000XM5",
    "ASUS TUF Gaming Monitor - Open Box",
    "Canon EOS R6 (Pre-Owned)",
    "Pre Owned Canon EOS R6",
    "Preowned Canon EOS R6",
    "Canon EOS R6 (Used)",
    "iPad Air (Used - Like New)",
    "iPad Air [Used, Like New]",
    "iPad Air, Used - Very Good",
    "iPad Air Used – Acceptable",
    "Used Canon EOS R6",
    "Canon EOS R6 - Used",
    "Canon EOS R6 | Used",
    "Canon EOS R6 Mirrorless Camera, Used",
    "Canon - Used - EOS R6",
    "Used: Canon EOS R6",
    "Used, Canon EOS R6",
    "Canon EOS R6 (Used Very Good)",
    "Canon EOS R6 (Used Like New)",
    "Canon EOS R6 [Used Good]",
    "HP LaserJet Pro M404n, Remanufactured",
    "Seagate Exos 16TB, Re-Certified",
    "Open Box: Sony WH-1000XM5",
    "Apple Watch for iPhone, Refurbished",
    // Second-hand or a new wrench: no pattern tells it from "Used Canon EOS R6",
    // and a hidden price is the smaller harm.
    "Used Oil Filter Wrench",
  ])("🔴 second-hand: %s", (title) => expect(isPreOwned(title)).toBe(true));

  it.each([
    "Cable Tester - Used for RJ45 and RJ11",
    "Travel Adapter - Can Be Used Abroad",
    "Stand used with iPad Pro",
    "ASUS TUF GAMING B650M-PLUS WIFI",
    "Unused Slot Cover",
    "Chair Mat, Used in Offices",
    "Used in Offices: Chair Mat",
    "Thermal Paste Used on CPUs",
    "Used on CPUs - Thermal Paste",
    "The Most Used - Good Quality Cable",
    "Widely Used HDMI Cable",
    "Widely Used - Good Quality Cable",
    "Phone Stand, Commonly-Used - Good Grip",
    "Toolkit of Parts Used - 24 Pieces",
    "GeForce RTX 4070, Never Used",
    "GeForce RTX 4070 (Never Used - Like New)",
    "GeForce RTX 4070, Not Refurbished - Brand New",
    "GeForce RTX 4070 (Non-Refurbished)",
    "GeForce RTX 4070, Not a Renewed Item",
    "GeForce RTX 4070, Not Open Box",
    "Boxed Open Wrench Set",
    "Open Box End Wrench Set",
    "Open-Box End Wrench",
    "Case for Refurbished iPhone",
    "Case for a Renewed iPad",
    "GeForce RTX 4070, Not Previously Refurbished",
    "Used  in Offices: Chair Mat",
    "Chair Mat,  Used\u00a0in Offices",
    "Organizer, Used Daily",
    "Cable, Used Widely - 2 Pack",
    "Phone Stand, Commonly-Used",
  ])("🔴 new, whatever its words: %s", (title) =>
    expect(isPreOwned(title)).toBe(false),
  );
});
