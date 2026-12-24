import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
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
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ProbeMemory,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **A second-hand listing is proven only where no new one could be.** Best
 * Buy and Amazon list a refurbished copy under the new product's own barcode,
 * so its page agrees too: the item is filed on it, with no price, although the
 * new listing's page merely failed to load, or was never opened.
 *
 * ⚠️ A scripted Best Buy: the results and pages are given, not captured.
 */

const UPC = "097855066237";
const OTHER = "036000291452";
const ITEM = {
  barcode: UPC,
  clientSku: "SKU-1",
  partNumber: "910-001675",
  brand: "Logitech",
};
const PART_SEARCH = "Logitech 910-001675";

const listing = (
  itemId: string,
  title: string,
  over: Partial<ParsedCandidate> = {},
): ParsedCandidate => ({
  itemId,
  url: `https://www.bestbuy.com/product/x/AAAA/sku/${itemId}`,
  title,
  model: "910-001675",
  brand: "Logitech",
  priceCents: 1699,
  inStock: true,
  isFirstParty: true,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
  ...over,
});
/** New, and ranked below the refurbished one in every way it can be. */
const lesser = { inStock: false, isFirstParty: false, model: null };
const REFURB = listing("1", "Logitech - Refurbished Excellent - M310");
const FRESH = listing("2", "Logitech - M310", lesser);

type Page = { barcode: string | null; title?: string } | "fails";

/** Each search's results and each listing's answers in turn, the last repeating. */
class Shop implements Fetcher {
  liveRequestCount = 0;
  readonly pagesDelivered = 0;
  readonly asked: string[] = [];
  readonly adapter: RetailerAdapter;
  private readonly bodies = new Map<string, Page>();
  constructor(
    searches: Readonly<Record<string, readonly ParsedCandidate[]>>,
    private readonly pages: Readonly<Record<string, readonly Page[]>>,
    support: Partial<QuerySupport> = {},
  ) {
    this.adapter = {
      ...bestbuyAdapter,
      querySupport: { ...bestbuyAdapter.querySupport, ...support },
      buildSearchUrl: (q) => `https://www.bestbuy.com/s?q=${q}`,
      parseSearchResults: (body) => [
        ...(searches[body.split("?q=")[1] ?? ""] ?? []),
      ],
      parseProductPage: (body): ParsedProduct | null => {
        const page = this.bodies.get(body);
        if (page === undefined || page === "fails") return null;
        return {
          barcode: page.barcode,
          additionalBarcodes: [],
          priceCents: 1699,
          inStock: true,
          title: page.title ?? null,
          sellerName: null,
          isFirstParty: null,
          unverifiableReason: null,
          category: null,
        };
      },
    };
  }
  fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    this.liveRequestCount++;
    let body = url;
    if (url.includes("/sku/")) {
      const answers = this.pages[url.split("/sku/")[1] ?? ""] ?? [];
      const n = this.timesOpened(url);
      const page = answers[Math.min(n, answers.length) - 1];
      if (page === undefined || page === "fails") {
        return Promise.reject(new FetchFailed(url, undefined, null, 1));
      }
      body = `${url}#${n}`;
      this.bodies.set(body, page);
    }
    return Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
  timesOpened(url: string): number {
    return this.asked.filter((u) => u === url).length;
  }
  get opened(): string[] {
    return this.asked.flatMap((u) => u.split("/sku/")[1] ?? []);
  }
  resolve(memory?: ProbeMemory, lastAttempt = false) {
    return resolveItem(
      ITEM,
      this.adapter,
      this,
      DEFAULT_OPTIONS,
      memory,
      undefined,
      lastAttempt,
    );
  }
}

const AGREES: Page = { barcode: UPC };
const DISAGREES: Page = { barcode: OTHER };

/** The run already read the refurbished page, for an earlier item. */
const readEarlier = (): ProbeMemory => {
  const memory = createProbeMemory();
  memory.remember(REFURB.itemId, [UPC]);
  return memory;
};

