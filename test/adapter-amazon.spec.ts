import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { ParsedCandidate } from "../src/adapters/types.js";
import {
  amazonAdapter,
  parseProductPage,
  parseSearchResults,
  readListingPage,
  splitResultCells,
} from "../src/adapters/amazon.js";
import manifest from "./raw/manifest.json" with { type: "json" };

/**
 * The Amazon parsers, against **real captured pages**.
 *
 * ── 🔴 Why this file is written the way it is ───────────────────────────
 *
 * A reviewer of this repo read the product page below and reported that Amazon
 * publishes no barcode. It publishes a valid EAN-13 — under the label
 * `Global Trade Identification Number`, where the search had looked for `UPC`,
 * `EAN` and `GTIN`. Absence was reported from a search that could not have
 * found it.
 *
 * So the barcode checks here are deliberately paired: one proves the value IS
 * extracted, and one proves the sixteen incidental appearances of the letters
 * `UPC` elsewhere on that same page — `pickupDeliveryBlock`, `makeupCompact`,
 * `signUpForm`, base64 blobs — produce nothing. A parser that returned a
 * barcode from noise and a parser that returned nothing from a real one would
 * otherwise look identical from a passing suite.
 *
 * ⚠️ The fixtures are the handover's own, unmodified and gzipped. The product
 * page is 2.15 MB because that noise is the point; a trimmed capture would
 * prove less than this one does.
 */

const raw = (name: string): string => {
  const url = new URL(`./raw/${name}.html.gz`, import.meta.url);
  return gunzipSync(readFileSync(fileURLToPath(url))).toString("utf8");
};

const SEARCH = raw("amazon-search-results");
const NO_RESULTS = raw("amazon-search-no-results");
const PDP = raw("amazon-pdp-gtin-labelled");

/**
 * A hand-built cell inside the container a real results page carries.
 *
 * ⚠️ The cell checks below are about how a CELL is read, and a lone cell is
 * not a results page — `parseSearchResults` answers `null` for one. So each is
 * placed where Amazon places it, and the page-recognition checks further down
 * use the real captures instead.
 */
const resultsPage = (cells: string): string =>
  `<div class="s-main-slot s-result-list s-search-results" data-component-type="s-search-results">${cells}</div>`;

/** A result cell every rule accepts, to stand beside the ones under test. */
const VALID_CELL =
  '<div data-asin="B0VALIDCEL" data-component-type="s-search-result">' +
  '<h2 aria-label="Valid Widget">Valid Widget</h2></div>';

/** The candidates on a page that must be a results page. */
const candidatesOn = (html: string): ParsedCandidate[] => {
  const parsed = parseSearchResults(html);
  if (parsed === null) throw new Error("expected a results page, got null");
  return parsed;
};

describe("the manifest lists the Amazon fixtures", () => {
  it("names every one, so their provenance survives this file", () => {
    const names = manifest.fixtures.map((f) => f.name);
    expect(names).toContain("amazon-search-results");
    expect(names).toContain("amazon-search-no-results");
    expect(names).toContain("amazon-pdp-gtin-labelled");
  });
});

describe("splitResultCells", () => {
  /**
   * 🔴 The boundary is the enclosing `<div`, not the marker attribute. The ASIN
   * sits earlier in the same tag, so a marker-anchored split loses the first
   * cell's identifier into whatever precedes it.
   */
  it("starts each cell at the tag carrying the ASIN", () => {
    const cells = splitResultCells(SEARCH);
    expect(cells).toHaveLength(16);
    for (const cell of cells) {
      expect(cell.startsWith("<div")).toBe(true);
      expect(cell).toMatch(/^<div[^>]*\sdata-asin="[A-Z0-9]{10}"/);
    }
  });

  it("returns nothing for a page with no result cells", () => {
    expect(splitResultCells("<html><body>no results</body></html>")).toEqual(
      [],
    );
  });
});

