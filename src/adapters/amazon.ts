import type {
  CategoryCard,
  CategoryPageResult,
  CategoryReader,
  Competitor,
  ListingCategory,
  ListingPageResult,
  PageProduct,
  ParsedCandidate,
  ParsedProduct,
  QuerySupport,
} from "./types.js";
import { isPreOwned } from "../ranking.js";
import { notInDollars, safeImageUrl } from "./types.js";

/**
 * The Amazon adapter.
 *
 * 🔑 **Parsed with scoped string matching, not a DOM library, and that is a
 * deliberate cost.** This package has *zero* production dependencies; the
 * launch retailer's adapter reads an embedded JSON blob and needs none. Amazon
 * publishes no such blob — every field lives in deeply nested, heavily-classed
 * HTML — so the obvious move is to add a parser. It is not worth a first
 * production dependency for the four fields resolution actually reads, and the
 * boundaries below are anchored on attributes Amazon uses structurally
 * (`data-asin`, `data-component-type`, `prodDetSectionEntry`) rather than on
 * presentational classes that move.
 *
 * ⚠️ **Weaker upstream signal than the launch retailer, by construction.**
 * Newegg publishes structured `ItemManufactory.Manufactory` and `ItemCell.Model`
 * fields. Amazon publishes neither at the search stage, so `brand` here is a
 * *guess* — the leading word of the title — and `model` is `null` rather than
 * invented. The barcode gate is what keeps that safe: a guessed brand narrows
 * which pages are worth probing and never decides a pairing.
 */

const HOSTS = ["amazon.com", "www.amazon.com"];
const IMAGE_HOSTS = [...HOSTS, "m.media-amazon.com"];

/**
 * The result-cell boundary.
 *
 * ⚠️ **A cell starts at the enclosing `<div`, not at this marker.** The ASIN is
 * an attribute on the same tag and appears *before* `data-component-type` in
 * it, so splitting on the marker would cut every cell's own identifier into the
 * cell above. Measured on a real captured page: anchoring on the marker alone
 * yields 16 cells and 15 usable ones.
 */
const RESULT_MARKER = 'data-component-type="s-search-result"';

/**
 * The container Amazon wraps a search's results in — present whether the
 * search matched sixteen listings or none.
 *
 * 🔴 **Necessary, not sufficient.** Measured on two real no-results pages
 * captured through the proxy on 2026-10-22: each carries this container
 * exactly once and no result cell at all, as does the committed page of
 * sixteen results. A robot check or an error page carries neither — and before
 * this existed both read as "no results", so a blocked search reached the
 * customer as "Amazon does not carry this". But the container arrives early in
 * the body, so a TRUNCATED page carries it too; see `NO_RESULTS_WIDGET` for
 * what an empty answer additionally needs.
 *
 * ⚠️ The closing quote matters: without it this would also match every
 * `s-search-result` cell, and a lone cell is not a results page.
 */
const RESULTS_CONTAINER = 'data-component-type="s-search-results"';

/**
 * Amazon's own "No results for …" message, by its widget id.
 *
 * 🔴 **An empty page is an answer only when Amazon says it is.** A page with
 * the container and no result cells is either Amazon saying nothing matched or
 * a body cut short before the first cell arrived — and the two must not be
 * confused, because the first is filed as "not carried". Measured on the
 * committed no-results capture: this widget id appears once, inside the
 * results container. It is absent from the page of sixteen results.
 */
const NO_RESULTS_WIDGET = "widgetId=messaging-messages-no-results";

const ASIN = /^<div[^>]*\sdata-asin="([^"]*)"/;
const TITLE = /<h2[^>]*\saria-label="([^"]*)"/;

/**
 * The price the listing is actually offered at.
 *
 * 🔴 **`class="a-price"` exactly — a discounted listing carries three
 * `a-offscreen` values and only the first is the real one.** Measured on one
 * captured cell: `$119.99` inside `class="a-price"`, then `List: $129.99` as
 * loose text, then `$129.99` inside `class="a-price a-text-price"` with
 * `data-a-strike="true"`. Matching `a-offscreen` loosely, or accepting any
 * span whose class *contains* `a-price`, reports the struck-through list price
 * as the competitor's price — an overstatement of exactly the number this
 * product exists to report.
 */
