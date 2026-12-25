import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { COSTCO_PRODUCT_INDEX, costcoAdapter } from "../src/adapters/costco.js";
import { NEWEGG_PER_LOOK_UP, neweggAdapter } from "../src/adapters/newegg.js";
import { CAPTURE_DISABLED } from "../src/capture/types.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  QuerySupport,
  RetailerAdapter,
} from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import {
  MAX_KNOWN_NAME_LENGTH,
  MAX_PART_NUMBER_LENGTH,
  parseJob,
} from "../src/gateway/client.js";
import { readJobEnvelope } from "../src/job-file.js";
import { runDispatchedJob } from "../src/queue-run.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  LOOK_ALIKE_REASON,
  resolveItem,
  type ProbeMemory,
  type Resolution,
  type ResolveRequest,
} from "../src/resolve.js";

/**
 * 🔴 **What another store proved decides what to ask, never what is proven.**
 *
 * Micro Center's file cuts part numbers at 15 characters, so Newegg was asked
 * `100-100001973WO` for a product it lists first under `100-100001973WOF`
 * (measured 2026-12-24: 14 of 38 such misses were found by the full part
 * number Best Buy or B&H publishes under the same barcode). The gateway now
 * sends what other retailers' listings of the item state: `knownPartNumbers`,
 * and `knownName`. A pairing is still proven only by the barcode the
 * retailer's own page publishes.
 */

const UPC = "730143316019";
const OTHER_UPC = "036000291452";
/** An EAN-13 derives no part number, so a row under it asks one question less. */
const EAN = "4006381333931";
const CUT = "100-100001973WO";
const FULL = "100-100001973WOF";

const card = (id: string, over: Partial<ParsedCandidate> = {}) => ({
  itemId: id,
  url: `https://r.test/p/${id}`,
  model: null,
  title: `Listing ${id}`,
  brand: null,
  priceCents: 1299,
  inStock: true,
  isFirstParty: true,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
  ...over,
});
const cards = (
  length: number,
  prefix: string,
  over: Partial<ParsedCandidate> = {},
): ParsedCandidate[] =>
  Array.from({ length }, (_, i) => card(`${prefix}${i}`, over));

const page = (
  barcode: string | null,
  over: Partial<ParsedProduct> = {},
): ParsedProduct => ({
  barcode,
  additionalBarcodes: [],
  priceCents: null,
  inStock: null,
  title: null,
  sellerName: null,
  isFirstParty: null,
  unverifiableReason: null,
  category: null,
  ...over,
});

/** Newegg's shape: no barcode search, and no numeric query past 9 digits. */
const NO_BARCODE: QuerySupport = {
  maxNumericQueryDigits: 9,
  barcodeIsSearchable: false,
  partNumberNeedsBrand: false,
  partNumberPunctuationMatters: false,
};
/** Best Buy's shape. */
const BARCODE_FIRST: QuerySupport = {
  maxNumericQueryDigits: null,
  barcodeIsSearchable: true,
  partNumberNeedsBrand: false,
  partNumberPunctuationMatters: false,
};
/** B&H's shape. */
const NEEDS_BRAND: QuerySupport = {
  ...BARCODE_FIRST,
  partNumberNeedsBrand: true,
  partNumberPunctuationMatters: false,
};

/** Amazon's shape: 48 unrelated listings for a barcode it does not know. */
const MAY_BE_UNRELATED: QuerySupport = {
  ...BARCODE_FIRST,
  barcodeAnswersMayBeUnrelated: true,
};

/**
 * A retailer answering `results[query]`, and every other query with an empty
 * page. A listing with no page of its own publishes another product's barcode;
 * a page that is `"gone"` says it is no longer sold, and one that is `null`
 * — like a query that is — is never read.
 */
function retailer(
  querySupport: QuerySupport,
  results: Readonly<Record<string, readonly ParsedCandidate[] | null>>,
  pages: Readonly<Record<string, ParsedProduct | "gone" | null>> = {},
  /** The vendor refuses our account from this request on. */
  refusedFrom = Infinity,
) {
  const asked: string[] = [];
  const pageOf = (body: string) => {
    const id = body.split("/p/")[1] ?? "";
    return id in pages ? pages[id] : page(OTHER_UPC);
  };
  const adapter: RetailerAdapter = {
    slug: "fake",
    querySupport,
    pacing: {
      pagesAtOnce: 1,
      // As Newegg, the store that answers no barcode.
      ...(!querySupport.barcodeIsSearchable && {
        perLookUp: NEWEGG_PER_LOOK_UP,
      }),
    },
    fetchProfile: { country: null, timeoutMs: null },
    productIndex: null,
    hosts: ["r.test"],
    buildSearchUrl: (q) => `search:${q}`,
    parseSearchResults: (body) => {
      const found = results[body.slice("search:".length)];
      return found === null ? null : [...(found ?? [])];
    },
    parseProductPage: (body) => {
      const read = pageOf(body);
      return read === "gone" || read === undefined ? null : read;
    },
    isNoLongerSoldPage: (body) => pageOf(body) === "gone",
  };
  const fetcher: Fetcher = {
    get liveRequestCount() {
      return asked.length;
    },
    pagesDelivered: 0,
    get accountRefused() {
      return asked.length >= refusedFrom;
    },
    fetch: (url): Promise<FetchResult> => {
      asked.push(url);
      if (asked.length >= refusedFrom)
        return Promise.reject(new FetchFailed(url, undefined, 401, 1));
      return url.startsWith("https://www.google.com/")
        ? Promise.reject(new FetchFailed(url, undefined, null, 1))
        : Promise.resolve({ url, body: url, cached: false, attempts: 1 });
    },
  };
  const requestOf = (over: Partial<ResolveRequest>): ResolveRequest => ({
    barcode: UPC,
    clientSku: "974659",
    ...over,
  });
  const options = { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null };
  return {
    asked,
    /** What a run files for the item, its retry after it included. */
    run: async (over: Partial<ResolveRequest>): Promise<Resolution[]> => {
      asked.length = 0;
      const runDir = await mkdtemp(path.join(tmpdir(), "resolution-used-"));
      try {
        return await runList([requestOf(over)], adapter, fetcher, {
          ...RUN_DEFAULTS,
          ...options,
          runDir,
        });
      } finally {
        await rm(runDir, { recursive: true, force: true });
      }
    },
    /** The listings opened, in order, on any host. */
    opened: () => asked.flatMap((url) => url.split("/p/")[1] ?? []),
    resolve: (over: Partial<ResolveRequest>, memory?: ProbeMemory) => {
      asked.length = 0;
      return resolveItem(requestOf(over), adapter, fetcher, options, memory);
    },
  };
}
const CLIENT = { partNumber: CUT, brand: "AMD" } as const;

