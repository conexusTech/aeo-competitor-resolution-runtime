import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type { ProductIndex, ProductIndexEntry } from "../src/adapters/types.js";
import { LIVE_DEFAULTS, LiveFetcher } from "../src/fetcher/live.js";
import { RequestMeter } from "../src/fetcher/meter.js";
import { createIndexCache } from "../src/product-index.js";
import { DEFAULT_OPTIONS } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **The run's retry read the first attempt's bad page off the disk.**
 *
 * On 2026-12-23 B&H answered searches with its own home page — a whole page,
 * so the fetcher cached it — and the retry after the run was served that same
 * page and failed for certain: 28 of 300 products filed as errors, while the
 * same search asked again minutes later was answered properly.
 *
 * ⚠️ Through the real `LiveFetcher` and a real disk cache; only the vendor is a
 * stub, and `setTimeout` runs at once.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");
/** Past the fetcher's least page size, as the whole pages were. */
const whole = (body: string): string => `${body}<!--${"x".repeat(2500)}-->`;

const HOME_PAGE = whole(raw("bh-search-home-page"));
const SEARCH_PAGE = whole(raw("bh-search-upc-m310"));
const PRODUCT_PAGE = whole(raw("bh-pdp-m310"));

const M310 = { barcode: "097855066237", clientSku: "SKU-1" };
const SEARCH = bhAdapter.buildSearchUrl(M310.barcode);
const PRODUCT = bhAdapter.parseSearchResults(SEARCH_PAGE)?.[0]?.url ?? "";
const IDENTITY = "https://www.google.com/search?q=%22097855066237%22";
const RESULTS = whole(
  "<h3>Logitech 910-001675 M310</h3><h3>Logitech M310</h3>",
);

let dir: string;
const realSetTimeout = globalThis.setTimeout;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "a-retry-asks-again-"));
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

const live = (): LiveFetcher =>
  new LiveFetcher({
    ...LIVE_DEFAULTS,
    apiKey: "k",
    zone: "z",
    cacheDir: path.join(dir, "cache"),
  });

/**
 * Stubs the vendor: each url gives its answers in turn, the last repeating; a
 * url with none is refused. Returns every url asked, in order.
 */
function vendor(answers: Readonly<Record<string, readonly string[]>>): {
  readonly asked: string[];
  times(url: string): number;
} {
  const asked: string[] = [];
  const times = (url: string): number => asked.filter((u) => u === url).length;
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
    const sent: unknown = JSON.parse(
      typeof init.body === "string" ? init.body : "{}",
    );
    const url = String(Reflect.get(Object(sent), "url"));
    const bodies = answers[url] ?? [];
    const body = bodies[Math.min(times(url), bodies.length - 1)];
    asked.push(url);
    return Promise.resolve(
      body === undefined
        ? new Response("", { status: 500 })
        : new Response(body, { status: 200 }),
    );
  });
  return { asked, times };
}

const run = (fetcher: LiveFetcher) =>
  runList([M310], bhAdapter, fetcher, {
    ...RUN_DEFAULTS,
    ...DEFAULT_OPTIONS,
    runDir: path.join(dir, "run"),
  });