/**
 * The product thumbnail.
 *
 * 🔴 **Anchored on `s-image`, because a result cell holds other images.**
 * Amazon's own chrome — sprites, badges, a Prime logo — sits in the same
 * markup, and the first `<img>` in a cell is routinely not the product.
 *
 * ⚠️ `[^>]*` before `src` rather than a bounded run: the tag carries a
 * `srcset` listing four resolutions, so it is comfortably longer than any
 * cap worth writing. That length is also what made a first reading of this
 * page report no images at all.
 */
const IMAGE = /<img[^>]*\sclass="[^"]*\bs-image\b[^"]*"[^>]*\ssrc="([^"]+)"/;

const PRICE =
  /<span class="a-price"[^>]*>\s*<span class="a-offscreen">([^<]*)</;

/** The currency the page's header says it is priced in. */
const PAGE_CURRENCY = /"currencyInfo":\{"code":"([A-Z]{3})"/;
/**
 * What a page says where it is not priced in dollars; else `null`, as for a
 * page that names no currency. 🔴 It is a page nobody read: its prices would be
 * filed as dollars. All 398 saved pages name one, and it is USD.
 */
const foreignCurrency = (html: string): string | null =>
  notInDollars([PAGE_CURRENCY.exec(html)?.[1]]);

/**
 * A row of the product-details table.
 *
 * Anchored on Amazon's own `prodDetSectionEntry` / `prodDetAttrValue` class
 * pair, which is the structure the table is built from rather than a styling
 * choice.
 *
 * 🔴 Amazon serves the table in two markups, changing from visit to visit: the
 * label in a `<th>`, or in a `<td role="rowheader">` whose class continues
 * after `prodDetSectionEntry`. Read both, or a page reads as having no barcode.
 *
 * A label never takes a value past its own row, or a barcode row with an
 * unreadable value would be given the next row's.
 */
const DETAIL_ROW =
  /prodDetSectionEntry[^">]{0,80}"[^>]*>([\s\S]{0,160}?)<\/t[hd]>(?:(?!<\/?tr\b)[\s\S]){0,240}?prodDetAttrValue"[^>]*>([\s\S]{0,160}?)</g;

/**
 * Every label Amazon has been observed to publish a barcode under.
 *
 * 🔴 **`upc` alone is not enough, and assuming it was cost real time.** The
 * handover's own recon states that every product page checked exposes a row
 * labelled `UPC` — and the single product page committed alongside it does not:
 * it publishes a valid EAN-13 under **`Global Trade Identification Number`**.
 * An extractor keyed on `UPC` returns nothing on that page.
 *
 * ⚠️ **This is also how a reviewer of this repo concluded Amazon publishes no
 * barcode at all.** Searching a captured page for `UPC`, `EAN` and `GTIN`
 * returned only noise, and absence was reported from a search that could not
 * have found what was there under a spelled-out name. Read the table's labels;
 * do not guess them.
 */
const BARCODE_LABELS: ReadonlySet<string> = new Set([
  "upc",
  "ean",
  "gtin",
  "global trade identification number",
  "global trade item number",
]);

/**
 * Every label Amazon has been observed to state a part number under, most
 * specific first.
 *
 * 🔑 **Measured, verbatim, on two real pages:** the committed G.SKILL page
 * states `Model Number` and `Mfr Part Number` (both
 * `F5-6000J3636F16GX2-FX5`), and the iPad Air page `B0GQVPX1PJ` states `Item
 * model number` (`MH304LL/A`) and no barcode. `Manufacturer Part Number` is
 * the long form of the first, unmeasured.
 *
 * ⚠️ **`Model Name` is not one of them**: the G.SKILL page states `Flare X5
 * Series` under it — a product line, which every sibling shares.
 */
const MODEL_LABELS: readonly string[] = [
  "mfr part number",
  "manufacturer part number",
  "item model number",
  "model number",
];

/**
 * ⚠️ **No measured refusal, so no limit is claimed.** The launch retailer routes
 * a numeric query of 10+ digits to an error page, which is why that field
 * exists. Amazon has not been observed to refuse any query shape: a bare
 * five-digit part number is *answered*, with a page of unrelated products.
 * That is noise, not a refusal, and `canQuery` can only express a refusal —
 * so stating a limit here would decline queries the retailer would have served.
 * Noise is the ranking's problem and the barcode gate's; it is not this field's.
 *
 * 🔴 **A barcode IS searchable here; this said it was not until 2026-12-23.**
 * Measured that day on 19 products proven on 2026-12-20 and lost since: a
 * search for the 12-digit UPC returned the right listing first for 17, no
 * result for one, and failed for one. ⚠️ A barcode Amazon does not know can
 * come back as 48 unrelated listings: `barcodeAnswersMayBeUnrelated`.
 */
const QUERY_SUPPORT: QuerySupport = {
  maxNumericQueryDigits: null,
  barcodeIsSearchable: true,
  barcodeAnswersMayBeUnrelated: true,
  partNumberNeedsBrand: false,
  partNumberPunctuationMatters: false,
};

/** The handful of entities Amazon emits inside attribute values. */
function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

/** Tags stripped, whitespace (including Amazon's bidi marks) collapsed. */
function textOf(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/g, ""))
    .split(/[\s‎‏]+/)
    .join(" ")
    .trim();
}

