import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import {
  bhAdapter,
  DISCONTINUED_NO_UPC,
  noBarcodeReason,
} from "../src/adapters/bh.js";
import type { RetailerAdapter } from "../src/adapters/types.js";
import { ReplayFetcher, type Corpus } from "../src/fetcher/replay.js";
import { NotInCorpus, type FetchResult } from "../src/fetcher/types.js";
import {
  DEFAULT_OPTIONS,
  resolveItem,
  type Resolution,
} from "../src/resolve.js";
import investigation from "./fixtures/bh-investigation-20.json" with { type: "json" };

/**
 * **B&H's exit criterion, offline**: the investigation's 20 rows reproduce at
 * least its 8 verified pairings, row by row, and its 3 discontinued listings
 * come out for a person to judge.
 *
 * Replayed from a committed corpus of 52 real B&H pages — every search the
 * investigation asked for each row and the product page of every listing it
 * probed — distilled by `scripts/distil-bh.mjs` and proven to parse
 * identically to the raw captures. No network and no spend.
 *
 * ── 🔑 Where the item's identity comes from ─────────────────────────────
 *
 * The runtime asks B&H the barcode first, so for the 8 rows B&H lists under
 * their barcode nothing is bought to identify the item: two pages, both
 * captured.
 *
 * For the other 12 the pipeline must know the item's part number and brand to
 * search by them. The investigation read both off Micro Center's own product
 * pages; this replay sends them as the client's own, as a production job
 * carries them, and every B&H page is real.
 */

const CORPUS = (): Corpus =>
  JSON.parse(
    gunzipSync(
      readFileSync(
        fileURLToPath(new URL("./corpus/bh-20.json.gz", import.meta.url)),
      ),
    ).toString("utf8"),
  ) as Corpus;

interface InvestigatedRow {
  readonly upc: string;
  readonly microCenterSku: string;
  readonly mpn: string;
  readonly brand: string;
  readonly status: string;
  readonly queries: readonly string[];
  readonly probed: readonly string[];
  readonly bhSkuNo: string | null;
  readonly bhPriceCents: number | null;
  readonly bhStock: string | null;
  readonly pdpUpcs: readonly string[] | null;
}

const rows: readonly InvestigatedRow[] = investigation.rows;

/** B&H's stock status as the runtime states it. */
const STOCK: Readonly<Record<string, boolean | null>> = {
  IN_STOCK: true,
  DYNAMIC: null,
  NO_LONGER_AVAILABLE: false,
};

/** B&H's pages, and which of them were asked for. */
class Watched extends ReplayFetcher {
  asked: string[] = [];
  override fetch(url: string): Promise<FetchResult> {
    this.asked.push(url);
    return super.fetch(url);
  }
}

interface Replay {
  readonly byRow: Map<string, Resolution | null>;
  readonly askedFor: ReadonlyMap<string, readonly string[]>;
  readonly bh: ReplayFetcher;
}

/** Every row's finding, `null` where it asked for a page nobody captured. */
async function replay(adapter: RetailerAdapter): Promise<Replay> {
  const bh = new Watched(CORPUS());
  const byRow = new Map<string, Resolution | null>();
  const askedFor = new Map<string, readonly string[]>();
  for (const row of rows) {
    bh.asked = [];
    askedFor.set(row.upc, bh.asked);
    try {
      byRow.set(
        row.upc,
        await resolveItem(
          {
            barcode: row.upc,
            clientSku: row.microCenterSku,
            partNumber: row.mpn,
            brand: row.brand,
          },
          adapter,
          bh,
          { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null },
        ),
      );
    } catch (error) {
      if (!(error instanceof NotInCorpus)) throw error;
      byRow.set(row.upc, null);
    }
  }
  return { byRow, askedFor, bh };
}

/** The body the corpus holds for a url. */
const bodyAt = (url: string): string => {
  const entry = CORPUS().entries.find((e) => e.url === url);
  if (entry === undefined) throw new Error(`not in the corpus: ${url}`);
  return entry.body;
};

/**
 * How a row's replay disagrees with the investigation, or `null` where it
 * agrees.
 */
