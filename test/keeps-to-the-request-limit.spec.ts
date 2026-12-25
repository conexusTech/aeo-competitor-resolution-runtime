import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { NEWEGG_PER_LOOK_UP, neweggAdapter } from "../src/adapters/newegg.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  RetailerAdapter,
} from "../src/adapters/types.js";
import { FetchFailed, type Fetcher } from "../src/fetcher/types.js";
import { PER_LOOK_UP } from "../src/look-up-limit.js";
import {
  DEFAULT_OPTIONS,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **One look-up of one product makes three searches and opens three product
 * pages at most** (PRD CI-2.6, lines 283-285), and at Newegg five and five (the
 * lead, 2026-12-25).
 *
 * ⚠️ Counted at the fetcher, never in the plan: it is every page bought for the
 * product, whichever step of the look-up asks for it.
 */

const UPC = "735858550444";
const ANOTHER = "036000291452";
/** Every step of a look-up has a question to ask for this one. */
const ITEM: ResolveRequest = {
  barcode: UPC,
  clientSku: "SKU-1",
  brand: "Intel",
  partNumber: "BX80768265KF-X1", // 15 characters: it may have been cut
  productName: "ULTRA 7 WF CPU",
  knownPartNumbers: ["Core-Ultra9", "Arrow-Lake8"],
  knownName: "Intel Unlocked Ultra 7 Desktop CPU 20 Cores",
};
/** A store's own list of its products: once a run, and no product's request. */
const INDEX = "https://index.test/";

/** What one address answers, `null` where it cannot be fetched. */
type Answer = { cards: ParsedCandidate[] } | { page: ParsedProduct } | null;
/** A page's body here is what the adapter's parser reads from it. */
const parsed = (body: string): NonNullable<Answer> | null =>
  body.startsWith("{") ? (JSON.parse(body) as NonNullable<Answer>) : null;

const page = (over: Partial<ParsedProduct> = {}): ParsedProduct => ({
  barcode: ANOTHER,
  additionalBarcodes: [],
  priceCents: 1000,
  inStock: true,
  title: null,
  sellerName: null,
  isFirstParty: null,
  unverifiableReason: null,
  category: null,
  ...over,
});

/** `store` as it is, but for what its pages say. */
const scripted = (store: RetailerAdapter): RetailerAdapter => ({
  ...store,
  buildSearchUrl: (query) => `https://${store.hosts[0]}/search/${query}`,
  parseSearchResults: (body) => {
    const read = parsed(body);
    return read !== null && "cards" in read ? read.cards : null;
  },
  parseProductPage: (body) => {
    const read = parsed(body);
    return read !== null && "page" in read ? read.page : null;
  },
  productIndex: store.productIndex && {
    ...store.productIndex,
    urls: [`${INDEX}list`],
    minListBytes: 0,
    minEntries: 1,
    parseListing: () => [`${INDEX}file`],
    parse: () => [{ itemId: "I0", url: "", name: "" }],
    candidates: () =>
      Array.from({ length: 12 }, (_, i) =>
        card(store, `I${i}`, { title: "Intel Ultra 7 WF CPU" }),
      ),
  },
});

const card = (
  store: RetailerAdapter,
  id: string,
  over: Partial<ParsedCandidate> = {},
): ParsedCandidate => ({
  itemId: id,
  url: `https://${store.hosts[0]}/p/${id}`,
  title: "Another CPU",
  brand: "Intel",
  model: null,
  priceCents: 1000,
  inStock: true,
  isFirstParty: true,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
  ...over,
});

/** Look `item` up at `store`, answering each search and page as told. */
function at(
  store: RetailerAdapter,
  search: (query: string, nth: number) => ParsedCandidate[] | null,
  product: (id: string, nth: number) => ParsedProduct | null = () => page(),
) {
  const searches: string[] = [];
  const pages: string[] = [];
  const fetcher: Fetcher = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch: (url) => {
      const query = url.split("/search/")[1];
      const id = url.split(`${store.hosts[0]}/p/`)[1];
      let answer: Answer | string = "<html></html>"; // names no product
      if (query !== undefined && !url.includes("google.com")) {
        const cards = search(query, searches.length);
        searches.push(query);
        answer = cards && { cards };
      } else if (id !== undefined) {
        const read = product(id, pages.length);
        pages.push(id);
        answer = read && { page: read };
      } else if (!url.startsWith(INDEX)) searches.push(url);
      if (answer === null)
        return Promise.reject(new FetchFailed(url, undefined, null, 1));
      const body = typeof answer === "string" ? answer : JSON.stringify(answer);
      return Promise.resolve({ url, body, cached: false, attempts: 1 });
    },
  };
  return { fetcher, searches, pages, adapter: scripted(store) };
}

