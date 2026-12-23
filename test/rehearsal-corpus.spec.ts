import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  breadcrumbCategory,
  extractInitialState,
  parseProductPage,
  readListingPage,
} from "../src/adapters/newegg.js";
import {
  catalogueCsv,
  generateRehearsalCorpus,
  insideAGitCheckout,
  normaliseUpc,
  parseCatalogueCsv,
  productPage,
  verifyRehearsalCorpus,
  type CatalogueRow,
} from "../scripts/rehearsal-corpus.js";

/**
 * The rehearsal corpus: a whole catalogue's Newegg pages, generated, so a
 * resolution and a daily read can run at Micro Center's size with no request
 * bought. 🔴 An unrecorded url halts a read job, so the proof that matters is
 * coverage: the REAL resolution and the REAL read, replayed against the
 * generated corpus, never ask for a page it does not hold.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(new URL(`./raw/${name}.html.gz`, import.meta.url)),
  ).toString("utf8");

/** A valid GTIN body + its check digit, the same arithmetic as `isValidGtin`. */
function withCheckDigit(body: string): string {
  const padded = body.padStart(13, "0");
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    sum += Number(padded[i]) * (i % 2 === 0 ? 3 : 1);
  }
  return body + String((10 - (sum % 10)) % 10);
}

/**
 * 200 SYNTHETIC rows in the catalogue's shape — not Micro Center's, which
 * stays out of the repo — with the cases its real rows carry: no brand,
 * shorthand names, commas and quotes, a part number shared by two rows, a
 * numeric part number too long to search, 11-, 12- and 13-digit barcodes.
 */
function syntheticRows(): CatalogueRow[] {
  const rows: CatalogueRow[] = [];
  for (let i = 0; i < 200; i++) {
    const width = i % 3 === 0 ? 10 : i % 3 === 1 ? 11 : 12; // body widths
    const body = `${7 + (i % 3)}${String(100000 + i * 37).padStart(width - 1, "0")}`;
    rows.push({
      description:
        i % 7 === 0
          ? `ROG STRIX B850-A GAM WF, "rev ${i}"`
          : `PRODUCT ${i} 32GB DDR5`,
      category: ["GAMING MICE   ", "ANDROID TABLETS", "AMD-BASED MOTHERBOARDS"][
        i % 3
      ] as string,
      upc: withCheckDigit(body),
      brand:
        i % 11 === 0 ? "" : ["ASUS", "CyberPower Systems", "Allsop"][i % 3]!,
      sku: String(300000 + i),
      price: i === 5 ? "0.01" : `${(i % 90) + 9}.99`,
      // Rows 10 and 11 share one part number; row 12's cannot be searched.
      mpn: i === 11 ? "PN-10" : i === 12 ? "1234567890" : `PN-${i}`,
    });
  }
  return rows;
}

describe("the rehearsal corpus", () => {
  it("knows a path inside a git checkout from one outside, so a client's catalogue is never written into a repo", () => {
    // This spec file sits in this repo's checkout.
    expect(
      insideAGitCheckout(
        path.join(import.meta.dirname, "corpus", "rehearsal-x.json.gz"),
      ),
    ).toBe(true);
    const outside = mkdtempSync(path.join(os.tmpdir(), "rehearsal-"));
    try {
      expect(
        insideAGitCheckout(path.join(outside, "rehearsal-newegg.json.gz")),
      ).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("mirrors the gateway's barcode rule, refusing what it refuses", () => {
    expect(normaliseUpc("35286295383")).toBe("035286295383");
    expect(normaliseUpc("0731304016298")).toBe("731304016298");
    expect(normaliseUpc("00731304016298")).toBe("731304016298");
    expect(normaliseUpc("5028551561707")).toBe("5028551561707");
    expect(normaliseUpc("731304016299")).toBeNull(); // check digit
    expect(normaliseUpc("1234567")).toBeNull();
    expect(normaliseUpc("BK350")).toBeNull();
  });

  it("reads the catalogue's CSV, quotes and doubled quotes included", () => {
    const text =
      "Description,Category,SKU,Brand,SKU,URL,Price,MFG Part Number\r\n" +
      '"18"" MONITOR, IPS",MONITORS   ,731304016298,APC,352534,https://x/p),99.99,BK350\r\n';
    expect(parseCatalogueCsv(text)).toEqual([
      {
        description: '18" MONITOR, IPS',
        category: "MONITORS   ",
        upc: "731304016298",
        brand: "APC",
        sku: "352534",
        price: "99.99",
        mpn: "BK350",
      },
    ]);
  });

  it("a generated product page reads exactly as the recorded one it is cut from", () => {
    for (const name of ["pdp-barcode-12", "pdp-barcode-14"]) {
      const page = raw(name);
      const detail = (extractInitialState(page) as Record<string, unknown>)[
        "ItemDetail"
      ] as Record<string, unknown>;
      const parsed = parseProductPage(page);
      if (parsed === null) throw new Error(`${name} is a product page`);
      const distilled = productPage({
        title: parsed.title,
        item: String(detail["Item"]),
        parentItem:
          typeof detail["ParentItem"] === "string"
            ? detail["ParentItem"]
            : null,
        finalPrice: Number(detail["FinalPrice"]),
        inStock: detail["Instock"] === true,
        barcode: parsed.barcode ?? "",
        category: breadcrumbCategory(page),
      });
      expect(distilled.length).toBeLessThan(2000);
      expect(parseProductPage(distilled)).toEqual(parsed);
      expect(readListingPage(distilled)).toEqual(readListingPage(page));
    }
  });

  it("covers every page the real resolution and the real read ask for, 200 rows", async () => {
    const rows = syntheticRows();
    const generated = await generateRehearsalCorpus(rows);
    const report = await verifyRehearsalCorpus(
      generated.corpus,
      generated.products,
    );

    // Not one url asked that the corpus does not hold, on either path.
    expect(report.gaps).toEqual([]);
    expect(report.resolutions).toBe(generated.products.length);
    // Each fate came out as designed, apart from rows that share a search.
    expect(report.verified).toBeGreaterThan(0.7 * generated.products.length);
    expect(report.notFound).toBeGreaterThan(0);
    expect(report.unproven).toBeGreaterThan(0);
    for (const p of generated.products) {
      if (p.fate === "carried" && p.mpn !== "PN-10" && p.mpn !== "1234567890") {
        expect(report.outcomeBySku.get(p.sku), p.sku).toBe("verified");
      }
      if (p.fate === "mismatch") {
        expect(report.outcomeBySku.get(p.sku), p.sku).not.toBe("verified");
      }
    }
    // The read: every proven listing priced from its own page and from its
    // category's pages, every walk whole.
    expect(report.pageReadings).toBe(report.verified);
    expect(report.pageReadingFailures).toEqual([]);
    expect(report.walks).toBe(3);
    expect(report.walkFailures).toEqual([]);
    expect(report.cardsFound).toBe(report.verified);
  });

  it("writes an upload the gateway maps without help", () => {
    const rows = syntheticRows().slice(0, 3);
    const csv = catalogueCsv(rows);
    const [header, first] = csv.split("\r\n");
    expect(header).toBe("UPC,SKU,MPN,Brand,Price,Description,Category");
    expect(first).toBe(
      `${rows[0]!.upc},300000,PN-0,,9.99,"ROG STRIX B850-A GAM WF, ""rev 0""",GAMING MICE`,
    );
  });
});