describe("the job carries what another store proved", () => {
  const job = (over: Record<string, unknown>) =>
    parseJob(
      {
        retailerSlug: "newegg",
        items: [{ barcode: UPC, clientSku: "1", ...over }],
        capture: null,
      },
      "run-1",
    ).items[0];

  it("reads both fields, and reads them absent or null as nothing known", () => {
    const item = job({ knownPartNumbers: [FULL, "X"], knownName: "AMD Ryzen" });
    expect(item?.knownPartNumbers).toEqual([FULL, "X"]);
    expect(item?.knownName).toBe("AMD Ryzen");
    for (const over of [{}, { knownPartNumbers: null, knownName: null }]) {
      expect(job(over)?.knownPartNumbers).toEqual([]);
      expect(job(over)?.knownName).toBeNull();
    }
  });

  it.each([
    [{ knownPartNumbers: FULL }, /'knownPartNumbers' that is not a list/],
    [{ knownPartNumbers: ["A1", "B2", "C3"] }, /more than 2 'knownPartNumb/],
    [{ knownPartNumbers: [7] }, /'knownPartNumbers' entry that is not text/],
    [{ knownPartNumbers: [""] }, /entry that is not text of 1 to 128/],
    [
      { knownPartNumbers: ["P".repeat(MAX_PART_NUMBER_LENGTH + 1)] },
      /entry that is not text of 1 to 128/,
    ],
    [{ knownName: 7 }, /non-string 'knownName'/],
    [
      { knownName: "N".repeat(MAX_KNOWN_NAME_LENGTH + 1) },
      /'knownName' longer than 512/,
    ],
  ])("refuses the job over a malformed field: %o", async (over, message) => {
    expect(() => job(over)).toThrow(message);
    expect(() => job(over)).toThrow(/item 0 of run run-1/);

    // A job file is held to the same rule.
    const dir = await mkdtemp(path.join(tmpdir(), "resolution-known-"));
    try {
      const file = path.join(dir, "job.json");
      const items = [{ barcode: UPC, clientSku: "1", ...over }];
      await writeFile(file, JSON.stringify({ retailerSlug: "newegg", items }));
      await expect(readJobEnvelope(file)).rejects.toThrow(message);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("🔴 hands both to the run", async () => {
    let seen: readonly ResolveRequest[] = [];
    const item = job({ knownPartNumbers: [FULL], knownName: "AMD Ryzen" });
    await runDispatchedJob({
      dispatch: { resolutionRunId: "run-1", retailerSlug: "newegg" } as never,
      client: {
        fetchJob: () =>
          Promise.resolve({
            retailerSlug: "newegg",
            items: [item],
            capture: CAPTURE_DISABLED,
            pagesAtOnce: null,
            stopTakingItemsAfterSec: null,
            legId: null,
          }),
      } as never,
      reporter: {
        load: () => Promise.resolve(),
        acknowledgedCount: 0,
        isRunGone: false,
        reportCompleted: () => Promise.resolve(),
        reportError: () => Promise.resolve(),
        flush: () => Promise.resolve(),
      } as never,
      adapterFor: () => costcoAdapter,
      fetcher: {
        fetch: () => Promise.reject(new Error("not exercised")),
        liveRequestCount: 0,
        pagesDelivered: 0,
      },
      runList: (items) => {
        seen = items;
        return Promise.resolve([]);
      },
      baseOptions: { ...RUN_DEFAULTS, runDir: tmpdir() },
      log: () => {},
    });
    expect(seen[0]?.knownPartNumbers).toEqual([FULL]);
    expect(seen[0]?.knownName).toBe("AMD Ryzen");
  });
});

describe("what another store proved is asked apart from the client's own words", () => {
  const right = card("RIGHT", { model: FULL, title: "AMD Ryzen 7 9850X3D" });
  const known = { ...CLIENT, knownPartNumbers: [FULL] };

  it("🔴 the listing that states it, at an address never opened, makes the miss a failure", async () => {
    const odd = { ...right, url: "https://r.test/p/RIGHT 1" };
    const shop = retailer(NO_BARCODE, { [FULL]: [odd, card("OTHER")] });
    const r = await shop.resolve(known);
    expect([r.outcome, r.probesUnanswered]).toEqual(["not-found", 1]);
    expect(r.failure).toMatch(/1 of \d product pages could not be read/);
    expect(shop.asked).not.toContain(odd.url);
    // CONTROL: one that states something else is no reason to doubt a miss.
    const other = await retailer(NO_BARCODE, {
      [FULL]: [{ ...odd, model: "OTHER-1" }],
    }).resolve(known);
    expect([other.outcome, other.failure]).toEqual(["not-found", null]);
  });

  it("a listing at an address never opened counts only as the item's, and only unread", async () => {
    // B&H's shape: another brand's, under the same number, was never the item.
    const theirs = { ...right, model: CUT, url: "https://r.test/p/THEIRS 1" };
    for (const [brand, unread] of [
      ["Uttermost", 0],
      ["AMD", 1],
    ] as const) {
      const shop = retailer(NEEDS_BRAND, { [CUT]: [{ ...theirs, brand }] });
      const r = await shop.resolve(CLIENT);
      expect([brand, r.probesUnanswered]).toEqual([brand, unread]);
    }
    // The same listing written plainly elsewhere is read there.
    const plain = { ...theirs, url: "https://r.test/p/THEIRS" };
    const both = retailer(
      NO_BARCODE,
      { [CUT]: [theirs, plain] },
      { THEIRS: page(UPC) },
    );
    const r = await both.resolve(CLIENT);
    expect([r.outcome, r.match?.url, r.probesUnanswered]).toEqual([
      "verified",
      plain.url,
      0,
    ]);
  });

  it("🔴 finds what the cut part number does not, proven by the page's barcode", async () => {
    const shop = retailer(
      NO_BARCODE,
      { [FULL]: [right] },
      { RIGHT: page(UPC) },
    );
    expect((await shop.resolve(CLIENT)).outcome).toBe("not-found");

    const r = await shop.resolve(known);
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("RIGHT");
    expect(r.match?.retailerBarcode).toBe(UPC);
    expect(r.queryTrail).toEqual([{ query: FULL, candidateCount: 1 }]);
    expect(r).toMatchObject({ candidatesSeen: 1, probes: 1, requests: 2 });
    // 🔴 The other store's words are never the item's identity.
    expect(r.identity).toBeNull();
  });

  it("🔴 after the barcode, before the client's path, which has the searches left", async () => {
    const flood = cards(48, "K");
    const shop = retailer(BARCODE_FIRST, {
      [FULL]: flood,
      "ZX-81": flood,
      "AMD Ryzen": [card("OWN", { model: "R7-9850X3D", brand: "AMD" })],
    });
    // No part number: the search-engine lookup is still made.
    const row = { brand: "AMD", productName: "Ryzen" };
    await shop.resolve(row);
    const own = [...shop.asked];
    expect(own[1]).toContain("google");

    const knownName = "AMD Ryzen 7 9850X3D"; // a search is never asked by it
    const one = await shop.resolve({
      ...row,
      knownPartNumbers: [FULL],
      knownName,
    });
    expect(shop.asked).toEqual([
      own[0],
      `search:${FULL}`,
      "https://r.test/p/K0",
      "https://r.test/p/K1",
      own[1],
    ]);
    expect(one).toMatchObject({ stoppedAtLimit: true, requests: 5 });

    const after = await shop.resolve({
      ...row,
      knownPartNumbers: [FULL, "ZX-81"],
      knownName,
    });
    expect(shop.asked).toEqual([
      own[0],
      `search:${FULL}`,
      "search:ZX-81",
      "https://r.test/p/K0",
      "https://r.test/p/K1",
    ]);
    // Counted and reported in the order asked.
    expect(after.queriesTried).toEqual([UPC, FULL, "ZX-81"]);
    expect(after.queryTrail.map((q) => q.query)).toEqual(after.queriesTried);
    expect(after).toMatchObject({
      candidatesSeen: 96,
      probes: 2,
      requests: 5,
      stoppedAtLimit: true,
    });
  });

  it("is not asked where the barcode already proved the item", async () => {
    const shop = retailer(
      BARCODE_FIRST,
      { [UPC]: [right] },
      { RIGHT: page(UPC) },
    );
    await shop.resolve(known);
    expect(shop.asked).toEqual([`search:${UPC}`, "https://r.test/p/RIGHT"]);
  });

  it("asks nothing the client's own path asks, nor what names no product", async () => {
    const shop = retailer(BARCODE_FIRST, {});
    const before = (await shop.resolve(CLIENT)).queriesTried;
    for (const value of [
      ` ${CUT.toLowerCase()} `, // the client's own
      UPC, // the barcode, and in another width
      `00${UPC}`,
      "1", // fewer than four letters and digits
      "A-1 B",
    ]) {
      const r = await shop.resolve({ ...CLIENT, knownPartNumbers: [value] });
      expect(r.queriesTried).toEqual(before);
    }
    const twice = await shop.resolve({
      ...CLIENT,
      knownPartNumbers: [FULL, FULL.toLowerCase()],
    });
    expect(twice.queriesTried).toEqual([UPC, FULL, before[1]]);
    // Newegg refuses a long number, and is never asked one.
    const newegg = retailer(NO_BARCODE, {});
    const long = await newegg.resolve({
      ...CLIENT,
      knownPartNumbers: ["1234567890"],
    });
    expect(long.queriesTried).not.toContain("1234567890");
    // A dash is another query on purpose: Newegg finds one and not the other.
    const dashed = await shop.resolve({
      partNumber: "MGZNDSGN07MR2",
      knownPartNumbers: ["MGZ-NDSG-N07M-R2"],
    });
    expect(dashed.queriesTried).toContain("MGZ-NDSG-N07M-R2");
  });

  it("asks one query once, whichever path asks it first", async () => {
    // Another store's model is what the client's plan is about to ask.
    const query = `AMD ${CUT}`;
    const shop = retailer(NO_BARCODE, { [query]: cards(3, "T") });
    const before = await shop.resolve(CLIENT);
    const r = await shop.resolve({ ...CLIENT, knownPartNumbers: [query] });
    expect(shop.asked.filter((url) => url === `search:${query}`)).toHaveLength(
      1,
    );
    expect(r.queryTrail).toEqual(before.queryTrail);
    expect(r.candidatesSeen).toBe(before.candidatesSeen);
    // What it was answered with reaches the client's own path too, as if that
    // path had asked it, and the two pages already opened are not bought again.
    expect(shop.opened()).toEqual(["T0", "T1", "T2"]);
  });

  it("is asked beside an item its own row gives nothing to ask by", async () => {
    const shop = retailer(NO_BARCODE, { [FULL]: cards(3, "K") });
    const r = await shop.resolve({ knownPartNumbers: [FULL] });
    expect(r.failure).toMatch(/could not establish what this item is/);
    expect(r.queryTrail).toEqual([{ query: FULL, candidateCount: 3 }]);
    expect(r).toMatchObject({ candidatesSeen: 3, probes: 2 });
  });
});

describe("two pages in all, and only a proof ends the item", () => {
  const known = { ...CLIENT, knownPartNumbers: [FULL] };
  const exact = (id: string, over: Partial<ParsedCandidate> = {}) =>
    card(id, { model: FULL.toLowerCase(), brand: "AMD", ...over });

  it("the item's brand stating the known value first, then the retailer's order", async () => {
    const answers = [
      card("CABLE", { model: FULL, brand: "C2G" }),
      card("SECOND"),
      exact("CPU"),
      exact("TRAY"),
    ];
    const shop = retailer(NO_BARCODE, { [FULL]: answers });
    await shop.resolve(known);
    expect(shop.opened()).toEqual(["CPU", "TRAY"]);

    const plain = retailer(NO_BARCODE, {
      [FULL]: [...answers.slice(0, 2), card("THIRD")],
    });
    await plain.resolve(known);
    expect(plain.opened()).toEqual(["CABLE", "SECOND"]);
  });

  it("🔴 the store's own offer before a marketplace one, of those that state it", async () => {
    const market = { isFirstParty: false, sellerName: "GreenElectronics" };
    const answers = [
      exact("M1", market),
      exact("UNSTATED", { isFirstParty: null }),
      card("OWN-OTHER"),
      exact("OWN"),
      exact("OWN2"),
    ];
    const shop = retailer(NO_BARCODE, { [FULL]: answers }, { OWN: page(UPC) });
    expect((await shop.resolve(known)).match?.itemId).toBe("OWN");
    expect(shop.opened()).toEqual(["OWN"]);

    // Proving nothing, the second page is the next of its own; and one that
    // does not state the part number is never put first for being its own.
    const unproven = retailer(NO_BARCODE, { [FULL]: answers });
    await unproven.resolve(known);
    expect(unproven.opened()).toEqual(["OWN", "OWN2"]);
  });

  it("one page for each value's first exact listing, before the next is asked", async () => {
    // `H390` is a name several products share; the full part number is not.
    const both = { ...CLIENT, knownPartNumbers: ["H390", FULL] };
    const shared = cards(3, "H", { model: "H390", brand: "AMD" });
    const shop = retailer(
      NO_BARCODE,
      { H390: shared, [FULL]: [exact("RIGHT")] },
      { RIGHT: page(UPC) },
    );
    expect((await shop.resolve(both)).match?.itemId).toBe("RIGHT");
    expect(shop.asked).toEqual([
      "search:H390",
      "https://r.test/p/H0",
      `search:${FULL}`,
      "https://r.test/p/RIGHT",
    ]);
  });

  it.each([
    ["no longer sold", {}, "gone"],
    ["another barcode's", {}, page(OTHER_UPC)],
    ["a partial answer naming nothing", { partialMatch: true }, page(UPC)],
    ["off the retailer's hosts", { url: "https://x.test/p/L" }, page(UPC)],
  ] as const)(
    "proves nothing by a listing that is %s",
    async (_, over, read) => {
      const shop = retailer(
        NO_BARCODE,
        { [FULL]: [card("L", over)] },
        { L: read },
      );
      const r = await shop.resolve(known);
      expect(r.outcome).toBe("not-found");
      // 🔴 Answered, every one of them: a clean miss, never a failure.
      expect(r.failure).toBeNull();
      expect(shop.opened()).toEqual(
        ["url", "partialMatch"].some((k) => k in over) ? [] : ["L"],
      );
    },
  );

  it("opens a partial answer's listing only where it states the known value", async () => {
    const shop = retailer(
      NEEDS_BRAND,
      {
        [FULL]: [
          card("KIT", { partialMatch: true }),
          exact("CPU", { partialMatch: true }),
        ],
      },
      { CPU: page(UPC) },
    );
    expect((await shop.resolve(known)).match?.itemId).toBe("CPU");
    expect(shop.opened()).toEqual(["CPU"]);
  });

  it.each([
    ["read", page(OTHER_UPC)],
    ["found no longer sold", "gone"],
  ] as const)(
    "never opens again what the barcode's answer already %s",
    async (_, read) => {
      const shop = retailer(
        BARCODE_FIRST,
        { [UPC]: [exact("A")], [FULL]: [exact("A"), exact("B")] },
        { A: read },
      );
      const { probes } = await shop.resolve(known);
      expect(shop.opened()).toEqual(["A", "B"]);
      expect(probes).toBe(2);
    },
  );

  it("a page an earlier item read proves it for free, whatever its place", async () => {
    const memory = createProbeMemory();
    memory.remember("K7", [UPC], false, FULL);
    memory.remember("K5", [UPC], true);
    const shop = retailer(NO_BARCODE, { [FULL]: cards(9, "K") });
    const r = await shop.resolve(known, memory);
    expect(r.match).toMatchObject({ itemId: "K7", model: FULL });
    expect(shop.opened()).toEqual(["K0", "K1"]);
    // 🔴 What it opened is kept from the later items' own paths.
    expect(memory.get("K0")).toBeUndefined();
  });
});

/**
 * 🔴 **Second-hand is the fallback here too** (the lead, 2026-12-24): a product
 * the client's words do not find, sold only used, failed on every run.
 */
describe("a second-hand listing that agrees, found by what another store states", () => {
  const known = { ...CLIENT, knownPartNumbers: [FULL] };
  const NO_PRICE = { priceCents: null, priceSource: null, inStock: null };
  const used = (id: string) =>
    card(id, { model: FULL, brand: "AMD", secondHand: true });
  const fresh = (id: string) => card(id, { model: FULL, brand: "AMD" });

  it.each([
    ["by its card's title", { title: "AMD Ryzen (Renewed)" }, page(UPC)],
    ["by its page's title", {}, page(UPC, { title: "Ryzen, Refurbished" })],
    ["stated by its card", { secondHand: true }, page(UPC)],
    ["stated by its page", {}, page(UPC, { secondHand: true })],
  ])(
    "🔴 is the item, with no price or stock, where the client's path finds nothing: %s",
    async (_, over, read) => {
      const found = { [FULL]: [card("L", over)] };
      const shop = retailer(NO_BARCODE, found, { L: read });
      const r = await shop.resolve(known);
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: "L", retailerBarcode: UPC, ...NO_PRICE },
      });
      expect(shop.opened()).toEqual(["L"]);
      // The client's own path was asked first, whole.
      expect(r.queriesTried.length).toBeGreaterThan(1);
      expect(r.identity).not.toBeNull();
      // 🔴 Never where identifying the item failed: its searches were not asked.
      const bare = await shop.resolve({ knownPartNumbers: [FULL] });
      expect(bare).toMatchObject({ outcome: "not-found", match: null });
      expect(bare.failure).toMatch(/could not establish what this item is/);
    },
  );

  it("🔴 the new ones have the stage's two pages first", async () => {
    const pages = { USED: page(UPC) };
    const two = [used("USED"), fresh("N1"), card("N2")];
    const full = retailer(NO_BARCODE, { [FULL]: two }, pages);
    expect(await full.resolve(known)).toMatchObject({
      outcome: "not-found",
      failure: null,
    });
    expect(full.opened()).toEqual(["N1", "N2"]);

    const one = [used("USED"), used("USED2"), card("N2")];
    const left = retailer(NO_BARCODE, { [FULL]: one }, pages);
    expect((await left.resolve(known)).match?.itemId).toBe("USED");
    expect(left.opened()).toEqual(["N2", "USED"]);
  });

  it("one that agrees is enough: no second is opened", async () => {
    const two = [used("USED"), used("USED2")];
    const pages = { USED: page(UPC), USED2: page(UPC) };
    const shop = retailer(NO_BARCODE, { [FULL]: two }, pages);
    expect((await shop.resolve(known)).match?.itemId).toBe("USED");
    expect(shop.opened()).toEqual(["USED"]);
  });

  it("🔴 not while a new listing's page is unread, by either path", async () => {
    const answers = { [FULL]: [used("USED"), card("N1")] };
    const unread = { USED: page(UPC), N1: null };
    const apart = await retailer(NO_BARCODE, answers, unread).resolve(known);
    expect(apart).toMatchObject({ outcome: "not-found", match: null });
    expect(apart.failure).toMatch(/1 of 2 product pages could not be read/);

    const own = { [FULL]: [used("USED")], [`AMD ${CUT}`]: [card("N1")] };
    const later = await retailer(NO_BARCODE, own, unread).resolve(known);
    expect(later).toMatchObject({ outcome: "not-found", match: null });
    expect(later.failure).not.toBeNull();

    // Read when the client's path asks again: the new one is ruled out.
    const again = { ...answers, [`AMD ${CUT}`]: [card("N1")] };
    const shop = retailer(NO_BARCODE, again, {
      USED: page(UPC),
      get N1() {
        return shop.opened().length < 3 ? null : page(OTHER_UPC);
      },
    });
    expect((await shop.resolve(known)).match?.itemId).toBe("USED");
    expect(shop.opened()).toEqual(["N1", "USED", "N1"]);
  });

  it("🔴 a listing of the client's own words nobody opened holds it back once", async () => {
    // Those no longer sold have the pages of both tries, each bought once, and
    // one is left.
    const own = cards(10, "G", { model: CUT, brand: "AMD" });
    const gone = Object.fromEntries(
      own.slice(0, 9).map(({ itemId }) => [itemId, "gone" as const]),
    );
    const shop = retailer(
      NO_BARCODE,
      { [FULL]: [used("USED")], [`AMD ${CUT}`]: own },
      { USED: page(UPC), ...gone },
    );
    const first = await shop.resolve(known);
    expect(first).toMatchObject({ outcome: "not-found", match: null });
    expect(first.failure).toMatch(/second-hand.*page was not opened/);
    const [r] = await shop.run(known);
    expect(shop.opened()).toEqual([
      ...["USED", "G0", "G1", "G2", "G3"],
      ...["G4", "G5", "G6", "G7", "G8"],
    ]);
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "USED" } });
  });

  it("an unread second-hand page does not hold it back", async () => {
    const answers = { [FULL]: [used("U1"), used("U2")] };
    const shop = retailer(NO_BARCODE, answers, { U1: null, U2: page(UPC) });
    expect((await shop.resolve(known)).match?.itemId).toBe("U2");
  });

  it("read for an earlier item, it costs no page", async () => {
    const memory = createProbeMemory();
    memory.remember("USED", [UPC], true);
    const shop = retailer(NO_BARCODE, { [FULL]: [fresh("USED")] });
    const r = await shop.resolve(known, memory);
    expect(r).toMatchObject({ outcome: "verified", match: NO_PRICE });
    expect(shop.opened()).toEqual([]);
  });

  it("🔴 the client's path has its say first: its own proof, or its listing for a person", async () => {
    const answers = { [FULL]: [used("USED")], [`AMD ${CUT}`]: [card("OWN")] };
    const proven = { USED: page(UPC), OWN: page(UPC) };
    const shop = retailer(NO_BARCODE, answers, proven);
    expect((await shop.resolve(known)).match).toMatchObject({
      itemId: "OWN",
      priceCents: 1299,
    });
    const shown = { USED: page(UPC), OWN: page(null, { model: CUT }) };
    const r = await retailer(NO_BARCODE, answers, shown).resolve(known);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "OWN" },
    });
  });
});