/**
 * `$1,234.56` -> `123456`.
 *
 * Returns `null` rather than 0 for an unparseable value: a listing whose price
 * could not be read is not a free one.
 */
function priceCentsOf(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const match = /([0-9][0-9,]*)\.([0-9]{2})/.exec(raw);
  if (match === null) return null;
  const whole = Number((match[1] ?? "").replace(/,/g, ""));
  const fraction = Number(match[2] ?? "");
  if (!Number.isFinite(whole) || !Number.isFinite(fraction)) return null;
  return whole * 100 + fraction;
}

/** The raw HTML of each result cell, in page order. */
export function splitResultCells(html: string): string[] {
  const starts: number[] = [];
  let cursor = 0;
  for (;;) {
    const marker = html.indexOf(RESULT_MARKER, cursor);
    if (marker < 0) break;
    const open = html.lastIndexOf("<div", marker);
    if (open >= 0) starts.push(open);
    cursor = marker + RESULT_MARKER.length;
  }
  return starts.map((start, i) =>
    html.slice(start, i + 1 < starts.length ? starts[i + 1] : html.length),
  );
}

/**
 * Candidates from a search page: `[]` for a results page that holds none, and
 * `null` for a page that is not a results page — see the seam's contract.
 */
export function parseSearchResults(html: string): ParsedCandidate[] | null {
  if (!html.includes(RESULTS_CONTAINER) || foreignCurrency(html) !== null)
    return null;

  const cells = splitResultCells(html);
  // No cells: an answer only if Amazon said "no results" in so many words.
  if (cells.length === 0) return html.includes(NO_RESULTS_WIDGET) ? [] : null;

  const out: ParsedCandidate[] = [];
  const seen = new Set<string>();

  for (const cell of cells) {
    const itemId = ASIN.exec(cell)?.[1]?.trim();
    if (itemId === undefined || itemId === "") continue;
    if (seen.has(itemId)) continue;

    const rawTitle = TITLE.exec(cell)?.[1];
    if (rawTitle === undefined) continue;
    const title = decodeEntities(rawTitle).trim();
    if (title === "") continue;

    seen.add(itemId);

    out.push({
      itemId,
      // Built from the ASIN rather than lifted from the cell's href, which
      // carries click-tracking query parameters that are neither canonical nor
      // stable between captures of the same page.
      url: `https://www.amazon.com/dp/${itemId}`,
      // 🔴 Amazon publishes no model or part number at the search stage. `null`
      // says so; a guess here would be scored as published evidence.
      model: null,
      title,
      // A guess, and the docblock above says why it is tolerable.
      brand: title.split(/\s+/)[0] ?? null,
      priceCents: priceCentsOf(PRICE.exec(cell)?.[1]),
      // No out-of-stock example has been captured, so absence of the phrase is
      // the only available signal. Recorded, never inferred from anything else.
      inStock: !cell.includes("Currently unavailable"),
      // 🔴 `null`, never `true`. Amazon exposes no seller at the search stage,
      // and the contract is explicit that unknown must not become
      // "first-party" — a marketplace listing publishes the SELLER's barcode,
      // which is the whole reason ranking cares.
      isFirstParty: null,
      sellerName: null,
      imageUrl: safeImageUrl(IMAGE.exec(cell)?.[1], IMAGE_HOSTS),
      // Amazon marks no result as a partial answer.
      partialMatch: false,
    });
  }

  // 🔴 Cells and not one readable: the markup has moved under us. That is not
  // Amazon saying nothing matched, and reading it as `[]` would file every
  // item on the list as not carried the day Amazon renames an attribute.
  return out.length === 0 ? null : out;
}

