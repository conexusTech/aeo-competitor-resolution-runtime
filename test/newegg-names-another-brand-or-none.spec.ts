import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { neweggAdapter } from "../src/adapters/newegg.js";
import type { Fetcher } from "../src/fetcher/types.js";
import { runDispatchedJob } from "../src/queue-run.js";
import { GatewayReporter } from "../src/reporting/reporter.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import { gatewayDouble } from "./gateway-double.js";
import manifest from "./raw/manifest.json" with { type: "json" };
import { DISPATCH } from "./run-doubles.js";

/**
 * 🔴 **Four products Newegg sells were filed as not carried** (2026-12-25): it
 * names their brand another way or none, and three publish no barcode.
 *
 * ⚠️ Since a look-up is held to five searches and five pages there (the lead,
 * 2026-12-25), one is not found again, and one goes to a person unopened.
 *
 * ⚠️ Newegg's real answers, distilled. SYNTHETIC: `NOTHING`, its answer to every
 * other search, and `ANOTHER`, every other listing's page.
 */
const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const NOTHING = `<script>window.__initialState__ = ${JSON.stringify({
  Products: null,
  TotalItemCount: 0,
  ResultMessage: { RecallType: "MultiSearch" },
})};</script>`;
const ANOTHER = `"UPCCode":"036000291452"`;

interface Case {
  readonly item: ResolveRequest;
  /** The search its fixture answered. */
  readonly query: string;
  readonly fixture: string;
  readonly itemId: string;
  /** What the store's card says, and the barcode its page does. */
  readonly card: Readonly<Record<"brand" | "model" | "sellerName", string>>;
  readonly pageBarcode: string | null;
  readonly outcome: string;
  readonly reason: string | null;
}

/** Its search is the sixth. How such a listing is judged: `look-alike-goes-to-a-person`. */
const NOT_ASKED = "594838";
/** Its page is the sixth, after five listings of other products. */
const NOT_OPENED = "513598";

const CASES: readonly Case[] = [
  {
    item: {
      barcode: "673454011818",
      clientSku: "613109",
      brand: "PreSonus",
      partNumber: "2777500122",
      productName: "ERIS 3.5BT STD MNTR SET",
      knownName:
        "PreSonus ERIS 3.5BT Active Bluetooth Media Reference Monitors (Pair)",
    },
    query: "PreSonus ERIS 3.5BT",
    fixture: "presonus-eris",
    itemId: "19S-00SJ-00012",
    card: { brand: "Presonus", model: "Eris 3.5BT", sellerName: "Adorama" },
    pageBarcode: "673454011818",
    outcome: "verified",
    reason: null,
  },
  {
    item: {
      barcode: "840272904138",
      clientSku: "594838",
      brand: "Razer",
      partNumber: "RZ04-04730200-R",
      productName: "KRAKEN KITTY V2 USB QRTZ",
      knownName:
        "Razer Kraken Kitty V2 USB Wired Headset, Chroma RGB Kitty Ears, Pink",
    },
    query: "Razer Kraken Kitty V2 USB Wired Headset",
    fixture: "razer-kitty",
    itemId: "3EE-00B5-004F4",
    card: {
      brand: "Generic Brand",
      model: "550292038034",
      sellerName: "Plush Joyhip",
    },
    pageBarcode: null,
    outcome: "not-found",
    reason: null,
  },
  {
    item: {
      barcode: "4260113135235",
      clientSku: "781435",
      partNumber: "AMS-H200",
      productName: "H200 32 OHM MNT HDPH",
      knownName: "Adam Professional Audio H200 Over-Ear Closed-Back Headphones",
    },
    query: "Adam Professional Audio H200 Over-Ear Closed-Back Headphones",
    fixture: "adam-h200",
    itemId: "0TH-054H-00002",
    card: { brand: "Adam Audio", model: "AMS-H200", sellerName: "Kellards" },
    pageBarcode: null,
    outcome: "unverifiable",
    reason: null,
  },
  {
    item: {
      barcode: "6974700651210",
      clientSku: "513598",
      brand: "Saramonic",
      partNumber: "BLINK500PROXB2",
      productName: "**BLINK 500 B2 PROX MIC S",
    },
    query: "Saramonic BLINK500PROXB2",
    fixture: "saramonic-blink",
    itemId: "1V9-06YW-000B2",
    card: {
      brand: "LORDWORLD",
      model: "26-7CXY27-180",
      sellerName: "TechDen",
    },
    pageBarcode: null,
    outcome: "unconfirmed",
    reason: null,
  },
];

