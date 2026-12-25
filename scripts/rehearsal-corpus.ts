/**
 * A generated replay corpus for a catalogue-size rehearsal at Newegg.
 *
 * ── What it is for ────────────────────────────────────────────────────
 * Micro Center's whole catalogue (8,951 products) has never been resolved or
 * read at once, and the first real run costs money. This builds, for every
 * product, the Newegg pages a resolution and a daily read would buy, so both
 * can run locally through the queue on `RESOLUTION_REPLAY_CORPUS` and spend
 * nothing. 🔴 **SYNTHETIC pages**: the shapes are Newegg's, cut to what the
 * adapter reads exactly as the committed corpus is, and the contents are the
 * catalogue's own fields. Never a finding about Newegg.
 *
 * ── Why the real pipeline generates it ────────────────────────────────
 * 🔴 **An unrecorded url halts a read job and fails a resolution item**, so the
 * corpus must hold exactly what the code asks for. Re-deriving the query plan
 * here would be a second copy of it that drifts. Instead the REAL
 * `resolveItem` is driven with a fetcher that, for a search it has not seen,
 * synthesises the results page for the product being resolved — so the
 * searches in the corpus are the adapter's own, by construction. Product and
 * category pages are written up front for every listing that exists.
 * `verifyRehearsalCorpus` then replays the whole list through `runList` and
 * every proven listing through the read path against `ReplayFetcher`, and
 * reports any page asked for that the corpus does not hold.
 *
 * ── The fates ─────────────────────────────────────────────────────────
 * Decided by a hash of the client's SKU, so a regenerated corpus is the same:
 * ~3% are not carried (every search answers an empty results page), ~15%
 * carry a listing whose page publishes a different barcode (a review case),
 * the rest a listing publishing the product's own barcode (proven).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  neweggAdapter,
  neweggCategoryPageUrl,
  neweggCategoryReader,
} from "../src/adapters/newegg.js";
import type { ListingCategory } from "../src/adapters/types.js";
import { walkCategory } from "../src/category-walk.js";
import { type Corpus, ReplayFetcher } from "../src/fetcher/replay.js";
import {
  type Fetcher,
  type FetchResult,
  NotInCorpus,
} from "../src/fetcher/types.js";
import { isValidGtin } from "../src/gtin.js";
import { readListing } from "../src/read-run.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  type Outcome,
  type ResolveRequest,
  resolveItem,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/** One row of the catalogue export, as written. */
export interface CatalogueRow {
  readonly description: string;
  readonly category: string;
  /** The first `SKU` column: the barcode. */
  readonly upc: string;
  readonly brand: string;
  /** The second `SKU` column: the client's own SKU. */
  readonly sku: string;
  readonly price: string;
  readonly mpn: string;
}

export type Fate = "carried" | "mismatch" | "none";

/** A product the gateway accepts, and what Newegg is made to say about it. */
export interface RehearsalProduct {
  readonly sku: string;
  /** As the gateway stores it and sends it: normalised. */
  readonly barcode: string;
  readonly description: string;
  readonly brand: string | null;
  readonly mpn: string | null;
  readonly fate: Fate;
  /** Newegg's warehouse id, `90-000-123`, and its public form. */
  readonly item: string;
  readonly itemId: string;
  readonly url: string;
  readonly priceCents: number;
  /** What the product page publishes. */
  readonly pageBarcode: string;
  readonly category: ListingCategory;
}

const SEARCH_PREFIX = "https://www.newegg.com/p/pl?d=";
const CARDS_PER_PAGE = 36;

