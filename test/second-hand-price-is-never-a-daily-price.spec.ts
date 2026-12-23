import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type {
  CategoryReading,
  ListingPageReading,
  ListingReader,
} from "../src/adapters/types.js";
import type { FetchResult } from "../src/fetcher/types.js";
import { DEFAULT_OPTIONS, resolveItem } from "../src/resolve.js";

/**
 * 🔴 **A daily read never reports a second-hand listing's price.** A run files
 * no price for one, so a read that did would put it back the next morning.
 *
 * ⚠️ No second-hand product page was captured at any retailer, so the pages
 * here are the committed ones with the word put into their own title.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

/** `html` with `title` replaced everywhere, which must really be on it. */
const retitled = (html: string, title: string, by: string): string => {
  expect(html).toContain(title);
  return html.replaceAll(title, by);
};

const pageOf = (reader: ListingReader, html: string): ListingPageReading => {
  const result = reader.readListingPage(html);
  if (result.kind !== "page") throw new Error(`${result.kind}`);
  return result.page;
};

interface Case {
  readonly reader: ListingReader;
  /** The committed page of a new listing, and the start of its title. */
  readonly page: string;
  readonly title: string;
  readonly priceCents: number;
  readonly inStock: boolean | null;
  /** Edits that hide the title from this reader: what is there, and by what. */
  readonly untitle: readonly (readonly [string, string])[];
}

const CASES: readonly [string, Case][] = [
  [
    "Amazon",
    {
      reader: amazonAdapter,
      page: "amazon-pdp-gtin-labelled",
      title: "G.SKILL Flare X5",
      priceCents: 47200,
      inStock: true,
      untitle: [['title-word-break">', 'title-word-break"><i></i>']],
    },
  ],
  [
    "Newegg",
    {
      reader: neweggAdapter,
      page: "pdp-barcode-14",
      title: "Logitech G920",
      priceCents: 19999,
      inStock: true,
      untitle: [['"Description":{"Title":', '"Description":{"Moved":']],
    },
  ],
  [
    "B&H",
    {
      reader: bhAdapter,
      page: "bh-pdp-m310",
      title: "Logitech M310",
      priceCents: 2299,
      inStock: true,
      untitle: [["&quot;shortDescription&quot;", "&quot;moved&quot;"]],
    },
  ],
  [
    "Best Buy",
    {
      reader: bestbuyAdapter,
      page: "bestbuy-pdp-m310",
      title: "Logitech - M310",
      priceCents: 1699,
      inStock: true,
      untitle: [['"short":', '"moved":']],
    },
  ],
  [
    "Costco",
    {
      reader: costcoAdapter,
      page: "costco-pdp-sl900uc",
      title: "CyberPower 900VA",
      priceCents: 6997,
      inStock: null,
      untitle: [
        ['"name":', '"moved":'],
        ["shortDescription", "moved"],
      ],
    },
  ],
];

describe.each(CASES)("a daily read at %s", (_, c) => {
  const html = raw(c.page);
  const secondHand = retitled(html, c.title, `Refurbished ${c.title}`);

  it("CONTROL: a new listing keeps its price and stock", () => {
    expect(pageOf(c.reader, html)).toMatchObject({
      priceCents: c.priceCents,
      inStock: c.inStock,
    });
  });

  it("🔴 a second-hand one is the same page, with no price and no stock figure", () => {
    expect(pageOf(c.reader, secondHand)).toEqual({
      ...pageOf(c.reader, html),
      priceCents: null,
      inStock: null,
    });
  });

  it("a page whose title cannot be read keeps its price, whatever its words", () => {
    const untitled = c.untitle.reduce(
      (page, [field, moved]) => retitled(page, field, moved),
      secondHand,
    );
    expect(pageOf(c.reader, untitled)).toEqual(pageOf(c.reader, html));
  });
});

