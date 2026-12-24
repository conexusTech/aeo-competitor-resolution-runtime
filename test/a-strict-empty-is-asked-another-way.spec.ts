import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { isStrictEmpty, neweggAdapter } from "../src/adapters/newegg.js";
import type { RetailerAdapter } from "../src/adapters/types.js";
import { LIVE_DEFAULTS, LiveFetcher } from "../src/fetcher/live.js";
import {
  DEFAULT_OPTIONS,
  LOOK_ALIKE_REASON,
  type ResolveRequest,
} from "../src/resolve.js";
import {
  describeSearchTally,
  type RunOptions,
  RUN_DEFAULTS,
  runList,
  tallySearches,
} from "../src/run.js";

/**
 * 🔴 **Newegg's "0 items" is often its strict search's, not its full one's.**
 *
 * Its page names the search that answered (`RecallType`). Asked again later,
 * 101 of 236 strict zeros returned products for the same words (2026-12-25);
 * asked at other addresses of the same search, 18 of the 20 most stubborn did.
 *
 * ⚠️ Through the real adapter, the real `LiveFetcher` and a real disk cache;
 * only the vendor is a stub, and `setTimeout` runs at once.
 */

const UPC = "4006381333931";
/** One query is all this item asks. */
const ITEM = { barcode: UPC, clientSku: "SKU-1", partNumber: "ZX900TK" };

/** A search page, past the fetcher's least page size. */
const searchPage = (state: object): string =>
  `<script>window.__initialState__ = ${JSON.stringify(state)};</script>` +
  `<!--${"x".repeat(2500)}-->`;
const nothing = (RecallType: string): string =>
  searchPage({
    Products: null,
    TotalItemCount: 0,
    ResultMessage: { RecallType },
  });
const STRICT = nothing("ExactSearch");
const NOTHING = nothing("MultiSearch");
const listing = (
  Item: string,
  { type = "MultiSearch", ...cell }: Record<string, unknown> = {},
): string =>
  searchPage({
    Products: [
      {
        ItemCell: {
          Item,
          Model: "ZX900TK",
          Description: { Title: "Acme ZX900TK Widget" },
          ItemManufactory: { Manufactory: "Acme" },
          FinalPrice: 10,
          Instock: true,
          ...cell,
        },
      },
    ],
    TotalItemCount: 1,
    ResultMessage: { RecallType: type },
  });
/** A page of other products, no two pages sharing one; `model` is the first's. */
const others = (count: number, page: string, model?: string): string =>
  searchPage({
    Products: Array.from({ length: count }, (_, i) => ({
      ItemCell: {
        Item: `${page}${i}`,
        Model: i === 0 && model !== undefined ? model : `${page}-${i}`,
        Description: { Title: `Desk Lamp ${i}` },
        ItemManufactory: { Manufactory: "Acme" },
        FinalPrice: 10,
        Instock: true,
      },
    })),
    TotalItemCount: 80,
    ResultMessage: { RecallType: "MultiSearch" },
  });
const productPage = (barcode: string): string =>
  `"UPCCode":"${barcode}"<!--${"x".repeat(2500)}-->`;