describe("parseSearchResults against a real search page", () => {
  const candidates = candidatesOn(SEARCH);

  it("returns every organic result once", () => {
    expect(candidates).toHaveLength(16);
    expect(new Set(candidates.map((c) => c.itemId)).size).toBe(16);
  });

  it("maps the first listing exactly", () => {
    const first = candidates[0];
    expect(first?.itemId).toBe("B0BFGB2D2Z");
    expect(first?.url).toBe("https://www.amazon.com/dp/B0BFGB2D2Z");
    expect(first?.title).toContain("G.SKILL Flare X5 Series DDR5 RAM");
    // The entity is decoded, not carried through as markup.
    expect(first?.title).toContain("AMD EXPO & Intel XMP");
    expect(first?.brand).toBe("G.SKILL");
    expect(first?.priceCents).toBe(47200);
    expect(first?.inStock).toBe(true);
  });

  /**
   * 🔴 The regression this adapter's price regex exists for. This listing
   * carries three `a-offscreen` values: the real $119.99, a loose
   * "List: $129.99", and the struck-through $129.99. Reporting the last of
   * those overstates a competitor's price, which is the single number this
   * product is bought for.
   */
  it("takes the offered price, not the struck-through list price", () => {
    const discounted = candidates.find((c) => c.itemId === "B0GYT7YGLR");
    expect(discounted?.priceCents).toBe(11999);
    expect(discounted?.priceCents).not.toBe(12999);
  });

  /**
   * 🔴 Amazon publishes neither field at the search stage. These must stay
   * null: a guessed model would be ranked as published evidence, and an
   * assumed `isFirstParty: true` would rank a marketplace listing — whose
   * barcode belongs to the SELLER — above a real one.
   */
  it("claims no model and no first-party status, because Amazon states neither", () => {
    for (const candidate of candidates) {
      expect(candidate.model).toBeNull();
      expect(candidate.isFirstParty).toBeNull();
      expect(candidate.sellerName).toBeNull();
    }
  });

  it("reads a brand for every listing, since it is guessed from the title", () => {
    expect(candidates.every((c) => c.brand !== null && c.brand !== "")).toBe(
      true,
    );
  });

  /**
   * 🔴 The check that actually earns the tight price regex.
   *
   * On the captured page the offered price happens to appear FIRST in every
   * cell, so a regex matching any `a-offscreen` gets the right answer there
   * by luck — a break-proof against the real fixture stays green when the
   * pattern is loosened, which is exactly the sort of check that proves
   * nothing. Amazon controls that ordering and we do not, so this case puts
   * the struck-through price first and asserts the offered one is still
   * chosen.
   */
  it("chooses by markup, not by order — list price first still yields the offered one", () => {
    const cell =
      '<div data-asin="B0TESTORDER" data-component-type="s-search-result">' +
      '<h2 aria-label="Widget">Widget</h2>' +
      // struck-through list price, emitted BEFORE the real one
      '<span class="a-price a-text-price" data-a-strike="true">' +
      '<span class="a-offscreen">$129.99</span></span>' +
      '<span class="a-price" data-a-size="xl">' +
      '<span class="a-offscreen">$119.99</span></span>' +
      "</div>";
    const parsed = candidatesOn(resultsPage(cell));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.priceCents).toBe(11999);
  });

  it("prices every listing on this page — the CONTROL for the price checks", () => {
    // Without this, a regex that matched nothing would satisfy the
    // "not the struck-through price" assertion above perfectly.
    expect(candidates.every((c) => c.priceCents !== null)).toBe(true);
  });

  /**
   * ⚠️ Each skipped cell sits beside a valid one. A page whose every cell is
   * unreadable is not "no results" — it is markup the parser no longer
   * understands, and that answers `null` (checked below). Skipping one bad
   * cell among good ones is the behaviour these two pin.
   */
  it("skips a cell with no ASIN rather than throwing", () => {
    const html = `<div ${'data-component-type="s-search-result"'}><h2 aria-label="x">x</h2></div>`;
    const parsed = candidatesOn(resultsPage(html + VALID_CELL));
    expect(parsed.map((c) => c.itemId)).toEqual(["B0VALIDCEL"]);
  });

  it("skips a cell with no title rather than inventing one", () => {
    const html = `<div data-asin="B0XXXXXXXX" ${'data-component-type="s-search-result"'}></div>`;
    const parsed = candidatesOn(resultsPage(html + VALID_CELL));
    expect(parsed.map((c) => c.itemId)).toEqual(["B0VALIDCEL"]);
  });
});

/**
 * Which pages are results pages at all.
 *
 * 🔴 **`[]` and `null` are different answers, and the difference is what the
 * customer is told.** `[]` is Amazon saying nothing matched — the item is not
 * carried, which is real assortment information. `null` is a page that is not
 * a results page — a robot check, an error page, a truncated body — and the
 * pipeline files it as a search nobody answered. This used to return `[]` for
 * both, so a blocked search reached the customer as "Amazon does not stock
 * this".
 *
 * 🔑 **Calibrated on a real no-results page**, captured 2026-10-22 through the
 * live proxy for a query nothing matches. It carries the same results
 * container as a page full of results (`data-component-type="s-search-results"`)
 * and no result cells — so the container, not the cells, is what says "this is
 * Amazon answering a search".
 */
