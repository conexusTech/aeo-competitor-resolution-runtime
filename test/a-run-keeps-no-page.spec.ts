/**
 * 🔴 **A run keeps what a page said, never the page.**
 *
 * V8 does not copy a string cut from a larger one: a title taken out of a page
 * keeps the page, 1 to 5 MB, for as long as anything holds the title. A run
 * holds its findings and what each page said until the container ends, so a few
 * hundred products would fill its memory. Each check below gives a run pages
 * padded to over 1 MB, drops them, collects, and measures what is left while
 * the run still holds what it holds.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { Script } from "node:vm";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type { Fetcher } from "../src/fetcher/types.js";
import { gtinMatches } from "../src/gtin.js";
import { createIndexCache } from "../src/product-index.js";
import { runReadJob } from "../src/read-run.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import { NO_PICTURES } from "./no-pictures.js";

setFlagsFromString("--expose-gc");
const collect = new Script("gc(); gc();");

/** Megabytes in use. `external` too: Node holds a string over 1 MB there. */
function inUse(): number {
  collect.runInNewContext();
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 2 ** 20;
}

const PAGES = 24;
/** Of the more than `PAGES` megabytes fetched: compiled code and what is kept. */
const LEFT = PAGES / 4;

const raw = (name: string): string =>
  gunzipSync(readFileSync(new URL(`raw/${name}.gz`, import.meta.url))).toString(
    "utf8",
  );
/** A page as the live fetcher makes one: decoded whole, from bytes of its own. */
const fetched = (html: string): string =>
  new TextDecoder().decode(
    Buffer.from(`${html}<!-- ${"x".repeat(2 ** 20)} -->`),
  );
const numbered = Array.from({ length: PAGES }, (_, i) => i);

const serving = (body: (url: string) => string): Fetcher => ({
  liveRequestCount: 0,
  pagesDelivered: 0,
  accountRefused: false,
  fetch: (url) =>
    Promise.resolve({
      url,
      body: fetched(body(url)),
      cached: false,
      attempts: 1,
    }),
});