/**
 * 🔴 **A search nobody answered may hold the new listing**, as an unread page
 * may: dropped once, it filed the item on a used listing with no price and no
 * failure, so the run's retry never asked again.
 */
describe("a used listing settles nothing while a search went unanswered", () => {
  const NEW_AT_ITS_PRICE = {
    outcome: "verified",
    failure: null,
    match: { itemId: "NEW", priceCents: 1299 },
  };
  const used = (model: string, brand = "AMD") =>
    card("USED", { model, brand, secondHand: true });
  const fresh = (model: string, brand = "AMD") => card("NEW", { model, brand });
  const PAGES = { USED: page(UPC), NEW: page(UPC) };

  /** `found`, to every ask of its query but the first. */
  const droppedOnce = (found: readonly ParsedCandidate[]) => {
    let asks = 0;
    return () => (asks++ === 0 ? null : found);
  };

  it("🔴 the client's own search, the used one found by another store's words", async () => {
    const known = "RX-9070XT-16G";
    const own = "RX9070XT16G";
    const answer = droppedOnce([fresh(own, "Gigabyte")]);
    const shop = retailer(
      NO_BARCODE,
      {
        [known]: [used(known, "Gigabyte")],
        get [`Gigabyte ${own}`]() {
          return answer();
        },
      },
      PAGES,
    );
    const [r] = await shop.run({
      partNumber: own,
      brand: "Gigabyte",
      knownPartNumbers: [known],
    });
    expect(r).toMatchObject(NEW_AT_ITS_PRICE);
  });

  it.each([
    ["another store's words", { ...CLIENT, knownPartNumbers: [FULL] }, FULL],
    ["the client's own", CLIENT, `AMD ${CUT}`],
  ])(
    "🔴 the barcode search, the used one found by %s",
    async (_, row, query) => {
      const answer = droppedOnce([fresh(CUT)]);
      const results = {
        [query]: [used(query === FULL ? FULL : CUT)],
        get [UPC]() {
          return answer();
        },
      };
      const [r] = await retailer(BARCODE_FIRST, results, PAGES).run(row);
      expect(r).toMatchObject(NEW_AT_ITS_PRICE);
    },
  );

  it("🔴 another store's words, the used one found by the client's own", async () => {
    const own = [used(CUT)];
    const row = { ...CLIENT, knownPartNumbers: [FULL] };
    const never = { [FULL]: null, [`AMD ${CUT}`]: own };
    const [failed] = await retailer(NO_BARCODE, never, PAGES).run(row);
    expect(failed).toMatchObject({ outcome: "not-found", match: null });
    expect(failed?.failure).toMatch(/1 of \d searches went unanswered/);

    const answer = droppedOnce([fresh(FULL)]);
    const once = {
      get [FULL]() {
        return answer();
      },
      [`AMD ${CUT}`]: own,
    };
    const [r] = await retailer(NO_BARCODE, once, PAGES).run(row);
    expect(r).toMatchObject(NEW_AT_ITS_PRICE);
  });

  it("🔴 and is not lost on the retry to new listings of other products", async () => {
    const [A, B] = ["ZX-81-A", FULL];
    const others = cards(2, "N", { model: A, brand: "AMD" });
    const answer = droppedOnce(others);
    const shop = retailer(
      NO_BARCODE,
      {
        get [A]() {
          return answer();
        },
        [B]: [card("USED", { model: B, brand: "AMD" })],
      },
      { USED: page(UPC, { secondHand: true }) },
    );
    const [r] = await shop.run({ ...CLIENT, knownPartNumbers: [A, B] });
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "USED", priceCents: null, inStock: null },
    });
  });

  it("🔴 the failure says it was a search, not a page", async () => {
    const results = { [UPC]: null, [`AMD ${CUT}`]: [used(CUT)] };
    const shop = retailer(BARCODE_FIRST, results, PAGES);
    const r = await shop.resolve(CLIENT);
    expect(r).toMatchObject({ outcome: "not-found", match: null });
    expect(r.failure).toMatch(
      /second-hand listing's barcode agrees.*1 of \d searches went unanswered/,
    );
    expect(r.failure).not.toMatch(/product pages/);
  });

  it("🔴 the account refused at the third request files no used listing", async () => {
    const results = { [FULL]: [used(FULL)] };
    const shop = retailer(NO_BARCODE, results, PAGES, 3);
    expect(await shop.run({ ...CLIENT, knownPartNumbers: [FULL] })).toEqual([]);
  });

  it.each([
    ["another store's words", { ...CLIENT, knownPartNumbers: [FULL] }, FULL],
    ["the client's own", CLIENT, `AMD ${CUT}`],
  ])(
    "CONTROL: every search answered, the used one found by %s is the item",
    async (_, row, query) => {
      const results = { [query]: [used(query === FULL ? FULL : CUT)] };
      const [r] = await retailer(NO_BARCODE, results, PAGES).run(row);
      expect(r).toMatchObject({
        outcome: "verified",
        failure: null,
        match: { itemId: "USED", priceCents: null },
      });
    },
  );
});

describe("a page opened for another store's words, and the client's own path", () => {
  const S = "CUT-900";
  const row = { partNumber: S, brand: "AMD", knownPartNumbers: ["FULL-900X"] };

  it("🔴 is not bought again, and that path has the pages left", async () => {
    const own = cards(3, "X", { model: "FULL-900X", brand: "AMD" });
    const shop = retailer(
      NEEDS_BRAND,
      {
        "FULL-900X": own.slice(0, 2),
        [S]: cards(4, "X", { model: S, brand: "AMD" }),
      },
      { X2: page(UPC) },
    );
    const r = await shop.resolve(row);
    expect(shop.opened()).toEqual(["X0", "X1", "X2"]);
    expect(r).toMatchObject({ probes: 3, match: { itemId: "X2" } });
  });

  it("🔴 one it says is used stays used for a later item, and is no more than its fallback", async () => {
    const memory = createProbeMemory();
    const own = `AMD ${CUT}`;
    const shop = retailer(
      NO_BARCODE,
      {
        [FULL]: [card("X", { model: FULL, brand: "AMD" })],
        [own]: [
          card("A", { model: CUT, brand: "AMD" }),
          card("X", { model: CUT, brand: "AMD" }),
        ],
      },
      { A: page(UPC), X: page(UPC, { secondHand: true }) },
    );
    await shop.resolve({ ...CLIENT, knownPartNumbers: [FULL] }, memory);
    expect(memory.get("X")).toMatchObject({
      barcodes: [UPC],
      secondHand: true,
    });

    const later = await shop.resolve(CLIENT, memory);
    expect(later.match).toMatchObject({ itemId: "A", priceCents: 1299 });
    expect(later.alternatives).toMatchObject([
      { itemId: "X", priceCents: null, inStock: null },
    ]);
  });

  it("🔴 one it says is no longer sold is never offered beside the match", async () => {
    const gone = card("GONE", { model: S, brand: "AMD" });
    const other = card("OTHER", { model: S, brand: "AMD" });
    const shop = retailer(
      NO_BARCODE,
      {
        "FULL-900X": [{ ...gone, model: "FULL-900X" }],
        [`AMD ${S}`]: [card("NEW", { model: S, brand: "AMD" }), gone, other],
      },
      { GONE: "gone", NEW: page(UPC) },
    );
    const r = await shop.resolve(row);
    expect(r.match?.itemId).toBe("NEW");
    expect(r.alternatives.map((a) => a.itemId)).toEqual(["OTHER"]);
  });

  it("nor is the page that says so bought again by the item's second try", async () => {
    const own = `AMD ${S}`;
    const asks = (): number =>
      shop.asked.filter((url) => url === `search:${own}`).length;
    const shop = retailer(
      NO_BARCODE,
      {
        "FULL-900X": [card("GONE", { model: "FULL-900X", brand: "AMD" })],
        // Unanswered on the first try.
        get [own]() {
          return asks() < 2 ? null : [card("NEW", { model: S, brand: "AMD" })];
        },
      },
      { GONE: "gone", NEW: page(UPC) },
    );
    const [r] = await shop.run(row);
    expect(asks()).toBe(2);
    expect(shop.opened()).toEqual(["GONE", "NEW"]);
    expect(r?.match?.itemId).toBe("NEW");
  });

  it("🔴 nor is it offered by a second try that proves the item without it", async () => {
    const own = `AMD ${S}`;
    const gone = card("GONE", { model: S, brand: "AMD" });
    const again = (): boolean =>
      shop.asked.filter((url) => url === `search:${own}`).length > 1;
    const shop = retailer(
      NO_BARCODE,
      {
        // Unanswered on the first try.
        get "FULL-900X"() {
          return shop.opened().length > 0 ? [] : null;
        },
        get [own]() {
          return again()
            ? [card("NEW", { model: S, brand: "AMD" }), gone]
            : [gone];
        },
      },
      { GONE: "gone", NEW: page(UPC) },
    );
    const [r] = await shop.run(row);
    expect(shop.opened()).toEqual(["GONE", "NEW"]);
    expect(r?.match?.itemId).toBe("NEW");
    expect(r?.alternatives).toEqual([]);
  });

  it("🔴 one it says is used is never offered at a new price", async () => {
    const shop = retailer(
      NEEDS_BRAND,
      {
        "FULL-900X": [
          card("A", { model: "FULL-900X", brand: "AMD" }),
          card("X", { model: S, brand: "AMD" }),
        ],
        [S]: [
          card("X", { model: S, brand: "AMD" }),
          card("R", { model: S, brand: "AMD" }),
        ],
      },
      { R: page(UPC), X: page(OTHER_UPC, { secondHand: true }) },
    );
    const r = await shop.resolve(row);
    expect(shop.opened()).toEqual(["A", "X", "R"]);
    expect(r.match).toMatchObject({ itemId: "R", priceCents: 1299 });
    expect(r.alternatives).toMatchObject([
      { itemId: "X", priceCents: null, inStock: null },
    ]);
  });
});