describe("parseSearchResults tells a results page from anything else", () => {
  it("returns [] for Amazon's real no-results page", () => {
    // Guards that this IS the page it claims to be, so the check below
    // cannot pass on an empty or wrong capture.
    expect(NO_RESULTS).toContain("No results for");
    // Amazon's own no-results widget is what makes an empty page an answer.
    expect(NO_RESULTS).toContain("widgetId=messaging-messages-no-results");
    expect(splitResultCells(NO_RESULTS)).toEqual([]);
    expect(parseSearchResults(NO_RESULTS)).toEqual([]);
  });

  it("returns candidates for Amazon's real results page — the CONTROL", () => {
    expect(parseSearchResults(SEARCH)?.length).toBe(16);
  });

  /**
   * 🔴 **A truncated page must not read as "no results".** The container
   * arrives early in the body; cut the real results page ~2,000 bytes after
   * it and what remains carries the container and neither a readable result
   * nor Amazon's own no-results message. Before these rules that was `[]` —
   * a clean miss filed on half a page.
   */
  it("🔴 returns null for the real results page cut short after its container", () => {
    const at = SEARCH.indexOf('data-component-type="s-search-results"');
    expect(at).toBeGreaterThan(0);
    const truncated = SEARCH.slice(0, at + 2000);
    expect(truncated).not.toContain("messaging-messages-no-results");
    expect(parseSearchResults(truncated)).toBeNull();
  });

  /**
   * 🔴 **A page whose cells all fail to parse is markup we no longer read**,
   * not an empty answer — Amazon renaming an attribute must surface as an
   * error, never as every item quietly not carried.
   */
  it("🔴 returns null when there are result cells and none of them parses", () => {
    const unreadable =
      '<div data-component-type="s-search-result"><h2>no asin</h2></div>' +
      '<div data-asin="B0NOTITLE1" data-component-type="s-search-result"></div>';
    expect(parseSearchResults(resultsPage(unreadable))).toBeNull();
  });

  /**
   * 🔴 The container marker ends `s-search-results"` — with the closing
   * quote. Without it the marker would match a lone result cell's
   * `s-search-result"`, and a fragment would pass for a results page.
   */
  it("🔴 returns null for a lone valid result cell with no results container", () => {
    expect(parseSearchResults(VALID_CELL)).toBeNull();
    // The CONTROL: the same cell inside the container is read.
    expect(candidatesOn(resultsPage(VALID_CELL))).toHaveLength(1);
  });

  it("🔴 returns null for a page that is not a results page", () => {
    expect(
      parseSearchResults("<html><body>nothing here</body></html>"),
    ).toBeNull();
    expect(parseSearchResults("")).toBeNull();
  });

  /**
   * ⚠️ **Hand-built, not captured** — no robot check has been captured through
   * the proxy, which unblocks before it answers. Modelled on the shape of
   * Amazon's captcha interstitial: full Amazon chrome, a form, no results.
   */
  it("🔴 returns null for a robot check, however Amazon-shaped it looks", () => {
    const robotCheck =
      "<html><head><title>Amazon.com</title></head><body>" +
      '<div class="a-container a-padding-double-large">' +
      "<h4>Enter the characters you see below</h4>" +
      "<p>Sorry, we just need to make sure you're not a robot.</p>" +
      '<form method="get" action="/errors/validateCaptcha">' +
      '<input id="captchacharacters" name="field-keywords"></form>' +
      "</div></body></html>";
    expect(parseSearchResults(robotCheck)).toBeNull();
  });
});

/** A whole product page around `rows`: its title, and its end. */
const pageOf = (rows: string): string =>
  `<html><body><span id="productTitle">A product</span>${rows}</body></html>`;

