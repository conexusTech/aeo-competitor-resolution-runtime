import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type {
  ListingPageReading,
  ListingReader,
  ParsedCandidate,
  RetailerAdapter,
} from "../src/adapters/types.js";
import { FetchFailed, type FetchResult } from "../src/fetcher/types.js";
import { isPreOwned } from "../src/ranking.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ProbeMemory,
  type Resolution,
  type ResolveRequest,
} from "../src/resolve.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * 🔴 **A store states that a copy is not new where its title does not.** On
 * 2026-12-24 Newegg's price of an RX 9070 XT was filed as $503.52: a listing it
 * calls "Used - Good" beside a title that says nothing of it. Of 137 such cards
 * on the saved pages, three titles say so.
 *
 * ⚠️ Real pages, distilled. Where a test needs a page no store served, it edits
 * one of them, and says which part.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

/** `html` with every `from` replaced by `to`, which must really be on it. */
const edited = (html: string, from: string, to: string): string => {
  expect(html).toContain(from);
  return html.replaceAll(from, to);
};

const pageOf = (reader: ListingReader, html: string): ListingPageReading => {
  const result = reader.readListingPage(html);
  if (result.kind !== "page") throw new Error(result.kind);
  return result.page;
};

const cardsOf = (adapter: RetailerAdapter, html: string): ParsedCandidate[] =>
  adapter.parseSearchResults(html) ?? [];

const SEARCH = raw("newegg-search-used-refurbished-and-new");
const USED_PAGE = raw("newegg-pdp-used-good");
const NEW = "N82E16814932823";
const USED = "9UC14-932-823";
const REFURBISHED = "14-932-823T";

const typed = (html: string, from: number, to: string): string =>
  edited(html, `"ProductType":${from}`, to);

describe("the fixtures", () => {
  it("are listed in the manifest", () => {
    const names = manifest.fixtures.map((f) => f.name);
    for (const name of [
      "newegg-search-used-refurbished-and-new",
      "newegg-pdp-used-good",
      "newegg-category-workstation-motherboards-p6",
      "bestbuy-search-upc-refurbished",
      "bestbuy-pdp-refurbished",
      "bestbuy-pdp-new-with-open-box-offers",
    ]) {
      expect(names).toContain(name);
    }
  });
});

describe("Newegg's type of copy", () => {
  it("🔴 marks a used card and a refurbished one, whose titles say nothing", () => {
    const cards = cardsOf(neweggAdapter, SEARCH);
    expect(cards.map((c) => [c.itemId, c.priceCents, c.secondHand])).toEqual([
      [NEW, 133998, false],
      [USED, 50352, true],
      [REFURBISHED, 64999, true],
    ]);
    expect(cards.some((c) => isPreOwned(c.title))).toBe(false);
  });

  it("🔴 marks the page Newegg calls Used - Good, and its daily read has no price or stock", () => {
    expect(USED_PAGE).toContain("<strong>Used - Good</strong>");
    const product = neweggAdapter.parseProductPage(USED_PAGE);
    expect(product?.secondHand).toBe(true);
    expect(isPreOwned(product?.title ?? "")).toBe(false);

    const read = pageOf(neweggAdapter, USED_PAGE);
    const asNew = pageOf(neweggAdapter, typed(USED_PAGE, 7, '"ProductType":1'));
    expect(asNew).toMatchObject({ priceCents: 50352, inStock: false });
    // Still the listing's page: its id, its barcode and its category stand.
    expect(read).toEqual({ ...asNew, priceCents: null, inStock: null });
    expect(read).toMatchObject({ pageItemId: USED, barcode: "889523055311" });
  });

  /** What the page states, and whether that is second-hand. */
  const STATED: readonly (readonly [string, boolean])[] = [
    ['"ProductType":2', true],
    ['"ProductType":3', true],
    ['"ProductType":4', true],
    ['"ProductType":5', true],
    ['"ProductType":6', true],
    ['"ProductType":7', true],
    ['"ProductType":8', true],
    // New, a number no page has shown, or none: the title decides.
    ['"ProductType":1', false],
    ['"ProductType":0', false],
    ['"ProductType":9', false],
    ['"Moved":7', false],
  ];

  it.each(STATED)("reads %s as second-hand: %s", (stated, secondHand) => {
    const page = typed(USED_PAGE, 7, stated);
    expect(pageOf(neweggAdapter, page).priceCents).toBe(
      secondHand ? null : 50352,
    );
    const card = cardsOf(neweggAdapter, typed(SEARCH, 7, stated));
    expect(card.find((c) => c.itemId === USED)?.secondHand).toBe(secondHand);
    // And a title that says so still does.
    const titled = edited(page, "GIGABYTE Gaming", "Refurbished GIGABYTE");
    expect(pageOf(neweggAdapter, titled).priceCents).toBeNull();
  });

  it("🔴 prices only the new cards of a real category page", () => {
    const html = raw("newegg-category-workstation-motherboards-p6");
    const cards = (body: string) => {
      const result = neweggAdapter.categoryReader?.readCategoryPage(body, 6);
      if (result?.kind !== "page") throw new Error("expected a category page");
      return result.page.products;
    };
    const untyped = cards(edited(html, '"ProductType"', '"Moved"'));
    const typedCards = cards(html);
    expect(untyped).toHaveLength(20);
    expect(untyped.every((c) => c.priceCents !== null)).toBe(true);
    const priced = typedCards.filter((c) => c.priceCents !== null);
    expect(priced.map((c) => c.itemId)).toEqual([
      "2AN-001M-005C3",
      "1B4-001S-00KU9",
    ]);
    expect(typedCards.map((c) => c.itemId)).toEqual(
      untyped.map((c) => c.itemId),
    );
  });
});