/**
 * 🔴 **No item proven before is lost.** Every case below lost its proof, or its
 * clean miss, when known listings were ranked among the client's own.
 */
describe("🔴 the client's own path ends exactly as it does with nothing known", () => {
  const S = "SM-X520NZAAXAR";
  const TAB = {
    partNumber: S,
    brand: "Samsung",
    productName: "GALAXY TAB S10 FE 128GB",
  };
  const right = card("RIGHT", { model: S, brand: "Samsung" });
  const family = card("SIB", { model: "SM-X520", brand: "Samsung" });
  const siblings = cards(8, "S", { model: "SM-X520NZ1AXAR", brand: "Samsung" });
  const proves = { RIGHT: page(UPC) };

  it.each([
    [
      "a family model a sibling states exactly, at Newegg",
      retailer(
        NO_BARCODE,
        { "SM-X520": [family], [`Samsung ${S}`]: [right] },
        proves,
      ),
      TAB,
      ["SM-X520"],
      "RIGHT",
    ],
    [
      "the same at Best Buy",
      retailer(
        BARCODE_FIRST,
        { "SM-X520": [family], [`Samsung ${S}`]: [right] },
        proves,
      ),
      TAB,
      ["SM-X520"],
      "RIGHT",
    ],
    [
      "eight siblings, and the item's card only spells its part number",
      retailer(
        NO_BARCODE,
        {
          "SM-X520": siblings,
          [`Samsung ${S}`]: [card("RIGHT", { title: `Galaxy Tab ${S}` })],
        },
        proves,
      ),
      TAB,
      ["SM-X520"],
      "RIGHT",
    ],
    [
      "a model several products share",
      retailer(
        NO_BARCODE,
        {
          H390: cards(12, "H", { model: "H390", brand: "Logitech" }),
          "Logitech 981-000014": [card("RIGHT")],
        },
        proves,
      ),
      { partNumber: "981-000014", brand: "Logitech" },
      ["H390"],
      "RIGHT",
    ],
    [
      "a known listing B&H no longer sells",
      retailer(
        NEEDS_BRAND,
        {
          "FULL-900X": [card("GONE", { model: "FULL-900X", brand: "AMD" })],
          "CUT-900": [
            card("RIGHT", { model: "CUT-900", brand: "AMD" }),
            // Never opened by the client's path, so an alternative still.
            card("GONE", { title: "AMD CUT-900 kit", brand: "AMD" }),
          ],
        },
        { GONE: "gone", ...proves },
      ),
      { partNumber: "CUT-900", brand: "AMD" },
      ["FULL-900X"],
      "RIGHT",
    ],
    [
      "words every one of Amazon's 48 unrelated answers holds",
      retailer(
        MAY_BE_UNRELATED,
        {
          [UPC]: cards(48, "U", { title: "router WIFI6" }),
          [`Samsung ${S}`]: [
            ...cards(47, "V"),
            card("RIGHT", { title: `Tab ${S}` }),
          ],
        },
        proves,
      ),
      TAB,
      ["WIFI6"],
      "RIGHT",
    ],
  ] as const)("%s", async (_, shop, row, knownPartNumbers, itemId) => {
    const before = await shop.resolve(row);
    expect(before.match?.itemId).toBe(itemId);
    const after = await shop.resolve({ ...row, knownPartNumbers });
    expect(after.outcome).toBe("verified");
    expect(after.match).toEqual(before.match);
    // But for one its own page said is no longer sold: never offered.
    expect(after.alternatives).toEqual(
      before.alternatives.filter(({ itemId }) => itemId !== "GONE"),
    );
    expect(after.failure).toBeNull();
  });

  it("🔴 but a refurbished proof waits for a listing nobody could read", async () => {
    const title = "Galaxy Tab (Refurbished)";
    const shop = retailer(
      BARCODE_FIRST,
      {
        "XQ-55": [card("LEAD")],
        [`Samsung ${S}`]: [card("REF", { model: S, brand: "Samsung", title })],
      },
      { REF: page(UPC), LEAD: null },
    );
    expect((await shop.resolve(TAB)).match?.itemId).toBe("REF");
    const r = await shop.resolve({ ...TAB, knownPartNumbers: ["XQ-55"] });
    expect(r).toMatchObject({ outcome: "not-found", match: null });
    expect(r.failure).toMatch(/1 of \d product pages could not be read/);
  });

  it("a listing it was shown for a person stands, with no other store's beside it", async () => {
    // Newegg's real answer to the part number Best Buy states for this row.
    const shop = retailer(
      NO_BARCODE,
      {
        "S3607NA-MS78": [card("OTHER", { model: "S3607AA-DS99T" })],
        "ASUS 90NB17P5-M00460": [
          card("OWN", { model: "90NB17P5-M00460", brand: "ASUS" }),
        ],
      },
      { OWN: page(null), OTHER: null },
    );
    const row = { partNumber: "90NB17P5-M00460", brand: "ASUS" };
    const before = await shop.resolve(row);
    const after = await shop.resolve({
      ...row,
      knownPartNumbers: ["S3607NA-MS78"],
    });
    expect(before.outcome).toBe("unverifiable");
    // 🔴 Not a failure either, though the known listing's page was not read.
    expect(after).toMatchObject({
      outcome: "unverifiable",
      failure: null,
      match: before.match,
      alternatives: [],
    });
  });

  it("a miss stays a clean miss beside junk another store calls a model", async () => {
    const shop = retailer(NO_BARCODE, { "1": cards(48, "J") }, { J0: null });
    const r = await shop.resolve({ ...TAB, knownPartNumbers: ["1"] });
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
    expect(shop.opened()).toEqual([]);
  });
});

describe("a miss, and what was known", () => {
  const row = { partNumber: "7429609", brand: "TP-LINK" };
  const known = { ...row, knownPartNumbers: ["TL-SG1024"] };
  const exact = card("L", { model: "TL-SG1024", brand: "TP-Link" });

  it.each([
    ["the search was answered with no results page", { "TL-SG1024": null }, {}],
    [
      "the listing's page could not be read",
      { "TL-SG1024": [exact] },
      { L: null },
    ],
  ] as const)("🔴 is a failure where %s", async (_, results, pages) => {
    const shop = retailer(NO_BARCODE, results, pages);
    expect((await shop.resolve(row)).failure).toBeNull();
    const r = await shop.resolve(known);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toMatch(/a miss here cannot be told from/);
    expect(
      r.searchesUnfetched + r.searchesNotResultsPage + r.probesUnanswered,
    ).toBe(1);
  });

  it("🔴 stays one, with a listing a person could be shown, where the client's own search went unanswered", async () => {
    // The run's retry may prove it, as it always could.
    const shop = retailer(
      NO_BARCODE,
      { "7429609": null, "TL-SG1024": [exact] },
      { L: page(null) },
    );
    const r = await shop.resolve(known);
    expect(r).toMatchObject({ outcome: "not-found", match: null });
    expect(r.failure).toMatch(/1 of 4 searches went unanswered/);
  });

  it.each([
    ["its card", exact, page(null)],
    [
      "its page",
      card("L", { brand: "TP-Link" }),
      page(null, { model: "\u200etl-sg1024 " }),
    ],
  ])(
    "🔴 goes to a person where %s states the known part number and no barcode is published",
    async (_, listing, read) => {
      const results = { "TL-SG1024": [card("X"), listing] };
      const r = await retailer(NO_BARCODE, results, { L: read }).resolve(known);
      expect(r.outcome).toBe("unverifiable");
      expect(r.match).toMatchObject({
        itemId: "L",
        model: "TL-SG1024",
        retailerBarcode: null,
      });
      expect(r.alternatives).toEqual([]);
      expect(r.failure).toBeNull();

      // 🔴 Not while a page is unread: the run's retry may still prove it.
      const unread = { L: read, X: null };
      const first = await retailer(NO_BARCODE, results, unread).resolve(known);
      expect(first).toMatchObject({ outcome: "not-found", match: null });
      expect(first.failure).toMatch(/1 of 2 product pages could not be read/);
    },
  );

  it("a listing the barcode's answer opened is judged without a second read", async () => {
    const shop = retailer(
      BARCODE_FIRST,
      { [UPC]: [exact], "TL-SG1024": [exact] },
      { L: page(null) },
    );
    const r = await shop.resolve(known);
    expect(shop.opened()).toEqual(["L"]);
    expect(r.match?.itemId).toBe("L");
  });

  it.each([
    ["its barcode disagrees", known, exact, page(OTHER_UPC)],
    [
      "it is another brand's",
      known,
      { ...exact, brand: "Netgear" },
      page(null),
    ],
    ["the client names no brand", { ...known, brand: null }, exact, page(null)],
    [
      "it only starts the same",
      known,
      { ...exact, model: "TL-SG1024D" },
      page(null),
    ],
    [
      "it states the known part number without its region",
      { ...row, knownPartNumbers: ["TL-SG1024US"] },
      exact,
      page(null),
    ],
    [
      "its page names another model",
      known,
      exact,
      page(null, { model: "TL-SG1024D" }),
    ],
    [
      "it is second-hand",
      known,
      exact,
      page(null, { title: "TL-SG1024 Renewed" }),
    ],
    [
      "the known value is not shaped like a part number",
      { ...row, knownPartNumbers: ["Doorbell PoE"] },
      { ...exact, model: "Doorbell PoE" },
      page(null),
    ],
  ])("is no listing for a person where %s", async (_, asked, listing, read) => {
    const query = asked.knownPartNumbers[0] ?? "";
    const shop = retailer(NO_BARCODE, { [query]: [listing] }, { L: read });
    const r = await shop.resolve(asked);
    expect(shop.opened()).toEqual(["L"]);
    expect(r.outcome).toBe("not-found");
    expect(r.match).toBeNull();
  });
});