const lookUp = async (
  told: ReturnType<typeof at>,
  over: Partial<ResolveRequest> = {},
  options: Partial<typeof DEFAULT_OPTIONS> = {},
  lastAttempt = false,
) =>
  resolveItem(
    { ...ITEM, ...over },
    told.adapter,
    told.fetcher,
    { ...DEFAULT_OPTIONS, ...options },
    undefined,
    undefined,
    lastAttempt,
  );

const STORES = [
  amazonAdapter,
  bestbuyAdapter,
  bhAdapter,
  neweggAdapter,
  costcoAdapter,
];

describe("one look-up keeps to its limit, whatever is left to ask", () => {
  it("is three of each, and five at Newegg alone", () => {
    expect(PER_LOOK_UP).toEqual({ searches: 3, pages: 3 });
    expect(NEWEGG_PER_LOOK_UP).toEqual({ searches: 5, pages: 5 });
    for (const { slug, pacing } of STORES)
      expect(pacing.perLookUp).toBe(
        slug === "newegg" ? NEWEGG_PER_LOOK_UP : undefined,
      );
  });

  it.each(STORES)("🔴 $slug: no search or page past it", async (store) => {
    const most = store.pacing.perLookUp ?? PER_LOOK_UP;
    for (const template of [null, "https://client.test/p/{sku}"]) {
      for (const over of [
        {},
        { partNumber: null },
        { partNumber: null, knownPartNumbers: [] },
      ]) {
        // Every search lists a dozen of its own, new and second-hand, and no
        // page helps.
        const told = at(store, (query) => [
          ...Array.from({ length: 10 }, (_, i) =>
            card(store, `${query}${i}`, { title: ITEM.productName ?? "" }),
          ),
          card(store, `${query}R1`, { title: "CPU (Renewed)" }),
          card(store, `${query}R2`, { title: "CPU (Renewed)" }),
        ]);
        const r = await lookUp(told, over, {
          clientCatalogueUrlTemplate: template,
        });
        // A store that is not searched is asked nothing: only who the item is.
        const identity =
          Number(template !== null) + Number(over.partNumber === null);
        expect(told.searches).toHaveLength(
          store.productIndex === null ? most.searches : identity,
        );
        expect(told.pages).toHaveLength(most.pages);
        expect(new Set(told.pages).size).toBe(most.pages);
        expect(r).toMatchObject({ failure: null, stoppedAtLimit: true });
        expect(r.outcome).not.toBe("verified");
      }
    }
  });

  it("🔴 the client's own catalogue page is one of the searches", async () => {
    const told = at(bestbuyAdapter, () => []);
    await lookUp(
      told,
      {},
      {
        clientCatalogueUrlTemplate: "https://client.test/p/{sku}",
      },
    );
    expect(told.searches).toEqual([UPC, "Core-Ultra9", "Arrow-Lake8"]);
    const one = at(bestbuyAdapter, () => []);
    await lookUp(
      one,
      { knownPartNumbers: [] },
      {
        clientCatalogueUrlTemplate: "https://client.test/p/{sku}",
      },
    );
    expect(one.searches).toEqual([
      UPC,
      "https://client.test/p/SKU-1",
      "Intel BX80768265KF-X1",
    ]);
  });

  it("what is past it was not asked: no failed search, page or trail", async () => {
    const told = at(neweggAdapter, () => []);
    const r = await lookUp(told);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      queriesTried: [
        "Core-Ultra9",
        "Arrow-Lake8",
        "Intel BX80768265KF-X1",
        "BX80768265KF-X1",
        "Intel 55044",
      ],
      searchesUnfetched: 0,
      searchesNotResultsPage: 0,
      probes: 0,
      probesUnanswered: 0,
      requests: 5,
      stoppedAtLimit: true,
    });
  });

  describe("and a run's one second try has its own", () => {
    let dir = "";
    beforeEach(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), "request-limit-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const run = async (told: ReturnType<typeof at>) => {
      const [r] = await runList([ITEM], told.adapter, told.fetcher, {
        ...RUN_DEFAULTS,
        runDir: dir,
      });
      return r;
    };

    it.each([
      [bestbuyAdapter, 3],
      [neweggAdapter, 5],
    ])(
      "🔴 $slug: twice its limit in all, where every page goes unread",
      async (store, most) => {
        const told = at(
          store,
          (query) => ["1", "2", "3"].map((n) => card(store, `${query}${n}`)),
          () => null,
        );
        const r = await run(told);
        expect(told.searches).toHaveLength(2 * most);
        expect(told.pages).toHaveLength(2 * most);
        expect(r).toMatchObject({ requests: 4 * most, stoppedAtLimit: true });
        expect(r?.failure).not.toBeNull();
      },
    );

    it("🔴 a look-up only its limit ended is not tried again", async () => {
      const told = at(neweggAdapter, () => []);
      await run(told);
      expect(told.searches).toHaveLength(NEWEGG_PER_LOOK_UP.searches);
    });
  });
});