/** The rows of the product-details table, each label in lower case. */
function* detailRows(
  html: string,
): Generator<{ readonly label: string; readonly value: string }> {
  for (const row of html.matchAll(DETAIL_ROW)) {
    yield {
      label: textOf(row[1] ?? "")
        .toLowerCase()
        .replace(/[:：]\s*$/, ""),
      // 🔴 The iPad Air page leads every value with an `&lrm;` ENTITY, not the
      // character `textOf` strips: read as text it would be part of the value.
      value: textOf((row[2] ?? "").replace(/&(?:lrm|rlm);/g, " ")),
    };
  }
}

/**
 * What a product page publishes, or `null` where the body is not one.
 *
 * 🔴 A robot check has no product title, and a page cut short has no `</html>`
 * after it. Read as a listing without a barcode, it was cached and never asked
 * for again. ⚠️ After it: scripts ahead of the title carry `</html>` too, on 87
 * of 259 raw pages; all 259 have the one that ends the page.
 */
export function parseProductPage(html: string): ParsedProduct | null {
  const title = html.indexOf(PRODUCT_TITLE);
  if (
    title < 0 ||
    !html.includes("</html>", title) ||
    foreignCurrency(html) !== null
  ) {
    return null;
  }

  const values: string[] = [];
  /** Each part-number label's first value, by label. */
  const models = new Map<string, string>();
  for (const { label, value } of detailRows(html)) {
    if (MODEL_LABELS.includes(label) && !models.has(label)) {
      if (value !== "") models.set(label, value);
      continue;
    }
    if (!BARCODE_LABELS.has(label)) continue;
    // 🔴 One field, possibly several barcodes. A real product page publishes
    // `812348010548 191120055664` in a single cell and the client's value was
    // one of the two. Handing the raw field on would be worse than dropping
    // it: the two concatenate to 24 digits, core to nothing, and read as a
    // barcode that DISAGREES rather than as nothing to compare.
    for (const token of value.split(/\s+/)) {
      if (token !== "" && !values.includes(token)) values.push(token);
    }
  }

  return {
    // Verbatim. Amazon zero-pads to GTIN-14 where the launch retailer does not;
    // reconciling encodings is `gtinCore`'s job at compare time, not the
    // adapter's, and normalising here would discard what the retailer said.
    barcode: values[0] ?? null,
    additionalBarcodes: values.slice(1),
    // Price and stock are read from the search cell, which carries both. The
    // product page is fetched to settle identity, so probing it for figures the
    // caller already holds would spend a request's worth of parsing for nothing.
    priceCents: null,
    inStock: null,
    title: PRODUCT_TITLE_TEXT.exec(html)?.[1]?.trim() ?? null,
    sellerName: null,
    // Not read from the page: the search cell's answer stands.
    isFirstParty: null,
    unverifiableReason: null,
    category: breadcrumbCategory(html),
    // The most specific label the page states, as the page states it.
    model:
      MODEL_LABELS.map((label) => models.get(label)).find(
        (value) => value !== undefined,
      ) ?? null,
  };
}

/**
 * Where a product page's breadcrumb starts. The breadcrumb itself is a few
 * thousand characters at most — 2,400 on the committed page — so the window
 * after the marker is bounded.
 */
const BREADCRUMB_MARKER = "wayfinding-breadcrumbs_feature_div";
const BREADCRUMB_WINDOW = 6000;
/** A breadcrumb link to a browse node: its `node=<id>` and its text. */
const NODE_LINK = /href="[^"]*[?&](?:amp;)?node=(\d+)[^"]*"[^>]*>([^<]*)</g;

/**
 * The deepest browse node a product page's breadcrumb names — `Memory`
 * (node 172500) on the committed page — ported from the investigation's
 * `amazonLeafCategory`. Its address is the node's own browse page.
 *
 * ⚠️ **The address is a browse page, not a results grid.** Measured by the
 * investigation: of ten such pages fetched, four served a grid of 24 results
 * and six a department landing page with none; `readCategoryPage` reads the
 * second as not a category page.
 */
export function breadcrumbCategory(html: string): ListingCategory | null {
  const at = html.indexOf(BREADCRUMB_MARKER);
  if (at < 0) return null;
  const crumbs = html.slice(at, at + BREADCRUMB_WINDOW);
  let leaf: ListingCategory | null = null;
  for (const link of crumbs.matchAll(NODE_LINK)) {
    const id = link[1];
    const name = textOf(link[2] ?? "");
    if (id === undefined || name === "") continue;
    leaf = { id, name, url: `https://www.amazon.com/b?node=${id}` };
  }
  return leaf;
}

/**
 * A product page's own title — present on every product page and on no search
 * page or block page captured. It is how a body is recognised as a product page
 * at all.
 */
const PRODUCT_TITLE = 'id="productTitle"';
/** Its text. The first is the page's: a hidden, empty one can follow. */
const PRODUCT_TITLE_TEXT = /id="productTitle"[^>]*>([^<]*)</;

/** The page's own ASIN, from the hidden form field the buy box posts. */
const ASIN_INPUT = /<input\b[^>]*\bid="ASIN"[^>]*>/;
const VALUE_ATTRIBUTE = /\bvalue="([^"]*)"/;