describe("a listing for a person, where the client names no brand", () => {
  // Newegg lists it under exactly that model, with no barcode (2026-12-25).
  const ADAM = {
    brand: null,
    partNumber: "AMS-H200",
    productName: "H200 32 OHM MNT HDPH",
    knownName: "Adam Professional Audio H200 Over-Ear Closed-Back Headphones",
  };
  const NAME = "Adam Professional Audio H200 Over-Ear Closed-Back Headphones";
  const listed = card("ADAM", {
    model: "AMS-H200",
    brand: "Adam Audio",
    title: "Adam Audio H200 Over-Ear Closed-Back Headphones",
  });
  const resolve = (
    over: Partial<ResolveRequest>,
    listing: ParsedCandidate = listed,
    read: ParsedProduct = page(null),
  ) =>
    retailer(NO_BARCODE, { [NAME]: [listing] }, { ADAM: read }).resolve({
      ...ADAM,
      ...over,
    });

  it("🔴 goes to one where it states the client's own part number, and is never proven by it", async () => {
    expect(await resolve({})).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "ADAM", model: "AMS-H200", retailerBarcode: null },
    });
  });

  it.each<[string, Partial<ResolveRequest>, ParsedCandidate, ParsedProduct]>([
    [
      "that another store proved",
      { partNumber: "7777", knownPartNumbers: ["AMS-H200"] },
      listed,
      page(null),
    ],
    [
      "another brand may use too",
      { partNumber: "H-2000" },
      { ...listed, model: "H-2000" },
      page(null),
    ],
    [
      "of the client's, for another region",
      { partNumber: "AMS-H200US" },
      listed,
      page(null),
    ],
    ["under another barcode", {}, listed, page(OTHER_UPC)],
    [
      "second-hand",
      {},
      { ...listed, title: "Adam H200 (Renewed)" },
      page(null),
    ],
  ])(
    "🔴 not where it states a part number %s",
    async (_, over, listing, read) => {
      expect(await resolve(over, listing, read)).toMatchObject({
        outcome: "not-found",
        match: null,
        failure: null,
      });
    },
  );
});

describe("Costco: its index is looked up by the known name, before the client's", () => {
  const ENTRIES =
    COSTCO_PRODUCT_INDEX.parse(
      gunzipSync(
        readFileSync(
          fileURLToPath(
            new URL("./raw/costco-sitemap-p-mod-full.xml.gz", import.meta.url),
          ),
        ),
      ).toString("utf8"),
    ) ?? [];
  const id = (name: RegExp): string =>
    ENTRIES.find((e) => name.test(e.name))?.itemId ?? "";

  /** Costco's own lookup over its real product list; `proven` agrees. */
  const resolve = async (
    proven: string,
    over: Partial<ResolveRequest>,
    itsPage: Partial<ParsedProduct> = {},
    lookupFails = false,
  ): Promise<{ r: Resolution; opened: string[] }> => {
    const opened: string[] = [];
    const r = await resolveItem(
      {
        barcode: UPC,
        clientSku: "1",
        brand: "Apple",
        partNumber: "X1",
        ...over,
      },
      {
        ...costcoAdapter,
        parseProductPage: (url) =>
          url.includes(proven) ? page(UPC, itsPage) : page(OTHER_UPC),
      },
      {
        liveRequestCount: 0,
        pagesDelivered: 0,
        fetch: (url) => {
          opened.push(url);
          if (lookupFails && url.startsWith("https://www.google.com/"))
            return Promise.reject(new FetchFailed(url, undefined, null, 1));
          return Promise.resolve({
            url,
            body: url,
            cached: false,
            attempts: 1,
          });
        },
      },
      { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null },
      undefined,
      {
        read: () => Promise.resolve({ kind: "read", entries: ENTRIES }),
        forgetFailure: () => {},
      },
    );
    return { r, opened };
  };

  it("🔴 reaches the product the client's shorthand does not name", async () => {
    const air = id(/^macbook air laptop 13 inch with apple m5/);
    const row = { productName: "MBA E26 13/M5/16/1TB SV" };
    expect((await resolve(air, row)).r.outcome).toBe("not-found");

    const { r, opened } = await resolve(air, {
      ...row,
      knownName:
        "Apple - MacBook Air 13-inch Laptop - Apple M5 chip - 16GB Memory - 1TB SSD - Silver",
    });
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe(air);
    expect(opened.length).toBeLessThanOrEqual(2);
    expect(r.queryTrail).toHaveLength(1);
    expect(r.queryTrail[0]?.query).toMatch(/^index:Apple - MacBook Air 13/);
  });

  it("🔴 the known name has two of the three pages, and the client's what is left", async () => {
    const row = { productName: "AIRPODS PRO 3" };
    const own = await resolve("none", row);
    expect(own.opened).toHaveLength(3);
    const { r, opened } = await resolve("none", {
      ...row,
      knownName: "Apple - 11-inch iPad A16 chip with Wi-Fi - 128GB - Blue",
    });
    expect(opened).toHaveLength(3);
    expect(opened[2]).toBe(own.opened[0]);
    // Every page answered, and none agreed.
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();

    // Costco's page for it is none of those three, and second by its known name.
    const pro = id(/airpods pro 3/);
    expect((await resolve(pro, row)).r).toMatchObject({
      outcome: "not-found",
      failure: null,
      stoppedAtLimit: true,
    });
    const proven = await resolve(pro, {
      ...row,
      knownName:
        "Apple - AirPods Pro 3, Wireless Active Noise Cancelling Earbuds with Heart Rate Sensing Feature, Hearing Aid Feature",
    });
    expect(proven.r.match?.itemId).toBe(pro);
    expect(proven.opened).toHaveLength(2);
  });

  it("🔴 refurbished, it is still the item where the client's row names nothing to look up", async () => {
    const air = id(/^macbook air laptop 13 inch with apple m5/);
    const knownName =
      "Apple - MacBook Air 13-inch Laptop - Apple M5 chip - 16GB Memory - 1TB SSD - Silver";
    const { r } = await resolve(
      air,
      { brand: null, partNumber: null, knownName },
      { title: "MacBook Air 13 (Refurbished)" },
    );
    expect(r).toMatchObject({
      outcome: "verified",
      failure: null,
      match: { itemId: air, priceCents: null },
    });
    // Where the web search that identifies the item fails, its brand is enough
    // to be looked up by; with none, nothing was looked up.
    const used = { title: "MacBook Air 13 (Refurbished)" };
    const row = { partNumber: null, knownName };
    const branded = await resolve(air, row, used, true);
    expect(branded.r).toMatchObject({ outcome: "verified", failure: null });
    const bare = await resolve(air, { ...row, brand: null }, used, true);
    expect(bare.r).toMatchObject({ outcome: "not-found", match: null });
    expect(bare.r.failure).toMatch(/could not establish what this item is/);
  });

  it("is looked up once where both names are one", async () => {
    const { opened: own } = await resolve("none", {
      productName: "AIRPODS PRO 3",
    });
    const { r, opened } = await resolve("none", {
      productName: "AIRPODS PRO 3",
      knownName: "AirPods Pro 3",
    });
    expect(opened).toEqual(own);
    expect(r.queriesTried).toEqual(["index:Apple"]);
  });
});

describe("a verified listing carries the model its own page states", () => {
  const answers = { "AMD R7-9850X3D": [card("A")] };
  const row = { partNumber: "R7-9850X3D", brand: "AMD" };
  const model = `\u200e${FULL}`;

  it("🔴 where its search card states none", async () => {
    const shop = retailer(NO_BARCODE, answers, { A: page(UPC, { model }) });
    const r = await shop.resolve(row);
    expect(r.outcome).toBe("verified");
    expect(r.match?.model).toBe(FULL);
  });

  it("the card's own model stands, and a blank one on the page is none", async () => {
    const stated = retailer(
      NO_BARCODE,
      { "AMD R7-9850X3D": [card("A", { model: "CARD-1" })] },
      { A: page(UPC, { model }) },
    );
    expect((await stated.resolve(row)).match?.model).toBe("CARD-1");
    const blank = retailer(NO_BARCODE, answers, {
      A: page(UPC, { model: " \u200e " }),
    });
    expect((await blank.resolve(row)).match?.model).toBeNull();
  });

  it("also where an earlier item of the run read the page", async () => {
    const memory = createProbeMemory();
    const shop = retailer(NO_BARCODE, answers, { A: page(UPC, { model }) });
    await shop.resolve({ ...row, barcode: OTHER_UPC }, memory);
    const r = await shop.resolve(row, memory);
    expect(r.outcome).toBe("verified");
    expect(shop.opened()).toEqual([]);
    expect(r.match?.model).toBe(FULL);
  });

  it("🔴 verified only: a listing whose barcode disagrees keeps its card's", async () => {
    const shop = retailer(
      NO_BARCODE,
      { "AMD R7-9850X3D": [card("A", { title: "AMD R7-9850X3D CPU" })] },
      { A: page(OTHER_UPC, { model }) },
    );
    const r = await shop.resolve(row);
    expect(r.outcome).toBe("unconfirmed");
    expect(r.match?.model).toBeNull();
  });

  it("on Amazon's real page: a processor's model reaches the next store", async () => {
    const raw = (name: string): string =>
      gunzipSync(
        readFileSync(
          fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
        ),
      ).toString("utf8");
    const search = raw("amazon-search-upc-265kf");
    const pdp = raw("amazon-pdp-265kf-upc");
    const r = await resolveItem(
      { barcode: "735858550444", clientSku: "681007" },
      amazonAdapter,
      {
        liveRequestCount: 0,
        pagesDelivered: 0,
        fetch: (url) =>
          Promise.resolve({
            url,
            body: url.includes("/s?") ? search : pdp,
            cached: false,
            attempts: 1,
          }),
      },
    );
    expect(r.outcome).toBe("verified");
    expect(r.match?.model).toBe("BX80768265KF");
  });
});

describe("a part number cut at 15 characters is asked trimmed, after a miss", () => {
  const WD = { partNumber: "WDBWLG0120HBK-N", brand: "WD" } as const;
  const TRIMMED = "WDBWLG0120HBK";
  const found = card("WD", { model: "WDBWLG0120HBK-NESN", brand: "WD" });

  it("🔴 finds the product where the bare part number was answered with nothing", async () => {
    const shop = retailer(
      NO_BARCODE,
      // The listing whose model the cut one starts goes first.
      { [TRIMMED]: [card("X"), card("Y"), found] },
      { WD: page(UPC) },
    );
    const r = await shop.resolve(WD);
    expect(r.queriesTried.at(-1)).toBe(TRIMMED);
    expect(r.outcome).toBe("verified");
    expect(shop.opened()).toEqual(["WD"]);
    expect(r.requests).toBe(shop.asked.length);
  });

  it("goes to a person where that listing publishes no barcode", async () => {
    const shop = retailer(
      NO_BARCODE,
      { [TRIMMED]: [found] },
      { WD: page(null) },
    );
    expect((await shop.resolve(WD)).outcome).toBe("unverifiable");
    const other = retailer(
      NO_BARCODE,
      { [TRIMMED]: [{ ...found, model: "WDBWLG0120HBK-EESN" }] },
      { WD: page(null) },
    );
    expect((await other.resolve(WD)).outcome).toBe("not-found");
  });

  it("🔴 takes nothing from an item found without it, and may prove one shown to a person", async () => {
    const seen = card("SEEN", { title: "WD WDBWLG0120HBK-N drive" });
    const row = { ...WD, productName: "12TB ELEMENTS" };
    const results = { "12TB ELEMENTS": [seen], [TRIMMED]: [found] };
    const shop = retailer(NO_BARCODE, results, { SEEN: page(UPC) });
    expect((await shop.resolve(row)).match?.itemId).toBe("SEEN");
    expect(shop.asked).not.toContain(`search:${TRIMMED}`);

    const shown = retailer(NO_BARCODE, results, { WD: page(UPC) });
    expect((await shown.resolve(row)).match?.itemId).toBe("WD");
    const stays = await retailer(NO_BARCODE, results, { WD: null }).resolve(
      row,
    );
    expect(stays).toMatchObject({ outcome: "unconfirmed", failure: null });
    expect(stays.match?.itemId).toBe("SEEN");
  });

  it("🔴 unanswered, the miss is a failure", async () => {
    const shop = retailer(NO_BARCODE, { [TRIMMED]: null });
    expect((await shop.resolve(WD)).failure).toMatch(/1 of \d searches/);
  });

  it.each([
    [
      "the bare part number was answered with a listing",
      {},
      {
        [WD.partNumber]: [card("X")],
      },
    ],
    ["another store's part number is known", { knownPartNumbers: [FULL] }, {}],
    ["it is not 15 characters", { partNumber: "WDBWLG0120HBK-NE" }, {}],
    ["fewer than 7 would be left", { partNumber: "GV9-R907XGAMING" }, {}],
    ["no digit would be left", { partNumber: "INFINITEZS-9NVM" }, {}],
    ["words would be left", { partNumber: "128GB USB-C 3.2" }, {}],
    ["words would be left, a dash last", { partNumber: "512 MICRO A2-V3" }, {}],
    ["it has no separator", { partNumber: "GVR907XGOCIC16G" }, {}],
  ] as const)("is not asked where %s", async (_, over, results) => {
    const shop = retailer(NO_BARCODE, results);
    const r = await shop.resolve({ ...WD, ...over });
    // The client's part number itself ends what it was asked before.
    const own = "partNumber" in over ? over.partNumber : WD.partNumber;
    const cut = r.queriesTried.filter(
      (q) => q !== own && own.startsWith(q) && q.length < own.length,
    );
    expect(cut).toEqual([]);
  });

  it("is asked where what is known is not shaped like a part number", async () => {
    const shop = retailer(NO_BARCODE, {});
    const r = await shop.resolve({ ...WD, knownPartNumbers: ["My Book Duo"] });
    expect(r.queriesTried[0]).toBe("My Book Duo");
    expect(r.queriesTried.at(-1)).toBe(TRIMMED);
  });

  it("is not asked where the retailer answers a barcode", async () => {
    const r = await retailer(BARCODE_FIRST, {}).resolve(WD);
    expect(r.queriesTried).not.toContain(TRIMMED);
  });
});