let dir: string;
const realSetTimeout = globalThis.setTimeout;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "a-strict-empty-"));
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void) => {
    fn();
    return realSetTimeout(() => undefined, 0);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const ADDRESSES = [
  "",
  "&isdeptsrh=1",
  "&PageSize=36",
  "&isdeptsrh=1&PageSize=36",
  "&PageSize=60",
  "&isdeptsrh=1&PageSize=60",
  "&PageSize=96",
  "&isdeptsrh=1&PageSize=96",
];

/**
 * A run of one item, or of each of `over`, its retry included. `answer` gives the body of a search by
 * its query, its address (what follows the query) and how many searches were
 * sent before it, `null` for a failed fetch or 401 where our account is refused.
 * Pages publish `barcodes[id]`.
 */
async function run(
  answer: (
    query: string,
    address: string,
    before: number,
  ) => string | 401 | null,
  barcodes: Readonly<Record<string, string>> = { A1: UPC },
  over: Partial<ResolveRequest> | readonly Partial<ResolveRequest>[] = {},
  adapter: RetailerAdapter = neweggAdapter,
  options: Partial<RunOptions> = {},
) {
  const asked: string[] = [];
  const searches: string[] = [];
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
    const sent: unknown = JSON.parse(
      typeof init.body === "string" ? init.body : "{}",
    );
    const url = String(Reflect.get(Object(sent), "url"));
    asked.push(url);
    const search = /\/p\/pl\?d=([^&]*)(.*)$/.exec(url);
    let body: string | 401 | null;
    if (search === null) {
      body = productPage(barcodes[url.split("/p/")[1] ?? ""] ?? "");
    } else {
      const query = decodeURIComponent(search[1] ?? "");
      body = answer(query, search[2] ?? "", searches.length);
      searches.push(search[2] ?? "");
    }
    return Promise.resolve(
      typeof body === "string"
        ? new Response(body, { status: 200 })
        : new Response("", { status: body ?? 500 }),
    );
  });
  const fetcher = new LiveFetcher({
    ...LIVE_DEFAULTS,
    apiKey: "k",
    zone: "z",
    cacheDir: path.join(dir, "cache"),
  });
  const items = [over].flat().map((item) => ({ ...ITEM, ...item }));
  const results = await runList(items, adapter, fetcher, {
    ...RUN_DEFAULTS,
    ...DEFAULT_OPTIONS,
    clientCatalogueUrlTemplate: null,
    runDir: path.join(dir, "run"),
    ...options,
  });
  const [r] = results;
  // Every ask is charged to its item, whichever address it was sent to.
  expect(results.reduce((sum, one) => sum + one.requests, 0)).toBe(
    asked.length,
  );
  return { r, results, searches, asked };
}

describe("which of Newegg's searches answered", () => {
  it.each([
    ["the strict search, nothing", STRICT, true],
    [
      "another search but the full one, nothing",
      nothing("ProfileSearch"),
      true,
    ],
    ["no search at all: its home page", searchPage({ Other: 1 }), true],
    ["the full search, nothing", NOTHING, false],
    [
      "the strict search, a listing",
      listing("A1", { type: "ExactSearch" }),
      false,
    ],
    ["no page of results", "<html></html>", false],
    [
      "another country's shop, nothing",
      `${STRICT}<script>window.__neweggState__ = {"country":{"alpha3":"THA"}};</script>`,
      false,
    ],
    ["the committed corpus's reduced page", searchPage({}), false],
  ])("%s", (_, page, strict) => {
    expect(isStrictEmpty(page)).toBe(strict);
  });

  it("seven other addresses, the shorter pages first, and the first as it was", () => {
    const query = "A/B 1#2";
    const first = neweggAdapter.buildSearchUrl(query);
    expect(first).toBe("https://www.newegg.com/p/pl?d=A%2FB%201%232");
    expect(neweggAdapter.strictSearch?.otherSearchUrls(query)).toEqual(
      ADDRESSES.slice(1).map((address) => first + address),
    );
  });

  it("no other store has one: an empty page there is its answer", () => {
    for (const adapter of [
      amazonAdapter,
      bestbuyAdapter,
      bhAdapter,
      costcoAdapter,
    ])
      expect(adapter.strictSearch).toBeUndefined();
  });
});

