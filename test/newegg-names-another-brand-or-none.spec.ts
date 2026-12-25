import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { neweggAdapter } from "../src/adapters/newegg.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";
import manifest from "./raw/manifest.json" with { type: "json" };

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
      const search = neweggAdapter.buildSearchUrl(query);
      const asked: string[] = [];
      const r = await resolveItem(
        item,
        neweggAdapter,
        {
          liveRequestCount: 0,
          pagesDelivered: 0,
          accountRefused: false,
          fetch: (url) => {
            asked.push(url);
            const body =
              url === search
                ? raw(`newegg-search-${fixture}`)
                : url.endsWith(`/p/${itemId}`)
                  ? raw(`newegg-pdp-${fixture}`)
                  : url.includes("/p/pl?")
                    ? NOTHING
                    : ANOTHER;
            return Promise.resolve({ url, body, cached: false, attempts: 1 });
          },
        },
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
});