describe("an item whose page could not be read is asked again by the retry", () => {
  it("🔴 a search first answered with B&H's home page is sent again, and resolves", async () => {
    const seen = vendor({
      [SEARCH]: [HOME_PAGE, SEARCH_PAGE],
      [PRODUCT]: [PRODUCT_PAGE],
    });
    const fetcher = live();
    const [r] = await run(fetcher);

    expect(seen.times(SEARCH)).toBe(2);
    expect(r?.outcome).toBe("verified");
    expect(r?.failure).toBeNull();
    // Both asks are charged to the item, and to the run.
    expect(r?.requests).toBe(seen.asked.length);
    expect(fetcher.liveRequestCount).toBe(seen.asked.length);
    expect(r?.searchesNotResultsPage).toBeGreaterThan(0);
  });

  it("🔴 a product page first answered with the home page is sent again, the good search is not", async () => {
    const seen = vendor({
      [SEARCH]: [SEARCH_PAGE],
      [PRODUCT]: [HOME_PAGE, PRODUCT_PAGE],
    });
    const [r] = await run(live());

    expect(r?.outcome).toBe("verified");
    expect(seen.times(PRODUCT)).toBe(2);
    expect(seen.times(SEARCH)).toBe(1);
  });

  it("🔴 an identity page that said nothing is sent again, one that did is not", async () => {
    // Every B&H search fails to be one, so the item is retried either way.
    const silent = vendor({
      [SEARCH]: [HOME_PAGE],
      [IDENTITY]: [HOME_PAGE, RESULTS],
    });
    await run(live());
    expect(silent.times(IDENTITY)).toBe(2);

    rmSync(dir, { recursive: true, force: true });
    const told = vendor({ [SEARCH]: [HOME_PAGE], [IDENTITY]: [RESULTS] });
    await run(live());
    expect(told.times(IDENTITY)).toBe(1);
  });

  it("still retries once only: a page never read is asked twice, and the item fails", async () => {
    const seen = vendor({ [SEARCH]: [HOME_PAGE] });
    const [r] = await run(live());
    expect(seen.times(SEARCH)).toBe(2);
    expect(r?.outcome).toBe("not-found");
    expect(r?.failure).toMatch(/not a results page/);
  });

  it("a page saying the item is no longer sold is an answer: kept, not bought again", async () => {
    const gone = whole(raw("bh-pdp-discontinued-ct2000t705ssd5"));
    const seen = vendor({ [SEARCH]: [SEARCH_PAGE], [PRODUCT]: [gone] });
    // The identity lookup is refused, so the item fails and is retried.
    await run(live());
    expect(seen.times(IDENTITY)).toBeGreaterThan(LIVE_DEFAULTS.attempts);
    expect(seen.times(PRODUCT)).toBe(1);
  });
});

describe("an Amazon page that is not a product page", () => {
  const CPU = {
    barcode: "735858550444",
    clientSku: "SKU-1",
    partNumber: "BX80768265KF",
    brand: "Intel",
  };
  const ROBOT_CHECK = whole(
    '<html><body><form action="/errors/validateCaptcha"><h4>Enter the characters you see below</h4></form></body></html>',
  );
  const PAGE = whole(raw("amazon-pdp-265kf-upc"));
  const DP = "https://www.amazon.com/dp/B0DFK2WHF8";
  const amazonRun = (first: string) => {
    const seen = vendor({
      [amazonAdapter.buildSearchUrl(CPU.barcode)]: [
        whole(raw("amazon-search-upc-265kf")),
      ],
      [DP]: [first, PAGE],
      ...Object.fromEntries(
        ["Intel BX80768265KF", "BX80768265KF"].map((q) => [
          amazonAdapter.buildSearchUrl(q),
          [whole(raw("amazon-search-no-results"))],
        ]),
      ),
    });
    return runList([CPU], amazonAdapter, live(), {
      ...RUN_DEFAULTS,
      ...DEFAULT_OPTIONS,
      clientCatalogueUrlTemplate: null,
      runDir: path.join(dir, "run"),
    }).then(([r]) => ({ r, seen }));
  };

  // Cut inside its details table, before the barcode's row. A real page can hold
  // a whole document of its own ahead of its title: `</html>` and all.
  const cut = raw("amazon-pdp-265kf-upc").split("735858550444")[0] ?? "";
  const EMBEDDED = "<script>var ad = '<html></html>';</script>";

  it.each([
    ["a robot check", ROBOT_CHECK],
    ["a page cut short before its title", whole("<html><head></head><body>")],
    ["a page cut short after its title", whole(cut)],
    [
      "a page cut short after its title, with another document before it",
      whole(cut.replace("<body>", `<body>${EMBEDDED}`)),
    ],
  ])("🔴 %s is asked for again, and the item is proven", async (_, first) => {
    const { r, seen } = await amazonRun(first);
    expect(seen.times(DP)).toBe(2);
    expect(r?.outcome).toBe("verified");
    expect(r?.failure).toBeNull();
  });

  it("CONTROL: a product page is bought once", async () => {
    const { r, seen } = await amazonRun(PAGE);
    expect(seen.times(DP)).toBe(1);
    expect(r?.outcome).toBe("verified");
  });
});