describe("🔴 what a run keeps of its pages does not keep the pages", () => {
  let runDir: string;
  beforeEach(() => {
    runDir = mkdtempSync(path.join(tmpdir(), "keeps-no-page-"));
  });
  afterEach(() => rmSync(runDir, { recursive: true, force: true }));

  it.each([
    [amazonAdapter, "amazon-pdp-265kf-upc.html"],
    [neweggAdapter, "newegg-pdp-presonus-eris.html"],
    [bhAdapter, "bh-pdp-m310.html"],
    [bestbuyAdapter, "bestbuy-pdp-m310.html"],
    [costcoAdapter, "costco-pdp-sl900uc.html"],
  ])("$slug: a remembered page", async (adapter, name) => {
    const html = raw(name);
    const memory = createProbeMemory();
    // Each item's one search finds one listing, and its page is the store's own.
    const resolve = (id: string) =>
      resolveItem(
        { barcode: "036000291452", clientSku: id, partNumber: id },
        {
          ...adapter,
          productIndex: null,
          querySupport: neweggAdapter.querySupport,
          buildSearchUrl: () => "search",
          parseSearchResults: () => [
            {
              itemId: id,
              url: `https://${adapter.hosts[0]}/p/${id}`,
              model: id,
              title: id,
              brand: null,
              priceCents: null,
              inStock: null,
              isFirstParty: null,
              sellerName: null,
              imageUrl: null,
              partialMatch: false,
            },
          ],
        },
        serving((url) => (url === "search" ? "" : html)),
        { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null },
        memory,
      );
    await resolve("WARM-UP-1");
    const before = inUse();
    for (const i of numbered) await resolve(`LISTING-${i}`);
    expect(inUse() - before).toBeLessThan(LEFT);
    // All of it is kept, the page aside.
    expect(memory.get("LISTING-0")?.page).toStrictEqual(
      adapter.parseProductPage(html),
    );
  });

  it("a whole run: its findings, those held back for a second try, and its memory", async () => {
    // The Intel 265KF's search result and page, each item's under its own ids.
    const search = raw("amazon-search-upc-265kf.html");
    const product = raw("amazon-pdp-265kf-upc.html");
    const UPC = "735858550444";
    const ASIN = "B0DFK2WHF8";
    const items = numbered.map((i) => ({
      barcode: `7358585${10000 + i}`,
      clientSku: `SKU-${i}`,
      productName: "Intel Core Ultra 7 265KF",
      partNumber: "BX80768265KF",
      brand: "Intel",
    }));
    const as = (html: string, i: number): string =>
      html
        .replaceAll(UPC, items[i]?.barcode ?? "")
        .replaceAll(ASIN, `B0DFK2${1000 + i}`);
    let inSearch = 0;
    const asked = new Set<string>();
    const fetcher = serving((url) => {
      const listing = /B0DFK2(\d{4})/.exec(url)?.[1];
      if (listing !== undefined) return as(product, Number(listing) - 1000);
      const item = items.findIndex(({ barcode }) => url.includes(barcode));
      if (item >= 0) inSearch = item;
      // Half of them are unanswered at first, and held back.
      const ask = `${inSearch} ${url}`;
      if (inSearch % 2 === 0 && !asked.has(ask)) {
        asked.add(ask);
        return "";
      }
      return as(search, inSearch);
    });
    const before = inUse();
    let left = Number.POSITIVE_INFINITY;
    let filed = 0;
    let heldBack = 0;
    await runList(items, amazonAdapter, fetcher, {
      ...RUN_DEFAULTS,
      clientCatalogueUrlTemplate: null,
      concurrency: 1,
      runDir,
      onHeldBack: () => void heldBack++,
      onResolved: ({ barcode, match }) => {
        expect(gtinMatches(barcode, match?.retailerBarcode ?? "")).toBe(true);
        if (++filed === items.length) left = inUse() - before;
      },
    });
    expect([filed, heldBack]).toEqual([PAGES, PAGES / 2]);
    expect(left).toBeLessThan(LEFT);
  });

  it("a monitoring run's readings", async () => {
    const html = raw("newegg-pdp-presonus-eris.html");
    const applied = () =>
      Promise.resolve({ kind: "applied", applied: 1 } as const);
    const before = inUse();
    const { readings } = await runReadJob({
      client: {
        ...NO_PICTURES,
        fetchJob: () =>
          Promise.resolve({
            readRunId: "read-1",
            retailerSlug: "newegg",
            pagesAtOnce: 1,
            listings: numbered.map((i) => ({
              itemId: `0S6-00K8-000${10 + i}`,
              url: `https://www.newegg.com/p/0S6-00K8-000${10 + i}`,
            })),
          }),
        reportReadings: applied,
        reportCategories: applied,
        reportCompleted: applied,
        reportError: applied,
      },
      readerFor: () => neweggAdapter,
      fetcher: serving(() => html),
      log: () => undefined,
    });
    expect(inUse() - before).toBeLessThan(LEFT);
    expect(readings).toHaveLength(PAGES);
    expect(readings[0]?.category?.url).toMatch(/^https:/);
  });

  it("Costco's product index", async () => {
    const index = costcoAdapter.productIndex;
    if (index === null) throw new Error("Costco has a product index");
    const list = raw("costco-sitemap-index.xml");
    const file = raw("costco-sitemap-p-mod-excerpt.xml");
    const before = inUse();
    const reads = await Promise.all(
      numbered.map(async () => {
        const cache = createIndexCache(
          { ...index, minEntries: 1 },
          costcoAdapter.fetchProfile,
        );
        const read = await cache.read(
          serving((url) => (index.urls.includes(url) ? list : file)),
        );
        return { cache, read };
      }),
    );
    expect(inUse() - before).toBeLessThan(LEFT);
    expect(reads.map(({ read }) => read.kind)).toEqual(
      numbered.map(() => "read"),
    );
  });
});