function disagreement(
  row: InvestigatedRow,
  res: Resolution | null | undefined,
  asked: readonly string[] | undefined,
): string | null {
  if (res === undefined || res === null) return "not replayed";
  const same = (a: unknown, b: unknown, what: string): string | null =>
    JSON.stringify(a) === JSON.stringify(b)
      ? null
      : `${what}: ${JSON.stringify(a)}, investigated ${JSON.stringify(b)}`;

  const checks: (string | null)[] = [
    same(res.failure, null, "failure"),
    same(res.queriesTried, row.queries, "queries"),
    same(res.probes, row.probed.length, "probes"),
    same(
      asked,
      [
        ...row.queries.map((q) => bhAdapter.buildSearchUrl(q)),
        ...row.probed.map(() => res.match?.url),
      ],
      "pages asked",
    ),
  ];
  if (row.status === "upc-verified") {
    checks.push(
      same(res.outcome, "verified", "outcome"),
      same(res.match?.itemId, row.bhSkuNo, "listing"),
      same(res.match?.retailerBarcode, row.pdpUpcs?.[0], "barcode"),
      same(res.match?.priceCents, row.bhPriceCents, "price"),
      same(res.match?.inStock, STOCK[row.bhStock ?? ""], "stock"),
      same(res.match?.sellerName, "B&H Photo", "seller"),
      same(res.match?.unverifiableReason, null, "unverifiable reason"),
      // Nothing bought to identify the item: one search, one product page.
      same(res.identity, null, "identity"),
    );
  } else if (row.status === "mpn-exact-discontinued") {
    const url = res.match?.url;
    checks.push(
      same(res.outcome, "unverifiable", "outcome"),
      same(res.match?.itemId, row.bhSkuNo, "listing"),
      same(res.match?.retailerBarcode, null, "barcode"),
      same(res.match?.priceCents, null, "price"),
      same(res.match?.inStock, false, "stock"),
      same(
        url === undefined ? null : noBarcodeReason(bodyAt(url)),
        DISCONTINUED_NO_UPC,
        "reason",
      ),
      // 🔑 And the reason reaches the wire, on the evidence the reviewer reads.
      same(res.match?.unverifiableReason, DISCONTINUED_NO_UPC, "reason sent"),
    );
  } else {
    checks.push(
      same(res.outcome, "not-found", "outcome"),
      same(res.match, null, "listing"),
    );
  }
  const found = checks.filter((c): c is string => c !== null);
  return found.length === 0 ? null : found.join("; ");
}

describe("the investigation's ground truth", () => {
  it("is 20 rows: 8 verified by UPC, 3 discontinued, 9 not found", () => {
    expect(rows).toHaveLength(20);
    expect(investigation.split).toEqual({
      "mpn-exact-discontinued": 3,
      "not-found": 9,
      "upc-verified": 8,
    });
  });
});

describe("20 B&H rows, replayed offline", () => {
  let run: Replay;

  beforeAll(async () => {
    run = await replay(bhAdapter);
  });

  it("🔴 verifies at least 8, as the investigation did", () => {
    const verified = [...run.byRow.values()].filter(
      (r) => r?.outcome === "verified",
    );
    console.log(
      `B&H 20 rows: verified ${verified.length} vs the investigation's 8`,
    );
    expect(verified.length).toBeGreaterThanOrEqual(8);
  });

  for (const row of rows) {
    it(`🔴 ${row.upc} (${row.brand} ${row.mpn}): ${row.status}, as investigated`, () => {
      const { byRow, askedFor } = run;
      expect(
        disagreement(row, byRow.get(row.upc), askedFor.get(row.upc)),
      ).toBeNull();
    });
  }

  it("🔴 a miss says so where its three searches left one to ask", () => {
    // The barcode's item reference with the brand, where the part number is not it.
    const stopped = rows.filter(
      (row) => run.byRow.get(row.upc)?.stoppedAtLimit === true,
    );
    expect(stopped.map((row) => `${row.brand} ${row.mpn}`)).toEqual([
      "SteelSeries 63005",
      "Kingwin CF-08LB",
      "Kingwin CF-012LB",
    ]);
  });

  it("🔴 the 3 discontinued listings go to a person, with the reason", () => {
    const discontinued = rows.filter(
      (r) => r.status === "mpn-exact-discontinued",
    );
    expect(discontinued.map((r) => r.mpn)).toEqual([
      "CRW-UINB",
      "K72337US",
      "980-000402",
    ]);
    for (const row of discontinued) {
      const r = run.byRow.get(row.upc);
      // Never verified, and never the miss the gateway files as not carried.
      expect(r).toMatchObject({ outcome: "unverifiable", failure: null });
      const url = r?.match?.url ?? "";
      expect(noBarcodeReason(bodyAt(url))).toBe(
        "discontinued at B&H, no UPC published",
      );
      expect(r?.match?.unverifiableReason).toBe(
        "discontinued at B&H, no UPC published",
      );
    }
  });

  it("never claims verified without a barcode that agrees", () => {
    for (const r of run.byRow.values()) {
      if (r?.outcome !== "verified") continue;
      const barcode = r.match?.retailerBarcode ?? "";
      expect(barcode.replace(/^0+/, "")).toBe(r.barcode.replace(/^0+/, ""));
    }
  });

  it("serves every row, and uses every page of the corpus", () => {
    expect(run.byRow.size).toBe(20);
    expect(run.bh.entryCount).toBe(52);
    expect(run.bh.unusedEntryCount).toBe(0);
  });

  it("spends nothing", () => {
    expect(run.bh.liveRequestCount).toBe(0);
  });
});

describe("CONTROL: with barcode search switched off", () => {
  it("🔴 the same replay reproduces none of the investigation's rows", async () => {
    const off = await replay({
      ...bhAdapter,
      querySupport: { ...bhAdapter.querySupport, barcodeIsSearchable: false },
    });
    const disagreeing = rows.filter(
      (row) =>
        disagreement(row, off.byRow.get(row.upc), off.askedFor.get(row.upc)) !==
        null,
    );
    expect(disagreeing).toHaveLength(20);
    const verified = [...off.byRow.values()].filter(
      (r) => r?.outcome === "verified",
    );
    expect(verified).toHaveLength(0);
  });
});