// 🔑 Found by the barcode, and found by the part number where the retailer
// answers no barcode: the same rule in both.
describe.each([
  ["the barcode search", UPC, true],
  ["the part-number search", PART_SEARCH, false],
] as const)(
  "a refurbished listing that %s also returned",
  (_, query, byUpc) => {
    const shop = (
      pages: Readonly<Record<string, readonly Page[]>>,
      found: readonly ParsedCandidate[] = [REFURB, FRESH],
    ): Shop =>
      new Shop({ [query]: found }, pages, { barcodeIsSearchable: byUpc });

    it("🔴 is never opened where the new one agrees", async () => {
      const s = shop({ 1: [AGREES], 2: [AGREES] });
      const r = await s.resolve();
      expect(r.outcome).toBe("verified");
      expect(r.match?.itemId).toBe(FRESH.itemId);
      expect(s.opened).toEqual([FRESH.itemId]);
    });

    it.each([
      ["first", false],
      ["last", true],
    ])(
      "🔴 is not proven where the new one could not be read, on the %s attempt",
      async (_name, lastAttempt) => {
        const s = shop({ 1: [AGREES], 2: ["fails"] });
        const r = await s.resolve(undefined, lastAttempt);
        expect(r.outcome).toBe("not-found");
        expect(r.match).toBeNull();
        expect(r.failure).toMatch(/second-hand.*could not be read/);
      },
    );

    it("🔴 remembered from an earlier item, still has the new one opened", async () => {
      const s = shop({ 1: [AGREES], 2: [AGREES] });
      const r = await s.resolve(readEarlier());
      expect(r.outcome).toBe("verified");
      expect(r.match?.itemId).toBe(FRESH.itemId);
    });

    it("costs no page where the run has read the new one too", async () => {
      const memory = readEarlier();
      memory.remember(FRESH.itemId, [UPC]);
      const s = shop({});
      const r = await s.resolve(memory);
      expect(r.outcome).toBe("verified");
      expect(r.match?.itemId).toBe(FRESH.itemId);
      expect(s.opened).toEqual([]);
    });

    it("🔴 remembered from an earlier item, is not proven over an unread new one", async () => {
      const r = await shop({ 1: [AGREES], 2: ["fails"] }).resolve(
        readEarlier(),
      );
      expect(r.outcome).toBe("not-found");
      expect(r.failure).toMatch(/second-hand.*could not be read/);
    });

    it.each([
      ["read by this item", undefined, ["2", "1"]],
      ["remembered", readEarlier, ["2"]],
    ])(
      "is proven, with no price, where the new one was read and disagrees (%s)",
      async (_name, memory, opened) => {
        const s = shop({ 1: [AGREES], 2: [DISAGREES] });
        const r = await s.resolve(memory?.());
        expect(r.outcome).toBe("verified");
        expect(r.match).toMatchObject({
          itemId: REFURB.itemId,
          retailerBarcode: UPC,
          priceCents: null,
          inStock: null,
        });
        expect(s.opened).toEqual(opened);
      },
    );

    it("🔴 counts as second-hand where only its own page says so", async () => {
      const plain = { ...REFURB, title: "Logitech - M310 Mouse" };
      const s = shop(
        { 1: [{ barcode: UPC, title: REFURB.title }], 2: [AGREES] },
        [plain, FRESH],
      );
      const r = await s.resolve();
      expect(r.outcome).toBe("verified");
      expect(r.match?.itemId).toBe(FRESH.itemId);
    });
  },
);

it.each([
  ["Best Buy", false],
  ["Amazon, whose barcode answers may be unrelated", true],
])(
  "🔴 a new listing the barcode stage had no page left for is opened after it (%s)",
  async (_, barcodeAnswersMayBeUnrelated) => {
    const others = ["3", "4"].map((id) => listing(id, `Logitech - M310 ${id}`));
    const s = new Shop(
      { [UPC]: [REFURB, ...others, FRESH] },
      { 1: [AGREES], 2: [AGREES], 3: [DISAGREES], 4: [DISAGREES] },
      { barcodeIsSearchable: true, barcodeAnswersMayBeUnrelated },
    );
    const r = await s.resolve(readEarlier());
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe(FRESH.itemId);
  },
);