/** RFC 4180: quoted fields, doubled quotes, CRLF or LF. */
function csvRecords(text: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * The catalogue export: `Description,Category,SKU,Brand,SKU,URL,Price,MFG
 * Part Number`, the first SKU the barcode and the second the client's own.
 */
/**
 * Whether `file` would land inside a git checkout. The generator's outputs hold
 * a client's whole catalogue, so it refuses any such path: a file there can be
 * committed by `git add -A`, or copied into an image from the build context.
 */
export function insideAGitCheckout(file: string): boolean {
  let dir = path.dirname(path.resolve(file));
  while (!existsSync(dir)) dir = path.dirname(dir);
  try {
    return (
      execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() === "true"
    );
  } catch {
    return false; // not a work tree, or git is absent
  }
}

export function parseCatalogueCsv(text: string): CatalogueRow[] {
  const [header, ...records] = csvRecords(text.replace(/^\uFEFF/, ""));
  if (header?.length !== 8) {
    throw new Error(
      `expected the 8-column catalogue export, got ${String(header)}`,
    );
  }
  return records
    .filter((r) => r.some((f) => f !== ""))
    .map((r, i) => {
      if (r.length !== 8)
        throw new Error(`row ${i + 2} has ${r.length} fields`);
      const [description = "", category = "", upc = "", brand = ""] = r;
      const [sku = "", , price = "", mpn = ""] = r.slice(4);
      return { description, category, upc, brand, sku, price, mpn };
    });
}

/**
 * The gateway's upload rule (`aeo-backend` `upc-normalisation.ts`), mirrored:
 * the barcode it stores and later sends, or `null` where it refuses the row.
 * ⚠️ A copy, because the gateway is another repo; `validate-upload` there is
 * the authority, and the generator prints the accepted count to check it.
 */
export function normaliseUpc(raw: string): string | null {
  const value = raw.trim();
  if (!/^[0-9]{11,14}$/.test(value) || !isValidGtin(value)) return null;
  if (value.length === 11) return value.padStart(12, "0");
  if (value.length === 13 && value.startsWith("0")) return value.slice(1);
  if (value.length === 14 && value.startsWith("00")) return value.slice(2);
  return value;
}

/** A number in [0, 1000) from a key, the same on every run. */
const bucket = (key: string): number =>
  createHash("sha256").update(key).digest().readUInt32BE(0) % 1000;

/** The same width, one body digit moved, the check digit recomputed. */
function otherBarcode(barcode: string): string {
  const body = barcode.slice(0, -1);
  const last = Number(body.at(-1));
  const moved = body.slice(0, -1) + String((last + 1) % 10);
  for (let check = 0; check < 10; check++) {
    const candidate = moved + String(check);
    if (isValidGtin(candidate)) return candidate;
  }
  throw new Error(`no check digit for ${moved}`);
}

const slug = (text: string, joiner = "-"): string =>
  text
    .replace(/[^A-Za-z0-9]+/g, joiner)
    .replace(new RegExp(`^${joiner}+|${joiner}+$`, "g"), "")
    .slice(0, 80) || "item";

/** The rows the gateway accepts, each given its listing and its fate. */
export function planProducts(
  rows: readonly CatalogueRow[],
): RehearsalProduct[] {
  const names = [...new Set(rows.map((r) => r.category.trim()))].sort();
  const categories = new Map(
    names.map((name, i): [string, ListingCategory] => {
      const id = 90000 + i;
      return [
        name,
        {
          id: `sub-${id}`,
          name,
          url: `https://www.newegg.com/${slug(name || "Other")}/SubCategory/ID-${id}`,
        },
      ];
    }),
  );
  const seen = new Set<string>();
  const products: RehearsalProduct[] = [];
  for (const row of rows) {
    const category = categories.get(row.category.trim());
    if (category === undefined)
      throw new Error("unreachable: every name is mapped");
    const barcode = normaliseUpc(row.upc);
    const sku = row.sku.trim();
    // The gateway refuses the first and collapses the second.
    if (barcode === null || sku === "" || seen.has(sku)) continue;
    seen.add(sku);
    const n = products.length;
    const item = `${90 + Math.floor(n / 1_000_000)}-${String(Math.floor(n / 1000) % 1000).padStart(3, "0")}-${String(n % 1000).padStart(3, "0")}`;
    const itemId = `N82E168${item.replace(/-/g, "")}`;
    const brand = row.brand.trim() === "" ? null : row.brand.trim();
    const description = row.description.trim();
    const b = bucket(sku);
    const fate: Fate = b < 30 ? "none" : b < 180 ? "mismatch" : "carried";
    // Newegg's price: the client's, moved between -10% and +5%.
    const listed = Math.max(1, Math.round(Number(row.price) * 100));
    const priceCents = Math.max(
      1,
      Math.round(listed * (0.9 + (bucket(`${sku}:price`) % 150) / 1000)),
    );
    products.push({
      sku,
      barcode,
      description,
      brand,
      mpn: row.mpn.trim() === "" ? null : row.mpn.trim(),
      fate,
      item,
      itemId,
      url: `https://www.newegg.com/${slug(`${brand ?? ""} ${description}`).toLowerCase()}/p/${itemId}`,
      priceCents,
      pageBarcode: fate === "mismatch" ? otherBarcode(barcode) : barcode,
      category,
    });
  }
  return products;
}

/** JSON safe inside a `<script>`: the reader looks for the first `</script>`. */
const scriptJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c");

const attribute = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** A listing's cell, as a Newegg search or category page embeds it. */
function card(p: RehearsalProduct): unknown {
  return {
    IsCombo: false,
    ItemCell: {
      Item: p.item,
      ParentItem: null,
      Model: p.mpn,
      FinalPrice: p.priceCents / 100,
      Instock: true,
      Description: {
        Title: [
          p.brand,
          p.description,
          p.mpn === null ? null : `Model ${p.mpn}`,
        ]
          .filter((s) => s !== null)
          .join(" "),
        UrlKeywords: p.url.split("/")[3],
      },
      Seller: { SellerName: null },
      ItemManufactory: { Manufactory: p.brand },
    },
  };
}

/**
 * A search results page, in the committed corpus's distilled form: the
 * product's listing, or no `Products` at all — Newegg's "nothing matched".
 */
export function searchPage(p: RehearsalProduct | null): string {
  const state = p === null ? {} : { Products: [card(p)] };
  return `<script>window.__initialState__ = ${scriptJson(state)};</script>`;
}

/** What a product page carries that the adapter reads. */
export interface ProductPageFields {
  readonly title: string | null;
  readonly item: string;
  readonly parentItem: string | null;
  readonly finalPrice: number;
  readonly inStock: boolean;
  readonly barcode: string;
  readonly category: ListingCategory | null;
}

/**
 * A product page cut to what `parseProductPage` and `readListingPage` read:
 * the embedded `ItemDetail` (id, title, price, stock, `UPCCode`) and the
 * breadcrumb's deepest category. Proven against the recorded pages in the spec.
 */
export function productPage(f: ProductPageFields): string {
  const crumb =
    f.category === null
      ? ""
      : `<li class=""><a href="${f.category.url}" title="${attribute(f.category.name)}">${attribute(f.category.name)}</a></li>`;
  const detail = {
    ItemDetail: {
      Description: { Title: f.title },
      Item: f.item,
      ParentItem: f.parentItem,
      FinalPrice: f.finalPrice,
      Instock: f.inStock,
      UPCCode: f.barcode,
    },
  };
  return (
    `<!doctype html><!-- rehearsal: synthetic Newegg page --><html><head>` +
    `<script>window.__initialState__ = ${scriptJson(detail)};</script></head>` +
    `<body><div class="breadcrumbs"><ol>${crumb}</ol></div></body></html>`
  );
}

/** Every page of a category, its listings 36 a page in item order. */
export function categoryPages(
  category: ListingCategory,
  listed: readonly RehearsalProduct[],
): { url: string; body: string }[] {
  const last = Math.ceil(listed.length / CARDS_PER_PAGE);
  // The trailing id: a name such as ANDROID holds "ID-" too.
  const storeId = Number(/\/ID-(\d+)$/.exec(category.url)?.[1]);
  return Array.from({ length: last }, (_, i) => {
    const n = i + 1;
    const url = neweggCategoryPageUrl(category.url, n);
    if (url === null) throw new Error(`no page ${n} of ${category.url}`);
    const state = {
      Products: listed
        .slice(i * CARDS_PER_PAGE, n * CARDS_PER_PAGE)
        .map((p) => card(p)),
      TotalItemCount: listed.length,
      Breadcrumbs: [{ Name: category.name, StoreId: storeId, StoreType: 2 }],
    };
    return {
      url,
      body:
        `<!doctype html><!-- rehearsal: synthetic Newegg page --><html><head>` +
        `<script>window.__initialState__ = ${scriptJson(state)};</script></head><body>` +
        `<div class="list-tool-pagination-text">Page<!-- --> <strong>${n}<!-- -->/<!-- -->${last}</strong></div>` +
        `</body></html>`,
    };
  });
}

/** What the gateway sends the runtime for one item. */
const requestOf = (p: RehearsalProduct): ResolveRequest => ({
  barcode: p.barcode,
  clientSku: p.sku,
  productName: p.description === "" ? null : p.description,
  partNumber: p.mpn,
  brand: p.brand,
});

/**
 * Serves what it holds, and synthesises a search it has not seen for the
 * product being resolved. Anything else it does not hold is a gap.
 */
class SynthesisingFetcher implements Fetcher {
  readonly liveRequestCount = 0;
  readonly pagesDelivered = 0;
  current: RehearsalProduct | null = null;

  constructor(readonly pages: Map<string, string>) {}

  fetch(url: string): Promise<FetchResult> {
    let body = this.pages.get(url);
    if (body === undefined && url.startsWith(SEARCH_PREFIX) && this.current) {
      body = searchPage(this.current.fate === "none" ? null : this.current);
      this.pages.set(url, body);
    }
    if (body === undefined) return Promise.reject(new NotInCorpus(url));
    return Promise.resolve({ url, body, cached: true, attempts: 0 });
  }
}

export interface GeneratedCorpus {
  readonly corpus: Corpus;
  readonly products: readonly RehearsalProduct[];
}

export async function generateRehearsalCorpus(
  rows: readonly CatalogueRow[],
): Promise<GeneratedCorpus> {
  const products = planProducts(rows);
  const pages = new Map<string, string>();
  const listed = products.filter((p) => p.fate !== "none");
  for (const p of listed) {
    pages.set(
      p.url,
      productPage({
        title: p.description,
        item: p.item,
        parentItem: null,
        finalPrice: p.priceCents / 100,
        inStock: true,
        barcode: p.pageBarcode,
        category: p.category,
      }),
    );
  }
  const byCategory = new Map<string, RehearsalProduct[]>();
  for (const p of listed) {
    const list = byCategory.get(p.category.url) ?? [];
    list.push(p);
    byCategory.set(p.category.url, list);
  }
  for (const list of byCategory.values()) {
    const category = list[0]?.category;
    if (category === undefined) continue;
    for (const page of categoryPages(category, list)) {
      pages.set(page.url, page.body);
    }
  }

  const fetcher = new SynthesisingFetcher(pages);
  const memory = createProbeMemory();
  for (const p of products) {
    fetcher.current = p;
    await resolveItem(
      requestOf(p),
      neweggAdapter,
      fetcher,
      DEFAULT_OPTIONS,
      memory,
    );
  }

  return {
    corpus: {
      note:
        "SYNTHETIC rehearsal corpus generated by scripts/generate-rehearsal-corpus.ts " +
        "from a client catalogue: Newegg's page shapes, cut to what the adapter reads, " +
        "holding the catalogue's own fields. Not a finding about Newegg. Local only; " +
        "never committed.",
      distilledOn: new Date().toISOString().slice(0, 10),
      entries: [...pages].map(([url, body]) => ({ url, body })),
    },
    products,
  };
}

export interface VerifyReport {
  /** Every page asked for that the corpus does not hold, with who asked. */
  readonly gaps: readonly string[];
  readonly resolutions: number;
  readonly verified: number;
  /** Found a listing, not proven by its barcode: a review case. */
  readonly unproven: number;
  /** Not carried: no failure, nothing found. */
  readonly notFound: number;
  readonly outcomeBySku: ReadonlyMap<string, Outcome>;
  readonly pageReadings: number;
  readonly pageReadingFailures: readonly string[];
  readonly walks: number;
  readonly walkFailures: readonly string[];
  readonly cardsFound: number;
}

/**
 * Replay the whole list as a resolution job runs it (`runList`, Newegg's
 * three pages at once, one probe memory), then read every proven listing from
 * its own page and walk every category it sits in.
 */
export async function verifyRehearsalCorpus(
  corpus: Corpus,
  products: readonly RehearsalProduct[],
): Promise<VerifyReport> {
  const gaps: string[] = [];
  const replay = new ReplayFetcher(corpus);
  const runDir = await mkdtemp(path.join(os.tmpdir(), "rehearsal-verify-"));
  let resolutions;
  try {
    resolutions = await runList(
      products.map(requestOf),
      neweggAdapter,
      replay,
      {
        ...RUN_DEFAULTS,
        concurrency: null,
        runDir,
        journalName: "resolutions.jsonl",
      },
    );
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }

  const outcomeBySku = new Map<string, Outcome>();
  let verified = 0;
  let unproven = 0;
  let notFound = 0;
  const proven: { product: RehearsalProduct; itemId: string; url: string }[] =
    [];
  const bySku = new Map(products.map((p) => [p.sku, p]));
  for (const r of resolutions) {
    outcomeBySku.set(r.clientSku, r.outcome);
    if (r.failure !== null)
      gaps.push(`resolution ${r.clientSku}: ${r.failure}`);
    if (r.outcome === "verified" && r.match !== null) {
      verified++;
      const product = bySku.get(r.clientSku);
      if (product)
        proven.push({ product, itemId: r.match.itemId, url: r.match.url });
    } else if (r.outcome === "not-found" && r.failure === null) notFound++;
    else if (r.failure === null) unproven++;
  }

  const now = (): Date => new Date();
  const pageReadingFailures: string[] = [];
  let pageReadings = 0;
  for (const l of proven) {
    try {
      const reading = await readListing(l, neweggAdapter, replay, now);
      if (reading.failure !== null || reading.priceCents === null) {
        pageReadingFailures.push(`${l.url}: ${reading.failure ?? "no price"}`);
      } else pageReadings++;
    } catch (error) {
      gaps.push(`read ${l.url}: ${String(error)}`);
    }
  }

  const walkFailures: string[] = [];
  let walks = 0;
  let cardsFound = 0;
  const byCategory = new Map<string, typeof proven>();
  for (const l of proven) {
    const list = byCategory.get(l.product.category.url) ?? [];
    list.push(l);
    byCategory.set(l.product.category.url, list);
  }
  for (const [url, listings] of byCategory) {
    try {
      const walked = await walkCategory(
        {
          categoryId: url,
          url,
          kind: "walk",
          lastPage: null,
          listings: listings.map((l) => ({
            listingId: l.itemId,
            itemId: l.itemId,
            url: l.url,
          })),
        },
        neweggCategoryReader,
        {
          fetcher: replay,
          hosts: neweggAdapter.hosts,
          profile: neweggAdapter.fetchProfile,
          now,
          rereadDelaysMs: [],
          takeReread: () => false,
          takePage: () => true,
          wait: () => Promise.resolve(),
          shouldStop: () => false,
        },
      );
      walks++;
      if (walked === null || walked.report.status !== "valid") {
        walkFailures.push(`${url}: ${walked?.report.error ?? "stopped"}`);
      } else cardsFound += walked.found.size;
    } catch (error) {
      gaps.push(`walk ${url}: ${String(error)}`);
    }
  }

  return {
    gaps,
    resolutions: resolutions.length,
    verified,
    unproven,
    notFound,
    outcomeBySku,
    pageReadings,
    pageReadingFailures,
    walks,
    walkFailures,
    cardsFound,
  };
}

const csvField = (value: string): string =>
  /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/**
 * The upload for the portal, every row as the export has it — the gateway
 * normalises and refuses barcodes itself — under headers it maps unaided.
 */
export function catalogueCsv(rows: readonly CatalogueRow[]): string {
  const lines = rows.map((r) =>
    [r.upc, r.sku, r.mpn, r.brand, r.price, r.description, r.category]
      .map((v) => csvField(v.trim()))
      .join(","),
  );
  return (
    ["UPC,SKU,MPN,Brand,Price,Description,Category", ...lines].join("\r\n") +
    "\r\n"
  );
}