/** The buy box, and the marker every buying option row carries. */
const BUYBOX = 'id="buybox"';
const OPTION_ROW = "data-a-accordion-row-name=";

/**
 * The offer's price-to-pay, inside one buying option.
 *
 * Its figure is in an `a-offscreen` span inside the `apex-pricetopay-value`
 * price; where that span is blank the figure is spelled out in
 * `a-price-whole` / `a-price-fraction`, so both are read.
 */
const PRICE_TO_PAY = /class="a-price\b[^"]*\bapex-pricetopay-value\b[^"]*"/;
const OFFSCREEN = /<span class="a-offscreen">([^<]*)</;
const WHOLE_AND_FRACTION =
  /a-price-whole">([0-9,]+)[\s\S]{0,120}?a-price-fraction">([0-9]{2})</;

/** The availability line inside one buying option. */
const AVAILABILITY = /primary-availability-message[^>]*>([^<]*)</;

/**
 * Amazon saying in so many words that there is no offer to read.
 *
 * ⚠️ **Matched as visible text, not as a string anywhere in the page.** The
 * committed page carries "No featured offers" inside a JSON label table it
 * ships to every product page; only a text node between tags is Amazon telling
 * this visitor so. No captured page shows it, so this is the wording Amazon
 * uses rather than a calibration.
 *
 * 🔴 **It is not the usual way Amazon says it.** Three pages captured
 * 2026-12-19 have no featured offer and never use this wording: their buy box
 * holds only a "See All Buying Options" button (`SEE_ALL_BUYING_OPTIONS`).
 */
const NO_FEATURED_OFFER = />\s*No featured offers available\s*</i;

/**
 * The buy box's only content when Amazon has no featured offer to show: a
 * button to the list of sellers. ⚠️ Looked for inside the featured offer
 * element only — the page carries seller-list links elsewhere.
 */
const SEE_ALL_BUYING_OPTIONS = 'id="buybox-see-all-buying-choices"';

/**
 * The out-of-stock buy box: an `outOfStock` box whose visible text opens
 * "Currently unavailable." It has no `primary-availability-message` line.
 */
const OUT_OF_STOCK =
  /id="outOfStock"[^>]*>[\s\S]{0,400}?>\s*Currently unavailable/;

/**
 * ⚠️ **Either state above is a buy box with NOTHING else to buy from.** A
 * price, an Add to Cart button or a Buy Now button beside it means the offer's
 * markup moved, and reading that as "no price" would be a claim about the
 * retailer — so any of these makes the offer unreadable instead. None is in
 * the buy box of any captured page of either state.
 *
 * 🔴 **Case-sensitive on purpose.** Every real buy box carries an
 * `id="addToCart"` form and an "Add-to-Cart" comment even with no offer; an
 * `i` flag would match them and fail every genuine no-offer page.
 */
const OFFER_EVIDENCE = /a-offscreen|class="a-price|add-to-cart|buy-now/;

/**
 * The buy box Amazon shows when it has no NEW offer and sells only a used
 * copy ("Buy Used : $281.94 … Used: Like New | Sold by Amazon Resale").
 *
 * 🔴 **Its price is not Amazon's price and the stock line inside it is
 * not new stock.** Measured on 14 of the 15 pages production could not read
 * on 2026-12-21: the box sits in the buy box with no option row, carries an
 * Add to Cart button (so `OFFER_EVIDENCE` matches it and cannot be the guard),
 * and has no `apex-pricetopay-value` price. The `primary-availability-message`
 * line is INSIDE the box: it is the used copy's own stock, which is why stock
 * reads null. The guard is therefore the
 * box AND no new price-to-pay in the featured offer: a new offer's price
 * beside it is read as a price, as before.
 */
const USED_ONLY_BUYBOX = 'id="usedOnlyBuybox"';

const DIV_TAG = /<div\b|<\/div\s*>/g;

/**
 * The element opening at `open`, by balancing `<div>` tags — or everything to
 * the end of the body when the page is cut short before it closes.
 */
function divAt(html: string, open: number): string {
  let depth = 0;
  DIV_TAG.lastIndex = open;
  let tag: RegExpExecArray | null;
  while ((tag = DIV_TAG.exec(html)) !== null) {
    depth += tag[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return html.slice(open, DIV_TAG.lastIndex);
  }
  return html.slice(open);
}

/** The `<div` whose opening tag contains `marker` at `at`. */
function divOpening(html: string, at: number): number {
  return html.lastIndexOf("<div", at);
}

/**
 * The featured buying option: the buy box's first option row, or the buy box
 * itself when it holds no rows. `null` when the page has no buy box.
 *
 * 🔴 **Price and availability are both read from this one element.** The
 * committed page carries two buying options — the open one at $472.00 ("Only 8
 * left in stock") and a second at $479.99 ("In Stock") — and repeats both
 * further down the page. Reading each figure from wherever it first appears
 * would let a gap in one option be filled from another, pairing one offer's
 * price with another's stock.
 *
 * ⚠️ **One captured product page calibrates this.** On it the buy box opens
 * at offset 243,239 and its first row is offset 246,504 to 349,179.
 */
function featuredOffer(html: string): string | null {
  const box = html.indexOf(BUYBOX);
  if (box < 0) return null;
  const buybox = divAt(html, divOpening(html, box));
  const row = buybox.indexOf(OPTION_ROW);
  if (row < 0) return buybox;
  return divAt(buybox, divOpening(buybox, row));
}

/** `$0.00` is not a price: the same rule the launch retailer's reader keeps. */
function offerPriceCents(offer: string): number | null {
  const at = offer.search(PRICE_TO_PAY);
  if (at < 0) return null;
  const span = offer.slice(at, at + 1200);
  const parts = WHOLE_AND_FRACTION.exec(span);
  const cents =
    priceCentsOf(OFFSCREEN.exec(span)?.[1]) ??
    (parts === null
      ? null
      : priceCentsOf(`${parts[1] ?? ""}.${parts[2] ?? ""}`));
  return cents !== null && cents > 0 ? cents : null;
}

/**
 * `true` for "In Stock" and "Only 8 left in stock"; `false` for "Currently
 * unavailable", "Temporarily out of stock", "In stock soon" and "In Stock on
 * <date>" — the last two are a back-order, not stock; `null` for anything else.
 */
function offerInStock(offer: string): boolean | null {
  const text = AVAILABILITY.exec(offer)?.[1];
  if (text === undefined)
    return OUT_OF_STOCK.test(offer) && !OFFER_EVIDENCE.test(offer)
      ? false
      : null;
  const said = textOf(text).toLowerCase();
  if (/out of stock|unavailable|in stock soon|in stock on\b/.test(said)) {
    return false;
  }
  if (/in stock/.test(said)) return true;
  return null;
}

/** The ASIN the page says it is of. */
function asinOf(html: string): string | null {
  const tag = ASIN_INPUT.exec(html)?.[0] ?? "";
  return VALUE_ATTRIBUTE.exec(tag)?.[1]?.trim() || null;
}

/**
 * What a listing's own page says, for a read run.
 *
 * ⚠️ **The barcode is the resolution parse's**, by calling it: a reading and
 * the pairing it is checked against read the same labelled rows. Amazon has no
 * field it publishes empty, so a page publishing no barcode reads `null`.
 */
export function readListingPage(html: string): ListingPageResult {
  const product = parseProductPage(html);
  if (product === null) {
    return {
      kind: "not-a-product-page",
      detail:
        foreignCurrency(html) ??
        (html.includes(PRODUCT_TITLE)
          ? "a product page cut short before its end"
          : "no product title"),
    };
  }

  // 🔴 A renewed copy is a listing of its own: no new price, no new stock.
  const preOwned = isPreOwned(product.title ?? "");
  const offer = featuredOffer(html);
  const priceCents = offer === null || preOwned ? null : offerPriceCents(offer);
  const usedOnly =
    offer !== null && priceCents === null && offer.includes(USED_ONLY_BUYBOX);
  // A used-only box says nothing about new stock: null, not the stock line.
  const inStock =
    offer === null || usedOnly || preOwned ? null : offerInStock(offer);

  // 🔴 An offer in stock always has a price. In stock with none readable is a
  // buying option whose markup moved — not a listing with no price.
  if (inStock === true && priceCents === null) {
    return {
      kind: "unreadable-offer",
      detail: "the featured offer is in stock with no readable price",
    };
  }
  // Neither figure, and nothing saying there is no offer: unreadable too.
  if (
    priceCents === null &&
    inStock === null &&
    !usedOnly &&
    !preOwned &&
    !NO_FEATURED_OFFER.test(html) &&
    !(offer?.includes(SEE_ALL_BUYING_OPTIONS) && !OFFER_EVIDENCE.test(offer))
  ) {
    return {
      kind: "unreadable-offer",
      detail:
        offer === null
          ? "no buy box"
          : "the featured offer shows neither a price nor an availability",
    };
  }

  return {
    kind: "page",
    page: {
      pageItemId: asinOf(html),
      barcode: product.barcode,
      additionalBarcodes: product.additionalBarcodes,
      priceCents,
      inStock,
      category: product.category,
    },
  };
}

/** The featured offer's seller, in the box that says who sells it. */
const MERCHANT = 'id="merchantInfoFeature_feature_div"';
const MERCHANT_NAME = /offer-display-feature-text-message[^>]*>([^<]*)</;

const MAIN_IMAGE = 'id="landingImage"';

/**
 * What a page `readListingPage` read says it sells.
 *
 * ⚠️ The brand is the details table's: the line under the title says "Amazon
 * Renewed" of a renewed Logitech.
 */
export function describeProduct(html: string): PageProduct | null {
  const product = parseProductPage(html);
  if (product === null) return null;
  const asin = asinOf(html);
  const title = textOf(product.title ?? "");
  let brand: string | null = null;
  for (const { label, value } of detailRows(html)) {
    if (label !== "brand" && label !== "brand name") continue;
    brand = value || null;
    break;
  }

  const offer = featuredOffer(html) ?? "";
  const merchant = offer.indexOf(MERCHANT);
  const seller =
    merchant < 0
      ? undefined
      : MERCHANT_NAME.exec(offer.slice(merchant, merchant + 4000))?.[1];
  const sellerName = textOf(seller ?? "") || null;

  const at = html.indexOf(MAIN_IMAGE);
  const image =
    at < 0 ? "" : html.slice(html.lastIndexOf("<img", at), at + 2000);
  return {
    url: asin === null ? null : `https://www.amazon.com/dp/${asin}`,
    title: title || null,
    brand,
    partNumber: product.model ?? null,
    sellerName,
    isFirstParty: sellerName === null ? null : sellerName === "Amazon.com",
    imageUrl: safeImageUrl(
      /^<img\b[^>]*?\ssrc="([^"]*)"/.exec(image)?.[1],
      IMAGE_HOSTS,
    ),
    secondHand:
      isPreOwned(title) ||
      (offer.includes(USED_ONLY_BUYBOX) && offerPriceCents(offer) === null),
  };
}