describe("Newegg is asked each question once", () => {
  const says = (state: object) =>
    `<script>window.__initialState__ = ${JSON.stringify(state)};</script>`;
  // Its strict search says "0 items" of products its full one has (2026-12-25).
  const STRICT = says({
    Products: null,
    TotalItemCount: 0,
    ResultMessage: { RecallType: "ExactSearch" },
  });
  const HOME = says({ __ServiceDataMegaNav: [] });
  const asking = async (body: string) => {
    const asked: string[] = [];
    const fetcher: Fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch: (url) => {
        asked.push(url);
        return Promise.resolve({ url, body, cached: false, attempts: 1 });
      },
    };
    const r = await resolveItem(
      { barcode: ANOTHER, clientSku: "SKU-1", partNumber: "ZX-9" },
      neweggAdapter,
      fetcher,
    );
    return { r, asked };
  };

  it('🔴 and its "0 items" is an answer that found nothing', async () => {
    const { r, asked } = await asking(STRICT);
    expect(asked).toEqual(["https://www.newegg.com/p/pl?d=ZX-9"]);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      queryTrail: [{ query: "ZX-9", candidateCount: 0 }],
    });
    expect(r).not.toHaveProperty("stoppedAtLimit");
  });

  it("🔴 its home page is no answer, so the second try asks again", async () => {
    const { r, asked } = await asking(HOME);
    expect(asked).toHaveLength(1);
    expect(r).toMatchObject({ searchesNotResultsPage: 1 });
    expect(r.failure).toContain("not a results page");
  });
});