describe("parseProductPage against a real product page", () => {
  /**
   * 🔴 The label is `Global Trade Identification Number`, not `UPC`. The
   * handover's own findings state that every product page exposes a `UPC` row;
   * the page it shipped does not, and an extractor keyed on `UPC` returns
   * nothing here.
   */
  it("extracts the barcode published under a spelled-out GTIN label", () => {
    expect(parseProductPage(PDP)?.barcode).toBe("04713294232687");
  });

  it("finds no second barcode on a page whose field holds one value", () => {
    expect(parseProductPage(PDP)?.additionalBarcodes).toEqual([]);
  });

  /**
   * 🔴 The CONTROL for the check above, and the one that would have caught the
   * original misreading. That page contains the letters `UPC` sixteen times —
   * every one of them inside `pickupDeliveryBlock`, `makeupCompactTwister`,
   * `signUpForm` or a base64 blob. None is a barcode.
   */
  it("returns nothing from the sixteen incidental UPC strings on that page", () => {
    const noise = (PDP.toLowerCase().match(/upc/g) ?? []).length;
    expect(noise).toBeGreaterThanOrEqual(16);
    // The one value found is the GTIN row, not any of them.
    expect(parseProductPage(PDP)?.barcode).not.toMatch(/pickup|makeup|signup/i);
  });

  it("reports no barcode for a details table that publishes none", () => {
    const html = pageOf(
      '<th class="prodDetSectionEntry">Brand</th><td class="prodDetAttrValue">G.SKILL</td>',
    );
    const parsed = parseProductPage(html);
    expect(parsed?.barcode).toBeNull();
    expect(parsed?.additionalBarcodes).toEqual([]);
  });

  /**
   * 🔴 A measured case from the handover: one product page publishes two
   * space-separated barcodes in a single field, and the client's value was one
   * of them. Handing the raw field on is worse than dropping it — the two
   * concatenate to 24 digits, core to nothing, and read to `resolve` as a
   * barcode that DISAGREES rather than as nothing to compare.
   */
  it("splits a field holding more than one barcode", () => {
    const html = pageOf(
      '<th class="prodDetSectionEntry">UPC</th>' +
        '<td class="prodDetAttrValue">812348010548 191120055664</td>',
    );
    const parsed = parseProductPage(html);
    expect(parsed?.barcode).toBe("812348010548");
    expect(parsed?.additionalBarcodes).toEqual(["191120055664"]);
  });

  it("accepts the short UPC label too, not only the spelled-out one", () => {
    const html = pageOf(
      '<th class="prodDetSectionEntry">UPC</th>' +
        '<td class="prodDetAttrValue">812348010548</td>',
    );
    expect(parseProductPage(html)?.barcode).toBe("812348010548");
  });

  /**
   * 🔴 Amazon serves one details table in two markups, a different one from one
   * visit to the next. Rows verbatim from `B0BH6XND27`, read 2026-12-23, when
   * 13 of 20 pages came this way and only the `<th>` form was read.
   */
  it("reads the details table whose labels are td row headers", () => {
    const row = (label: string, value: string): string =>
      '<tr>      <td class="a-color-secondary a-size-base a-text-left prodDetSectionEntry a-text-bold" ' +
      `role="rowheader"> ${label} </td>     <td class="a-size-base prodDetAttrValue">    ${value}   </td> </tr>`;
    const parsed = parseProductPage(
      pageOf(
        row("Number of Items", "1") +
          row("UPC", "889523033784") +
          row("Mfr Part Number", "B650M AORUS ELITE AX"),
      ),
    );
    expect(parsed?.barcode).toBe("889523033784");
    expect(parsed?.additionalBarcodes).toEqual([]);
    expect(parsed?.model).toBe("B650M AORUS ELITE AX");
  });

  it("never gives a barcode row the value of the row after it", () => {
    const html = pageOf(
      '<tr><td class="x prodDetSectionEntry a-text-bold" role="rowheader">UPC</td><td class="a-size-base"></td></tr>' +
        '<tr><td class="x prodDetSectionEntry a-text-bold" role="rowheader">ASIN</td><td class="prodDetAttrValue">889523033784</td></tr>',
    );
    expect(parseProductPage(html)?.barcode).toBeNull();
  });

  /**
   * 🔴 The real page has two `</html>` in it ahead of its own title, and so did
   * 87 of 259 raw pages read on 2026-12-23. Only one after the title is its end.
   */
  it("🔴 reads a page cut short after its title as no page, for a run and a daily read", () => {
    const title = PDP.indexOf('id="productTitle"');
    expect(PDP.slice(0, title)).toContain("</html>");
    const details = PDP.indexOf("prodDetSectionEntry");
    for (const end of [title + 200, details, PDP.lastIndexOf("</html>")]) {
      const cut = PDP.slice(0, end);
      expect(parseProductPage(cut)).toBeNull();
      expect(readListingPage(cut)).toEqual({
        kind: "not-a-product-page",
        detail: "a product page cut short before its end",
      });
    }
    expect(parseProductPage(PDP)).not.toBeNull();
    expect(readListingPage(PDP).kind).toBe("page");
  });

  it("leaves the value verbatim, zero padding included", () => {
    // gtinCore reconciles encodings at compare time; normalising here would
    // discard what the retailer actually said.
    expect(parseProductPage(PDP)?.barcode).toMatch(/^0/);
  });
});