/**
 * Page `n` of an Amazon results grid: the same address with `page=<n>` past
 * the first, as the investigation walked it. Only on Amazon's own hosts.
 */
export function amazonCategoryPageUrl(
  categoryUrl: string,
  n: number,
): string | null {
  if (!Number.isInteger(n) || n < 1) return null;
  let url: URL;
  try {
    url = new URL(categoryUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    (url.host !== "www.amazon.com" && url.host !== "amazon.com")
  ) {
    return null;
  }
  if (n === 1) url.searchParams.delete("page");
  else url.searchParams.set("page", String(n));
  return `https://www.amazon.com${url.pathname}${url.search}`;
}

/** The page the grid's pagination marks as the one shown. */
const SHOWN_PAGE = /aria-current="page" aria-label="Page (\d+)"/;

/** An ASIN: ten capitals and digits. A cell with anything else is not a product. */
const ASIN_SHAPE = /^[A-Z0-9]{10}$/;

/**
 * One page of an Amazon results grid.
 *
 * 🔑 **A grid is recognised exactly as a search page is**: the results
 * container. A robot check, a product page, a department landing page and an
 * empty body carry none.
 *
 * 🔴 **No cells is the end only when Amazon says there are no results.** The
 * same rule the search parse keeps, for the same reason: a body cut short
 * before its first cell looks identical otherwise. A page past the last has
 * not been captured, so a real one that says nothing reads as a failure — the
 * safe direction — until one is.
 *
 * ⚠️ **A body whose pagination names another page is a failure**, not that
 * page: reading it would count its cards twice.
 *
 * Price is the offer's own `a-price`, never the struck-through list price; a
 * card without one is `null`. Stock is `false` where the card says "Currently
 * unavailable" and `null` otherwise — a card that does not say is not known
 * to be in stock. No count is reported: Amazon's "over 2,000 results" is an
 * estimate that shifts between pages of the same grid.
 */
export function readCategoryPage(html: string, n: number): CategoryPageResult {
  const foreign = foreignCurrency(html);
  if (foreign !== null) return { kind: "not-a-category-page", detail: foreign };
  if (!html.includes(RESULTS_CONTAINER)) {
    return { kind: "not-a-category-page", detail: "no results grid" };
  }
  const cells = splitResultCells(html);
  if (cells.length === 0) {
    // 🔴 Page 1 with no results is a failure, never an empty category.
    if (n === 1) {
      return {
        kind: "not-a-category-page",
        detail: "page 1 of the category lists no products",
      };
    }
    return html.includes(NO_RESULTS_WIDGET)
      ? { kind: "end", detail: "Amazon says the grid has no results" }
      : {
          kind: "not-a-category-page",
          detail: "a results grid with no cells and no word that it is empty",
        };
  }
  const shown = SHOWN_PAGE.exec(html)?.[1];
  if (shown !== undefined && Number(shown) !== n) {
    return {
      kind: "not-a-category-page",
      detail: `Amazon served page ${shown} when page ${n} was asked`,
    };
  }
  const products: CategoryCard[] = [];
  const seen = new Set<string>();
  for (const cell of cells) {
    const itemId = ASIN.exec(cell)?.[1]?.trim();
    if (itemId === undefined || !ASIN_SHAPE.test(itemId)) continue;
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    const cents = priceCentsOf(PRICE.exec(cell)?.[1]);
    const preOwned = isPreOwned(TITLE.exec(cell)?.[1] ?? "");
    products.push({
      itemId,
      // 🔴 Never 0: a card whose price reads 0 shows no price. Nor a second-hand
      // copy's: with none, a walk reads the listing's own page instead.
      priceCents: cents !== null && cents > 0 && !preOwned ? cents : null,
      inStock: cell.includes("Currently unavailable") ? false : null,
    });
  }
  if (products.length === 0) {
    return {
      kind: "not-a-category-page",
      detail: "a results grid whose cards could not be read",
    };
  }
  return { kind: "page", page: { products, total: null, lastPage: null } };
}

export const amazonCategoryReader: CategoryReader = {
  pageUrl: amazonCategoryPageUrl,
  readCategoryPage,
};

export const amazonAdapter: Competitor = {
  slug: "amazon",
  querySupport: QUERY_SUPPORT,
  // Three, as before the registry carried a figure (the lead, 2026-11-10).
  pacing: { pagesAtOnce: 3 },
  requestsPerProduct: 3.51,
  // From the US, so its prices are in dollars. The wait is the vendor's own.
  fetchProfile: { country: "us", timeoutMs: null },
  // It answers a search, so its candidates come from searching.
  productIndex: null,
  buildSearchUrl: (query) =>
    `https://www.amazon.com/s?k=${encodeURIComponent(query)}`,
  parseSearchResults,
  parseProductPage,
  hosts: HOSTS,
  // 🔴 Before `/dp/` only a product's name, as every one of 588 saved addresses
  // has it: hyphens, or a capital or a digit first, and no dot. `/s/` and
  // `/redirect.html/` are Amazon's own pages.
  productPath:
    /^(\/-\/[a-z]{2})?((\/(?=[^/]*-|[A-Z\d%])[^/.]+)?\/dp|\/gp\/product)\/[A-Za-z\d]{10}(\/.*)?$/,
  readListingPage,
  describeProduct,
  categoryReader: amazonCategoryReader,
};