describe("a strict empty is asked at another address", () => {
  it("🔴 and the product there is proven", async () => {
    const { r, searches } = await run((_, address) =>
      address === ADDRESSES[3] ? listing("A1") : STRICT,
    );
    expect(r).toMatchObject({ outcome: "verified", failure: null });
    expect(searches).toEqual(ADDRESSES.slice(0, 4));
    expect(r?.queryTrail).toEqual([{ query: "ZX900TK", candidateCount: 1 }]);
    expect(r).not.toHaveProperty("searchesStrictOnly");
  });

  it("the full search's nothing is a clean miss, wherever it answers", async () => {
    const once = await run(() => NOTHING);
    expect(once.r).toMatchObject({ outcome: "not-found", failure: null });
    expect(once.searches).toEqual([""]);

    rmSync(dir, { recursive: true, force: true });
    const second = await run((_, address) =>
      address === "" ? STRICT : NOTHING,
    );
    expect(second.r).toMatchObject({ outcome: "not-found", failure: null });
    expect(second.searches).toEqual(ADDRESSES.slice(0, 2));
    expect(second.r?.queryTrail[0]?.candidateCount).toBe(0);
  });

  it("the strict search's products are an answer: asked once", async () => {
    const { r, searches } = await run(() =>
      listing("A1", { type: "ExactSearch" }),
    );
    expect(r?.outcome).toBe("verified");
    expect(searches).toEqual([""]);
  });

  it.each([
    ["could not be fetched", null],
    ["was a block page", `<html></html><!--${"x".repeat(2500)}-->`],
  ])("one that %s is passed over for the next", async (_, bad) => {
    const { r, searches } = await run((__, address) =>
      address === "" ? STRICT : address === ADDRESSES[1] ? bad : listing("A1"),
    );
    expect(r).toMatchObject({ outcome: "verified", failure: null });
    expect([...new Set(searches)]).toEqual(ADDRESSES.slice(0, 3));
  });

  it("a first address nobody answered is not asked elsewhere: the retry asks it", async () => {
    const { r, searches } = await run(() => null);
    expect(new Set(searches)).toEqual(new Set([""]));
    expect(r?.failure).toMatch(/1 could not be fetched/);
    expect(r?.failure).not.toMatch(/full search/);
  });
});