describe("Best Buy's condition of the listing", () => {
  const MARK = "Refurbished Excellent - ";
  const page = raw("bestbuy-pdp-refurbished");
  const search = raw("bestbuy-search-upc-refurbished");

  it("🔴 marks the card and the page, were the title silent", () => {
    const silent = edited(page, MARK, "");
    expect(bestbuyAdapter.parseProductPage(silent)?.secondHand).toBe(true);
    expect(pageOf(bestbuyAdapter, silent)).toEqual(
      pageOf(bestbuyAdapter, page),
    );
    expect(pageOf(bestbuyAdapter, silent)).toMatchObject({
      priceCents: null,
      inStock: null,
    });
    const [card] = cardsOf(bestbuyAdapter, edited(search, MARK, ""));
    expect(card).toMatchObject({ itemId: "13419554", secondHand: true });
    expect(isPreOwned(card?.title ?? "")).toBe(false);
  });

  it("🔴 a new product keeps its price, whatever its open-box offers", () => {
    const html = raw("bestbuy-pdp-new-with-open-box-offers");
    expect(html).toContain('"openBoxCondition":2');
    expect(html).toContain("schema.org/UsedCondition");
    expect(bestbuyAdapter.parseProductPage(html)?.secondHand).toBe(false);
    expect(pageOf(bestbuyAdapter, html)).toMatchObject({
      priceCents: 18999,
      inStock: true,
    });
  });
});

describe("B&H's condition of the listing", () => {
  // ⚠️ Only `NewCondition` was ever captured, on 9 of 9 whole pages, so the
  // statement is put on a committed page where the whole ones carry it.
  const offering = (offers: unknown): string =>
    edited(
      raw("bh-pdp-m310"),
      '{"@type":"Product",',
      `{"@type":"Product","offers":${JSON.stringify(offers)},`,
    );
  const page = (condition: string): string =>
    offering({ itemCondition: `https://schema.org/${condition}` });

  it.each(["UsedCondition", "RefurbishedCondition", "DamagedCondition"])(
    "🔴 a daily read of a page stating %s has no price and no stock",
    (condition) => {
      const html = page(condition);
      expect(bhAdapter.parseProductPage(html)?.secondHand).toBe(true);
      expect(pageOf(bhAdapter, html)).toMatchObject({
        priceCents: null,
        inStock: null,
      });
    },
  );

  const USED_URL = "https://schema.org/UsedCondition";
  it.each([
    ["offers in a list", [{ itemCondition: USED_URL }], true],
    ["a list of conditions", { itemCondition: [USED_URL] }, true],
    ["the bare word", { itemCondition: "UsedCondition" }, true],
    [
      "another word that ends so",
      { itemCondition: "NeverUsedCondition" },
      false,
    ],
    ["no condition", [{ price: "9.99" }, null], false],
    [
      "a used offer beside a new one",
      [{ itemCondition: "NewCondition" }, { itemCondition: USED_URL }],
      false,
    ],
  ])("reads %s, in any form schema.org allows", (_, offers, secondHand) => {
    const html = offering(offers);
    expect(bhAdapter.parseProductPage(html)?.secondHand).toBe(secondHand);
  });

  it("one stating NewCondition keeps both", () => {
    const html = page("NewCondition");
    expect(bhAdapter.parseProductPage(html)?.secondHand).toBe(false);
    expect(pageOf(bhAdapter, html)).toEqual(
      pageOf(bhAdapter, raw("bh-pdp-m310")),
    );
  });
});

