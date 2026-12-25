import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type {
  ParsedCandidate,
  RetailerAdapter,
} from "../src/adapters/types.js";
import { MAX_KNOWN_PART_NUMBERS } from "../src/gateway/client.js";
import { MAX_QUERY_ATTEMPTS } from "../src/query-plan.js";
import {
  APART_PAGES,
  BARCODE_STAGE_PROBES,
  DEFAULT_OPTIONS,
  NAME_PAGES,
  resolveItem,
} from "../src/resolve.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import {
  estimateRun,
  readJournal,
  describeSearchTally,
  tallySearches,
  runList,
  RUN_DEFAULTS,
  COST,
} from "../src/run.js";

const runDir = (): string =>
  mkdtempSync(path.join(tmpdir(), "resolution-run-"));

const candidate: ParsedCandidate = {
  itemId: "ITEM-1",
  url: "https://retailer.test/p/ITEM-1",
  model: "CF-08LB",
  title: "Kingwin CF-08LB",
  brand: "Kingwin",
  priceCents: 899,
  inStock: true,
  isFirstParty: true,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
};

const adapter: RetailerAdapter = {
  slug: "fake",
  querySupport: {
    maxNumericQueryDigits: 9,
    barcodeIsSearchable: false,
    partNumberNeedsBrand: false,
    partNumberPunctuationMatters: false,
  },
  pacing: { pagesAtOnce: 3 },
  fetchProfile: { country: null, timeoutMs: null },
  maxProbes: null,
  productIndex: null,
  hosts: ["retailer.test"],
  buildSearchUrl: (q) => `https://retailer.test/s?q=${encodeURIComponent(q)}`,
  parseSearchResults: (html) => (html === "SEARCH" ? [candidate] : []),
  parseProductPage: (html) => ({
    barcode: html === "PDP" ? "812348010548" : null,
    additionalBarcodes: [],
    priceCents: null,
    inStock: null,
    title: null,
    sellerName: null,
    isFirstParty: null,
    unverifiableReason: null,
    category: null,
  }),
};

class CountingFetcher implements Fetcher {
  liveRequestCount = 0;
  /** Every request this double serves is one page delivered. */
  get pagesDelivered(): number {
    return this.liveRequestCount;
  }
  readonly asked: string[] = [];
  constructor(private readonly bodies: Record<string, string>) {}
  fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    const body = this.bodies[url];
    if (body === undefined)
      return Promise.reject(new FetchFailed(url, undefined, null, 1));
    this.liveRequestCount++;
    return Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
}

const bodies = (barcode: string): Record<string, string> => ({
  [`https://www.google.com/search?q=%22${barcode}%22`]: `<h3>Kingwin CF-08LB Fan</h3><h3>Kingwin CF-08LB 80mm</h3><p>CF-08LB CF-08LB</p>`,
  "https://retailer.test/s?q=Kingwin%20CF-08LB": "SEARCH",
  "https://retailer.test/p/ITEM-1": "PDP",
});