it.each([
  ["Best Buy", false],
  ["Amazon, whose barcode answers may be unrelated", true],
])(
  "🔴 a new listing the client's words find is proven where the barcode's own could not be read (%s)",
  async (_, barcodeAnswersMayBeUnrelated) => {
    // The item used to end here, on the second-hand one, its words never asked.
    const s = new Shop(
      {
        [UPC]: [REFURB, listing("3", "Logitech - M310 3")],
        [PART_SEARCH]: [FRESH],
      },
      { 1: [AGREES], 2: [AGREES], 3: ["fails"] },
      { barcodeIsSearchable: true, barcodeAnswersMayBeUnrelated },
    );
    const r = await s.resolve();
    expect(r).toMatchObject({ outcome: "verified", match: { itemId: "2" } });
    expect(s.opened).toEqual(["3", "1", "2"]);
  },
);

it("🔴 a second-hand listing behind two new ones that disagree is opened, and proven with no price", async () => {
  const others = ["3", "4"].map((id) => listing(id, `Logitech - M310 ${id}`));
  const s = new Shop(
    { [UPC]: [...others, REFURB] },
    { 1: [AGREES], 3: [DISAGREES], 4: [DISAGREES] },
  );
  const r = await s.resolve();
  expect(r.outcome).toBe("verified");
  expect(r.match).toMatchObject({ itemId: REFURB.itemId, priceCents: null });
  expect(s.opened).toEqual(["3", "4", REFURB.itemId]);
});

it("🔴 one another worker's item finds to be second-hand meanwhile ends no new one's turn", async () => {
  const other = listing("3", "Logitech - M310 3");
  const memory = readEarlier();
  const s = new Shop(
    { [PART_SEARCH]: [other, listing("4", "Logitech - M310 4"), FRESH] },
    { 2: [AGREES], 3: [DISAGREES], 4: [AGREES] },
    { barcodeIsSearchable: false },
  );
  const adapter: RetailerAdapter = {
    ...s.adapter,
    parseSearchResults: (body) => [
      ...(s.adapter.parseSearchResults(body) ?? []),
      REFURB,
    ],
    // Read while this item reads its first page.
    parseProductPage: (body) => {
      memory.remember("4", [UPC], true);
      return s.adapter.parseProductPage(body);
    },
  };
  const r = await resolveItem(ITEM, adapter, s, DEFAULT_OPTIONS, memory);
  expect(r.match?.itemId).toBe(FRESH.itemId);
});

it.each([
  ["unconfirmed", DISAGREES],
  ["unverifiable", { barcode: null }],
] as const)(
  "CONTROL: with neither proven, the best-ranked one is still the proposal (%s)",
  async (outcome, page) => {
    const s = new Shop(
      { [PART_SEARCH]: [REFURB, FRESH] },
      { 1: [page], 2: [page] },
      { barcodeIsSearchable: false },
    );
    const r = await s.resolve();
    expect(s.opened).toEqual([FRESH.itemId, REFURB.itemId]);
    expect(r.outcome).toBe(outcome);
    expect(r.match?.itemId).toBe(REFURB.itemId);
  },
);

describe("the run's retry", () => {
  let dir: string;
  const realSetTimeout = globalThis.setTimeout;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "new-before-second-hand-"));
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void) => {
      fn();
      return realSetTimeout(() => undefined, 0);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("🔴 asks for the unread new listing again, and proves that one", async () => {
    const s = new Shop(
      { [UPC]: [REFURB, FRESH] },
      { 1: [AGREES], 2: ["fails", AGREES] },
    );
    const [r] = await runList([ITEM], s.adapter, s, {
      ...RUN_DEFAULTS,
      runDir: dir,
    });
    expect(r?.outcome).toBe("verified");
    expect(r?.match?.itemId).toBe(FRESH.itemId);
    expect(r?.failure).toBeNull();
  });
});