describe("the whole plan is asked until a listing is the item's part number", () => {
  const US = "097855066237";
  const FAN = {
    barcode: US,
    brand: "Acme",
    partNumber: "ZX900TK",
    productName: "Quiet Tower Fan Heater",
  };
  const DERIVED = "Acme 06623";
  const PLAN = ["Acme ZX900TK", "ZX900TK", DERIVED, FAN.productName];
  const FOUND = listing("A1", { Model: null });
  /** What `found` does not name is strict, then `count` others. */
  const after =
    (count: number, found: Readonly<Record<string, string>>, model?: string) =>
    (query: string, address: string): string =>
      found[query] ??
      (address === "" ? STRICT : others(count, `P${query.length}`, model));

  it.each([
    ["its name, after pages of 36", FAN.productName, 36, undefined],
    ["its name, after pages of 70", FAN.productName, 70, undefined],
    // Only this one finds it: the name finds nothing.
    ["a number from its barcode, after pages of 36", DERIVED, 36, undefined],
    // Four digits of the barcode in another product's model.
    ["its name, after a model that is not it", FAN.productName, 4, "KX-9785"],
  ])("🔴 %s, proves it", async (_, query, count, model) => {
    const found = { [FAN.productName]: NOTHING, [query]: FOUND };
    const { r } = await run(after(count, found, model), { A1: US }, FAN);
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "A1" } });
    expect(r?.queriesTried).toEqual(PLAN);
  });

  it("🔴 and a miss is clean only after all of it", async () => {
    const { r } = await run(after(36, {}), {}, FAN);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
    expect(r?.queriesTried).toEqual(PLAN);
  });

  it("a listing whose model is the part number ends it", async () => {
    const { r } = await run(after(4, {}, FAN.partNumber), {}, FAN);
    expect(r?.queriesTried).toEqual(PLAN.slice(0, 1));
  });

  it.each([
    ["another maker's", "Zenith"],
    ["one the client gave no brand for", null],
    ["one whose brand the client gave as a dash", "-"],
  ])("🔴 but not where it is %s: the name proves it", async (_, brand) => {
    const { r } = await run(
      after(4, { [FAN.productName]: FOUND }, FAN.partNumber),
      { A1: US },
      { ...FAN, brand },
    );
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "A1" } });
  });

  it("a store with one address for a search ends it as before: past 60 listings, or at such a model, whoever makes it", async () => {
    const other: RetailerAdapter = { ...neweggAdapter };
    Reflect.deleteProperty(other, "strictSearch");
    for (const [page, brand] of [
      [others(70, "P"), "Acme"],
      [others(4, "P", "KX-9785"), "Acme"],
      [others(4, "P", FAN.partNumber), "Zenith"],
    ] as const) {
      const { r } = await run(() => page, {}, { ...FAN, brand }, other);
      expect(r?.queriesTried).toEqual([`${brand} ZX900TK`]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("answered by the strict search alone, nothing is known", () => {
  it("🔴 the item is a failure, never not carried, and asks no more than twice", async () => {
    const { r, results, searches } = await run(() => STRICT);
    expect(searches).toEqual([...ADDRESSES, ...ADDRESSES]);
    expect(r).toMatchObject({ outcome: "not-found", searchesStrictOnly: 2 });
    expect(r?.failure).toBe(
      "1 of 1 searches went unanswered by the retailer: 0 could not be " +
        "fetched and 0 came back as not a results page, and 1 came back " +
        "empty, never from its full search, so a miss here cannot be told " +
        "from a search nobody answered",
    );
    expect(r?.queryTrail).toEqual([{ query: "ZX900TK", candidateCount: null }]);
    expect(describeSearchTally(tallySearches(results))).toBe(
      "searches unanswered: 0 could not be fetched, 0 came back as not a " +
        "results page, 2 never reached the retailer's full search, across " +
        "1 item(s)",
    );
  });

  it("so is one answered with its home page, in words that hold for it too", async () => {
    const { r } = await run(() => searchPage({ Other: 1 }));
    expect(r?.failure).toMatch(/1 came back empty, never from its full search/);
  });

  it("🔴 the retry asks Newegg again, never the stored page, and finds it", async () => {
    const { r, searches } = await run((_, __, before) =>
      before < ADDRESSES.length ? STRICT : listing("A1"),
    );
    expect(r).toMatchObject({ outcome: "verified", failure: null });
    expect(searches).toEqual([...ADDRESSES, ""]);
  });
});

describe("a search only the strict one answered costs nothing in hand", () => {
  /** Both searches by part number are answered strictly; the name finds `card`. */
  const byName =
    (card: string) =>
    (query: string): string =>
      query.endsWith(ITEM.partNumber) ? STRICT : card;
  const ONE_TRY = [...ADDRESSES, ...ADDRESSES, ""];
  const NAMED = {
    brand: "Acme",
    partNumber: "ZX900TK",
    productName: "Quiet Tower Fan Heater",
  };

  it("a proof, and a listing stating the part number, stand at once", async () => {
    const found = byName(listing("A1"));
    const proven = await run(found, { A1: UPC }, NAMED);
    expect(proven.r?.outcome).toBe("verified");
    expect(proven.searches).toEqual(ONE_TRY);

    rmSync(dir, { recursive: true, force: true });
    const { r, searches } = await run(found, { A1: "" }, NAMED);
    expect(r).toMatchObject({ outcome: "unverifiable", failure: null });
    expect(searches).toEqual(ONE_TRY);
  });

  it("🔴 a look-alike waits for the retry, and then goes to a person", async () => {
    const card = listing("A1", {
      Model: null,
      Description: { Title: "Acme Quiet Tower Fan Heater" },
    });
    const { r } = await run(byName(card), { A1: "" }, NAMED);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      failure: null,
      match: { itemId: "A1", unverifiableReason: LOOK_ALIKE_REASON },
    });
    // Two a try. The name's own page was good, so it is not bought again.
    expect(r?.searchesStrictOnly).toBe(4);
  });

  it("🔴 so does a second-hand copy with the item's barcode, and it stands", async () => {
    const card = listing("A1", { Feature: { ProductType: 2 } });
    const { r } = await run(byName(card), { A1: UPC }, NAMED);
    expect(r).toMatchObject({
      outcome: "verified",
      failure: null,
      match: { itemId: "A1", priceCents: null },
    });
    // Two a try. The name's own page was good, so it is not bought again.
    expect(r?.searchesStrictOnly).toBe(4);
  });

  /** What a first try can hold that waits for the second, and how it is found. */
  const KNOWN = { brand: "Acme", knownPartNumbers: ["KN-90"] };
  const USED = { Feature: { ProductType: 2 } };
  const KNOWN_NAME = "Other Store Fan Name";
  const HELD = [
    {
      what: "a look-alike",
      card: listing("A1", {
        Model: null,
        Description: { Title: "Acme Quiet Tower Fan Heater" },
      }),
      barcode: "",
      over: NAMED,
      outcome: "unverifiable",
    },
    {
      what: "a listing stating another store's part number",
      card: listing("A1", {
        Model: "KN-90",
        Description: { Title: "Acme KN-90 Widget" },
      }),
      barcode: "",
      over: KNOWN,
      outcome: "unverifiable",
    },
    {
      what: "a second-hand copy",
      card: listing("A1", USED),
      barcode: UPC,
      over: NAMED,
      outcome: "verified",
    },
    {
      what: "a second-hand copy found by another store's part number",
      card: listing("A1", { ...USED, Model: "KN-90" }),
      barcode: UPC,
      over: KNOWN,
      outcome: "verified",
    },
  ] as const;
  type Held = (typeof HELD)[number];
  /** A first try that holds it, then a second answered with `second`. */
  const heldThen = (
    { card, barcode, over }: Held,
    second: string | 401 | null,
    options: Partial<RunOptions> = {},
    barcodes: Readonly<Record<string, string>> = {},
  ) => {
    let retrying = false;
    return run(
      (query) =>
        retrying ? second : query.endsWith(ITEM.partNumber) ? STRICT : card,
      { A1: barcode, ...barcodes },
      over,
      neweggAdapter,
      { onHeldBack: () => (retrying = true), ...options },
    );
  };

  describe.each(HELD)("$what", (held) => {
    const FOUND = {
      outcome: held.outcome,
      failure: null,
      match: { itemId: "A1" },
    };

    it("🔴 is filed where the second try is not reached", async () => {
      const { r } = await heldThen(held, null, { shouldRetry: () => false });
      expect(r).toMatchObject(FOUND);
      expect(r).not.toHaveProperty("heldForRetry");
    });

    it.each([
      ["fails", null],
      ["finds nothing", NOTHING],
      ["is refused with our account", 401 as const],
    ])("🔴 is filed where the second try %s", async (_, second) => {
      const { r } = await heldThen(held, second);
      expect(r).toMatchObject(FOUND);
    });

    it("gives way to a new listing the second try proves", async () => {
      const better = listing("B2");
      const { r } = await heldThen(held, better, {}, { B2: UPC });
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: "B2", priceCents: 1000 },
      });
    });
  });

  it("🔴 is filed too where our account was refused before its second try", async () => {
    let held = 0;
    const [{ card }] = HELD;
    const { results } = await run(
      (query) =>
        held === 2 ? 401 : query.endsWith(ITEM.partNumber) ? STRICT : card,
      { A1: "" },
      [NAMED, { ...NAMED, barcode: "5901234123457", clientSku: "SKU-2" }],
      neweggAdapter,
      { onHeldBack: () => held++, concurrency: 1 },
    );
    expect(results.map((one) => one.outcome)).toEqual([
      "unverifiable",
      "unverifiable",
    ]);
  });

  it("one that takes the place of a listing with another barcode stands at once", async () => {
    const other = listing("C3", {
      Model: null,
      Description: { Title: "Acme ZX900TK Heater" },
    });
    const { r } = await run(
      (query) =>
        query === "KN-90"
          ? HELD[0].card
          : query === ITEM.partNumber
            ? other
            : query === NAMED.productName
              ? NOTHING
              : STRICT,
      { A1: "", C3: "036000291452" },
      { ...NAMED, knownPartNumbers: ["KN-90"] },
    );
    expect(r).toMatchObject({
      outcome: "unverifiable",
      failure: null,
      match: { itemId: "A1", unverifiableReason: LOOK_ALIKE_REASON },
    });
    // One try: the brand and part number together, strict at every address.
    expect(r?.searchesStrictOnly).toBe(1);
  });

  it("a listing the second try leaves to a person replaces a look-alike, never a proof", async () => {
    const stated = listing("B2");
    const [lookAlike, , used] = HELD;
    const one = await heldThen(lookAlike, stated, {}, { B2: "" });
    expect(one.r?.match?.itemId).toBe("B2");

    rmSync(dir, { recursive: true, force: true });
    const two = await heldThen(used, stated, {}, { B2: "" });
    expect(two.r).toMatchObject({
      outcome: "verified",
      match: { itemId: "A1" },
    });
  });

  it("🔴 so does one stating the client's part number under another barcode", async () => {
    const { r } = await heldThen(
      HELD[0],
      listing("B2"),
      {},
      { B2: "036000291452" },
    );
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: "B2", retailerBarcode: "036000291452" },
    });
  });

  it.each([
    { held: HELD[1], filed: "A1", which: "never replaces" },
    { held: HELD[0], filed: "C3", which: "replaces" },
  ])("🔴 a look-alike $which $held.what", async ({ held, filed }) => {
    // The first try finds it at the second address: neither is stored.
    let retrying = false;
    const { r } = await run(
      (query, address) =>
        query !== "KN-90"
          ? STRICT
          : retrying
            ? HELD[0].card.replaceAll('"A1"', '"C3"')
            : address === ADDRESSES[1]
              ? held.card
              : STRICT,
      { A1: "", C3: "" },
      { ...NAMED, knownPartNumbers: ["KN-90"] },
      neweggAdapter,
      { onHeldBack: () => (retrying = true) },
    );
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: filed },
    });
  });

  it("🔴 nothing replaces it that our refused account cut short", async () => {
    let retrying = false;
    const { r, asked } = await run(
      (query) =>
        query === KNOWN_NAME
          ? retrying
            ? 401
            : STRICT
          : query.endsWith(ITEM.partNumber)
            ? retrying
              ? listing("B2")
              : STRICT
            : HELD[0].card,
      { A1: "", B2: "" },
      { ...NAMED, knownName: KNOWN_NAME },
      neweggAdapter,
      { onHeldBack: () => (retrying = true) },
    );
    expect(asked.at(-1)).toContain(encodeURIComponent(KNOWN_NAME));
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "A1" },
    });
  });

  it("CONTROL: held back for any other reason, it is a failure as before", async () => {
    for (const { card, barcode, over } of HELD) {
      const { r } = await run(
        (query) => (query === `Acme ${ITEM.partNumber}` ? null : card),
        { A1: barcode },
        { ...over, partNumber: ITEM.partNumber },
        neweggAdapter,
        { shouldRetry: () => false },
      );
      expect(r?.outcome).toBe("not-found");
      expect(r?.failure).toMatch(/1 could not be fetched/);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("🔴 what is asked only after an empty answer is asked after it", async () => {
    // A part number cut at 15 characters, asked without its cut end.
    const cut = await run(
      (query) => (query === "WDBWLG0120HBK" ? listing("A1") : STRICT),
      { A1: UPC },
      { partNumber: "WDBWLG0120HBK-N" },
    );
    expect(cut.r?.outcome).toBe("verified");

    rmSync(dir, { recursive: true, force: true });
    // The client's name, spelled out.
    const spelled = await run(
      (query) => (query.endsWith("WIFI") ? listing("A1") : STRICT),
      { A1: UPC },
      { partNumber: null, brand: "MSI", productName: "MAG X870E TOMAHAWK WF" },
    );
    expect(spelled.r?.outcome).toBe("verified");
  });
});