describe("runList", () => {
  it("resolves a list and journals every item", async () => {
    const dir = runDir();
    const fetcher = new CountingFetcher(bodies("812348010548"));
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.outcome).toBe("verified");

    const journal = readFileSync(
      path.join(dir, RUN_DEFAULTS.journalName),
      "utf8",
    );
    expect(journal.trim().split("\n")).toHaveLength(1);
  });

  /**
   * 🔴 **This check exists because its absence was measured.** Removing the
   * shared memory from this function's own call to `resolveItem` — the single
   * line that makes the fix do anything in a real run — left the entire suite
   * GREEN at 408 tests. Every check proved that `resolveItem` USES a memory
   * when handed one, and not one proved that a run ever HANDS it one.
   *
   * That is the same hole, in the same week, as a frontend change whose unit
   * tests asserted a call between two mocks: a wiring nobody covers is a
   * wiring that can be deleted silently.
   */
  it("🔑 shares one memory across the run, so a page is bought once", async () => {
    const dir = runDir();
    const fetcher = new CountingFetcher(bodies("812348010548"));

    const results = await runList(
      [
        { barcode: "812348010548", clientSku: "531814" },
        { barcode: "812348010548", clientSku: "531815" },
      ],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );

    expect(results.map((r) => r.outcome)).toEqual(["verified", "verified"]);

    // 🔑 The whole assertion. This fetcher has no cache, so a second probe
    // would show up here as a second fetch of the same product page.
    const pdpFetches = fetcher.asked.filter(
      (url) => url === "https://retailer.test/p/ITEM-1",
    );
    expect(pdpFetches).toHaveLength(1);
    expect(results[1]?.probes).toBe(0);
  });

  it("buys the page for the FIRST item — the CONTROL", async () => {
    // Without this, a run that probed nothing at all would satisfy the
    // "bought once" assertion above by buying it zero times.
    const dir = runDir();
    const fetcher = new CountingFetcher(bodies("812348010548"));
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );
    expect(results[0]?.probes).toBe(1);
    expect(
      fetcher.asked.filter((u) => u === "https://retailer.test/p/ITEM-1"),
    ).toHaveLength(1);
  });

  it("🔑 resumes from the journal and re-buys nothing", async () => {
    // The property that matters most on a paid multi-hour run. A run killed at
    // hour three must not restart at hour zero.
    const dir = runDir();
    const journalPath = path.join(dir, RUN_DEFAULTS.journalName);
    writeFileSync(
      journalPath,
      JSON.stringify({
        barcode: "812348010548",
        clientSku: "531814",
        outcome: "verified",
        identity: null,
        queriesTried: [],
        candidatesSeen: 0,
        probes: 0,
        requests: 0,
        match: null,
        failure: null,
      }) + "\n",
      "utf8",
    );

    const fetcher = new CountingFetcher(bodies("812348010548"));
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );

    expect(results).toHaveLength(1);
    expect(fetcher.asked).toEqual([]); // nothing asked for, nothing paid
    expect(fetcher.liveRequestCount).toBe(0);
  });

  it("🔴 survives a truncated final journal line", async () => {
    // That is exactly what a killed process leaves behind. Refusing to start
    // costs the whole run; skipping the partial line costs one re-resolution.
    const dir = runDir();
    writeFileSync(
      path.join(dir, RUN_DEFAULTS.journalName),
      `{"barcode":"111111111111","outcome":"verified"}\n{"barcode":"2222`,
      "utf8",
    );
    const done = await readJournal(path.join(dir, RUN_DEFAULTS.journalName));
    expect(done.size).toBe(1);
    expect(done.has("111111111111")).toBe(true);
  });

  it("records a pipeline failure as a failure, never as a clean miss", async () => {
    // 🔴 Reporting "this retailer does not carry it" for an item nobody managed
    // to look up is the difference between a coverage figure and a lie.
    const dir = runDir();
    const fetcher = new CountingFetcher({}); // every fetch fails
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );
    // No identity, no queries — so the pipeline reports not-found, and the
    // journal shows it asked and got nothing rather than claiming a miss.
    expect(results[0]?.outcome).toBe("not-found");
    expect(results[0]?.queriesTried).toEqual([]);
  });

  it("🔴 retries after the run an item whose every search went unanswered", async () => {
    // The 2026-10-22 shape: identity answers, every search fetch fails. That
    // item is a failure, so it is held back and asked again once the run has
    // stopped pressing — and here the retailer answers the second time.
    const dir = runDir();
    const searchUrl = "https://retailer.test/s?q=Kingwin%20CF-08LB";
    const refusedOnce = new Set<string>();
    const all = bodies("812348010548");
    const healing: Fetcher & { liveRequestCount: number } = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch(url: string): Promise<FetchResult> {
        if (
          url.startsWith("https://retailer.test/s?") &&
          !refusedOnce.has(url)
        ) {
          refusedOnce.add(url);
          return Promise.reject(new FetchFailed(url, undefined, null, 1));
        }
        const body = all[url];
        if (body === undefined)
          return Promise.reject(new FetchFailed(url, undefined, null, 1));
        this.liveRequestCount++;
        return Promise.resolve({ url, body, cached: false, attempts: 1 });
      },
    };
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      healing,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );

    expect(refusedOnce.has(searchUrl)).toBe(true);
    expect(results[0]?.outcome).toBe("verified");
    expect(results[0]?.failure).toBeNull();
    // 🔑 The first pass's unanswered searches stay on the record, as its
    // requests do: they happened in this run, and §11 reports them.
    expect(results[0]?.searchesUnfetched).toBe(refusedOnce.size);
    expect(results[0]?.searchesNotResultsPage).toBe(0);
    // And they reach the journal, which is the run's durable record.
    const journal = readFileSync(
      path.join(dir, RUN_DEFAULTS.journalName),
      "utf8",
    );
    expect(journal).toContain(`"searchesUnfetched":${refusedOnce.size}`);
    expect(journal).toContain(`"searchesNotResultsPage":0`);
  });

  it("totals the run's unanswered searches for its summary line", async () => {
    const dir = runDir();
    // Every search fails on both passes, so each item settles as a failure.
    const serp = "https://www.google.com/search?q=%22812348010548%22";
    const fetcher = new CountingFetcher({
      [serp]: bodies("812348010548")[serp] ?? "",
    });
    const results = await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      fetcher,
      { ...RUN_DEFAULTS, runDir: dir, concurrency: 1 },
    );
    const searchesAsked = fetcher.asked.filter((u) =>
      u.startsWith("https://retailer.test/s?"),
    ).length;

    expect(searchesAsked).toBeGreaterThan(1);
    expect(results[0]?.failure).not.toBeNull();
    const tally = tallySearches(results);
    expect(tally).toEqual({
      unfetched: searchesAsked,
      notAResultsPage: 0,
      strictOnly: 0,
      items: 1,
    });
    expect(describeSearchTally(tally)).toBe(
      `searches unanswered: ${searchesAsked} could not be fetched, ` +
        `0 came back as not a results page, across 1 item(s)`,
    );
  });

  it("returns results in input order whatever the completion order", async () => {
    const dir = runDir();
    const items = [
      { barcode: "812348010548", clientSku: "a" },
      { barcode: "649532609635", clientSku: "b" },
    ];
    const fetcher = new CountingFetcher({
      ...bodies("812348010548"),
      ...bodies("649532609635"),
    });
    const results = await runList(items, adapter, fetcher, {
      ...RUN_DEFAULTS,
      runDir: dir,
      concurrency: 2,
    });
    expect(results.map((r) => r.barcode)).toEqual([
      "812348010548",
      "649532609635",
    ]);
  });

  it("reports progress with a running estimate", async () => {
    const dir = runDir();
    const seen: number[] = [];
    await runList(
      [{ barcode: "812348010548", clientSku: "531814" }],
      adapter,
      new CountingFetcher(bodies("812348010548")),
      {
        ...RUN_DEFAULTS,
        runDir: dir,
        concurrency: 1,
        onProgress: (p) => seen.push(p.estimatedUsd),
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThan(0);
  });
});