describe("a part number is asked without its punctuation, after a miss", () => {
  // Newegg answered the first in full and did not list SanDisk's own listing,
  // which it gives first for the second (2026-12-25).
  const DRIVE = { partNumber: "SDCZ73-512G-A46", brand: "SanDisk" } as const;
  const PLAIN = "SDCZ73512GA46";
  const listed = card("SD", { model: PLAIN, brand: "SanDisk" });
  /** Newegg's own: a part number written another way is another question. */
  const NEWEGG: QuerySupport = {
    ...NO_BARCODE,
    partNumberPunctuationMatters: true,
  };

  it("🔴 finds the listing that states it plain, and opens no other", async () => {
    const shop = retailer(
      NEWEGG,
      {
        [DRIVE.partNumber]: [card("X")],
        [PLAIN]: [card("Y"), card("Z"), listed],
      },
      { SD: page(UPC) },
    );
    const r = await shop.resolve(DRIVE);
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "SD" } });
    expect(r.queriesTried.at(-1)).toBe(PLAIN);
    expect(shop.opened()).toEqual(["X", "SD"]);
    expect(r.requests).toBe(shop.asked.length);

    // One whose card states no model, but whose title does.
    const titled = card("SD", { title: `Ultra Flair ${PLAIN}` });
    const byTitle = retailer(
      NEWEGG,
      { [PLAIN]: [card("Y"), titled] },
      { SD: page(UPC) },
    );
    expect((await byTitle.resolve(DRIVE)).outcome).toBe("verified");
    expect(byTitle.opened()).toEqual(["SD"]);

    // Nor one that only looks like the product: its own words find those.
    const productName = "SanDisk Ultra Flair Drive";
    const alike = cards(9, "O", { title: productName, brand: "SanDisk" });
    const none = await retailer(NEWEGG, { [PLAIN]: alike }).resolve({
      ...DRIVE,
      productName,
    });
    expect(none).toMatchObject({ outcome: "not-found", failure: null });
    expect(none.probes).toBe(0);

    // Two pages at most, however many state it.
    const many = cards(9, "M", { model: PLAIN });
    expect(
      (await retailer(NEWEGG, { [PLAIN]: many }).resolve(DRIVE)).probes,
    ).toBe(2);
  });

  it("so does another store's part number, each form asked once", async () => {
    const known = "HW03XL-BTI";
    const lower = PLAIN.toLowerCase();
    // With no brand, its own part number is one question and not two.
    const row = { ...DRIVE, brand: null, knownPartNumbers: [known, lower] };
    const shop = retailer(
      NEWEGG,
      { HW03XLBTI: [card("HW", { model: "HW03XLBTI", brand: "HP" })] },
      { HW: page(UPC) },
    );
    const r = await shop.resolve(row);
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "HW" } });
    expect(r.queriesTried.slice(0, 2)).toEqual([known, lower]);
    expect(r.queriesTried).not.toContain(PLAIN);
    expect(r.queriesTried.at(-1)).toBe("HW03XLBTI");
  });

  it("goes to a person where that listing publishes no barcode", async () => {
    const shop = retailer(NEWEGG, { [PLAIN]: [listed] }, { SD: page(null) });
    expect(await shop.resolve(DRIVE)).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "SD", model: PLAIN },
    });
  });

  it("🔴 is never asked for an item proven without it", async () => {
    const shop = retailer(
      NEWEGG,
      { [DRIVE.partNumber]: [card("OWN", { model: DRIVE.partNumber })] },
      { OWN: page(UPC) },
    );
    expect((await shop.resolve(DRIVE)).match?.itemId).toBe("OWN");
    expect(shop.asked).not.toContain(`search:${PLAIN}`);
  });

  it("is not asked at a store that has not been seen to need it", async () => {
    for (const support of [NO_BARCODE, BARCODE_FIRST, NEEDS_BRAND]) {
      const r = await retailer(support, {}).resolve(DRIVE);
      expect(r.queriesTried).not.toContain(PLAIN);
    }
    for (const adapter of [
      amazonAdapter,
      bestbuyAdapter,
      bhAdapter,
      costcoAdapter,
    ])
      expect(adapter.querySupport.partNumberPunctuationMatters).toBe(false);
    expect(neweggAdapter.querySupport.partNumberPunctuationMatters).toBe(true);
  });

  it.each([
    ["search", { [PLAIN]: null }, {}],
    ["page", { [PLAIN]: [listed] }, { SD: null }],
  ] as const)(
    "🔴 a %s nobody answered makes a miss a failure, and costs no listing in hand",
    async (_, results, pages) => {
      const [missed] = await retailer(NEWEGG, results, pages).run(DRIVE);
      expect(missed).toMatchObject({ outcome: "not-found", match: null });
      expect(missed?.failure).toMatch(/1 of \d+ (searches|product pages)/);

      const name = "SanDisk Ultra Flair Drive";
      const look = card("LOOK", { title: name, brand: "SanDisk" });
      const shop = retailer(
        NEWEGG,
        { ...results, [name]: [look] },
        { ...pages, LOOK: page(null) },
      );
      const row = { ...DRIVE, barcode: EAN, productName: name };
      expect((await shop.resolve(row)).failure).not.toBeNull();
      const [filed] = await shop.run(row);
      expect(filed).toMatchObject({
        outcome: "unverifiable",
        match: { itemId: "LOOK" },
        failure: null,
      });
    },
  );
});