describe("a finding says that the limit ended its look-up", () => {
  const ONE = { knownPartNumbers: [], knownName: null, productName: null };
  const isIt = { model: "BX80768265KF-X1", title: "Intel BX80768265KF-X1" };

  it("🔴 not where the plan ended by itself, on the last search it had", async () => {
    const told = at(bestbuyAdapter, () => [
      card(bestbuyAdapter, "A1", { title: "Another" }),
    ]);
    const barcode = "4006381333931"; // derives no part number to ask by
    const r = await lookUp(told, { ...ONE, partNumber: "ZX-9", barcode });
    expect(told.searches).toEqual([barcode, "Intel ZX-9", "ZX-9"]);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
    expect(r).not.toHaveProperty("stoppedAtLimit");
  });

  it("🔴 never on a proven product, though more was left to open", async () => {
    // A fourth question is refused before the third page proves the product.
    const told = at(
      bestbuyAdapter,
      (query) => [card(bestbuyAdapter, `${query}1`)],
      (_, nth) => page({ barcode: nth === 2 ? UPC : ANOTHER }),
    );
    const r = await lookUp(told, { knownPartNumbers: ["Core-Ultra9"] });
    expect([told.searches.length, told.pages.length]).toEqual([3, 3]);
    expect(r).toMatchObject({ outcome: "verified", failure: null });
    expect(r).not.toHaveProperty("stoppedAtLimit");
  });

  it("🔴 the best listing it never opened goes to a person, its barcode unknown", async () => {
    const told = at(amazonAdapter, (query) =>
      query === UPC
        ? ["U1", "U2"].map((id) => card(amazonAdapter, id))
        : query === "Core-Ultra9"
          ? [card(amazonAdapter, "K1", { model: query })]
          : [card(amazonAdapter, "BEST", isIt)],
    );
    const r = await lookUp(told, { knownPartNumbers: ["Core-Ultra9"] });
    expect(told.pages).toEqual(["U1", "U2", "K1"]);
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      failure: null,
      match: { itemId: "BEST", retailerBarcode: null },
      stoppedAtLimit: true,
    });
  });

  it("🔴 but only once the second try is made, where another page went unread", async () => {
    const told = () =>
      at(
        amazonAdapter,
        (query) =>
          query === UPC
            ? ["U1", "U2"].map((id) => card(amazonAdapter, id))
            : query === "Core-Ultra9"
              ? [card(amazonAdapter, "K1", { model: query })]
              : [card(amazonAdapter, "BEST", isIt)],
        (id) => (id === "U2" ? null : page()),
      );
    const over = { knownPartNumbers: ["Core-Ultra9"] };
    const first = await lookUp(told(), over);
    expect(first).toMatchObject({ outcome: "not-found", match: null });
    expect(first.failure).toMatch(/was never opened.*could not be read/);
    expect(await lookUp(told(), over, {}, true)).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: "BEST" },
    });
  });
});

describe("a finding says that the brands were not compared", () => {
  const ONE = { knownPartNumbers: [], knownName: null, productName: null };
  const found = async (
    brand: string | null,
    theirs: string | null,
    barcode: string | null,
  ) =>
    lookUp(
      at(
        neweggAdapter,
        () => [
          card(neweggAdapter, "A1", {
            model: "BX80768265KF-X1",
            title: "BX80768265KF-X1 processor",
            brand: theirs,
          }),
        ],
        () => page({ barcode }),
      ),
      { ...ONE, brand },
    );

  it.each([
    ["the client gave none", null, "Intel", null],
    ["the client gave a dash", "-", "Intel", null],
    ["the listing states none", "Intel", null, null],
    ["the listing's is none in words", "Intel", "Generic Brand", null],
    ["its page shows another barcode", "Intel", null, ANOTHER],
  ])("🔴 where %s", async (_, brand, theirs, barcode) => {
    const r = await found(brand, theirs, barcode);
    expect(r.outcome).toBe(barcode === null ? "unverifiable" : "unconfirmed");
    expect(r).toMatchObject({ brandNotCompared: true });
  });

  it("not where both state one, nor on a proven product, nor on a miss", async () => {
    for (const r of [
      await found("Intel", "Intel", null),
      await found(null, null, UPC),
      await lookUp(
        at(neweggAdapter, () => []),
        { ...ONE, brand: null },
      ),
    ]) {
      expect(r).not.toHaveProperty("brandNotCompared");
    }
  });
});

it("🔴 a finding with neither is sent as it always was, field for field", async () => {
  const told = at(
    neweggAdapter,
    () => [card(neweggAdapter, "A1", { model: "BX80768265KF-X1" })],
    () => page({ barcode: UPC }),
  );
  const r = await lookUp(told, { knownPartNumbers: [], knownName: null });
  expect(Object.keys(r)).toEqual([
    "barcode",
    "clientSku",
    "candidatesSeen",
    "probes",
    "match",
    "alternatives",
    "failure",
    "searchesUnfetched",
    "searchesNotResultsPage",
    "probesUnanswered",
    "identity",
    "queriesTried",
    "requests",
    "outcome",
    "queryTrail",
  ]);
});
