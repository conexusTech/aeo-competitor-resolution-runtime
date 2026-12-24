import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter, isLookAlikesOnly } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import { LIVE_DEFAULTS, LiveFetcher } from "../src/fetcher/live.js";
import { DEFAULT_OPTIONS, type ResolveRequest } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **One look-alikes-only answer from Best Buy says little of a part number.**
 *
 * `G.Skill 6000J3636F32GX2`, asked four times at one address, was answered twice
 * with the product line and twice with look-alikes only (2026-12-25), and two
 * products were filed as not carried an hour before the same build found them.
 *
 * ⚠️ Through the real adapter, its captured pages, the real `LiveFetcher` and a
 * real disk cache; only the vendor is a stub, and `setTimeout` runs at once.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");
const LOOK_ALIKES = raw("bestbuy-search-lookalikes-only");
const RESULTS = raw("bestbuy-search-part-number");
const NOTHING = raw("bestbuy-search-empty-63005");
const PRODUCT_PAGE = raw("bestbuy-pdp-m310");

const M310 = {
  barcode: "097855066237",
  clientSku: "SKU-1",
  brand: "Logitech",
  partNumber: "910-001675",
  productName: "M310 WRLS MOUSE",
};
const BRANDED = `${M310.brand} ${M310.partNumber}`;

let dir: string;
const realSetTimeout = globalThis.setTimeout;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "a-look-alike-answer-"));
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

/**
 * A run of one item, its retry included. Each query gets `answers[query]` in
 * turn, the last repeating and `null` a refusal; one with none, look-alikes.
 */
async function run(
  answers: Readonly<Record<string, readonly (string | null)[]>>,
  over: Partial<ResolveRequest> = {},
) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
    const sent: unknown = JSON.parse(
      typeof init.body === "string" ? init.body : "{}",
    );
    const url = String(Reflect.get(Object(sent), "url"));
    const query = new URL(url).searchParams.get("st");
    const what = query ?? "a product page";
    const nth = asked.filter((a) => a === what).length;
    asked.push(what);
    const bodies = query === null ? [PRODUCT_PAGE] : answers[query];
    const body =
      bodies === undefined
        ? LOOK_ALIKES
        : (bodies[Math.min(nth, bodies.length - 1)] ?? null);
    return Promise.resolve(
      body === null
        ? new Response("", { status: 500 })
        : new Response(body, { status: 200 }),
    );
  });
  const [r] = await runList(
    [{ ...M310, ...over }],
    bestbuyAdapter,
    new LiveFetcher({
      ...LIVE_DEFAULTS,
      apiKey: "k",
      zone: "z",
      cacheDir: path.join(dir, "cache"),
    }),
    {
      ...RUN_DEFAULTS,
      ...DEFAULT_OPTIONS,
      clientCatalogueUrlTemplate: null,
      runDir: path.join(dir, "run"),
    },
  );
  // Every ask is charged to the item.
  expect(r?.requests).toBe(asked.length);
  return {
    r,
    asked,
    times: (q: string) => asked.filter((a) => a === q).length,
  };
}

describe("look-alikes for the client's own part number are asked again", () => {
  it("🔴 at the same address, never from the stored page, and the product is proven", async () => {
    for (const before of [[LOOK_ALIKES], [LOOK_ALIKES, LOOK_ALIKES]]) {
      const { r, asked } = await run({ [BRANDED]: [...before, RESULTS] });
      expect(r).toMatchObject({ outcome: "verified", failure: null });
      expect(asked).toEqual([
        M310.barcode,
        ...before.map(() => BRANDED),
        BRANDED,
        "a product page",
      ]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("🔴 three times and no more: then it is Best Buy's nothing, a clean miss", async () => {
    const { r, times } = await run({});
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      searchesUnfetched: 0,
      searchesNotResultsPage: 0,
    });
    expect([times(BRANDED), times(M310.partNumber)]).toEqual([3, 3]);
    expect(r?.queryTrail.map((q) => q.candidateCount)).toEqual(
      r?.queryTrail.map(() => 0),
    );
  });

  it("its barcode, its name and what is not its own part number are asked once", async () => {
    const { r, times } = await run({}, { knownPartNumbers: ["910-001917"] });
    for (const { query } of r?.queryTrail ?? [])
      expect([query, times(query)]).toEqual([
        query,
        query.endsWith(M310.partNumber) ? 3 : 1,
      ]);
    expect(r?.queriesTried).toEqual(
      expect.arrayContaining([
        M310.barcode,
        M310.productName,
        "910-001917",
        "Logitech 06623",
      ]),
    );
  });

  it("🔴 so is a part number that is the barcode in another width", async () => {
    const wider = `00${M310.barcode}`;
    const { r, times } = await run({}, { partNumber: wider });
    expect(r?.queriesTried).toContain(`${M310.brand} ${wider}`);
    for (const query of r?.queriesTried ?? [])
      expect([query, times(query)]).toEqual([query, 1]);
  });

  it("an ask nobody answered is passed over, and is no failure", async () => {
    const refused = [null, null, null]; // one ask, tried three times
    const found = await run({ [BRANDED]: [LOOK_ALIKES, ...refused, RESULTS] });
    expect(found.r).toMatchObject({ outcome: "verified", failure: null });

    rmSync(dir, { recursive: true, force: true });
    const none = await run({ [BRANDED]: [LOOK_ALIKES, null] });
    expect(none.r).toMatchObject({
      outcome: "not-found",
      failure: null,
      searchesUnfetched: 0,
    });
  });

  it("any other answer stands: asked once", async () => {
    expect(isLookAlikesOnly(LOOK_ALIKES)).toBe(true);
    for (const page of [RESULTS, NOTHING, PRODUCT_PAGE, "<html></html>"])
      expect(isLookAlikesOnly(page)).toBe(false);
    const { r, times } = await run({
      [BRANDED]: [NOTHING],
      [M310.partNumber]: [NOTHING],
    });
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
    expect([times(BRANDED), times(M310.partNumber)]).toEqual([1, 1]);
  });

  it("no other store says so", () => {
    for (const adapter of [
      amazonAdapter,
      bhAdapter,
      costcoAdapter,
      neweggAdapter,
    ])
      expect(adapter).not.toHaveProperty("isLookAlikesOnly");
  });
});