describe("the retailers' other answers", () => {
  it("🔴 a Costco page of several items, second-hand, prices none of their barcodes", () => {
    const html = raw("costco-pdp-ipad-air-11-several-items");
    expect(pageOf(costcoAdapter, html).barcodePrices).toHaveLength(4);
    const page = pageOf(
      costcoAdapter,
      retitled(html, "iPad Air 11-inch", "Refurbished iPad Air 11-inch"),
    );
    expect(page.barcodePrices).toBeUndefined();
    expect(page.priceCents).toBeNull();
    expect(page.additionalBarcodes).toHaveLength(3);
  });

  // As at Best Buy: a page with no price to read is still the page.
  it.each([
    [
      "Amazon",
      amazonAdapter,
      '<html><span id="productTitle"> Blue Yeti (Renewed) </span></html>',
      '<html><span id="productTitle"> Blue Yeti </span></html>',
    ],
    [
      "Newegg",
      neweggAdapter,
      retitled(raw("pdp-barcode-14"), "FinalPrice", "Moved").replaceAll(
        "Logitech G920",
        "Refurbished: Logitech G920",
      ),
      retitled(raw("pdp-barcode-14"), "FinalPrice", "Moved"),
    ],
  ])(
    "%s: with no readable offer, a page where a new one is not",
    (_, reader, old, fresh) => {
      expect(pageOf(reader, old)).toMatchObject({
        priceCents: null,
        inStock: null,
      });
      expect(reader.readListingPage(fresh).kind).toBe("unreadable-offer");
    },
  );

  it("🔴 a run and the next daily read agree where only Amazon's page says (Renewed)", async () => {
    const [card] =
      amazonAdapter.parseSearchResults(raw("amazon-search-upc-265kf")) ?? [];
    if (card === undefined) throw new Error("expected a listing");
    const priced = { ...card, priceCents: 23349 };
    const page = raw("amazon-pdp-265kf-upc").replace(
      "Intel Core Ultra 7",
      "(Renewed) Intel Core Ultra 7",
    );
    const r = await resolveItem(
      { barcode: "735858550444", clientSku: "SKU-1" },
      { ...amazonAdapter, parseSearchResults: () => [priced] },
      {
        liveRequestCount: 0,
        pagesDelivered: 0,
        fetch: (url): Promise<FetchResult> =>
          Promise.resolve({ url, body: page, cached: false, attempts: 1 }),
      },
      DEFAULT_OPTIONS,
    );
    expect(r.outcome).toBe("verified");
    expect(r.match?.priceCents).toBeNull();
    expect(pageOf(amazonAdapter, page).priceCents).toBeNull();
  });
});

// With no card price, a walk reads the listing's own page the same day: see
// `settleWalk`, and "reads an unpriced or missing card's listing from its own
// page" in category-monitoring.spec.ts.
describe.each<[string, CategoryReading, string, string, string]>([
  [
    "Amazon",
    amazonAdapter,
    "amazon-grid-desktop-memory-p1",
    "B0BFGB2D2Z",
    "G.SKILL Flare X5",
  ],
  [
    "Newegg",
    neweggAdapter,
    "newegg-category-desktop-memory-p1",
    "N82E16820236991",
    "CORSAIR Vengeance RGB 32GB",
  ],
  [
    "B&H",
    bhAdapter,
    "bh-category-mice-p1",
    "1910635",
    "Logitech MX Master 4 Wireless Mouse (Black)",
  ],
])("a category card at %s", (_, { categoryReader }, name, itemId, title) => {
  const cards = (html: string) => {
    const result = categoryReader?.readCategoryPage(html, 1);
    if (result?.kind !== "page") throw new Error("expected a category page");
    return result.page.products;
  };

  it("🔴 a second-hand card shows no price, and every other card is unchanged", () => {
    const html = raw(name);
    const at = html.indexOf(title);
    const marked = `${html.slice(0, at)}Refurbished ${html.slice(at)}`;
    const before = cards(html);
    expect(before.find((c) => c.itemId === itemId)?.priceCents).toBeGreaterThan(
      0,
    );
    expect(cards(marked)).toEqual(
      before.map((c) => (c.itemId === itemId ? { ...c, priceCents: null } : c)),
    );
  });
});