describe("a miss is asked by the name another store uses, where a store answers no barcode", () => {
  const LUNA = {
    brand: "Insta360",
    partNumber: "CINSABTA-LUNA03",
    knownName: "Insta360 - Luna Ultra Creator Bundle - Cosmic Black",
  } as const;
  const QUERY = "Insta360 - Luna Ultra Creator Bundle -";
  const named = (id: string, over: Partial<ParsedCandidate> = {}) =>
    card(id, {
      title:
        "Insta360 Luna Ultra 8K Dual-Lens Gimbal Camera Creator Bundle - Cosmic Black",
      brand: "Insta360",
      ...over,
    });
  const noName = { ...LUNA, knownName: null };

  // Titles picked from Newegg's answers of 2026-12-24, in the order it gave
  // them, for five products it was filed as not carrying and sells.
  it.each([
    {
      row: LUNA,
      barcode: "842126121760",
      query: QUERY,
      titles: [
        "Insta360 Luna Ultra 8K Dual-Lens Gimbal Camera Creator Bundle - Cosmic Black - 307381",
        "Insta360 Luna Ultra 8K Dual-Lens Gimbal Camera Creator Bundle - White - 307382",
      ],
      opened: [0],
    },
    {
      row: {
        brand: "Razer",
        partNumber: "RZ02-05490900-3",
        knownName: "Razer Atlas Pro Tempered Glass Gaming Mouse Mat (Black)",
      },
      barcode: "840272925171",
      query: "Razer Atlas Pro Tempered Glass Gaming Mouse",
      titles: [
        "Razer Atlas Pro, Tempered Glass Gaming Mouse Mat, Ultra-Thin 1.9mm, Dirt and Scratch Resistant, Ultra-Smooth Low-Friction Surface, Optimized for Optical Sensors, Anti-Slip Base, White",
        "Razer Atlas Pro, Tempered Glass Gaming Mouse Mat, 500 × 400 mm, Ultra-Thin 1.9mm, Dirt and Scratch Resistant, Ultra-Smooth Low-Friction Surface, Optimized for Optical Sensors, Anti-Slip Base, Black",
        "Razer Viper V3 HyperSpeed Wireless Esports Gaming Mouse: 82g Lightweight Design - 30K DPI Optical Sensor - Up to 280 Hr Battery Life - Mechanical Switches Gen-2",
      ],
      opened: [1], // the white one's title holds as many words, but not the colour
    },
    {
      row: {
        brand: "ASUS",
        partNumber: "P520IMPACT3WL/W",
        knownName:
          "ASUS - ROG Strix Impact III Wireless - 57g, 36K DPI, Bluetooth/2.4GHz, 618hr Battery, Replaceable Switches - Wireless - White",
      },
      barcode: "197105635678",
      query: "ASUS - ROG Strix Impact III Wireless",
      titles: [
        "Asus ROG Strix Impact III Wireless Gaming Mouse, 57 G Lightweight, 36K DPI Sensor, Bluetooth & 2,4GHz RF, ROG SpeedNova, Up to 618hrs Battery Life, Replaceable Switches, ROG Omni Receiver, Black",
        "Asus ROG Strix Impact III Wireless Gaming Mouse - 57g Lightweight, 36K DPI, Bluetooth & 2.4GHz, Up to 618hrs Battery Life, Replaceable Switches - White",
      ],
      opened: [1],
    },
    {
      row: {
        brand: "TRYX",
        partNumber: "CF500FFM1EG0W",
        knownName:
          "TRYX - FLOVA Mid-Tower ATX Case with Fabric, Tempered Glass, 360mm Radiator Support, USB Type-C 3.2 Gen 2x2 - White",
      },
      barcode: "850066255667",
      query: "TRYX - FLOVA Mid-Tower ATX Case with",
      titles: [
        "TRYX FLOVA Black Mid-Tower ATX PC Case Breathable Fabric-Crafted Tempered Glass Cross-Flow Fan Three Speed Modes 360mm Radiator Support USB Type-C 3.2 Gen 2x2 I/O Panel",
        "TRYX FLOVA White Mid-Tower ATX PC Case Breathable Fabric-Crafted Tempered Glass Quiet Cross-Flow Fan Three Speed Modes 360mm Radiator Support USB Type-C 3.2 Gen 2x2 I/O Panel",
      ],
      opened: [1],
    },
    {
      row: {
        brand: "G.Skill",
        partNumber: "6400J322X32Z5RK",
        knownName:
          "G.SKILL - Trident Z5 RGB 64GB DDR5 6400MHz RAM (2x32GB) - F5-6400J3239G32GX2-TZ5RK - Black",
      },
      barcode: "848354040262",
      query: "G.SKILL - Trident Z5 RGB 64GB DDR5",
      titles: [
        "G.SKILL Trident Z5 RGB Series 64GB (2 x 32GB) DDR5 6000 (PC5 48000) CL36 288-Pin PC RAM Desktop Memory Intel XMP 3.0 AMD EXPO Black Model F5-6000J3636F32GX2-TZ5RK",
        "G.SKILL Trident Z5 Neo RGB Series 64GB (2 x 32GB) 288-Pin PC RAM DDR5 6000 (PC5 48000) CL30 Desktop Memory AMD EXPO Intel XMP 3.0 Black Model F5-6000J3040G32GX2-TZ5NR",
        "G.SKILL Trident Z5 RGB Series 64GB (2 x 32GB) DDR5 6400 (PC5 51200) CL32 288-Pin PC RAM Desktop Memory Intel XMP 3.0 Black Model F5-6400J3239G32GX2-TZ5RK",
      ],
      opened: [2],
    },
  ])(
    "🔴 finds $row.brand's, proven by its page: $query",
    async ({ row, barcode, query, titles, opened }) => {
      const right = `C${opened.at(-1) ?? ""}`;
      const shop = retailer(
        NO_BARCODE,
        { [query]: titles.map((title, i) => card(`C${i}`, { title })) },
        { [right]: page(barcode) },
      );
      const before = await shop.resolve({ ...row, barcode, knownName: null });
      expect(before).toMatchObject({ outcome: "not-found", failure: null });
      const own = [...shop.asked];

      const r = await shop.resolve({ ...row, barcode });
      expect(r.outcome).toBe("verified");
      expect(r.match).toMatchObject({
        itemId: right,
        retailerBarcode: barcode,
      });
      expect(shop.asked).toEqual([
        ...own,
        `search:${query}`,
        ...opened.map((i) => `https://r.test/p/C${i}`),
      ]);
      expect(r.queriesTried).toEqual([...before.queriesTried, query]);
      expect(r.requests).toBe(shop.asked.length);
    },
  );

  it("drops what is in round brackets, and all punctuation but . - + / and inches", async () => {
    const shop = retailer(NO_BARCODE, {});
    const r = await shop.resolve({
      ...LUNA,
      knownName: 'Bärbel® (Black, new) "Pop": 3.5" USB-C/A+, 2,4GHz & more',
    });
    expect(r.queriesTried.at(-1)).toBe(
      'Bärbel "Pop" 3.5" USB-C/A+ 2 4GHz more',
    );
  });

  it.each([
    ["no other store's name is known", null],
    ["it is blank", " "],
    ["nothing of it is left to ask", "- (Black) &"],
    ["the store refuses it", "1234567890"],
    ["the client's own name is it", "insta360  LUNA (Black)"],
    ["the client's part number is it", LUNA.partNumber],
  ])("adds no request where %s", async (_, knownName) => {
    const shop = retailer(NO_BARCODE, {});
    const row = { ...LUNA, productName: "Insta360 Luna" };
    await shop.resolve({ ...row, knownName: null });
    const own = [...shop.asked];
    await shop.resolve({ ...row, knownName });
    expect(shop.asked).toEqual(own);
  });

  it.each([
    ["Best Buy", BARCODE_FIRST],
    ["B&H", NEEDS_BRAND],
    ["Amazon", MAY_BE_UNRELATED],
  ])(
    "🔴 %s, which answers barcodes, is asked exactly what it was",
    async (_, support) => {
      const shop = retailer(support, { [QUERY]: [named("RIGHT")] });
      // Also where the client's row holds no barcode to ask by.
      for (const barcode of [UPC, "123"]) {
        const before = await shop.resolve({ ...noName, barcode });
        const own = [...shop.asked];
        const r = await shop.resolve({ ...LUNA, barcode });
        expect(shop.asked).toEqual(own);
        expect(r).toEqual(before);
      }
    },
  );

  it("🔴 costs one search and three pages at most, the new listings first", async () => {
    const shop = retailer(NO_BARCODE, {
      [QUERY]: [
        named("USED", {
          title: "Insta360 Luna Ultra Creator Bundle Cosmic (Renewed)",
        }),
        ...[0, 1, 2, 3, 4].map((i) => named(`N${i}`)),
      ],
    });
    await shop.resolve(noName);
    const own = shop.asked.length;
    const r = await shop.resolve(LUNA);
    expect(shop.asked.slice(own)).toEqual([
      `search:${QUERY}`,
      "https://r.test/p/N0",
      "https://r.test/p/N1",
      "https://r.test/p/N2",
    ]);
    // 🔴 Each published another product's barcode, and none is this one.
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });

  it("opens no listing holding under half of the name's words, nor one already opened", async () => {
    const shop = retailer(NO_BARCODE, {
      // Opened for the client's own part number.
      [LUNA.partNumber]: [named("SEEN")],
      [QUERY]: [
        named("SEEN"),
        named("TWO", { title: "Insta360 Luna Ultra" }), // of five
        named("THREE", { title: "Insta360 Luna Ultra Bundle" }),
        named("FOR", { title: "Case for Luna Ultra Creator Bundle Cosmic" }),
      ],
    });
    await shop.resolve(LUNA);
    expect(shop.opened()).toEqual(["SEEN", "THREE"]);
  });

  it("🔴 a search nobody answered, or a page nobody read, is a failure and never not carried", async () => {
    const unanswered = retailer(NO_BARCODE, { [QUERY]: null });
    const r = await unanswered.resolve(LUNA);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toMatch(/1 of \d searches went unanswered/);
    expect(r.searchesNotResultsPage).toBe(1);

    const unread = retailer(
      NO_BARCODE,
      { [QUERY]: [named("RIGHT")] },
      { RIGHT: null },
    );
    const u = await unread.resolve(LUNA);
    expect(u.outcome).toBe("not-found");
    expect(u.failure).toMatch(/1 of 1 product pages could not be read/);

    // One the store no longer sells is an answer.
    const gone = await retailer(
      NO_BARCODE,
      { [QUERY]: [named("RIGHT")] },
      { RIGHT: "gone" },
    ).resolve(LUNA);
    expect(gone).toMatchObject({ outcome: "not-found", failure: null });
  });

  it.each([
    ["card", { title: `${named("X").title} (Renewed)` }, {}],
    ["page", {}, { title: `${named("X").title} (Renewed)` }],
  ] as const)(
    "🔴 a listing its %s calls second-hand is the item with no price, and only after the new ones",
    async (_, onCard, onPage) => {
      const used = named("USED", onCard);
      const agreeing = page(UPC, { priceCents: 999, inStock: true, ...onPage });
      const r = await retailer(
        NO_BARCODE,
        { [QUERY]: [used] },
        { USED: agreeing },
      ).resolve(LUNA);
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: "USED", priceCents: null, inStock: null },
      });

      const beside = { [QUERY]: [used, named("NEW")] };
      const isNew = await retailer(NO_BARCODE, beside, {
        USED: agreeing,
        NEW: page(UPC),
      }).resolve(LUNA);
      expect(isNew.match).toMatchObject({ itemId: "NEW", priceCents: 1299 });
      // Nor while the new one's page is unread.
      const unread = await retailer(NO_BARCODE, beside, {
        USED: agreeing,
        NEW: null,
      }).resolve(LUNA);
      expect(unread.outcome).toBe("not-found");
      expect(unread.failure).not.toBeNull();
    },
  );

  it("is asked last, also where a listing would go to a person, and may prove the item instead", async () => {
    const shown = card("SHOWN", {
      model: LUNA.partNumber,
      brand: "Insta360",
      title: "Insta360 Luna Ultra",
    });
    const results = {
      [LUNA.partNumber]: [shown],
      [QUERY]: [named("RIGHT")],
    };
    const pages = { SHOWN: page(null) };
    const before = await retailer(NO_BARCODE, results, pages).resolve(noName);
    expect(before.match?.itemId).toBe("SHOWN");

    const shop = retailer(NO_BARCODE, results, { ...pages, RIGHT: page(UPC) });
    const r = await shop.resolve(LUNA);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "RIGHT" },
    });
    expect(r.queriesTried.at(-1)).toBe(QUERY);

    // Proving nothing, it takes nothing from what the person was shown.
    const stays = await retailer(NO_BARCODE, results, pages).resolve(LUNA);
    expect(stays.outcome).toBe("unverifiable");
    expect(stays.match).toEqual(before.match);

    // An item proven without it is never asked it.
    const proven = retailer(NO_BARCODE, results, { SHOWN: page(UPC) });
    await proven.resolve(LUNA);
    expect(proven.asked).not.toContain(`search:${QUERY}`);
  });

  it("shows a person what it opened only where it looks like the item", async () => {
    const pages = { RIGHT: page(null) };
    const shop = (over: Partial<ParsedCandidate>) =>
      retailer(NO_BARCODE, { [QUERY]: [named("RIGHT", over)] }, pages);
    const r = await shop({}).resolve(LUNA);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "RIGHT", unverifiableReason: LOOK_ALIKE_REASON },
    });
    const other = { brand: "Generic", title: "Luna Ultra Creator Bundle" };
    expect(await shop(other).resolve(LUNA)).toMatchObject({
      outcome: "not-found",
      failure: null,
    });
  });

  it.each([
    ["the client's part number", LUNA.partNumber],
    ["a part number another store proved", FULL],
  ])("or states %s, and is opened first", async (_, model) => {
    // Three of the five words of its name: no look-alike.
    const title = "Insta360 Luna Ultra Bundle";
    const results = {
      [QUERY]: [named("A"), named("B"), named("C"), named("IT", { title })],
    };
    const states = { IT: page(null, { model }) };
    const row = { ...LUNA, knownPartNumbers: [FULL] };
    const unstated = await retailer(NO_BARCODE, results, states).resolve(row);
    expect(unstated).toMatchObject({ outcome: "not-found", failure: null });

    // Its card names it too, so it is the first of the three.
    const shop = retailer(
      NO_BARCODE,
      {
        [QUERY]: [...results[QUERY].slice(0, 3), named("IT", { title, model })],
      },
      states,
    );
    const r = await shop.resolve(row);
    expect(shop.opened()[0]).toBe("IT");
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "IT", model },
      failure: null,
    });
    // Another one says it is another product.
    const another = retailer(
      NO_BARCODE,
      { [QUERY]: [named("IT", { title })] },
      { IT: page(null, { model: `${model}-X9` }) },
    );
    expect((await another.resolve(row)).outcome).toBe("not-found");
  });

  // What the item's own questions, or another store's part number, had already
  // found for a person.
  const LOOK = named("LOOK");
  const STATED = card("STATED", { model: FULL, brand: "Insta360" });
  const WRONG = card("WRONG", {
    title: `Insta360 Luna ${LUNA.partNumber}`,
  });
  type Held = [
    string,
    string,
    Readonly<Record<string, readonly ParsedCandidate[]>>,
    Partial<ResolveRequest>?,
  ];
  const LOOKS: Held = ["a look-alike", "LOOK", { [LUNA.partNumber]: [LOOK] }];
  const STATES: Held = [
    "a listing stating another store's part number",
    "STATED",
    { [FULL]: [STATED] },
    { knownPartNumbers: [FULL] },
  ];
  type ByName = [
    string,
    Readonly<Record<string, readonly ParsedCandidate[] | null>>,
    Readonly<Record<string, null>>,
    readonly Held[],
    Partial<ResolveRequest>?,
  ];
  const BY_NAME: readonly ByName[] = [
    ["search", { [QUERY]: null }, {}, [LOOKS, STATES]],
    ["page", { [QUERY]: [named("NAMED")] }, { NAMED: null }, [LOOKS, STATES]],
  ];
  describe.each<ByName>([
    ...BY_NAME,
    [
      "search by the words the names share, not one",
      { "Insta360 Luna Ultra": null },
      {},
      // With another store's part number too, it is a sixth search: never asked.
      [LOOKS],
      { barcode: EAN, productName: "LUNA ULTRA" },
    ],
  ])("a %s by name that nobody answers", (_, byName, unread, held, over) => {
    const base = { ...LUNA, ...over };

    it.each(held)(
      "🔴 is a failure first, and on the last try leaves %s to a person",
      async (_, itemId, own, known) => {
        const row = { ...base, ...known };
        const pages = { [itemId]: page(null), ...unread };
        const shop = retailer(NO_BARCODE, { ...own, ...byName }, pages);
        const first = await shop.resolve(row);
        expect(first).toMatchObject({ outcome: "not-found", match: null });
        expect(first.failure).toMatch(/1 of \d+ (searches|product pages)/);

        const [filed] = await shop.run(row);
        expect(filed).toMatchObject({
          outcome: "unverifiable",
          match: { itemId },
          failure: null,
        });

        // 🔴 Not where one of its own questions, or pages, went unanswered too.
        for (const answer of [null, [card("DEAD")]]) {
          const [unheard] = await retailer(
            NO_BARCODE,
            { ...own, ...byName, [`Insta360 ${LUNA.partNumber}`]: answer },
            { ...pages, DEAD: null },
          ).run(row);
          expect(unheard).toMatchObject({
            outcome: "not-found",
            match: null,
          });
          expect(unheard?.failure).not.toBeNull();
        }
      },
    );

    it("🔴 with nothing found for a person, is a failure on the last try too", async () => {
      const [filed] = await retailer(NO_BARCODE, byName, unread).run(base);
      expect(filed).toMatchObject({ outcome: "not-found", match: null });
      expect(filed?.failure).not.toBeNull();
    });
  });

  it.each(BY_NAME)(
    "🔴 a %s that nobody answers leaves a look-alike in place of a listing with another barcode, which no retry asks again",
    async (_, byName, unread) => {
      const own = { [LUNA.partNumber]: [WRONG], [FULL]: [LOOK] };
      const pages = { LOOK: page(null), ...unread };
      const row = { ...LUNA, knownPartNumbers: [FULL] };
      const wrongOnly = { ...own, ...byName, [FULL]: [] };
      expect(
        await retailer(NO_BARCODE, wrongOnly, pages).resolve(row),
      ).toMatchObject({ outcome: "unconfirmed", failure: null });

      const shop = retailer(NO_BARCODE, { ...own, ...byName }, pages);
      const r = await shop.resolve(row);
      expect(r.queriesTried).toContain(QUERY);
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: { itemId: "LOOK", unverifiableReason: LOOK_ALIKE_REASON },
        failure: null,
      });
    },
  );

  it("🔴 is a search like any other: not asked past the store's five", async () => {
    const shop = retailer(NO_BARCODE, { [QUERY]: [named("RIGHT")] });
    const row = { ...LUNA, productName: "LUNA", knownPartNumbers: [FULL] };
    const r = await shop.resolve(row);
    expect(r.queriesTried).toHaveLength(5);
    expect(r.queriesTried).not.toContain(QUERY);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      stoppedAtLimit: true,
    });
  });

  it("🔴 a listing the run read another barcode on uses up none of the three pages", async () => {
    const memory = createProbeMemory();
    for (const id of ["A", "B", "C"])
      memory.remember(id, [OTHER_UPC], false, null, page(OTHER_UPC));
    const shop = retailer(
      NO_BARCODE,
      { [QUERY]: ["A", "B", "C", "RIGHT"].map((id) => named(id)) },
      { RIGHT: page(UPC) },
    );
    const r = await shop.resolve(LUNA, memory);
    expect(shop.opened()).toEqual(["RIGHT"]);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "RIGHT" },
    });
  });

  it("the store's own listing comes first of those as well named and of no other colour", async () => {
    const seller = { isFirstParty: false };
    const white = "Insta360 Luna Ultra Creator Bundle Cosmic White";
    const shop = retailer(NO_BARCODE, {
      [QUERY]: [
        named("WHITE", { title: white }),
        named("SELLER", seller),
        named("UNSAID", { isFirstParty: null }),
        named("OWN"),
      ],
    });
    await shop.resolve(LUNA);
    expect(shop.opened()).toEqual(["OWN", "SELLER", "UNSAID"]);
  });

  it("a failure to identify the item counts the search by name, and names it", async () => {
    const shop = retailer(NO_BARCODE, {});
    const row = {
      ...LUNA,
      barcode: EAN,
      partNumber: null,
      productName: "LUNA ULTRA CRTR",
    };
    const { queriesTried, failure } = await shop.resolve(row);
    expect(queriesTried.slice(-2)).toEqual([QUERY, "Insta360 Luna Ultra"]);
    expect(failure).toContain("the client's product name");
    expect(failure).toContain(
      `the name another store uses (${queriesTried.length} search(es)) and never by its own part number`,
    );
    const without = await shop.resolve({ ...row, knownName: null });
    expect(without.failure).not.toContain("another store");
    // Other stores' part numbers are searches too, and are named as what they are.
    const both = await shop.resolve({ ...row, knownPartNumbers: [FULL] });
    expect(both.queriesTried).toContain(FULL);
    expect(both.failure).toContain("the part numbers other stores use");
    expect(both.failure).toContain(
      `(${both.queriesTried.length} search(es)) and never by its own part number`,
    );
  });

  it("is asked where the client's row gives nothing to ask by", async () => {
    const row = { partNumber: null, brand: null, knownName: LUNA.knownName };
    const shop = retailer(
      NO_BARCODE,
      { [QUERY]: [named("RIGHT")] },
      { RIGHT: page(UPC) },
    );
    const r = await shop.resolve(row);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "RIGHT" },
    });
    expect(r.queriesTried).toEqual([QUERY]);
    // Not found by it, nobody knows what the item is.
    const miss = await retailer(NO_BARCODE, {}).resolve(row);
    expect(miss.failure).toMatch(/only by the name another store uses \(1 /);
  });
});