describe("the adapter itself", () => {
  it("is registered under the slug the gateway sends", () => {
    expect(amazonAdapter.slug).toBe("amazon");
  });

  it("builds an encoded search url", () => {
    expect(amazonAdapter.buildSearchUrl("F5-6000J3636F16GX2-FX5")).toBe(
      "https://www.amazon.com/s?k=F5-6000J3636F16GX2-FX5",
    );
    expect(amazonAdapter.buildSearchUrl("G.SKILL 32GB")).toContain(
      "G.SKILL%2032GB",
    );
  });

  /**
   * ⚠️ No numeric-query refusal has been measured on Amazon. A bare five-digit
   * part number is answered, with a page of unrelated products — noise, not a
   * refusal, and `canQuery` can only express a refusal. Claiming a limit here
   * would decline queries the retailer would have served.
   */
  it("claims no numeric query limit, because none has been measured", () => {
    expect(amazonAdapter.querySupport.maxNumericQueryDigits).toBeNull();
  });
});

/**
 * The listing's own product photo.
 *
 * 🔴 **The column existed, the screen rendered it, and nothing had ever
 * written it** — 0 of 63 stored listings across both retailers. `ParsedCandidate`
 * had no image field, so no adapter could supply one. Asked for by a reader
 * looking at a review queue and wondering whether the pairing was even the
 * same object.
 *
 * ⚠️ **The image URL is not a screenshot.** A picture OF the page needs a
 * browser this runtime deliberately does not have; this is an attribute in
 * HTML the run has already bought and parsed. The two are separate rows and
 * separate costs.
 */
describe("a candidate carries the retailer's product image", () => {
  it("reads Amazon's search-result thumbnail", () => {
    const first = candidatesOn(SEARCH)[0];
    expect(first?.imageUrl).toBe(
      "https://m.media-amazon.com/images/I/61gD0yqG+AL._AC_UY218_.jpg",
    );
  });

  it("finds one for every result on the page — the CONTROL", () => {
    // Without this, a pattern that matched exactly one cell by luck would
    // satisfy the check above.
    const all = candidatesOn(SEARCH);
    expect(all).toHaveLength(16);
    // ⚠️ Asserted as a STRING, not as “not null”. The first version of this
    // line read `!== null` and passed before the field existed at all, because
    // `undefined !== null`. A control that passes against unimplemented code
    // is not a control.
    expect(
      all.every(
        (c) =>
          typeof c.imageUrl === "string" && c.imageUrl.startsWith("https://"),
      ),
    ).toBe(true);
  });

  /**
   * 🔴 Amazon's own chrome carries dozens of images — nav sprites, badges,
   * a Prime logo — and several sit inside a result cell. Only the one marked
   * `s-image` is the product.
   */
  it("takes the product image, not the first image in the cell", () => {
    const cell =
      '<div data-asin="B0TESTIMG" data-component-type="s-search-result">' +
      '<img class="a-icon-logo" src="https://example.test/sprite.png">' +
      '<h2 aria-label="Widget">Widget</h2>' +
      '<img class="s-image" src="https://m.media-amazon.com/images/I/real.jpg">' +
      "</div>";
    expect(candidatesOn(resultsPage(cell))[0]?.imageUrl).toBe(
      "https://m.media-amazon.com/images/I/real.jpg",
    );
  });

  it("reports null rather than guessing when the cell has no product image", () => {
    const cell =
      '<div data-asin="B0NOIMAGE" data-component-type="s-search-result">' +
      '<h2 aria-label="Widget">Widget</h2>' +
      '<span class="a-price"><span class="a-offscreen">$1.00</span></span>' +
      "</div>";
    expect(candidatesOn(resultsPage(cell))[0]?.imageUrl).toBeNull();
  });

  /**
   * ⚠️ The value is rendered as an `<img src>` by the portal and persisted by
   * the gateway, so a scraped `javascript:` or `data:` URL must never reach
   * either. Refused here as well as at the gateway's DTO: the runtime is
   * where the untrusted bytes are first read.
   */
  it("refuses a scheme that is not http or https", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "/relative/path.jpg",
    ]) {
      const cell =
        '<div data-asin="B0BADIMG" data-component-type="s-search-result">' +
        '<h2 aria-label="Widget">Widget</h2>' +
        `<img class="s-image" src="${bad}">` +
        "</div>";
      expect(candidatesOn(resultsPage(cell))[0]?.imageUrl).toBeNull();
    }
  });
});