describe("a run at Newegg, over its real answer for the RX 9070 XT", () => {
  const PART = "GV-R907XGAMINGOCICE-16GD";
  const ITEM = { barcode: "889523055311", clientSku: "955971" };
  /** By another store's part number, and by the client's own. */
  const KNOWN = {
    ...ITEM,
    partNumber: "GVR907XGOCIC16G",
    brand: "Gigabyte",
    knownPartNumbers: [PART],
  };
  const OWN = { ...ITEM, partNumber: PART, brand: "Gigabyte" };
  const NEW_PAGE = typed(USED_PAGE, 7, '"ProductType":1');
  const OTHER_PAGE = edited(NEW_PAGE, ITEM.barcode, "036000291452");

  /** Resolves over `search`, a listing not in `pages` being a failed read. */
  async function run(
    request: ResolveRequest,
    pages: Readonly<Record<string, string>>,
    {
      search = SEARCH,
      memory,
      adapter = neweggAdapter,
    }: {
      search?: string;
      memory?: ProbeMemory;
      adapter?: RetailerAdapter;
    } = {},
  ) {
    const opened: string[] = [];
    const resolution = await resolveItem(
      request,
      adapter,
      {
        liveRequestCount: 0,
        pagesDelivered: 0,
        fetch: (url): Promise<FetchResult> => {
          const id = url.split("/p/")[1] ?? "";
          const isSearch = id.startsWith("pl?d=");
          if (!isSearch) opened.push(id);
          const body = isSearch ? search : pages[id];
          return body === undefined
            ? Promise.reject(new FetchFailed(url, undefined, null, 1))
            : Promise.resolve({ url, body, cached: false, attempts: 1 });
        },
      },
      DEFAULT_OPTIONS,
      memory,
    );
    return { r: resolution, opened };
  }

  it.each([
    ["another store's part number", KNOWN],
    ["the client's own", OWN],
  ])(
    "🔴 by %s, the new listing is proven at its price, and no other is opened",
    async (_, request) => {
      const { r, opened } = await run(request, {
        [NEW]: NEW_PAGE,
        [USED]: USED_PAGE,
        [REFURBISHED]: typed(USED_PAGE, 7, '"ProductType":2'),
      });
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: NEW, priceCents: 133998, inStock: true },
      });
      expect(opened).toEqual([NEW]);
    },
  );

  it.each([
    ["another store's part number", KNOWN],
    ["the client's own", OWN],
  ])(
    "🔴 by %s, with the new listing's page unread, the used price is never filed",
    async (_, request) => {
      const { r } = await run(request, { [USED]: USED_PAGE });
      expect(r).toMatchObject({ outcome: "not-found", match: null });
      expect(r.failure).toMatch(/second-hand listing's barcode agrees/);
    },
  );

  it("🔴 the used one is the fallback where the new one is another product, and no alternative carries a used price", async () => {
    const { r, opened } = await run(OWN, {
      [NEW]: OTHER_PAGE,
      [USED]: USED_PAGE,
    });
    expect(opened).toEqual([NEW, USED]);
    expect(r).toMatchObject({
      outcome: "verified",
      match: {
        itemId: USED,
        priceCents: null,
        priceSource: null,
        inStock: null,
      },
    });
    expect(
      r.alternatives.map((a) => [a.itemId, a.priceCents, a.inStock]),
    ).toEqual([
      [REFURBISHED, null, null],
      [NEW, 133998, true],
    ]);
  });

  describe("behind other new listings", () => {
    const [fresh, used] = cardsOf(neweggAdapter, SEARCH);
    /** Listings of other products, or a copy of the used one, by id. */
    const copies = (ids: readonly string[], of = fresh): ParsedCandidate[] =>
      ids.flatMap((itemId, i) =>
        of === undefined
          ? []
          : [
              {
                ...of,
                itemId,
                url: `https://www.newegg.com/p/${itemId}`,
                model: of === used ? of.model : `RTX-${i}00`,
              },
            ],
      );
    const NINE = Array.from({ length: 9 }, (_, i) => `OTHER${i}`);
    const others = Object.fromEntries(NINE.map((id) => [id, OTHER_PAGE]));
    // The part number without its punctuation opens pages of its own after these.
    const answering = (cards: readonly ParsedCandidate[]) => ({
      adapter: {
        ...neweggAdapter,
        querySupport: {
          ...neweggAdapter.querySupport,
          partNumberPunctuationMatters: false,
        },
        parseSearchResults: () => [...cards],
      },
    });

    it("🔴 the used one is opened after them, and proven with no price", async () => {
      const behind = (fresh: readonly string[]) =>
        run(
          OWN,
          { ...others, [USED]: USED_PAGE },
          answering([...copies([USED], used), ...copies(fresh)]),
        );
      const { r, opened } = await behind(NINE.slice(0, 4));
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: USED, priceCents: null, inStock: null },
      });
      expect(opened).toEqual([...NINE.slice(0, 4), USED]);
      // Not where the new ones take every page the look-up has.
      const past = await behind(NINE);
      expect(past.opened).toEqual(NINE.slice(0, 5));
      expect(past.r).toMatchObject({ failure: null, stoppedAtLimit: true });
      expect(past.r.outcome).not.toBe("verified");
    });

    it("one of them only where none agrees, and none past the pages", async () => {
      const second = edited(USED_PAGE, ITEM.barcode, "036000291452");
      const pages = { ...others, U1: second, U2: second, U3: second };
      const usedOnes = copies(["U1", "U2", "U3"], used);
      const past = await run(
        OWN,
        pages,
        answering([...usedOnes, ...copies(NINE)]),
      );
      expect(past.opened).toEqual(NINE.slice(0, 5));
      const within = await run(
        OWN,
        pages,
        answering([...usedOnes, ...copies(NINE.slice(0, 3))]),
      );
      expect(within.opened).toEqual([...NINE.slice(0, 3), "U1", "U2"]);
    });
  });

  describe("🔴 the other two are offered with no price or stock", () => {
    const prices = (r: Resolution) =>
      r.alternatives
        .map((a) => [a.itemId, a.priceCents, a.inStock])
        .sort(([a], [b]) => String(a).localeCompare(String(b)));
    const NEITHER = [
      [REFURBISHED, null, null],
      [USED, null, null],
    ];

    it("where the barcode search proves the new one", async () => {
      // As at a store that answers a barcode, its models holding part of it.
      const { r } = await run(
        ITEM,
        { [NEW]: NEW_PAGE },
        {
          search: edited(SEARCH, `"Model":"${PART}"`, '"Model":"MM-30553"'),
          adapter: {
            ...neweggAdapter,
            querySupport: {
              ...neweggAdapter.querySupport,
              maxNumericQueryDigits: null,
              barcodeIsSearchable: true,
            },
          },
        },
      );
      expect(r).toMatchObject({ outcome: "verified", identity: null });
      expect(prices(r)).toEqual(NEITHER);
    });

    it("where an earlier item had read it", async () => {
      const memory = createProbeMemory();
      const other = { ...OWN, barcode: "036000291452" };
      await run(other, { [NEW]: NEW_PAGE }, { memory });
      const { r, opened } = await run(OWN, {}, { memory });
      expect(opened).toEqual([]);
      expect(r).toMatchObject({ outcome: "verified", match: { itemId: NEW } });
      expect(prices(r)).toEqual(NEITHER);
    });

    /** Every page read, the new listing's publishing `barcode`. */
    const allRead = (barcode: string) => {
      const others = edited(USED_PAGE, ITEM.barcode, "036000291452");
      return {
        [NEW]: edited(NEW_PAGE, ITEM.barcode, barcode),
        [USED]: others,
        [REFURBISHED]: others,
      };
    };

    it("where its page publishes no barcode", async () => {
      const { r } = await run(OWN, allRead(""));
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: { itemId: NEW, priceCents: 133998 },
      });
      expect(prices(r)).toEqual(NEITHER);
    });

    it("where every page publishes another's, and the best listing is itself second-hand", async () => {
      const { r } = await run(OWN, allRead("036000291452"));
      expect(r).toMatchObject({
        outcome: "unconfirmed",
        match: { itemId: USED, priceCents: null, inStock: null },
      });
      expect(prices(r)).toEqual([
        [REFURBISHED, null, null],
        [NEW, 133998, true],
      ]);
    });
  });

  describe("where only the page states it", () => {
    // The used card stating 1, as a card that differs from its page would.
    const unmarked = typed(SEARCH, 7, '"ProductType":1');

    it("🔴 the known part number proves nothing by it", async () => {
      const { r, opened } = await run(
        KNOWN,
        { [USED]: USED_PAGE, [NEW]: OTHER_PAGE },
        { search: unmarked },
      );
      expect(opened.slice(0, 2)).toEqual([USED, NEW]);
      expect(r.match?.priceCents ?? null).toBeNull();
    });

    it("🔴 a later item of the run remembers it", async () => {
      const memory = createProbeMemory();
      await run(
        { ...OWN, barcode: "036000291452" },
        { [USED]: USED_PAGE },
        { search: unmarked, memory },
      );
      expect(memory.get(USED)?.secondHand).toBe(true);
      const { r } = await run(
        OWN,
        { [NEW]: OTHER_PAGE },
        { search: unmarked, memory },
      );
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: USED, priceCents: null, inStock: null },
      });
    });
  });
});