describe("a Newegg page that is not a product page", () => {
  const SEARCH_RESULTS = raw("search-many-results");
  const PAGE = raw("pdp-barcode-12");
  const [listing] = neweggAdapter.parseSearchResults(SEARCH_RESULTS) ?? [];
  const URL_P = listing?.url ?? "";
  const ITEM = {
    barcode: "065030870382",
    clientSku: "SKU-1",
    partNumber: listing?.model ?? "",
    brand: listing?.brand ?? "",
  };
  const SEARCH_URL = neweggAdapter.buildSearchUrl(
    `${ITEM.brand} ${ITEM.partNumber}`,
  );
  const BLOCKED = whole(
    "<html><head><title>Are you a human?</title></head><body></body></html>",
  );
  const neweggRun = (
    pages: readonly string[],
    searches: readonly string[] = [SEARCH_RESULTS],
  ) => {
    const seen = vendor({
      [SEARCH_URL]: searches,
      [URL_P]: pages,
    });
    return runList([ITEM], neweggAdapter, live(), {
      ...RUN_DEFAULTS,
      ...DEFAULT_OPTIONS,
      maxProbes: 1,
      clientCatalogueUrlTemplate: null,
      runDir: path.join(dir, "run"),
    }).then(([r]) => ({ r, seen }));
  };

  it("🔴 a block page is asked for again, and the item is proven", async () => {
    const { r, seen } = await neweggRun([BLOCKED, PAGE]);
    expect(r).toMatchObject({ outcome: "verified", failure: null });
    expect(seen.times(URL_P)).toBe(2);
  });

  it("🔴 so is a page of another country's Newegg, and its price is never filed", async () => {
    const THAILAND =
      '<script>window.__neweggState__ = {"country":{"alpha3":"THA"}};</script>';
    const page = await neweggRun([THAILAND + PAGE, PAGE]);
    expect(page.r).toMatchObject({ outcome: "verified", failure: null });
    expect(page.seen.times(URL_P)).toBe(2);

    rmSync(dir, { recursive: true, force: true });
    const inBaht = THAILAND + SEARCH_RESULTS.replaceAll('"FinalPrice":', "$&9");
    const search = await neweggRun([PAGE], [inBaht, SEARCH_RESULTS]);
    expect(search.r).toMatchObject({
      outcome: "verified",
      match: { priceCents: listing?.priceCents },
    });
    expect(search.seen.times(SEARCH_URL)).toBe(2);

    rmSync(dir, { recursive: true, force: true });
    const { r } = await neweggRun([PAGE], [inBaht]);
    expect(r).toMatchObject({ outcome: "not-found", match: null });
    expect(r?.failure).toMatch(/not a results page/);
  });

  it("🔴 blocked on both tries, the item is a failure, never a finding", async () => {
    const { r } = await neweggRun([BLOCKED]);
    expect(r?.outcome).toBe("not-found");
    expect(r?.failure).toMatch(/could not be read/);
  });

  it("CONTROL: a page publishing an EMPTY barcode was read, and is bought once", async () => {
    const { r, seen } = await neweggRun([raw("pdp-barcode-empty")]);
    expect(r).toMatchObject({ outcome: "unverifiable", failure: null });
    expect(seen.times(URL_P)).toBe(1);
  });
});