describe("estimateRun", () => {
  it("prices the two paths differently", () => {
    // 🔑 A single blended rate reports the same number for any mix of list,
    // which is exactly the thing an operator is asking about.
    const allWithPart = estimateRun(100, 100);
    const noneWithPart = estimateRun(100, 0);
    // 🔴 **These were the literals 200 and 470, and the 470 went stale the
    // moment the derived-identity constant was corrected from 4.7 to 6.7.** A
    // literal here is a second copy of the constant, which is the defect the
    // constant exists to prevent — so the check now multiplies it.
    expect(allWithPart.requests).toBe(100 * COST.requestsPerItemWithPartNumber);
    expect(noneWithPart.requests).toBeCloseTo(
      100 * COST.requestsPerItemDerivedIdentity,
      5,
    );
    // The property that actually matters, and it holds at any rates: the path
    // without a part number is dearer.
    expect(noneWithPart.usd).toBeGreaterThan(allWithPart.usd);
  });

  it("prices the measured 8,926-row list at the figure on record", () => {
    // 🔑 **This check did its job on 2026-09-11 and the figure on record
    // MOVED.** It was written to catch a rate change, the per-row count was
    // corrected from 4.7 to 6.7, and this went red — which is how the roadmap's
    // long-quoted "~$42 for the full 8,926-row export" was found to be
    // understated. It is **~$60**.
    //
    // ⚠️ Still not a price. `usdPer1000Requests` has never been checked
    // against an invoice; what changed is the request COUNT, which is measured.
    const { usd } = estimateRun(8926, 0);
    expect(usd).toBeGreaterThan(59);
    expect(usd).toBeLessThan(61);
  });

  it("🔴 is a MEAN and can be exceeded — it is not a ceiling", () => {
    // 🔴 **One caller labelled this "worst-case" until 2026-09-11**,
    // and a live 3-row run spent 16 requests against an estimate of 14.
    //
    // 🔑 The mechanism is that a MISS costs more than a hit, which is
    // the opposite of what "worst-case" invites you to assume: a verified row
    // stops once a candidate is proven, a not-found row exhausts every query
    // variant first. So the honest property to pin is that the per-row figure
    // is BELOW the number of queries a single miss can spend — i.e. that the
    // estimate is exceedable by construction rather than a bound.
    const perRow = COST.requestsPerItemDerivedIdentity;
    const { requests } = estimateRun(3, 0);
    expect(requests).toBeCloseTo(perRow * 3, 5);

    // 🔴 **This check used to assert `16 > requests` — the live 3-row run
    // against an estimate of 14 — and that evidence DISSOLVED when the constant
    // was corrected.** Against 6.7/row the same run's 16 requests are BELOW an
    // estimate of 20.1, and a later 10-row queue run measured 6.2/row, also
    // below. So both live runs to date came in under the corrected estimate.
    //
    // 🔑 **The claim survives; the datapoint does not, and the fix is to pin
    // the MECHANISM instead of a coincidence.** A mean is exceedable by
    // definition, and here the structure says by how much: one row that misses
    // spends a search-engine lookup, every query variant, and its probe budget,
    // which is far above the mean. (The whole ceiling: the check below.)
    // A list with a worse hit rate than the spike's 53 rows therefore costs
    // more per row than this predicts, whatever the constant happens to be.
    const oneMiss = 1 + MAX_QUERY_ATTEMPTS + DEFAULT_OPTIONS.maxProbes;
    expect(oneMiss).toBeGreaterThan(perRow);

    // And the constant is fractional, which is what makes it a mean at all.
    expect(Number.isInteger(perRow)).toBe(false);
  });

  it("the true ceiling for one try at an item is the 27 pages main.ts states", async () => {
    const barcode = "735858550444";
    const card = (
      id: string,
      title = "Desktop Processor",
    ): ParsedCandidate => ({
      itemId: id,
      url: `https://www.amazon.com/dp/${id}`,
      title,
      brand: null,
      model: null,
      priceCents: null,
      inStock: true,
      isFirstParty: null,
      sellerName: null,
      imageUrl: null,
      partialMatch: false,
    });
    const asked: string[] = [];
    // Every page answers, and none of them helps.
    const fetcher: Fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch: (url) => {
        asked.push(url);
        const body = url.startsWith("https://www.google.com/")
          ? "<h3>Intel BX80768265KF CPU</h3><h3>Intel BX80768265KF</h3>" +
            "<h3>Intel CM8076806419 CPU</h3><h3>Intel CM8076806419</h3>"
          : url;
        return Promise.resolve({ url, body, cached: false, attempts: 1 });
      },
    };
    await resolveItem(
      {
        barcode,
        clientSku: "SKU-1",
        brand: "Intel",
        productName: "ULTRA 7 WF CPU",
        knownPartNumbers: ["Core Ultra 7", "Arrow Lake"],
      },
      {
        ...amazonAdapter,
        buildSearchUrl: (q) => `https://www.amazon.com/s?k=${q}`,
        parseSearchResults: (url) =>
          url.endsWith(barcode)
            ? [
                ...["B1", "B2", "B3"].map((id) => card(id)),
                ...["B4", "B5"].map((id) => card(id, "Processor (Renewed)")),
              ]
            : url.includes("ULTRA")
              ? []
              : [
                  ...Array.from({ length: 12 }, (_, i) =>
                    card(`P${i}`, "Intel Ultra 7 WF CPU"),
                  ),
                  ...["P12", "P13"].map((id) => card(id, "CPU (Renewed)")),
                ],
        parseProductPage: () => ({
          barcode: "036000291452",
          additionalBarcodes: [],
          priceCents: null,
          inStock: null,
          title: null,
          sellerName: null,
          isFirstParty: null,
          unverifiableReason: null,
          category: null,
        }),
      },
      fetcher,
      {
        ...DEFAULT_OPTIONS,
        clientCatalogueUrlTemplate: "https://client.test/p/{sku}",
      },
    );
    const count = (part: string) =>
      asked.filter((u) => u.includes(part)).length;
    expect({
      identity: count("client.test") + count("google.com"),
      searches: count("/s?k="),
      barcodePages: count("/dp/B"),
      productPages: count("/dp/P"),
    }).toEqual({
      identity: 2,
      searches: 1 + MAX_KNOWN_PART_NUMBERS + MAX_QUERY_ATTEMPTS + 1,
      // The new listings' two, and one second-hand listing's.
      barcodePages: BARCODE_STAGE_PROBES + 1,
      // And one second-hand listing's again, past the item's own.
      // And one that looks like the item by its name.
      productPages: APART_PAGES + DEFAULT_OPTIONS.maxProbes + 1 + 1,
    });
    expect(asked).toHaveLength(27);
  });

  it("the true ceiling is the 135 pages main.ts states, at Newegg", async () => {
    const cards = (prefix: string, length: number, title: string) =>
      Array.from({ length }, (_, i) => ({
        ...candidate,
        itemId: `${prefix}${i}`,
        url: `https://www.newegg.com/p/${prefix}${i}`,
        model: null,
        title,
        brand: null,
      }));
    const others =
      neweggAdapter.strictSearch?.otherSearchUrls("").map((_, i) => `@${i}`) ??
      [];
    const LAST = others.at(-1) ?? "none";
    const asked: string[] = [];
    const fetcher: Fetcher = {
      liveRequestCount: 0,
      pagesDelivered: 0,
      fetch: (url) => {
        asked.push(url);
        const body = url.startsWith("https://client.test/")
          ? '<script type="application/ld+json">{"@type":"Product",' +
            '"sku":"SKU-1","mpn":"CM8076806419"}</script>'
          : url;
        return Promise.resolve({ url, body, cached: false, attempts: 1 });
      },
    };
    const r = await resolveItem(
      {
        barcode: "735858550444",
        clientSku: "SKU-1",
        brand: "Intel",
        partNumber: "BX80768265KF-X1", // 15 characters, the last piece cut
        productName: "ULTRA 7 WF CPU",
        knownPartNumbers: ["Core-Ultra", "Arrow-Lake"],
        knownName: "Intel Unlocked Ultra Desktop CPU",
      },
      {
        ...neweggAdapter,
        buildSearchUrl: (q) => `search:${q}`,
        // Every search is answered at the last of its addresses.
        strictSearch: {
          isStrictEmpty: (url) => !url.endsWith(LAST),
          otherSearchUrls: (q) => others.map((a) => `search:${q}${a}`),
        },
        parseSearchResults: (url) => {
          const query = url.replace("search:", "").replace(LAST, "");
          return query === "BX80768265KF-X1"
            ? []
            : query === "BX80768265KF"
              ? cards("T", 5, "Another CPU")
              : query === "Intel Unlocked Ultra Desktop CPU"
                ? cards("N", 5, "Intel Unlocked Desktop CPU")
                : query === "Intel Ultra CPU"
                  ? cards("V", 5, "Intel Unlocked Desktop CPU")
                  : query === "ARROWLAKE"
                    ? cards("W", 5, "Another Arrow Lake CPU")
                    : [
                        ...cards("P", 12, "Intel Ultra 7 WF CPU"),
                        ...cards("R", 2, "CPU (Renewed)"),
                      ];
        },
        parseProductPage: () => ({
          barcode: "036000291452",
          additionalBarcodes: [],
          priceCents: null,
          inStock: null,
          title: null,
          sellerName: null,
          isFirstParty: null,
          unverifiableReason: null,
          category: null,
        }),
      },
      fetcher,
      {
        ...DEFAULT_OPTIONS,
        clientCatalogueUrlTemplate: "https://client.test/p/{sku}",
      },
    );
    const count = (part: string) =>
      asked.filter((u) => u.includes(part)).length;
    expect({
      identity: count("client.test") + count("google.com"),
      searches: count("search:"),
      productPages: count("/p/P") + count("/p/R"),
      cutPartNumberPages: count("/p/T"),
      plainPartNumberPages: count("/p/W"),
      namePages: count("/p/N") + count("/p/V"),
    }).toEqual({
      identity: 1,
      searches:
        (MAX_KNOWN_PART_NUMBERS +
          MAX_QUERY_ATTEMPTS +
          1 + // the part number without its cut end
          (1 + MAX_KNOWN_PART_NUMBERS) + // each without its punctuation
          2) * // by the name another store uses, and what it shares
        (1 + others.length),
      productPages: APART_PAGES + DEFAULT_OPTIONS.maxProbes + 1 + 1,
      cutPartNumberPages: APART_PAGES,
      plainPartNumberPages: APART_PAGES,
      namePages: 2 * NAME_PAGES, // each question its own
    });
    expect(asked).toHaveLength(135);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });

  it("estimates zero for an empty list rather than dividing by zero", () => {
    expect(estimateRun(0, 0)).toEqual({ requests: 0, usd: 0 });
  });

  it("⚠️ the money rate is unvalidated, and the constant says so", () => {
    // Not a behaviour check — a tripwire. If somebody calibrates the rate
    // against a real invoice, this fails and the docblock claiming it is
    // unvalidated has to be revisited in the same change.
    expect(COST.usdPer1000Requests).toBe(1);
  });
});
