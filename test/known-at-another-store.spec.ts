import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { CAPTURE_DISABLED } from "../src/capture/types.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  ProductIndexEntry,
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
import { MAX_QUERY_ATTEMPTS } from "../src/query-plan.js";
import { runDispatchedJob } from "../src/queue-run.js";
import { RUN_DEFAULTS } from "../src/run.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ProbeMemory,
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
const flood = (
  prefix: string,
  over: (i: number) => Partial<ParsedCandidate> = () => ({}),
): ParsedCandidate[] =>
  Array.from({ length: 48 }, (_, i) => card(`${prefix}${i}`, over(i)));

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
};
/** Best Buy's shape. */
const BARCODE_FIRST: QuerySupport = {
  maxNumericQueryDigits: null,
  barcodeIsSearchable: true,
  partNumberNeedsBrand: false,
};
/** B&H's shape. */
const NEEDS_BRAND: QuerySupport = {
  ...BARCODE_FIRST,
  partNumberNeedsBrand: true,
};

/**
 * A retailer answering `results[query]`, and every other query with an empty
 * page; a listing with no page of its own publishes another product's barcode.
 */
function retailer(
  querySupport: QuerySupport,
  results: Readonly<Record<string, readonly ParsedCandidate[]>>,
  pages: Readonly<Record<string, ParsedProduct>> = {},
  maxProbes: number | null = null,
) {
  const asked: string[] = [];
  const adapter: RetailerAdapter = {
    slug: "fake",
    querySupport,
    pacing: { pagesAtOnce: 1 },
    fetchProfile: { country: null, timeoutMs: null },
    maxProbes,
    productIndex: null,
    hosts: ["r.test"],
    buildSearchUrl: (q) => `search:${q}`,
    parseSearchResults: (body) => [
      ...(results[body.slice("search:".length)] ?? []),
    ],
    parseProductPage: (body) =>
      pages[body.replace("https://r.test/p/", "")] ?? page(OTHER_UPC),
  };
  const fetcher: Fetcher = {
    get liveRequestCount() {
      return asked.length;
    },
    pagesDelivered: 0,
    fetch: (url): Promise<FetchResult> => {
      asked.push(url);
      return url.startsWith("https://www.google.com/")
        ? Promise.reject(new FetchFailed(url, undefined, null, 1))
        : Promise.resolve({ url, body: url, cached: false, attempts: 1 });
    },
  };
  return {
    asked,
    resolve: (over: Partial<ResolveRequest>, memory?: ProbeMemory) =>
      resolveItem(
        { barcode: UPC, clientSku: "974659", ...over },
        adapter,
        fetcher,
        { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null },
        memory,
      ),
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

describe("a known part number is asked bare, before the client's", () => {
  const right = card("RIGHT", { model: FULL, title: "AMD Ryzen 7 9850X3D" });

  it("🔴 finds what the cut part number does not, proven by the page's barcode", async () => {
    const shop = retailer(
      NO_BARCODE,
      { [FULL]: [right] },
      { RIGHT: page(UPC) },
    );
    expect((await shop.resolve(CLIENT)).outcome).toBe("not-found");

    const r = await shop.resolve({ ...CLIENT, knownPartNumbers: [FULL] });
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("RIGHT");
    expect(r.queriesTried).toEqual([FULL]);
    // 🔴 The client's own identity, never the other store's.
    expect(r.identity).toEqual({
      partNumber: CUT,
      brand: "AMD",
      title: null,
      provenance: "client",
      corroboratedBy: [],
    });
  });

  it("🔴 after the barcode, outside the cap: every query asked before is still asked", async () => {
    const shop = retailer(BARCODE_FIRST, {});
    const row = { ...CLIENT, productName: "RYZEN 7 9850X3D" };
    const before = (await shop.resolve(row)).queriesTried;
    const after = await shop.resolve({
      ...row,
      knownPartNumbers: [FULL, "AMD-9850"],
    });
    expect(after.queriesTried).toEqual([
      UPC,
      FULL,
      "AMD-9850",
      ...before.slice(1),
    ]);
    expect(after.queryTrail.map((q) => q.query)).toEqual(after.queriesTried);
    expect(after.queriesTried.length).toBeLessThanOrEqual(
      1 + 2 + MAX_QUERY_ATTEMPTS + 1,
    );
  });

  it("is never asked twice: not the client's own, not the barcode in another width", async () => {
    const shop = retailer(BARCODE_FIRST, {});
    const before = (await shop.resolve(CLIENT)).queriesTried;
    for (const known of [` ${CUT.toLowerCase()} `, UPC, `00${UPC}`]) {
      const r = await shop.resolve({ ...CLIENT, knownPartNumbers: [known] });
      expect(r.queriesTried).toEqual(before);
    }
    // A dash is another query on purpose: Newegg finds one and not the other.
    const dashed = await shop.resolve({
      partNumber: "MGZNDSGN07MR2",
      knownPartNumbers: ["MGZ-NDSG-N07M-R2"],
    });
    expect(dashed.queriesTried.slice(1, 3)).toEqual([
      "MGZ-NDSG-N07M-R2",
      "MGZNDSGN07MR2",
    ]);
  });

  it("spares the search-engine lookup, as the client's own part number does", async () => {
    const shop = retailer(NO_BARCODE, {});
    await shop.resolve({ brand: "AMD", knownPartNumbers: [FULL] });
    expect(shop.asked.filter((u) => u.includes("google"))).toEqual([]);
  });

  it("🔴 never verifies: no barcode goes to a person, another barcode is a disagreement", async () => {
    const known = { ...CLIENT, knownPartNumbers: [FULL] };
    const silent = retailer(
      NO_BARCODE,
      { [FULL]: [right] },
      { RIGHT: page(null) },
    );
    expect((await silent.resolve(known)).outcome).toBe("unverifiable");
    const other = retailer(NO_BARCODE, { [FULL]: [right] });
    expect((await other.resolve(known)).outcome).toBe("unconfirmed");
  });

  it.each([
    // Newegg's real answer to the part number Best Buy states for this row.
    ["only sharing a prefix with it", "S3607AA-DS99T"],
    ["whose model's digits sit in the barcode", "LK-3316"],
  ])("🔴 a listing %s is opened, and never proposed", async (_, model) => {
    const row = {
      partNumber: "90NB17P5-M00460",
      brand: "ASUS",
      knownPartNumbers: ["S3607NA-MS78"],
    };
    const answers = {
      "S3607NA-MS78": [card("OTHER", { model, brand: "ASUS" })],
    };
    for (const barcode of [null, OTHER_UPC]) {
      const shop = retailer(NO_BARCODE, answers, { OTHER: page(barcode) });
      const r = await shop.resolve(row);
      expect(r.probes).toBe(1);
      expect(r.outcome).toBe("not-found");
      expect(r.failure).toBeNull();
    }
    const agrees = retailer(NO_BARCODE, answers, { OTHER: page(UPC) });
    expect((await agrees.resolve(row)).outcome).toBe("verified");
  });

  it("at B&H names a listing of the item's brand, and no other brand's", async () => {
    const answers = {
      [FULL]: [
        card("CABLE", { model: FULL, brand: "C2G" }),
        card("CPU", { model: FULL, brand: "AMD" }),
      ],
    };
    const shop = retailer(NEEDS_BRAND, answers, { CPU: page(UPC) });
    // Named by nothing but the known part number.
    const r = await shop.resolve({
      partNumber: "7429609",
      brand: "AMD",
      knownPartNumbers: [FULL],
    });
    expect(r.match?.itemId).toBe("CPU");
    expect(shop.asked).not.toContain("https://r.test/p/CABLE");
  });
});

describe("🔴 what a known part number finds takes nothing from what was found before", () => {
  /** What the client's own queries find, plain-titled: opened in this order. */
  const plain = [...flood("OWN").slice(0, 7), card("RIGHT")];
  const row = { partNumber: "R7-9850X3D", brand: "AMD" };

  it("two floods neither end the plan nor take the client's listings' pages", async () => {
    const shop = retailer(
      NO_BARCODE,
      {
        // Of the item's own brand, so they score above the client's listings.
        [FULL]: flood("A", () => ({ brand: "AMD" })),
        "ZX-81": flood("B"),
        "AMD R7-9850X3D": plain,
      },
      { RIGHT: page(UPC) },
    );
    const r = await shop.resolve({ ...row, knownPartNumbers: [FULL, "ZX-81"] });
    expect(r.queriesTried).toContain("R7-9850X3D");
    expect(r.outcome).toBe("verified");
    expect(r.probes).toBe(8);
  });

  it("a listing naming nothing never takes the page of the client's refurbished one", async () => {
    const shop = retailer(
      NO_BARCODE,
      {
        [FULL]: [card("LEAD")],
        "AMD R7-9850X3D": [card("RENEWED", { title: "AMD Ryzen (Renewed)" })],
      },
      { RENEWED: page(UPC) },
      1,
    );
    const r = await shop.resolve({ ...row, knownPartNumbers: [FULL] });
    expect(r.match?.itemId).toBe("RENEWED");
  });

  it("neither a model whose digits are in the barcode nor another brand's equal model ends the plan", async () => {
    for (const over of [
      { model: `K${UPC.slice(3, 8)}`, brand: "AMD" },
      { model: "62625", brand: "Dorman" },
    ]) {
      const shop = retailer(
        NO_BARCODE,
        {
          "62625": [card("WRONG", over)],
          "AMD R7-9850X3D": [card("RIGHT")],
        },
        { RIGHT: page(UPC) },
      );
      const r = await shop.resolve({ ...row, knownPartNumbers: ["62625"] });
      expect(r.queriesTried).toContain("AMD R7-9850X3D");
      expect(r.match?.itemId).toBe("RIGHT");
    }
  });
});

describe("🔴 a known value that is not shaped like a part number is asked, and is no evidence", () => {
  const JUNK = ["Doorbell PoE", "1"];
  const doorbells = [
    card("JUNK", { model: "Doorbell PoE", title: "Reolink Doorbell PoE 1" }),
  ];
  const answers = { "Doorbell PoE": doorbells, "1": doorbells };
  const row = { partNumber: "E1-4K", brand: "Reolink" };

  it("ends no plan, and its listing is proven by its own barcode only", async () => {
    const silent = retailer(NO_BARCODE, answers, { JUNK: page(null) });
    const r = await silent.resolve({ ...row, knownPartNumbers: JUNK });
    expect(r.queriesTried.slice(0, 4)).toEqual([
      ...JUNK,
      "Reolink E1-4K",
      "E1-4K",
    ]);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();

    // Not even on a listing of the client's own part number.
    const own = { "1": [card("OWN", { model: "E1-4K", brand: "Reolink" })] };
    const asked = await retailer(NO_BARCODE, own).resolve({
      ...row,
      knownPartNumbers: JUNK,
    });
    expect(asked.queriesTried).toContain("E1-4K");

    const agrees = retailer(NO_BARCODE, answers, { JUNK: page(UPC) });
    expect(
      (await agrees.resolve({ ...row, knownPartNumbers: JUNK })).match?.itemId,
    ).toBe("JUNK");
  });

  it("never takes the place of the listing a person was to be shown", async () => {
    // Read, and its barcode disagrees: `unconfirmed`, with or without the junk
    // listing, whose page publishes no barcode.
    const shop = retailer(
      NO_BARCODE,
      { ...answers, "Reolink E1-4K": [card("SEEN", { model: "E1-4K" })] },
      { JUNK: page(null) },
    );
    const before = await shop.resolve(row);
    const after = await shop.resolve({ ...row, knownPartNumbers: JUNK });
    expect(before.outcome).toBe("unconfirmed");
    expect(after.outcome).toBe("unconfirmed");
    expect(after.match).toEqual(before.match);
  });

  it("lends no word to a weak listing's score", async () => {
    // Below the floor to be shown at all, and it stays below it.
    const weak = card("WEAK", {
      title: "E1-4K doorbell poe bracket",
      isFirstParty: false,
    });
    const shop = retailer(
      { ...NO_BARCODE },
      { ...answers, "E1-4K": [weak] },
      { JUNK: page(null) },
    );
    const own = { partNumber: "E1-4K" };
    expect((await shop.resolve(own)).outcome).toBe("not-found");
    expect(
      (await shop.resolve({ ...own, knownPartNumbers: JUNK })).outcome,
    ).toBe("not-found");
  });

  it("is no candidate at B&H, and does not spare the search-engine lookup", async () => {
    const bh = retailer(NEEDS_BRAND, answers);
    await bh.resolve({ ...row, knownPartNumbers: JUNK });
    expect(bh.asked).not.toContain("https://r.test/p/JUNK");

    const shop = retailer(NO_BARCODE, {});
    const r = await shop.resolve({ brand: "Reolink", knownPartNumbers: JUNK });
    expect(shop.asked.filter((u) => u.includes("google"))).toHaveLength(1);
    // That page was not fetched, so nothing identified the item.
    expect(r.failure).toContain(
      "searched only by a model another store states",
    );
  });
});

describe("Costco: candidates by the client's name and by the known name, one pool", () => {
  const entry = (itemId: string, name: string): ProductIndexEntry => ({
    itemId,
    url: `https://www.costco.com/p/-/${name.replace(/ /g, "-")}/${itemId}`,
    name,
  });
  const ENTRIES = [
    entry("1", "apple ipad pro 129 a12z bionic chip 1tb"),
    entry("2", "apple imac 27 intel core i5 8gb memory 1tb fusion drive"),
    entry("3", "macbook air laptop 13 inch with apple m5 chip"),
    entry("4", "dyson v8 cordless vacuum"),
  ];
  const ROW = {
    barcode: UPC,
    clientSku: "1",
    brand: "Apple",
    productName: "MBA E26 13/M5/16/1TB SV",
  };
  const KNOWN = "Apple - MacBook Air 13-inch Laptop - M5 chip - 1TB SSD";

  const resolve = async (over: Partial<ResolveRequest>) => {
    const asked: string[] = [];
    const r = await resolveItem(
      { ...ROW, ...over },
      {
        ...costcoAdapter,
        parseProductPage: (url) => page(url.endsWith("/3") ? UPC : OTHER_UPC),
      },
      {
        liveRequestCount: 0,
        pagesDelivered: 0,
        fetch: (url) => {
          asked.push(url);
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
    return { r, pages: asked.filter((u) => u.includes("costco.com")) };
  };

  it("🔴 reaches the product the client's shorthand does not name, after the client's own", async () => {
    expect((await resolve({ partNumber: "X1" })).r.outcome).toBe("not-found");

    const { r, pages } = await resolve({ partNumber: "X1", knownName: KNOWN });
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("3");
    expect(pages.map((u) => u.at(-1))).toEqual(["1", "2", "3"]);
    // Each listing once, whichever name found it.
    expect(r.queryTrail).toEqual([{ query: "index:Apple", candidateCount: 3 }]);
  });

  it("looks up by the known name where the client's row has neither brand nor name", async () => {
    const { r } = await resolve({
      brand: null,
      productName: null,
      partNumber: "X1",
      knownName: "MacBook Air Laptop 13-inch",
    });
    expect(r.match?.itemId).toBe("3");
    expect(r.queriesTried).toEqual(["index:MacBook Air Laptop 13-inch"]);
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
    const pages = shop.asked.length;
    const r = await shop.resolve(row, memory);
    expect(r.outcome).toBe("verified");
    expect(r.probes).toBe(0);
    expect(shop.asked.length).toBeGreaterThan(pages);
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

describe("a part number cut at 15 characters is asked trimmed, last", () => {
  const WD = { partNumber: "WDBWLG0120HBK-N", brand: "WD" } as const;
  const TRIMMED = "WDBWLG0120HBK";
  const found = card("WD", { model: "WDBWLG0120HBK-NESN" });

  it("🔴 finds the product where the bare part number was answered with nothing", async () => {
    const shop = retailer(
      NO_BARCODE,
      { [TRIMMED]: [found] },
      { WD: page(UPC) },
    );
    const r = await shop.resolve(WD);
    expect(r.queriesTried.at(-1)).toBe(TRIMMED);
    expect(r.outcome).toBe("verified");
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
    ["no digit would be left", { partNumber: "INFINITE ZS 9NV" }, {}],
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

  it("is not asked where the retailer answers a barcode", async () => {
    const r = await retailer(BARCODE_FIRST, {}).resolve(WD);
    expect(r.queriesTried).not.toContain(TRIMMED);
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