describe("and then by the words that name shares with the client's own", () => {
  // Newegg sells it, and lists 36 others for the name (2026-12-25).
  const ERIS = {
    brand: "PreSonus",
    partNumber: "2777500122",
    productName: "ERIS 3.5BT STD MNTR SET",
    knownName:
      "PreSonus ERIS 3.5BT Active Bluetooth Media Reference Monitors (Pair)",
  } as const;
  const NAME = "PreSonus ERIS 3.5BT Active Bluetooth Media Reference";
  const SHARED = "PreSonus ERIS 3.5BT";
  const right = card("RIGHT", {
    title: "PreSonus Eris 3.5BT Gen 2 3.5-Inch Bluetooth Media Monitors",
  });
  const other = (id: string) =>
    card(id, {
      title: `PreSonus Eris Active Bluetooth Reference Monitor ${id}`,
    });
  const asksOf = async (over: Partial<ResolveRequest>) =>
    (await retailer(NO_BARCODE, {}).resolve({ ...ERIS, ...over })).queriesTried;

  it("🔴 finds what the name alone does not, proven by its page", async () => {
    const shop = retailer(
      NO_BARCODE,
      {
        [NAME]: [card("MIXER", { title: "PreSonus StudioLive Mixer" })],
        [SHARED]: [other("A"), right],
      },
      { RIGHT: page(UPC) },
    );
    const r = await shop.resolve(ERIS);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "RIGHT", retailerBarcode: UPC },
    });
    expect(r.queriesTried.slice(-2)).toEqual([NAME, SHARED]);
    expect(r.requests).toBe(shop.asked.length);
  });

  it.each([
    [
      "the client's brand first, not the name's",
      { brand: "Presonus Audio" },
      "Presonus Audio ERIS 3.5BT",
    ],
    [
      "the name's first word where the client gives none",
      { brand: null },
      SHARED,
    ],
    ["and where it gives a dash", { brand: "-" }, SHARED],
    [
      "four words at most, in the name's order",
      {
        brand: "Synology",
        productName: "NAS 2-BAY DS725+ DISKSTATION ENCLOSURE",
        knownName: "Synology DiskStation DS725+ 2-Bay NAS Enclosure",
      },
      "Synology DiskStation DS725+ 2-Bay NAS",
    ],
    [
      "a word either name cuts short",
      {
        brand: "Belkin",
        productName: "FOLD MAG QI2 CHARGERS",
        knownName: "Belkin Foldable Magnetic Travel Charger",
      },
      "Belkin Foldable Magnetic Charger",
    ],
    [
      "one word, where it has a digit",
      {
        brand: "Ubiquiti",
        productName: "G6 TURRET",
        knownName: "Ubiquiti UniFi G6 UHD Outdoor Camera",
      },
      "Ubiquiti G6",
    ],
  ])("asks %s", async (_, over, query) => {
    expect((await asksOf(over)).at(-1)).toBe(query);
  });

  it.each([
    ["only one is shared, with no digit", { productName: "ERIS MNTR" }],
    ["none is", { productName: "STD MNTR SET" }],
    ["they are cut to two letters", { productName: "ER AC MNTR" }],
    [
      "they are a colour, a size or a pack",
      {
        productName: "NEW BLACK USB PACK FOR PC",
        knownName: "PreSonus Audio Box, New Black USB Pack for Mac",
      },
    ],
    ["the client gives no name", { productName: null }],
    [
      "the brand is all they share",
      {
        brand: "Lian Li",
        productName: "LIAN LI CASE",
        knownName: "Lian Li Lancool Tower",
      },
    ],
    ["it is the name itself", { brand: "PRESONUS", knownName: SHARED }],
    ["the client's own path asked it", { productName: "PRESONUS eris 3.5bt" }],
  ])("asks nothing where %s", async (_, over) => {
    const known = { ...ERIS, ...over }.knownName;
    expect((await asksOf(over)).at(-1)).toBe(
      known === ERIS.knownName
        ? NAME
        : known.replace(",", "").split(" ").slice(0, 7).join(" "),
    );
  });

  it("🔴 is not asked where the name proved the item, or a store answers barcodes", async () => {
    const proven = retailer(
      NO_BARCODE,
      { [NAME]: [{ ...right, model: ERIS.partNumber }] },
      { RIGHT: page(UPC) },
    );
    const r = await proven.resolve(ERIS);
    expect(r.outcome).toBe("verified");
    expect(r.queriesTried.at(-1)).toBe(NAME);
    for (const support of [BARCODE_FIRST, NEEDS_BRAND, MAY_BE_UNRELATED])
      expect(
        (await retailer(support, {}).resolve(ERIS)).queriesTried,
      ).not.toContain(SHARED);
  });

  it("🔴 has three pages of its own, where the name's left them", async () => {
    const shop = retailer(NO_BARCODE, {
      [NAME]: ["A", "B", "C", "X"].map(other),
      // One the name's question opened is not opened again.
      [SHARED]: ["A", "D", "E", "F", "Y"].map(other),
    });
    const r = await shop.resolve(ERIS);
    expect(shop.asked.slice(-7)).toEqual([
      `search:${NAME}`,
      "https://r.test/p/A",
      "https://r.test/p/B",
      "https://r.test/p/C",
      `search:${SHARED}`,
      "https://r.test/p/D",
      "https://r.test/p/E",
    ]);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      probes: 5,
      stoppedAtLimit: true,
    });

    // Three, not what the name's left of its own.
    const few = retailer(NO_BARCODE, {
      [NAME]: [other("A")],
      [SHARED]: ["D", "E", "F", "Y"].map(other),
    });
    await few.resolve(ERIS);
    expect(few.opened()).toEqual(["A", "D", "E", "F"]);
  });

  it("🔴 proves the item on its third page, after two of the name's", async () => {
    const shop = retailer(
      NO_BARCODE,
      {
        [NAME]: ["A", "B"].map(other),
        [SHARED]: ["D", "E", "RIGHT"].map(other),
      },
      { RIGHT: page(UPC) },
    );
    expect((await shop.resolve(ERIS)).match?.itemId).toBe("RIGHT");
  });

  it("🔴 what the first question's pages prove, the second is not asked", async () => {
    // The last of the three.
    const listed = [other("A"), other("B"), other("RIGHT")];
    const shop = retailer(NO_BARCODE, { [NAME]: listed }, { RIGHT: page(UPC) });
    const r = await shop.resolve(ERIS);
    expect(r.match?.itemId).toBe("RIGHT");
    expect(r.queriesTried.at(-1)).toBe(NAME);
  });
});

describe("the client's name is asked without its leading asterisks", () => {
  it("drops them once, and leaves every other name as written", async () => {
    const shop = retailer(NO_BARCODE, {});
    const queries = async (productName: string) =>
      (await shop.resolve({ ...CLIENT, productName })).queriesTried;
    expect(await queries('** 27" IPS 27G10 *MON*')).toContain(
      '27" IPS 27G10 *MON*',
    );
    expect(await queries("5* HOTEL LAMP")).toContain("5* HOTEL LAMP");
    // Nothing but marks is no name at all.
    expect((await queries("***")).join("|")).not.toContain("*");
  });
});