describe("the disk cache keeps only a page its caller could read", () => {
  const URL_A = "https://r.test/a";
  const GOOD = whole("GOOD");
  const BAD = whole("BAD");
  const readable = (body: string): boolean => body.startsWith("GOOD");

  it("serves a good page without buying it twice, through a meter too", async () => {
    const seen = vendor({ [URL_A]: [GOOD] });
    const meter = new RequestMeter(live());
    await meter.fetch(URL_A, undefined, readable);
    const again = await meter.fetch(URL_A, undefined, readable);
    expect(again.cached).toBe(true);
    expect(seen.asked).toHaveLength(1);
    expect(meter.liveRequestCount).toBe(1);
  });

  it("🔴 returns an unreadable page and asks again next time, each ask metered", async () => {
    const seen = vendor({ [URL_A]: [BAD, GOOD] });
    const meter = new RequestMeter(live());
    expect((await meter.fetch(URL_A, undefined, readable)).body).toBe(BAD);
    // Not retried within the call: when to ask again is the run's to decide.
    expect(seen.asked).toHaveLength(1);
    expect((await meter.fetch(URL_A, undefined, readable)).body).toBe(GOOD);
    expect(meter.liveRequestCount).toBe(2);
  });

  it("🔴 never serves an unreadable page an earlier container left on the disk", async () => {
    vendor({ [URL_A]: [BAD, GOOD] });
    // Cached by a caller that could not judge it.
    await live().fetch(URL_A);
    const fetcher = live();
    expect((await fetcher.fetch(URL_A, undefined, readable)).body).toBe(GOOD);
    expect(fetcher.cacheHitCount).toBe(0);
  });

  it("🔴 two items asking at once: the unreadable answer never replaces the good one", async () => {
    // Both are asked before either answers; the unreadable answer comes last.
    const answers: ((body: string) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) =>
          answers.push((body) => resolve(new Response(body, { status: 200 }))),
        ),
    );
    const fetcher = live();
    const asks = [1, 2].map(() => fetcher.fetch(URL_A, undefined, readable));
    await vi.waitUntil(() => answers.length === 2);
    answers[0]?.(GOOD);
    await Promise.race(asks);
    answers[1]?.(BAD);
    await Promise.all(asks);
    const third = await fetcher.fetch(URL_A, undefined, readable);
    expect(third.body).toBe(GOOD);
    expect(third.cached).toBe(true);
    expect(answers).toHaveLength(2);
  });

  it("a reader that throws costs the cache entry, never a second request", async () => {
    const seen = vendor({ [URL_A]: [GOOD] });
    const page = await live().fetch(URL_A, undefined, () => {
      throw new Error("a defect in a parser");
    });
    expect(page.body).toBe(GOOD);
    expect(seen.asked).toHaveLength(1);
  });
});

describe("a product index read badly is asked again by the retry", () => {
  const LIST = "https://r.test/index.xml";
  const FILE = "https://r.test/products.xml";
  const INDEX: ProductIndex = {
    urls: [LIST],
    minListBytes: 100,
    minEntries: 2,
    maxFiles: 1,
    parseListing: (body) => (body.startsWith("LIST") ? [FILE] : null),
    parse: (body) =>
      body.startsWith("FILE")
        ? [...body.matchAll(/P(\d)/g)].map((m): ProductIndexEntry => ({
            itemId: m[1] ?? "",
            url: `https://r.test/p/${m[1] ?? ""}`,
            name: "acme",
          }))
        : null,
    candidates: () => [],
  };
  const LISTING = whole("LIST");
  const FULL = whole("FILE P1 P2");

  it.each([
    ["the list came back as another page", [HOME_PAGE, LISTING], [FULL], 2, 1],
    [
      "a product file came back as another page",
      [LISTING],
      [HOME_PAGE, FULL],
      1,
      2,
    ],
    [
      "a product file came back cut short",
      [LISTING],
      [whole("FILE P1"), FULL],
      1,
      2,
    ],
  ])("🔴 %s", async (_, list, file, lists, files) => {
    const seen = vendor({ [LIST]: list, [FILE]: file });
    const fetcher = live();
    const index = createIndexCache(INDEX, { country: null, timeoutMs: null });
    expect((await index.read(fetcher)).kind).toBe("failed");
    index.forgetFailure();
    expect((await index.read(fetcher)).kind).toBe("read");
    // The file that was good is not bought again.
    expect([seen.times(LIST), seen.times(FILE)]).toEqual([lists, files]);
  });
});