/** Newegg, holding one case's search and page. */
function newegg(of: Pick<Case, "query" | "fixture" | "itemId">) {
  const search = neweggAdapter.buildSearchUrl(of.query);
  const asked: string[] = [];
  const fetcher: Fetcher = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    accountRefused: false,
    fetch: (url) => {
      asked.push(url);
      const body =
        url === search
          ? raw(`newegg-search-${of.fixture}`)
          : url.endsWith(`/p/${of.itemId}`)
            ? raw(`newegg-pdp-${of.fixture}`)
            : url.includes("/p/pl?")
              ? NOTHING
              : ANOTHER;
      return Promise.resolve({ url, body, cached: false, attempts: 1 });
    },
  };
  return { asked, search, fetcher };
}

describe("a product Newegg sells under another brand's name, or none", () => {
  it.each(CASES)(
    "is read as the store states it: $card.brand",
    ({ fixture, itemId, card, pageBarcode }) => {
      const names = manifest.fixtures.map((f) => f.name);
      expect(names).toContain(`newegg-search-${fixture}`);
      expect(names).toContain(`newegg-pdp-${fixture}`);

      const cards = neweggAdapter.parseSearchResults(
        raw(`newegg-search-${fixture}`),
      );
      expect(cards?.find((c) => c.itemId === itemId)).toMatchObject(card);
      expect(
        neweggAdapter.parseProductPage(raw(`newegg-pdp-${fixture}`)),
      ).toMatchObject({ barcode: pageBarcode, additionalBarcodes: [] });
    },
  );

  it.each(CASES)(
    "🔑 is found, where its search and its page are among the item's five: $item.clientSku, $outcome",
    async ({ item, query, fixture, itemId, outcome, reason, pageBarcode }) => {
      const { asked, search, fetcher } = newegg({ query, fixture, itemId });
      const r = await resolveItem(
        item,
        neweggAdapter,
        fetcher,
        DEFAULT_OPTIONS,
        createProbeMemory(),
      );
      const isAsked = item.clientSku !== NOT_ASKED;
      const isOpened = isAsked && item.clientSku !== NOT_OPENED;
      expect(asked.includes(search)).toBe(isAsked);
      expect(asked.some((url) => url.endsWith(`/p/${itemId}`))).toBe(isOpened);
      if (!isOpened) expect(r.stoppedAtLimit).toBe(true);
      expect(r).toMatchObject({
        outcome,
        failure: null,
        match: isAsked
          ? {
              itemId,
              retailerBarcode: pageBarcode,
              unverifiableReason: reason,
            }
          : null,
      });
    },
  );

  it("🔴 one never opened reaches the gateway with no barcode, price or stock, and no picture is bought", async () => {
    const found = CASES.find(({ item }) => item.clientSku === NOT_OPENED);
    if (found === undefined) throw new Error("the case is gone");
    const card = neweggAdapter
      .parseSearchResults(raw(`newegg-search-${found.fixture}`))
      ?.find((c) => c.itemId === found.itemId);
    // What its card says, which may be a used copy's.
    expect(card).toMatchObject({ priceCents: 44650, inStock: true });

    const { asked, fetcher } = newegg(found);
    const { client, events, captures } = gatewayDouble({
      retailerSlug: "newegg",
      items: [{ ...found.item, capture: true }],
      pagesAtOnce: 1,
      capture: { enabled: true, budget: 10, format: "page_html" },
    });
    const runDir = mkdtempSync(path.join(os.tmpdir(), "never-opened-"));
    try {
      await runDispatchedJob({
        dispatch: { ...DISPATCH, retailerSlug: "newegg" },
        client,
        reporter: new GatewayReporter(client, {
          runDir,
          log: () => undefined,
        }),
        adapterFor: () => neweggAdapter,
        fetcher,
        runList,
        baseOptions: { ...RUN_DEFAULTS, runDir },
        log: () => undefined,
      });
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }

    const filings = events.filter((e) => e["type"] === "resolutions");
    expect(filings).toMatchObject([
      {
        resolutions: [
          {
            clientSku: NOT_OPENED,
            outcome: "unconfirmed",
            failure: null,
            stoppedAtLimit: true,
            requests: 8, // all three questions there are, and five pages
            match: {
              itemId: found.itemId,
              retailerBarcode: null,
              priceCents: null,
              priceSource: null,
              inStock: null,
            },
          },
        ],
      },
    ]);
    expect(captures).toEqual([]);
    // One try, and nothing after it.
    expect(asked).toHaveLength(8);
  });
});
