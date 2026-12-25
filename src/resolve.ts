/**
 * Resolving one client item to a listing at one retailer.
 *
 * The pipeline is adapter-agnostic and identity-agnostic: it asks the fetcher
 * for pages, the adapter to parse them, and the identity sources what the item
 * is. It never learns which retailer it is talking to.
 */

import {
  alternativesFor,
  type ProbeOutcome,
  type ResolutionAlternative,
} from "./alternatives.js";
import {
  canQuery,
  type QuerySupport,
  type RetailerAdapter,
} from "./adapters/types.js";
import type { Fetcher } from "./fetcher/types.js";
import { gtinMatches, holdsABarcode, isManufacturersGtin } from "./gtin.js";
import { identityFromBarcode } from "./identity/from-barcode.js";
import { identityFromSearchResults } from "./identity/from-search-results.js";
import { identityFromStructuredData } from "./identity/from-structured-data.js";
import { LookUpLimit } from "./look-up-limit.js";
import { isOwnButNotPlain, isOwnHostUrl } from "./own-hosts.js";
import { createIndexCache, type IndexCache } from "./product-index.js";
import {
  boundText,
  MAX_QUERY_ATTEMPTS_REPORTED,
  MAX_QUERY_LENGTH,
  MAX_UNVERIFIABLE_REASON_LENGTH,
  withinEvidenceLimits,
} from "./wire-limits.js";
import {
  mergeIdentities,
  type IdentityProvenance,
  type ProductIdentity,
} from "./identity/types.js";
import {
  barcodeQuery,
  plainPartNumber,
  planSearch,
  sameQuery,
  sharedName,
  shortName,
  spelledOutName,
  trimmedPartNumber,
} from "./query-plan.js";
import {
  anotherColour,
  brandAgrees,
  brandWord,
  couldBeTheProduct,
  hasConclusiveCandidate,
  hasPartNumberEvidence,
  isAnotherModel,
  isNoBrand,
  isNotNew,
  isUniquePartNumber,
  listingsNamed,
  lookAlikeWords,
  looksLikePartNumber,
  namesThePartNumber,
  lettersAndDigits,
  normalisePageModel,
  MIN_EVIDENCE_TO_REPORT,
  MIN_PAGE_MODEL_CHARS,
  PAGE_MODEL_STRENGTH,
  pageModelNames,
  type PageModelMatch,
  probeOrder,
  rankCandidates,
  scoreCandidate,
  spellsPartNumber,
  tokenise,
  unbrandedWords,
} from "./ranking.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  ProductIndexEntry,
  ProductIndexQuery,
} from "./adapters/types.js";

/**
 * What became of one item.
 *
 * 🔴 **Four outcomes, and the two middle ones are the whole point.** The
 * handover had three — verified, probable, not-found — which forced two
 * genuinely different findings into one bucket:
 *
 *   - the retailer publishes **no** comparable barcode for a listing we found
 *   - the retailer publishes one and it **disagrees**
 *
 * Measured: **91 of 255 captured product pages publish an empty barcode —
 * 35.7%**. Collapsing that into "probable" reports "we think this is it" for a
 * third of everything probed, when the truthful answer is "this cannot be
 * proven either way here". A client deciding what to review needs them apart.
 */
export type Outcome =
  /** A listing whose published barcode equals the client's. */
  | "verified"
  /** A listing found, but the retailer publishes no barcode to compare. */
  | "unverifiable"
  /** A listing with part-number-level evidence and no barcode agreement. */
  | "unconfirmed"
  /** Nothing with part-number-level evidence. */
  | "not-found";

/** Where a resolution's price was read. */
export type ResolutionPriceSource = "product_page" | "search_results_page";

export interface ResolutionEvidence {
  readonly itemId: string;
  readonly url: string;
  readonly title: string;
  readonly brand: string | null;
  readonly model: string | null;
  /**
   * The price the page that settled the pairing states, else the search
   * result's. `null` where neither shows one, the listing is second-hand, or
   * nothing proved it and nobody opened its page to see that it is not.
   */
  readonly priceCents: number | null;
  /**
   * Which page `priceCents` came from: the listing's own product page, or
   * the card on the search results page that found it. `null` exactly when
   * there is no price.
   *
   * 🔑 **Every price says which kind of page it came from.** Newegg's and
   * Amazon's product pages state no price, so every price they report is the
   * search card's; a person comparing it with a later reading of the product
   * page must be able to see the two were read differently.
   */
  readonly priceSource: ResolutionPriceSource | null;
  /**
   * Stock as that page states it, else as the search result does. `null`
   * where neither says — unknown, which the gateway stores as `unknown`.
   */
  readonly inStock: boolean | null;
  readonly isFirstParty: boolean | null;
  readonly sellerName: string | null;
  /** The retailer's own product photo, absolute https URL, or `null`. */
  readonly imageUrl: string | null;
  /**
   * The barcode the retailer published, verbatim. `null` if it published none,
   * or only the seller's own code (`SELLERS_CODE_REASON`): the gateway reads a
   * value here as a barcode that was compared.
   */
  readonly retailerBarcode: string | null;
  /** Evidence score at the moment it was chosen. */
  readonly score: number;
  /**
   * Why the listing publishes no barcode, in the retailer page's own terms,
   * where the adapter can say, then `lookAlikeReason` where the listing is a
   * look-alike — and only on an `unverifiable` pairing.
   * `null` everywhere else, and on one matched by part number whose page gives
   * no reason.
   *
   * 🔑 **Jody's rule: a candidate without a barcode match goes to a person**,
   * and this is what that person reads beside it ("discontinued at B&H, no
   * UPC published"). Never longer than `MAX_UNVERIFIABLE_REASON_LENGTH`: the
   * gateway client sends one that is as `null`, and logs it as an error.
   */
  readonly unverifiableReason: string | null;
}

/**
 * One query this item asked, and how many listings the answer to it held.
 *
 * 🔴 **`0` and `null` are different answers, and the evidence panel prints
 * them differently.** `0` is a results page the retailer served that listed
 * nothing — a fact about the retailer. `null` is a query nothing answered: the
 * fetch failed, the page was a block, a robot check or a truncated body
 * rather than a results page — a fact about the request, never "no results".
 */
export interface QueryAttempt {
  readonly query: string;
  /**
   * The listings the results page itself held, as the adapter parsed them —
   * BEFORE the off-host filter and before de-duplication against earlier
   * queries, so it is what the retailer returned for this query rather than
   * what this item went on to trust. For a lookup in a product index
   * (`index:<brand>`), the entries the index offered. `null` = not answered.
   */
  readonly candidateCount: number | null;
}

export interface Resolution {
  readonly barcode: string;
  readonly clientSku: string;
  readonly outcome: Outcome;
  readonly identity: ProductIdentity | null;
  readonly queriesTried: readonly string[];
  /**
   * `queriesTried` with each query's count: the same queries, in the same
   * order, always the same length — built from it in one place, so no path
   * can file one out of step with the other.
   *
   * 🔴 **Before this field the gateway made a trail up** from `queriesTried`
   * with a count of 0 on every entry, and Match Review printed "no results"
   * beside the very query that found the proposed listing.
   */
  readonly queryTrail: readonly QueryAttempt[];
  readonly candidatesSeen: number;
  readonly probes: number;
  readonly requests: number;
  readonly match: ResolutionEvidence | null;
  /**
   * The runners-up worth offering instead, best first.
   *
   * 🔴 **Only candidates that cleared the same evidence floor the match had
   * to clear.** A candidate below it is the top hit for a vague phrase, and
   * the reviewed screen puts a *use this listing instead* button next to
   * every one of these — offering junk would hand a reviewer the
   * $3,727-server-for-a-$13-accessory mistake with a control on it.
   *
   * ⚠️ Empty for a `not-found`: there is no pairing to swap.
   */
  readonly alternatives: readonly ResolutionAlternative[];
  /** Set only when the pipeline could not complete — never for a clean miss. */
  readonly failure: string | null;
  /**
   * Searches this item asked the retailer that could not be fetched at all.
   *
   * 🔑 **Carried on every resolution, not only on a failure**, because a run
   * reports how many of its searches went unanswered and why — a credential
   * gone bad reads as fetch failures, a block as pages that are not results
   * pages, and the two are fixed differently. A retried item carries both of
   * its attempts' counts, as it carries both attempts' requests.
   */
  readonly searchesUnfetched: number;
  /** Searches answered by a page that was not a results page — a block, a robot check, a truncated body. */
  readonly searchesNotResultsPage: number;
  /**
   * Product pages this item probed that answered nothing about the listing:
   * a page that could not be fetched, or a body that was not a product page.
   *
   * 🔴 **Jody's rule: a failed or refused read is never "not carried".** A
   * `not-found` with any of these carries a `failure`, because the listing
   * that would have proven the pairing may be the very page nobody read.
   */
  readonly probesUnanswered: number;
  /**
   * The look-up's limit (`look-up-limit.ts`) ended it with a question not asked
   * or a listing not opened, and nothing proved the product. Absent = it did not.
   */
  readonly stoppedAtLimit?: true;
  /**
   * The match is for a person, and the client gave no brand or the listing
   * states none, not even at the head of its title, so the two were not
   * compared. Absent = they were, or nothing is.
   */
  readonly brandNotCompared?: true;
}

/**
 * What this run has already read off a listing's page, keyed by the retailer's
 * own id for it.
 *
 * ── 🔴 Why a run needs a memory at all ─────────────────────────────────
 *
 * A live Amazon run filed an item as a PROPOSAL against a listing publishing
 * no barcode, while the listing that would have PROVEN it — publishing exactly
 * that item's barcode — was fetched minutes earlier in the same run, as a
 * runner-up on a different item. Its barcode was read and thrown away.
 *
 * The immediate cause is a probe budget meeting a tiebreak that cannot break
 * anything: Amazon states no model and no first-party flag at search stage, so
 * every model-based weight is unreachable and `probeOrder` falls through to a
 * stable sort — which is to say, to the order Amazon returned results in. 80
 * candidates collapse onto a handful of identical scores and 8 of them get
 * probed. Every alternative on that item records the reason in as many words:
 * *"lost a tie on discovery order"*.
 *
 * 🔑 **The remedy is not a better guess at the order.** A barcode this run has
 * already read is EVIDENCE, and evidence outranks a budget. A listing can only
 * ever win through this memory by publishing a barcode that AGREES with the
 * client's — the same fact a probe would have established — so it can promote
 * an agreement and cannot invent one.
 *
 * ⚠️ **Deliberately not a title heuristic.** The handover's own recon records
 * that guessing a model from a trailing `(MODEL)` in an Amazon title produced
 * its two worst false positives: a perpetual calendar winning on `(10174)` and
 * a pipe cutter on `(63005)`, both pure numeric coincidences. The adapter
 * states `model: null` for that reason, and this does not reverse it.
 *
 * ⚠️ **Scoped to one run, and never persisted.** A retailer's published
 * barcode is a fact about a page fetched in this run; carrying it between runs
 * would be a cache with no expiry policy, which is a different change with a
 * different risk.
 */
export interface ProbeMemory {
  /** What this listing's page said, or `undefined` if unprobed. */
  get(retailerItemId: string): RememberedPage | undefined;
  remember(
    retailerItemId: string,
    barcodes: readonly string[],
    secondHand?: boolean,
    model?: string | null,
    page?: ParsedProduct | "gone" | null,
  ): void;
}

export interface RememberedPage {
  /** Every barcode a probe found on it. */
  readonly barcodes: readonly string[];
  /**
   * Whether it said it is not new. 🔴 Its search card may not, and the barcodes
   * alone would prove it with that card's price.
   */
  readonly secondHand: boolean;
  /** The model it states, for a listing proven without reading it again. */
  readonly model: string | null;
  /**
   * All it said, so a look-up that finds it again does not open it again;
   * `"gone"` where it said the retailer no longer sells the listing.
   */
  readonly page: ParsedProduct | "gone" | null;
}

export function createProbeMemory(): ProbeMemory {
  const seen = new Map<string, RememberedPage>();
  return {
    get: (id) => seen.get(id),
    // 🔑 First reading wins. A page re-fetched later in the same run is the
    // same page; letting a later read overwrite an earlier one would make the
    // outcome depend on item order, which is the defect this fixes.
    remember: (id, barcodes, secondHand = false, model = null, page = null) => {
      if (!seen.has(id))
        seen.set(id, { barcodes: [...barcodes], secondHand, model, page });
    },
  };
}

export interface ResolveOptions {
  /** A query returning this many candidates is a failed query, not a deep one. */
  readonly candidateFlood: number;
  /** Template for the client's own catalogue page, `{sku}` substituted. */
  readonly clientCatalogueUrlTemplate: string | null;
  /** Where to ask for general search results, `{query}` substituted. */
  readonly searchEngineUrlTemplate: string;
}

/**
 * Product pages the barcode stage may open, of the look-up's own
 * (`PerLookUp.pages`).
 *
 * 🔴 **Not all of them, because the barcode stage runs first.** A barcode
 * answered with look-alikes would spend every page before identity was even
 * known, and the part-number search after it would find the real listing with
 * nothing left to open it. Two: a barcode names one product, so a retailer
 * answering it well puts that product first. Where both went to new listings
 * that proved nothing, one second-hand listing more.
 */
export const BARCODE_STAGE_PROBES = 2;

/** Product pages one look-up apart from the client's own path may open. */
export const APART_PAGES = 2;
/** The same, for each question made of another store's name for the item. */
export const NAME_PAGES = 3;

/** What a look-alike was matched by. */
const MATCHED_BY = {
  look: "matched by brand and name only",
  partNumber: "matched by part number",
  subBrand: "matched by part number under another brand",
  name: "matched by another store's name only, under no brand",
} as const;
/** What a person reads beside a look-alike, after its own page's reason. */
const lookAlikeReason = (
  by: keyof typeof MATCHED_BY,
  sellersCode = false,
): string =>
  `${MATCHED_BY[by]}: the page ${sellersCode ? "shows only the seller's own code" : "publishes no barcode"}`;
export const LOOK_ALIKE_REASON = lookAlikeReason("look");
export const SELLERS_CODE_REASON = lookAlikeReason("look", true);
export const SUB_BRAND_REASON = lookAlikeReason("subBrand");

export const DEFAULT_OPTIONS: ResolveOptions = {
  candidateFlood: 15,
  clientCatalogueUrlTemplate: null,
  searchEngineUrlTemplate: "https://www.google.com/search?q=%22{query}%22",
};

export interface ResolveRequest {
  readonly barcode: string;
  readonly clientSku: string;
  /**
   * What the client calls this product, when their list said.
   *
   * ⚠️ **Optional, and it has to stay optional.** A job file written by a
   * gateway that predates this field must still parse — the runtime and the
   * gateway deploy separately, and a required field here would fail every
   * in-flight run at intake rather than resolve it without a name.
   */
  readonly productName?: string | null;
  /**
   * The manufacturer part number the client's list states, and its brand.
   *
   * 🔑 **The client's word outranks anything derived** — provenance
   * `"client"`, asked right after the barcode and ahead of the barcode's own
   * item reference, and its brand is the brand a B&H part number is checked
   * against and a product index is looked up by. A disagreeing brand from any
   * other source never replaces it.
   *
   * ⚠️ **Optional, as `productName` is**, for the same reason: an older
   * gateway sends neither, and with both absent every plan is what it was.
   */
  readonly partNumber?: string | null;
  readonly brand?: string | null;
  /**
   * The part numbers, and the name, that OTHER retailers' listings publishing
   * this item's barcode state.
   *
   * 🔴 **Never the item's identity, and never proof**: a pairing is verified
   * by the barcode this retailer's own page publishes, and by nothing else.
   * They are asked apart from the client's own words, which they never reach
   * — see `askApart`.
   *
   * ⚠️ **Optional, as `productName` is**, and for the same reason.
   */
  readonly knownPartNumbers?: readonly string[] | null;
  readonly knownName?: string | null;
}

/** A supplied value worth using, or `null`: absent, null and blank are one. */
const supplied = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
};

/**
 * The client's name without the asterisks its list puts before some of them
 * (`**TUF GAMING B650M-PLUS W`), which no retailer's search reads; every other
 * name exactly as written.
 */
const withoutMarks = (name: string | null): string | null =>
  name !== null && /^\s*\*/.test(name)
    ? supplied(name.replace(/^[\s*]+/, ""))
    : name;

/**
 * Read one listing's page: the product, `"gone"` where the retailer's own page
 * says it no longer sells it, `null` where nobody read it — the fetch failed,
 * or the body was not a product page — or `"unopened"` past the limit.
 */
async function readListing(
  limit: LookUpLimit,
  adapter: RetailerAdapter,
  url: string,
): Promise<ParsedProduct | "gone" | "unopened" | null> {
  const read = (page: string): ParsedProduct | "gone" | null =>
    adapter.parseProductPage(page) ??
    (adapter.isNoLongerSoldPage?.(page) === true ? "gone" : null);
  const bought = await limit.buy(
    "page",
    url,
    adapter.fetchProfile,
    (page) => read(page) !== null,
  );
  // 🔴 A copy: a title cut from a page keeps the whole page in memory, 1 to
  // 5 MB, for as long as the title is held, and `ProbeMemory` holds it to the
  // run's end. Made here, once, so each item that finds the listing shares it.
  if (bought.body !== null) return structuredClone(read(bought.body));
  return bought.why === "failed" ? null : "unopened";
}

/**
 * Every barcode a page publishes, not only the first.
 *
 * 🔑 One real product page returns two space-separated values in one field and
 * the client's was one of them — see `additionalBarcodes`. Checking only the
 * primary would lose a verified pairing and, worse, report the reason as a
 * disagreement rather than as nothing to compare.
 */
const barcodesOn = (page: ParsedProduct): readonly string[] => [
  ...(page.barcode === null ? [] : [page.barcode]),
  ...page.additionalBarcodes,
];

/**
 * What to ask for what another store proved: its part numbers bare, or its
 * name where the retailer lists its products instead of answering a search.
 *
 * Never what the client's own path asks — its part number, its name, or the
 * barcode in any width — nor a value too short to name a product (`1`). A dash
 * is another query on purpose: Newegg finds `MGZ-NDSG-N07M-R2` and not
 * `MGZNDSGN07MR2`.
 */
function knownQueries(
  request: ResolveRequest,
  adapter: RetailerAdapter,
): string[] {
  const known =
    adapter.productIndex === null
      ? (request.knownPartNumbers ?? [])
      : [request.knownName ?? ""];
  const own = [request.partNumber, request.productName, request.brand];
  return known
    .map((value) => value.trim())
    .filter(
      (query, i, all) =>
        query.replace(/[^a-z0-9]/gi, "").length >= MIN_PAGE_MODEL_CHARS &&
        canQuery(adapter.querySupport, query) &&
        !gtinMatches(request.barcode, query) &&
        ![...own, ...all.slice(0, i)].some((v) => sameQuery(v ?? "", query)),
    );
}

/**
 * Establish what the item is, consulting sources in order of **authority**.
 *
 * The free barcode derivation is always consulted, because it costs nothing and
 * its agreement with an authoritative source is evidence. It is never allowed
 * to win over one: measured, it reproduces the published part number for 3 of
 * 4 numeric ones and yields `01043` where the real answer is `63005`.
 */
async function establishIdentity(
  request: ResolveRequest,
  limit: LookUpLimit,
  options: ResolveOptions,
): Promise<{
  identity: ProductIdentity | null;
  partNumbers: string[];
  phrase: string | null;
  /**
   * 🔴 True when a source this step consulted could not be FETCHED, as
   * distinct from being fetched and yielding nothing useful. It decides whether
   * an item with no searchable identity is reported as a failure or as a fact
   * about the item — and before it existed, a proxy outage during identity was
   * filed as “the retailer does not carry this”.
   */
  fetchFailed: boolean;
}> {
  const found = new Map<
    IdentityProvenance,
    Omit<ProductIdentity, "provenance" | "corroboratedBy">
  >();
  const partNumbers: string[] = [];
  let phrase: string | null = null;
  let fetchFailed = false;

  // 🔑 The client's own word, first and free. With neither field supplied
  // nothing is recorded, and every step below is what it always was.
  const clientPartNumber = supplied(request.partNumber);
  const clientBrand = supplied(request.brand);
  if (clientPartNumber !== null || clientBrand !== null) {
    found.set("client", {
      partNumber: clientPartNumber,
      brand: clientBrand,
      title: null,
    });
    // First among the candidates, so the plan asks it before anything
    // derived; and, being a part number, it spares the search-engine lookup
    // below exactly as a catalogue's would.
    if (clientPartNumber !== null) partNumbers.push(clientPartNumber);
  }

  // Free, no request.
  const fromBarcode = identityFromBarcode(request);
  if (fromBarcode !== null) found.set("barcode-derived", fromBarcode);

  // Authoritative, one request — when the client publishes a catalogue at all.
  if (options.clientCatalogueUrlTemplate !== null) {
    const url = options.clientCatalogueUrlTemplate.replace(
      "{sku}",
      encodeURIComponent(request.clientSku),
    );
    const read = (document: string) =>
      identityFromStructuredData({ ...request, document });
    const bought = await limit.buy(
      "search",
      url,
      undefined,
      (body) => read(body) !== null,
    );
    const { body } = bought;
    if (body === null) fetchFailed ||= bought.why === "failed";
    else {
      const fromCatalogue = read(body);
      if (fromCatalogue !== null) {
        found.set("client-catalogue", fromCatalogue);
        if (
          fromCatalogue.partNumber !== null &&
          !partNumbers.includes(fromCatalogue.partNumber)
        ) {
          partNumbers.push(fromCatalogue.partNumber);
        }
      }
    }
  }

  // Last resort, one request. Consulted when nothing authoritative produced a
  // part number — the search plan needs something to ask for.
  if (partNumbers.length === 0) {
    const url = options.searchEngineUrlTemplate.replace(
      "{query}",
      encodeURIComponent(request.barcode),
    );
    const read = (document: string) =>
      identityFromSearchResults({ ...request, document });
    const bought = await limit.buy(
      "search",
      url,
      undefined,
      (body) => read(body) !== null,
    );
    const { body } = bought;
    if (body === null) fetchFailed ||= bought.why === "failed";
    else {
      const inferred = read(body);
      if (inferred !== null) {
        found.set("search-inference", {
          partNumber: inferred.partNumber,
          brand: inferred.brand,
          title: inferred.title,
        });
        partNumbers.push(...inferred.partNumberCandidates);
        phrase = inferred.phrase;
      }
    }
  }

  return { identity: mergeIdentities(found), partNumbers, phrase, fetchFailed };
}

export async function resolveItem(
  request: ResolveRequest,
  adapter: RetailerAdapter,
  sharedFetcher: Fetcher,
  options: ResolveOptions = DEFAULT_OPTIONS,
  /** What earlier items in this run already read. Absent = a lone item. */
  memory?: ProbeMemory,
  /**
   * The run's read of the retailer's product index, where it has one. Absent
   * = a lone item, which reads the index for itself.
   */
  index?: IndexCache,
  /**
   * Whether this is the item's last attempt in the run — `runList`'s
   * after-run retry. Absent = a first attempt, which a failure here sends to
   * that retry. See `proposal` in the resolution below for the one rule it
   * changes.
   */
  lastAttempt = false,
): Promise<Resolution> {
  // 🔑 Counted as the probes happen and stamped on whatever comes back, so
  // no return below can report a figure from before its last probe.
  const tally: Tally = {
    unanswered: 0,
    unfetched: 0,
    notAResultsPage: 0,
  };
  const limit = new LookUpLimit(sharedFetcher, adapter.pacing.perLookUp);
  // 🔑 Filled as the searches are answered, and read once on the way out —
  // the same record the spelled-out fallback is decided on, so the trail and
  // that decision cannot disagree about what was answered.
  const answeredWith = new Map<string, number | null>();
  const resolution = await resolveCounted(
    { ...request, productName: withoutMarks(request.productName ?? null) },
    adapter,
    limit,
    options,
    tally,
    answeredWith,
    memory,
    index,
    lastAttempt,
  );
  const { outcome, match } = resolution;
  const brand = request.brand ?? null;
  const brandsCompared =
    match === null ||
    (!isNoBrand(brand) &&
      (!isNoBrand(match.brand) || brandAgrees(brand, match)));
  return {
    ...resolution,
    ...reportedQueries([...answeredWith.keys()], answeredWith),
    searchesUnfetched: tally.unfetched,
    searchesNotResultsPage: tally.notAResultsPage,
    probesUnanswered: tally.unanswered,
    ...(outcome !== "verified" &&
      limit.reached && { stoppedAtLimit: true as const }),
    ...(outcome !== "verified" &&
      !brandsCompared && { brandNotCompared: true as const }),
  };
}

/**
 * The client's part number without its cut end, where it is worth asking.
 *
 * 🔑 Only where the part number as given was answered with nothing, and not
 * where something names the product whole: the barcode, at a retailer that
 * answers one, or another store's part number. A name another store states as
 * a model ("My Book") does not.
 */
function trimmedQuery(
  request: ResolveRequest,
  support: QuerySupport,
  foundNothing: (query: string) => boolean,
): string | null {
  const partNumber = supplied(request.partNumber) ?? "";
  if (
    support.barcodeIsSearchable ||
    !foundNothing(partNumber) ||
    (request.knownPartNumbers ?? []).some(looksLikePartNumber)
  ) {
    return null;
  }
  const query = trimmedPartNumber(partNumber);
  return query !== null && canQuery(support, query) ? query : null;
}

/**
 * The item's part numbers without their punctuation, the client's first and then
 * another store's, where the retailer's search needs them so. None asked before.
 */
function plainQueries(
  request: ResolveRequest,
  support: QuerySupport,
  answeredWith: ReadonlyMap<string, number | null>,
): string[] {
  if (!support.partNumberPunctuationMatters) return [];
  const plain = [request.partNumber ?? "", ...(request.knownPartNumbers ?? [])]
    .map((partNumber) => plainPartNumber(partNumber.trim()))
    .filter((query) => query !== null);
  return [...new Set(plain)].filter(
    (query) =>
      canQuery(support, query) &&
      !gtinMatches(request.barcode, query) &&
      ![...answeredWith.keys()].some((asked) => sameQuery(asked, query)),
  );
}

/** The name another store's proven listing uses, as it is asked: whole, then shared. */
function namesAsked(request: ResolveRequest): string[] {
  const known = request.knownName ?? "";
  const shared = sharedName(
    known,
    request.productName ?? "",
    request.brand ?? "",
  );
  return [shortName(known), ...(shared === null ? [] : [shared])];
}

/**
 * Those worth asking: at a retailer that answers no barcode and has no product
 * index, which is looked up by that name already, and never one asked before.
 */
function nameQueries(
  request: ResolveRequest,
  adapter: RetailerAdapter,
  answeredWith: ReadonlyMap<string, number | null>,
): string[] {
  const { productIndex, querySupport } = adapter;
  if (productIndex !== null || querySupport.barcodeIsSearchable) return [];
  return namesAsked(request).filter(
    (query, i, all) =>
      lettersAndDigits(query).length >= MIN_PAGE_MODEL_CHARS &&
      canQuery(querySupport, query) &&
      ![...answeredWith.keys(), ...all.slice(0, i)].some((asked) =>
        sameQuery(asked, query),
      ),
  );
}

/**
 * The queries an item asked, as a finding reports them: `queriesTried`, and
 * the same queries with each one's count as `queryTrail`.
 *
 * 🔑 **Both lists come from one list, here**, so they always agree in length
 * and order — on every path that files a resolution, a found one, a miss, a
 * failure and a proposal alike. A count is read from `answeredWith` by the
 * query as it was ASKED, before it is held to the gateway's length: an item
 * never asks one query twice, so a query names its attempt.
 *
 * - 🔴 A query is recorded at the gateway's limit, never sent cut: a client's
 *   product name of any length is still asked as written.
 * - 🔴 At most `MAX_QUERY_ATTEMPTS_REPORTED` of each, the first ones, which
 *   are the plan's most specific: one past the gateway's cap refuses the batch
 *   the finding rides in.
 */
export function reportedQueries(
  tried: readonly string[],
  answeredWith: ReadonlyMap<string, number | null>,
): Pick<Resolution, "queriesTried" | "queryTrail"> {
  const kept = tried.slice(0, MAX_QUERY_ATTEMPTS_REPORTED);
  return {
    queriesTried: kept.map((q) => boundText(q, MAX_QUERY_LENGTH)),
    queryTrail: kept.map((q) => ({
      query: boundText(q, MAX_QUERY_LENGTH),
      candidateCount: answeredWith.get(q) ?? null,
    })),
  };
}

/**
 * A resolution before its queries are reported: `resolveItem` adds the trail,
 * from `queriesTried`, on the way out.
 */
type Counted = Omit<Resolution, "queryTrail">;

/** What was counted for one item, whichever return it ends at. */
interface Tally {
  /** How many probes answered nothing. */
  unanswered: number;
  /**
   * 🔴 **How many searches the retailer did NOT answer, and why.** A miss is a
   * fact about the retailer only when the retailer answered every search the
   * item asked. On 2026-10-22 an expired proxy credential made a production
   * run fetch nothing: every search here was dropped with a bare `continue`,
   * the empty pool returned a clean `not-found`, and the gateway filed all 227
   * items `not_carried` — "the retailer does not stock this", on the strength
   * of zero pages. `establishIdentity` already kept this rule; the search step
   * did not.
   */
  unfetched: number;
  notAResultsPage: number;
}

async function resolveCounted(
  request: ResolveRequest,
  adapter: RetailerAdapter,
  limit: LookUpLimit,
  options: ResolveOptions,
  tally: Tally,
  /**
   * Every query asked, in order, and how many listings it was ANSWERED with —
   * a results page the retailer served, or the product index read for this
   * item. `null` where the fetch failed or another page came back.
   */
  answeredWith: Map<string, number | null>,
  memory?: ProbeMemory,
  index?: IndexCache,
  lastAttempt = false,
): Promise<Counted> {
  // 🔴 **Every `requests` below used to be `liveRequestCount - startedAt` on
  // the fetcher this was handed — and that is not an attribution.** `runList`
  // runs three of these concurrently by default over ONE fetcher, so each
  // item's delta absorbed its peers': measured 117 against a true 58 at
  // concurrency 3, and 171 against 62 on a live queue run. A meter counts only
  // its own calls, so two of them over one fetcher cannot see each other.
  //
  // ⚠️ Metered by `limit` rather than only in `runList`, because an item is
  // resolved directly — by the 53-row exit-criterion spec among others — and a
  // caller passing a shared fetcher must not have to know to wrap it.
  // Double-wrapping is harmless: each level counts the calls made through it.
  const base = {
    barcode: request.barcode,
    clientSku: request.clientSku,
    candidatesSeen: 0,
    probes: 0,
    match: null,
    alternatives: [],
    failure: null,
    searchesUnfetched: 0,
    searchesNotResultsPage: 0,
    probesUnanswered: 0,
  };

  // Gather across every attempt into one pool, then rank globally.
  //
  // Ranking per attempt burned the probe budget on a weak early query's top
  // hits while a later, better query never got probed at all — the handover
  // records that as a real defect it had to fix.
  const pool = new Map<string, ParsedCandidate>();
  const tried: string[] = [];
  /** Those the limit kept it from asking: their words still say what it is. */
  const pastTheLimit: string[] = [];
  let candidatesSeen = 0;
  /**
   * Listings whose own page said the retailer no longer sells them, by url
   * (`RetailerAdapter.isNoLongerSoldPage`), in this look-up or the first try.
   *
   * 🔴 **Ruled out, not unread**: out of the pool, never probed again, never
   * the best, an alternative, a proposal or a price — and never counted as a
   * probe nobody answered, so an item with nothing else is a clean miss.
   */
  const noLongerSold = new Set<string>();
  const stillSold = ({ candidate }: { candidate: ParsedCandidate }): boolean =>
    !noLongerSold.has(candidate.url) &&
    memory?.get(ownKey(candidate))?.page !== "gone";
  /**
   * What a barcode search that can answer with unrelated listings returned,
   * where it proved nothing, set aside until the item's part numbers are known.
   *
   * 🔴 **Out of the pool, not merely ranked low.** Left in it, Amazon's 48
   * stood ahead of what the part-number search found and took all the item's
   * probes. See `QuerySupport.barcodeAnswersMayBeUnrelated`.
   */
  let setAside: readonly ParsedCandidate[] = [];
  /** Whether a second-hand one of them agreed, and waits for the new ones. */
  let setAsideAgreed = false;

  /** What `admit` kept out: a listing at an address that is never opened. */
  const unopenable: ParsedCandidate[] = [];

  /**
   * Add a found listing to the pool, the first finding of it winning.
   *
   * 🔴 **The check before every probe, and every proposal: a listing off the
   * competitor's own hosts never enters the pool** (security finding 5). Its
   * url came from a page the competitor controls; probing it would send the
   * paid proxy somewhere that is not the retailer, and proposing it would
   * persist that link for every reviewer. Every probe and every match is
   * drawn from this pool, so nothing past here can reach one.
   */
  const admit = (candidate: ParsedCandidate): void => {
    if (!isOwnHostUrl(candidate.url, adapter.hosts)) {
      unopenable.push(candidate);
      return;
    }
    // A listing its own page said is no longer sold is not found again.
    if (noLongerSold.has(candidate.url)) return;
    if (!pool.has(candidate.itemId)) pool.set(candidate.itemId, candidate);
  };

  /** What each query was answered with, so none is asked twice. */
  const answers = new Map<string, readonly ParsedCandidate[] | null>();
  /**
   * Ask the retailer one query: the listings it answers with, or `null` where
   * the fetch failed or the body is not a results page, each tallied as
   * unanswered — and where it is past the limit, which is a query not asked.
   *
   * 🔴 Look-alikes only (`RetailerAdapter.isLookAlikesOnly`) for the client's own
   * part number is asked once more at the same address, and repeated is nothing.
   */
  const ask = async (
    query: string,
    isOwnPartNumber = false,
  ): Promise<readonly ParsedCandidate[] | null> => {
    const held = answers.get(query);
    if (held !== undefined) return held;
    const isUnsure = (page: string): boolean =>
      isOwnPartNumber && adapter.isLookAlikesOnly?.(page) === true;
    // A robot check or an error page is no more an answer than a failed
    // fetch. The adapter says which it got; it never guesses `[]`.
    const read = (page: string): readonly ParsedCandidate[] | null =>
      isUnsure(page) ? null : adapter.parseSearchResults(page);
    const askOnce = () =>
      limit.buy(
        "search",
        adapter.buildSearchUrl(query),
        adapter.fetchProfile,
        (page) => read(page) !== null,
      );

    const bought = await askOnce();
    let candidates: readonly ParsedCandidate[] | null = null;
    if (bought.body === null) {
      if (bought.why === "past the limit") return null;
      tally.unfetched++;
    } else if (isUnsure(bought.body)) {
      const { body } = await askOnce();
      candidates = (body === null ? null : read(body)) ?? [];
    } else {
      candidates = read(bought.body);
      if (candidates === null) tally.notAResultsPage++;
    }
    candidatesSeen += candidates?.length ?? 0;
    answeredWith.set(query, candidates?.length ?? null);
    answers.set(query, candidates);
    return candidates;
  };
  /** Asked, and answered with nothing. */
  const foundNothing = (query: string): boolean =>
    answeredWith.get(query) === 0;
  /** Ask one of the client's own queries, adding what it answers to the pool. */
  const search = async (
    query: string,
    isOwnPartNumber = false,
  ): Promise<boolean> => {
    const candidates = await ask(query, isOwnPartNumber);
    if (!answers.has(query)) return false; // past the limit
    tried.push(query);
    for (const candidate of candidates ?? []) admit(candidate);
    return candidates !== null;
  };

  let probes = 0;
  /**
   * What each probe learned, keyed by url.
   *
   * 🔑 Recorded as the loop goes rather than reconstructed afterwards: an
   * alternative nobody opened and one opened to find no barcode are
   * different facts, and only the loop knows which is which. Reconstructing
   * it from `probes` and the ranking order would be a guess that looks like
   * a record.
   */
  const probeOutcomes = new Map<string, ProbeOutcome>();
  /**
   * Every url probed for this item, and every barcode it published — `null`
   * where the page could not be had, was not a product page, or said the
   * listing is no longer sold. 🔑 So a listing the barcode stage
   * already opened is never bought again by the probes after identity.
   */
  const probed = new Map<string, readonly string[] | null>();
  /**
   * What each product page this item bought says, by url — where the
   * evidence's price and stock come from. 🔑 The page that proved a pairing
   * is fresher than the search result that found it, and for a retailer
   * whose search shows no price it is the only source.
   */
  const pages = new Map<string, ParsedProduct>();
  /**
   * What the pages opened for words that are not the client's own say, by url:
   * `null` where nobody read one. See `askApart`.
   */
  const openedApart = new Map<string, ParsedProduct | "gone" | null>();

  /** The new listings whose page could not be read when last asked for. */
  const unreadNew = new Set<string>();
  /** The same, of those opened for words that are not the client's own. */
  const unreadApart = new Set<string>();
  /** Where every page read for this item is kept, for its own retry. */
  const ownKey = ({ itemId }: ParsedCandidate): string =>
    `${request.barcode} ${itemId}`;
  /** What this run read on a listing's page, as far as this item may know. */
  const rememberedOf = (candidate: ParsedCandidate) =>
    memory?.get(candidate.itemId) ?? memory?.get(ownKey(candidate));

  /**
   * Second-hand by what its search result says, or its page, read for this item
   * or for an earlier one. 🔴 The one test of it: every choice below, and the
   * evidence's price, asks this.
   */
  const isSecondHand = (candidate: ParsedCandidate): boolean => {
    const apart = openedApart.get(candidate.url) ?? null;
    const page = pages.get(candidate.url) ?? (apart === "gone" ? null : apart);
    return (
      isNotNew(candidate) ||
      (page !== null && isNotNew(page)) ||
      rememberedOf(candidate)?.secondHand === true
    );
  };
  /**
   * The same listings, the new ones before the second-hand, else in their order.
   *
   * 🔴 Best Buy and Amazon list a refurbished copy under the new product's own
   * barcode, so the new listing's page is the one to ask first.
   */
  const newFirst = (
    ranked: readonly { candidate: ParsedCandidate; score: number }[],
  ): { candidate: ParsedCandidate; score: number }[] =>
    [...ranked].sort(
      (a, b) =>
        Number(isSecondHand(a.candidate)) - Number(isSecondHand(b.candidate)),
    );
  /** What a reviewer sees of a listing, from what is known of its page. */
  const evidenceOf = (
    entry: { candidate: ParsedCandidate; score: number },
    retailerBarcode: string | null,
    outcome: "verified" | "unverifiable" | "unconfirmed",
  ): ResolutionEvidence =>
    evidence(
      entry.candidate,
      entry.score,
      retailerBarcode,
      pages.get(entry.candidate.url),
      outcome,
      isSecondHand(entry.candidate),
      pages.get(entry.candidate.url)?.model ??
        rememberedOf(entry.candidate)?.model ??
        null,
    );
  /** Keep what a page said, for this item's retry and maybe the whole run. */
  const keep = (
    candidate: ParsedCandidate,
    page: ParsedProduct | "gone",
    secondHand: boolean,
    forTheRun: boolean,
  ): void => {
    for (const key of [
      ownKey(candidate),
      ...(forTheRun ? [candidate.itemId] : []),
    ])
      memory?.remember(
        key,
        page === "gone" ? [] : barcodesOn(page),
        secondHand,
        page === "gone" ? null : page.model,
        page,
      );
  };
  /**
   * The page of a listing that need not be bought again, or `null`: one this
   * item read, or one the run read another barcode on.
   */
  const readBefore = (
    candidate: ParsedCandidate,
  ): ParsedProduct | "gone" | null => {
    const own = memory?.get(ownKey(candidate))?.page ?? null;
    if (own !== null) return own;
    const { barcodes = [], page = null } = memory?.get(candidate.itemId) ?? {};
    return barcodes.length > 0 && agreeingIn(barcodes) === null ? page : null;
  };
  /**
   * Read every barcode one listing's page publishes, buying the page unless
   * it was read already (`readBefore`). Past the limit nothing is recorded of
   * it.
   */
  const probe = async (
    candidate: ParsedCandidate,
  ): Promise<readonly string[] | null> => {
    const held = openedApart.get(candidate.url) ?? readBefore(candidate);
    const product = held ?? (await readListing(limit, adapter, candidate.url));
    if (product === "unopened") return null;
    if (held === null) probes++;
    // What an earlier ask left is settled by this one.
    unreadNew.delete(candidate.url);
    unreadApart.delete(candidate.url);
    const unread = (): null => {
      tally.unanswered++;
      probed.set(candidate.url, null);
      if (!isSecondHand(candidate)) unreadNew.add(candidate.url);
      return null;
    };
    // 🔑 The retailer's own page saying it no longer sells the listing
    // answers the probe: the listing is ruled out. See `noLongerSold`.
    if (product === "gone") {
      keep(candidate, product, false, false);
      noLongerSold.add(candidate.url);
      pool.delete(candidate.itemId);
      probed.set(candidate.url, null);
      return null;
    }
    // 🔴 Not fetched, or not a product page: an unanswered probe either way,
    // never "publishes no barcode". Nothing is remembered, because nothing
    // was learned about the listing.
    if (product === null) return unread();
    probeOutcomes.set(candidate.url, {
      retailerBarcode: product.barcode,
    });
    pages.set(candidate.url, product);

    const published = barcodesOn(product);
    // Learned once, available to every later item in this run.
    keep(candidate, product, isNotNew(product), true);
    probed.set(candidate.url, published);
    return published;
  };

  /**
   * Count the store's own listings at an address this build never opens as pages
   * nobody read. 🔴 Any may be the item, so a miss over one is a failure, never
   * "not carried". Nothing is bought for it.
   */
  const countUnopenable = (listings: readonly ParsedCandidate[]): void => {
    for (const { url } of listings) {
      if (probed.has(url) || !isOwnButNotPlain(url, adapter.hosts)) continue;
      probes++;
      tally.unanswered++;
      probed.set(url, null);
    }
  };

  const agreeingIn = (published: readonly string[]): string | null =>
    published.find((value) => gtinMatches(request.barcode, value)) ?? null;

  /**
   * What this run already read off a listing in `ranked` that agrees with the
   * client's barcode — the first such listing, or `null`.
   *
   * 🔑 **Before spending anything: has this run already read a barcode off one
   * of these listings?** A probe made for an earlier item answers this one for
   * free, and it answers it with the retailer's own published value rather
   * than with a guess about ranking.
   *
   * ⚠️ **The whole pool, not the probe budget.** The budget is exactly what
   * went wrong — the verifying listing sat outside it — so consulting only the
   * first few entries would reproduce the defect in the fix.
   *
   * 🔴 Only an AGREEING value returns. A remembered barcode that disagrees is
   * left to the probe loop, which reports it as the disagreement it is, from
   * the page as it was read; promoting it here would turn one item's evidence
   * into another item's false pairing.
   */
  const rememberedAgreement = (
    ranked: readonly { candidate: ParsedCandidate; score: number }[],
  ): {
    entry: { candidate: ParsedCandidate; score: number };
    known: string;
  } | null => {
    for (const entry of ranked) {
      const remembered = rememberedOf(entry.candidate);
      if (remembered === undefined) continue;
      const known = agreeingIn(remembered.barcodes);
      if (known !== null) return { entry, known };
    }
    return null;
  };

  // ── The barcode first, where the retailer answers one ─────────────────
  //
  // 🔑 **Before identity, because a hit makes identity unnecessary.** The
  // barcode names exactly this product, so a listing found by it and
  // publishing it is proven by the value that found it — and the client
  // catalogue page or search-engine lookup identity costs is never bought.
  //
  // ⚠️ **A miss carries forward rather than starting over.** The pool, the
  // probes made and the answered/unanswered tally all feed the normal path
  // below, which skips the barcode query because it has been asked: a 0-result
  // answer is an answered search, and a refused one stays unanswered.
  //
  // Where the retailer cannot search a barcode, `barcodeQuery` is `null`,
  // nothing here runs, and every path below is what it always was.
  const firstQuery = barcodeQuery(request.barcode, adapter.querySupport);
  if (firstQuery !== null && canQuery(adapter.querySupport, firstQuery)) {
    await search(firstQuery);
    if (pool.size > 0) {
      const stageInput = {
        partNumbers: [],
        brand: null,
        barcode: request.barcode,
        queryTokens: tokenise(tried),
      };
      const stageRanked = newFirst(
        probeOrder(rankCandidates([...pool.values()], stageInput)),
      );
      // Nothing was bought to establish what the item is: the barcode proved
      // the pairing, so no identity is claimed.
      const proven = (
        entry: { candidate: ParsedCandidate; score: number },
        agreeing: string,
        probedSoFar: ReadonlyMap<string, ProbeOutcome>,
      ): Counted => ({
        ...base,
        outcome: "verified",
        identity: null,
        queriesTried: tried,
        candidatesSeen,
        probes,
        requests: limit.requests,
        match: evidenceOf(entry, agreeing, "verified"),
        alternatives: alternativesFor({
          ranked: stageRanked.filter(stillSold),
          chosen: entry.candidate,
          probed: probedSoFar,
          scoreInput: stageInput,
          isSecondHand,
        }),
      });

      const remembered = rememberedAgreement(stageRanked);
      if (remembered !== null && !isSecondHand(remembered.entry.candidate)) {
        return proven(
          remembered.entry,
          remembered.known,
          new Map([
            [
              remembered.entry.candidate.url,
              { retailerBarcode: remembered.known },
            ],
          ]),
        );
      }
      /** A second-hand listing that agrees: see `secondHandFailure`. */
      let fallback = remembered;
      // 🔴 A result the retailer marked as a partial or look-alike answer
      // to the barcode is not the barcode's product: never opened here.
      const openable = stageRanked.filter((e) => !e.candidate.partialMatch);
      const fresh = openable
        .filter((e) => !isSecondHand(e.candidate))
        .slice(0, BARCODE_STAGE_PROBES);
      // 🔴 The pages the new ones left, and one where they left none: a product
      // sold only second-hand was not found behind two unrelated new listings.
      const secondHand = openable
        .filter((e) => isSecondHand(e.candidate))
        .slice(0, Math.max(1, BARCODE_STAGE_PROBES - fresh.length));
      for (const entry of [...fresh, ...secondHand]) {
        // One is enough: another second-hand listing proves nothing more.
        if (fallback !== null && isSecondHand(entry.candidate)) continue;
        const published = await probe(entry.candidate);
        const agreeing = published === null ? null : agreeingIn(published);
        if (agreeing === null) continue;
        if (!isSecondHand(entry.candidate))
          return proven(entry, agreeing, probeOutcomes);
        fallback ??= { entry, known: agreeing };
      }
      // 🔴 Where the stage had no page left for a new listing, or could not read
      // one, the client's own words are asked first: they can find the item new.
      const everyNewOpened = stageRanked.every(
        ({ candidate }) =>
          candidate.partialMatch ||
          isSecondHand(candidate) ||
          probed.has(candidate.url),
      );
      if (fallback !== null && everyNewOpened && unreadNew.size === 0)
        return proven(fallback.entry, fallback.known, probeOutcomes);
      if (adapter.querySupport.barcodeAnswersMayBeUnrelated === true) {
        setAside = [...pool.values()];
        setAsideAgreed = fallback !== null;
        pool.clear();
      }
    }
  }

  /**
   * Where this retailer lists what it sells instead of answering a search,
   * read BEFORE the item is identified.
   *
   * 🔴 **An index that cannot be read makes every item a failure, so it is
   * read before anything else is bought for the item.** Read after identity,
   * a failed index cost each item its client catalogue page — and the retry
   * at the end of the run bought that page a second time — for an answer the
   * index read alone had already settled. The read is run-scoped and
   * single-flight, so reading it first costs a working index nothing.
   */
  const productIndex = adapter.productIndex;
  let indexEntries: readonly ProductIndexEntry[] = [];
  /** What the index offers for a query, recorded under `lookup`. */
  const lookUp = (
    lookup: string,
    query: ProductIndexQuery,
  ): readonly ParsedCandidate[] => {
    const found = productIndex?.candidates(indexEntries, query) ?? [];
    // The index was read, so the lookup was answered — with these entries.
    answeredWith.set(lookup, found.length);
    answers.set(lookup, found);
    candidatesSeen += found.length;
    return found;
  };
  if (productIndex !== null) {
    const read = await limit.readIndex(
      index ?? createIndexCache(productIndex, adapter.fetchProfile),
    );
    if (read.kind === "failed") {
      return {
        ...base,
        outcome: "not-found",
        // Nothing was bought to identify it, and nothing was looked up.
        identity: null,
        queriesTried: tried,
        candidatesSeen,
        probes,
        requests: limit.requests,
        failure:
          `the retailer's product index could not be read, so this item was ` +
          `never looked up in it: ${read.reason}`,
      };
    }
    indexEntries = read.entries;
  }

  // ── Words that are not the client's own, asked apart from its path ────
  /** A second-hand listing that agrees, where the item is otherwise not found. */
  let secondHandApart: {
    candidate: ParsedCandidate;
    page: ParsedProduct | undefined;
    agreeing: string;
  } | null = null;
  /** A listing for a person, where the item is otherwise a miss. */
  let forAPerson: { candidate: ParsedCandidate; page: ParsedProduct } | null =
    null;
  /**
   * What the part numbers without their punctuation, and another store's name
   * and its shared words, left unanswered, of `tally`.
   */
  let askedLastUnheard: Tally = {
    unanswered: 0,
    unfetched: 0,
    notAResultsPage: 0,
  };
  /** What a reviewer sees of a listing found by them. The item ends on it. */
  const evidenceApart = (
    candidate: ParsedCandidate,
    page: ParsedProduct | undefined,
    agreeing: string | null,
  ): ResolutionEvidence => {
    if (page !== undefined) pages.set(candidate.url, page);
    const score = scoreCandidate({
      candidate,
      partNumbers: [],
      brand: supplied(request.brand),
      barcode: request.barcode,
      queryTokens: [],
    });
    const outcome = agreeing === null ? "unverifiable" : "verified";
    return evidenceOf({ candidate, score }, agreeing, outcome);
  };
  /**
   * Look for the item by words that are not the client's own, and return the
   * listing a barcode proves, or `null`.
   *
   * 🔴 **Nothing found here reaches the client's own path**: not its pool, its
   * ranking, or what the run remembers for other items, but a page that says it
   * is second-hand. So an item that path proves is proven still, whatever these
   * words find. Ranked among the client's own (2026-12-24), a family name's
   * siblings took the pages of the item itself. A page read here is not bought
   * again where that path finds the listing too, nor by the item's own retry
   * (`readBefore`).
   *
   * 🔴 **Proof is what it always is**: a barcode the retailer's own page
   * publishes, on a listing that is new and still sold. Short of that these
   * words change nothing but an item not found: a second-hand listing that
   * agrees is the item, once no new listing's page is left unread and every
   * search was answered (the lead, 2026-12-24);
   * one of them that nobody answered makes a miss a failure; and
   * a listing of the item's brand that states exactly what was asked for, and
   * publishes no barcode, goes to a person. With no brand from the client, only
   * one stating their own distinctive part number (`isUniquePartNumber`).
   *
   * `APART_PAGES` pages at most: the first listing of each answer that states
   * what was asked for, before the next question; then the others that do;
   * then the rest; and the second-hand ones last. Of those that do, the
   * retailer's own offers come first, a marketplace one carrying its seller's
   * barcode; else the retailer's order. Asked by a name, each question has
   * `NAME_PAGES` of its own, where the limit leaves them, and spends them before
   * the next is asked; "the rest" are those whose title holds half of the name, best first
   * (`listingsNamed`). One read before (`readBefore`) costs none of them.
   */
  const askApart = async (
    queries: readonly string[],
    /** Whether a model the retailer states is what was asked for. */
    isAskedFor: (model: string) => boolean,
    /** The name the query is made of, where it is one. */
    name: string | null = null,
    /** Which of the listings that do not state it are worth a page. */
    isWorthAPage: (candidate: ParsedCandidate) => boolean = () => true,
  ): Promise<ResolutionEvidence | null> => {
    const brand = supplied(request.brand);
    const isExact = (candidate: ParsedCandidate): boolean =>
      isAskedFor(normalisePageModel(candidate.model ?? "")) &&
      brandAgrees(brand, candidate);
    const exactOf = (listings: readonly ParsedCandidate[]) =>
      listings
        .filter(isExact)
        .sort(
          (a, b) =>
            Number(b.isFirstParty === true) - Number(a.isFirstParty === true),
        );
    let pagesLeft = name === null ? APART_PAGES : NAME_PAGES;
    const provenAmong = async (
      listings: readonly ParsedCandidate[],
    ): Promise<ResolutionEvidence | null> => {
      for (const candidate of listings) {
        const { url } = candidate;
        // One is enough: another second-hand listing proves nothing more.
        if (secondHandApart !== null && isSecondHand(candidate)) continue;
        const known = agreeingIn(rememberedOf(candidate)?.barcodes ?? []);
        let page = pages.get(url);
        if (known === null && page === undefined) {
          if (probed.has(url) || openedApart.has(url)) continue;
          // 🔴 One read before is opened all the same, for nothing: passed over,
          // a retry filed "not carried" of a listing its first try had read.
          const held = readBefore(candidate);
          if (held === null && pagesLeft === 0) continue;
          const read = held ?? (await readListing(limit, adapter, url));
          if (read === "unopened") continue;
          openedApart.set(url, read);
          if (held === null) {
            pagesLeft--;
            probes++;
          }
          // 🔑 A second-hand page is a fallback at most, so every item of the
          // run may know it; a new one is remembered for this item alone.
          if (read !== null) {
            const used = read !== "gone" && isSecondHand(candidate);
            keep(candidate, read, used, used);
          }
          if (read === null) {
            tally.unanswered++;
            if (!isSecondHand(candidate)) unreadApart.add(url);
          }
          // Ruled out for the client's path too, and never an alternative.
          if (read === "gone") noLongerSold.add(url);
          if (read === null || read === "gone") continue;
          page = read;
        }
        const published = page === undefined ? [] : barcodesOn(page);
        const agreeing = known ?? agreeingIn(published);
        if (agreeing !== null) {
          if (!isSecondHand(candidate))
            return evidenceApart(candidate, page, agreeing);
          secondHandApart = { candidate, page, agreeing };
          continue;
        }
        if (page === undefined || isSecondHand(candidate)) continue;
        // The page's own word for its model, else its card's.
        const model =
          supplied(normalisePageModel(page.model ?? "")) ??
          normalisePageModel(candidate.model ?? "");
        if (
          published.length === 0 &&
          (brand === null
            ? isUniquePartNumber(model, request.partNumber ?? "")
            : brandAgrees(brand, candidate)) &&
          looksLikePartNumber(model) &&
          isAskedFor(model)
        ) {
          forAPerson ??= { candidate: { ...candidate, model }, page };
        }
      }
      return null;
    };

    const provenInOrder = (listings: readonly ParsedCandidate[]) => {
      const rest = listings.filter((c) => !isExact(c) && isWorthAPage(c));
      const ordered = [
        ...exactOf(listings),
        ...(name === null ? rest : listingsNamed(name, brand, rest)),
      ];
      return provenAmong([
        ...ordered.filter((c) => !isSecondHand(c)),
        ...ordered.filter(isSecondHand),
      ]);
    };

    const found: ParsedCandidate[] = [];
    for (const query of queries) {
      const answer =
        productIndex === null
          ? await ask(query)
          : lookUp(`index:${query}`, {
              brand,
              partNumbers: [],
              productName: query,
            });
      countUnopenable(exactOf(answer ?? []));
      const openable = (answer ?? []).filter(
        (candidate) =>
          isOwnHostUrl(candidate.url, adapter.hosts) &&
          (!candidate.partialMatch || isExact(candidate)),
      );
      const proven = await provenAmong(
        exactOf(openable.filter((c) => !isSecondHand(c))).slice(0, 1),
      );
      if (proven !== null) return proven;
      if (name === null) {
        found.push(...openable);
        continue;
      }
      const named = await provenInOrder(openable);
      if (named !== null) return named;
      pagesLeft = NAME_PAGES;
    }
    return provenInOrder(found);
  };

  // 🔑 **What another store proved, before identity, as the barcode is**: a
  // listing proven by it spares the item everything below.
  const known = await askApart(
    knownQueries(request, adapter),
    (model) =>
      pageModelNames(model, request.knownPartNumbers ?? []) === "exact",
  );
  if (known !== null) {
    return {
      ...base,
      outcome: "verified",
      identity: null,
      queriesTried: tried,
      candidatesSeen,
      probes,
      requests: limit.requests,
      match: known,
    };
  }

  const { identity, partNumbers, phrase, fetchFailed } =
    await establishIdentity(request, limit, options);
  const itemBrand = identity?.brand ?? null;

  /**
   * 🔴 **And a miss needs the item identified, where identifying it failed.**
   * With no part number known because a source could not be FETCHED, the plan
   * asks only what needs none — the barcode, the client's name — and every
   * part-number search is skipped. Each of those can be answered and the miss
   * still rest on less than the plan meant to ask: a barcode search finds
   * only a listing published under that barcode, and the part-number route is
   * the plan's answer for one published under another. Best Buy answers a
   * barcode with nothing for 9 of the 20 sampled rows, and a run that then
   * cannot identify the item would have filed all 9 as not carried.
   */
  //
  // ⚠️ For a lookup in a product index the brand is what an item is found
  // by, so an identity that could not be fetched leaves a miss resting on the
  // name alone.
  const identityUnfetched =
    fetchFailed &&
    (productIndex === null ? partNumbers.length === 0 : itemBrand === null);

  /**
   * Whether a new listing may exist that nobody saw: a page unread, a search
   * unanswered, or one never asked because identifying the item failed. A
   * second-hand listing settles nothing until then.
   */
  const newMayBeUnseen = (): boolean =>
    identityUnfetched ||
    unreadNew.size + unreadApart.size > 0 ||
    tally.unfetched + tally.notAResultsPage > 0;
  /**
   * Or one the item's own searches found, left unopened by the limit. 🔑 Until
   * the retry, which buys no page this one read: what that leaves goes to the
   * new listings. After it, no more.
   * Never one of `setAside`: up to 48, mostly other products, more than a retry
   * could open.
   */
  const newLeftUnopened = (): boolean =>
    !lastAttempt &&
    [...pool.values()].some(
      (candidate) =>
        isCandidate(candidate) &&
        !probed.has(candidate.url) &&
        !isSecondHand(candidate) &&
        !setAside.includes(candidate),
    );
  /** Why a second-hand listing that agrees is not the item yet. */
  const onlySecondHand = (why: string): string =>
    `only a second-hand listing's barcode agrees, and a new listing may ` +
    `be unseen: ${why}`;

  /**
   * The item not found — or verified, with no price, on the second-hand listing
   * `askApart` found to agree, once no new listing may be unseen.
   */
  const notFound = (failure: string | null): Counted => {
    const found = {
      ...base,
      identity,
      queriesTried: tried,
      candidatesSeen,
      probes,
      requests: limit.requests,
    };
    if (secondHandApart !== null && newLeftUnopened()) {
      failure ??= onlySecondHand("its page was not opened");
      return { ...found, outcome: "not-found", failure };
    }
    if (secondHandApart === null || newMayBeUnseen())
      return { ...found, outcome: "not-found", failure };
    const { candidate, page, agreeing } = secondHandApart;
    const match = evidenceApart(candidate, page, agreeing);
    return { ...found, outcome: "verified", match };
  };

  // Back in on part-number evidence: its card's, or the model its page states.
  for (const candidate of setAside) {
    const model = pages.get(candidate.url)?.model ?? "";
    if (
      pageModelNames(model, partNumbers) !== null ||
      hasPartNumberEvidence({
        candidate,
        partNumbers,
        brand: itemBrand,
        barcode: request.barcode,
        queryTokens: [],
      })
    ) {
      admit(candidate);
    }
  }

  /**
   * Whether a listing found by searching is a candidate for this item at all.
   *
   * 🔴 **Where a part number names a product only with its brand**, a listing
   * needs part-number evidence AND a brand that agrees with the item's — the
   * rule that keeps a C2G cable sharing an Allsop wrist rest's MFR # from
   * being probed, or proposed. Everywhere else every listing found is one, as
   * it always was. See `QuerySupport.partNumberNeedsBrand`.
   */
  const isCandidate = (candidate: ParsedCandidate): boolean =>
    !adapter.querySupport.partNumberNeedsBrand ||
    (namesThePartNumber({
      candidate,
      partNumbers,
      brand: itemBrand,
      barcode: request.barcode,
      queryTokens: [],
    }) &&
      brandAgrees(itemBrand, candidate));

  /**
   * 🔑 **Candidates from the index, then the same probes and the same
   * proof.** Nothing below the gathering step knows where a candidate came
   * from: it is probed, and verified only by a barcode its own page states.
   */
  if (productIndex !== null) {
    const productName = request.productName ?? identity?.title ?? null;
    if (itemBrand === null && productName === null) {
      // The index path's twin of an empty query plan, and the same rule: a
      // failure, never a clean miss, because nothing was looked up.
      return notFound(
        fetchFailed
          ? `could not establish what this item is: a source needed to ` +
              `identify it could not be fetched, so it was never looked up in ` +
              `the retailer's product index`
          : `neither a brand nor a name could be found for this item, and ` +
              `the retailer is looked up by one or the other in its product ` +
              `index, so it was never looked up`,
      );
    }
    const lookup = `index:${itemBrand ?? productName}`;
    tried.push(lookup);
    const found = lookUp(lookup, {
      brand: itemBrand,
      partNumbers,
      productName,
    });
    for (const candidate of found) admit(candidate);
  } else {
    const { queries, askedOnlyIfEmpty } = planSearch(
      {
        barcode: request.barcode,
        brand: identity?.brand ?? null,
        partNumbers,
        clientPartNumber: supplied(request.partNumber),
        phrase,
        productName: request.productName ?? null,
      },
      adapter.querySupport,
    );

    // Another store's name, where it is asked, is asked further down.
    if (
      queries.length === 0 &&
      nameQueries(request, adapter, answeredWith).length === 0
    ) {
      // 🔴 **This returned a clean `not-found` with no `failure`, and the
      // gateway maps that to item state `not_carried` — which its own constants
      // define as "the competitor GENUINELY does not stock the item, which is
      // real assortment information".** Nothing had been searched. A live queue
      // run on 2026-09-11 filed 3 of 10 items that way, each noted "0
      // candidate(s) across 0 query attempt(s)": the run's own words admitted
      // nobody looked while the state it filed said the retailer does not carry
      // it.
      //
      // 🔑 **`runList` already guards the identical hazard on the throwing
      // route**, and says so in as many words: "never as a clean miss, which
      // would report 'this retailer does not carry it' for an item nobody
      // managed to look up." This is that case on the route that does not throw.
      //
      // ⚠️ **Two different reasons land here and the note distinguishes them**,
      // because one is ours and one is the item's. A fetch that failed is a
      // transient proxy or network problem and the run should be retried; an
      // item with nothing derivable will never resolve however often it is
      // retried, and somebody has to add a part number to the list.
      //
      // ⚠️ This changes what the customer is TOLD, not what gets bought: the
      // gateway re-attempts on `state <> 'approved'`, so `error` and
      // `not_carried` are retried identically.
      //
      // ⚠️ Unreachable after a barcode search: the plan puts that same query
      // first, so a plan that asked it is never empty.
      const asked =
        answeredWith.size === 0
          ? `no search was attempted`
          : `it was searched only by the part numbers other stores use ` +
            `(${answeredWith.size} search(es))`;
      return notFound(
        fetchFailed
          ? `could not establish what this item is: a source needed to identify ` +
              `it could not be fetched, so ${asked}`
          : `no searchable identity could be derived for this item and the ` +
              `retailer does not accept a barcode search, so ${asked}`,
      );
    }

    // The client's own part number, bare and with the brand, as the plan asks
    // it: never the barcode in another width, which a store answers reliably.
    const own = supplied(request.partNumber);
    const ownQueries =
      own === null || gtinMatches(request.barcode, own)
        ? []
        : [own, `${itemBrand ?? ""} ${own}`];
    // 🔴 There, only the item's own part number under the client's brand ends the
    // plan: a SteelSeries headset and an Uttermost lamp are both 61606. The limit
    // caps what that costs.
    const asksItAll =
      adapter.querySupport.partNumberAnswersMayBeUnrelated === true;
    const clientBrand = request.brand ?? "";
    const mayEndIt = (candidate: ParsedCandidate): boolean =>
      isCandidate(candidate) &&
      (!asksItAll ||
        (brandWord(clientBrand) !== "" && brandAgrees(clientBrand, candidate)));
    for (const query of queries) {
      if (!canQuery(adapter.querySupport, query)) continue;
      // The barcode stage's query has been asked; never twice.
      if (tried.includes(query)) continue;
      // 🔑 A fallback is bought only when the query it stands behind was
      // answered with an empty results page — the client's name spelled out,
      // after the name as written found nothing.
      const opener = askedOnlyIfEmpty.get(query);
      if (opener !== undefined && !foundNothing(opener)) continue;
      if (!(await search(query, ownQueries.includes(query)))) {
        if (!answers.has(query)) pastTheLimit.push(query);
        continue;
      }

      if (
        hasConclusiveCandidate(
          [...pool.values()].filter(mayEndIt),
          partNumbers,
          asksItAll ? null : request.barcode,
        )
      ) {
        break;
      }
      // A runaway generic query.
      if (!asksItAll && pool.size > options.candidateFlood * 4) break;
    }
  }

  // 🔴 A second-hand one agreed, so the new ones beside it have the pages the
  // searches' own results leave, and it is proven only after them.
  if (setAsideAgreed) for (const candidate of setAside) admit(candidate);

  /**
   * 🔴 **A miss needs EVERY search answered, not any.** The plan asks its most
   * specific query first and its vaguest last, so "one answered" would let a
   * throttled exact-part-number search be outvoted by an empty answer to a
   * vague phrase — "the retailer does not carry this", resting on the search
   * least able to say so. Every return below that reports a miss consults
   * this; a finding never does, because a listing found is found.
   *
   * The counts go in the words so a run's record says whether to fix a
   * credential or wait out a block.
   */
  /**
   * Why a miss here is not a finding, or `null` where it is one.
   *
   * 🔴 **A function, read at the moment of the miss**, because the probes it
   * counts happen after this is declared: a value computed here would say
   * "every page answered" about pages not yet asked for.
   *
   * 🔴 **Jody's rule: a failed or refused read is never "not carried".** A
   * product page that could not be fetched, or came back as something other
   * than a product page, may be the one listing that would have proven the
   * pairing — so a miss over it is a failure, exactly as a miss over a search
   * nobody answered is.
   */
  const missFailure = (counted: Tally = tally): string | null => {
    const { unfetched, notAResultsPage, unanswered: unread } = counted;
    const unanswered = unfetched + notAResultsPage;
    const clauses: string[] = [];
    if (unanswered !== 0) {
      clauses.push(
        `${unanswered} of ${answeredWith.size} searches went unanswered by the ` +
          `retailer: ${unfetched} could not be fetched and ${notAResultsPage} ` +
          `came back as not a results page`,
      );
    }
    if (unread !== 0) {
      clauses.push(
        `${unread} of ${probes} product pages could not be read: they could ` +
          `not be fetched or were not product pages`,
      );
    }
    if (clauses.length > 0) {
      const nobody =
        unanswered !== 0 && unread !== 0
          ? "a search or a listing nobody answered"
          : unanswered !== 0
            ? "a search nobody answered"
            : "a listing nobody read";
      return `${clauses.join("; ")}, so a miss here cannot be told from ${nobody}`;
    }
    if (!identityUnfetched) return null;
    return productIndex !== null
      ? `could not establish what this item is: a source needed to ` +
          `identify it could not be fetched, so it was looked up in the ` +
          `retailer's product index by its name only, never by its brand`
      : `could not establish what this item is: a source needed to ` +
          `identify it could not be fetched, so it was searched only by ` +
          `${searchedBy()} (${answeredWith.size} search(es)) and never by its ` +
          `own part number`;
  };

  /**
   * Why no listing may go to a person for now, or `null` where one may.
   *
   * 🔴 **What is asked last (`askedLastUnheard`) never costs the item a listing
   * already in hand by going unanswered.** It fails a first attempt, so the
   * retry can still prove the item; it does not count where no retry follows.
   */
  const reviewFailure = (noRetryFollows: boolean): string | null =>
    missFailure({
      ...tally,
      ...(noRetryFollows && {
        unanswered: tally.unanswered - askedLastUnheard.unanswered,
        unfetched: tally.unfetched - askedLastUnheard.unfetched,
        notAResultsPage:
          tally.notAResultsPage - askedLastUnheard.notAResultsPage,
      }),
    });

  /**
   * The kinds of search this item asked, never their text.
   *
   * 🔴 **The words of a query are not quoted into a failure.** One of them is
   * the client's own product name, of any length, and a failure past the
   * gateway's `MAX_FAILURE_LENGTH` costs the whole batch it rides in. The
   * queries themselves are in `queriesTried`.
   */
  const searchedBy = (): string => {
    const barcode = barcodeQuery(request.barcode, adapter.querySupport);
    const name = request.productName?.trim() ?? null;
    // The plan's spelled-out form of that name is still the client's name.
    const spelledOut =
      name === null ? null : spelledOutName(name, identity?.brand ?? null);
    const kinds: string[] = [];
    const known = (request.knownPartNumbers ?? []).map(lettersAndDigits);
    for (const query of answeredWith.keys()) {
      const kind = known.includes(lettersAndDigits(query))
        ? "the part numbers other stores use"
        : query === barcode
          ? "its barcode"
          : query === name || query === spelledOut
            ? "the client's product name"
            : query === phrase?.trim()
              ? "a phrase from search results"
              : namesAsked(request).includes(query)
                ? "the name another store uses"
                : "a query derived from its barcode";
      if (!kinds.includes(kind)) kinds.push(kind);
    }
    return kinds.length === 0 ? "nothing" : kinds.join(" and ");
  };
  /**
   * The item not found — unless nothing keeps a listing found by words that are
   * not the client's own from going to a person instead (`reviewFailure`).
   */
  const settledMiss = (): Counted => {
    const ended = notFound(missFailure());
    if (
      ended.outcome === "verified" ||
      forAPerson === null ||
      reviewFailure(lastAttempt) !== null
    ) {
      return ended;
    }
    const match = evidenceApart(forAPerson.candidate, forAPerson.page, null);
    return {
      ...ended,
      outcome: "unverifiable",
      match,
      failure: null,
    };
  };

  const miss = (): Promise<Counted> => orLookAlike(settledMiss);

  /**
   * 🔑 **For candidates from a product index, the index's order decides among
   * equals.** It chose them by the item's brand and name already; crediting
   * the brand again here would rank every one of the brand's weaker names
   * above a better one that does not spell the brand — Costco's AirPods are
   * `airpods-4-with-…`, while `apple-airpods-max-2` leads with "apple". And
   * the lookup's record (`index:<brand>`) is not a query whose words a
   * listing could share. Part-number evidence still counts as ever.
   */
  const rankInput = {
    partNumbers,
    brand: productIndex === null ? itemBrand : null,
    barcode: request.barcode,
    queryTokens:
      productIndex === null ? tokenise([...tried, ...pastTheLimit]) : [],
  };
  countUnopenable(
    unopenable.filter((c) => isCandidate(c) && !pool.has(c.itemId)),
  );
  const ranked = probeOrder(
    rankCandidates([...pool.values()].filter(isCandidate), rankInput),
  );

  /** May the listing's model and barcode be its seller's own? */
  const codesMayBeTheSellers = (candidate: ParsedCandidate): boolean =>
    adapter.querySupport.marketplaceCodesMayBeTheSellers === true &&
    candidate.isFirstParty === false;

  /** The item and this listing, as `ranking.ts` compares them. */
  const compared = (candidate: ParsedCandidate) => ({
    candidate,
    model: pages.get(candidate.url)?.model ?? candidate.model,
    brand: itemBrand,
    names: [request.productName ?? "", request.knownName ?? ""],
    partNumber: supplied(request.partNumber),
    partNumbers,
    knownPartNumbers: request.knownPartNumbers ?? [],
    // One that agrees has proven the item before this is asked.
    anotherBarcodeSeen: (
      probed.get(candidate.url) ??
      rememberedOf(candidate)?.barcodes ??
      []
    ).some(isManufacturersGtin),
    barcode: request.barcode,
    answeredTheBarcode:
      adapter.querySupport.barcodeAnswersMayBeUnrelated !== true &&
      firstQuery !== null &&
      (answers.get(firstQuery) ?? []).some((c) => c.url === candidate.url),
  });
  /**
   * May a person be offered this listing (`couldBeTheProduct`)? 🔴 Not asked of
   * a product index's: its lead word is their floor (`leadWordFloor`). 🔴 Nor
   * told that a model may be its seller's: offered here, such a listing would
   * settle the item while a better one's page is unread.
   */
  const mayBeOffered = ({
    candidate,
  }: {
    candidate: ParsedCandidate;
  }): boolean =>
    productIndex !== null || couldBeTheProduct(compared(candidate));

  /** The best listing we found but could not compare — an `unverifiable`. */
  let noBarcodeFound: { candidate: ParsedCandidate; score: number } | null =
    null;
  /**
   * The listing whose page published no barcode and STATES the client's part
   * number most strongly, best-ranked among equals — carrying the page's
   * model, the score it earns, and how the model named the part number.
   *
   * 🔴 **A page's model is part-number evidence for the listing whose page
   * said it, and nothing more.** Amazon's search cards state no model, so its
   * candidates had evidence only where a title spelled the part number, and
   * an item whose pages publish no barcode — every Apple listing measured —
   * was filed as not carried although the loop below had read a page saying
   * `Item model number: MH304LL/A`. Such a listing now goes to a person as
   * `unverifiable`; it is never `verified`, which only an agreeing barcode is.
   *
   * ⚠️ **The model must NAME the part number** — `pageModelNames`: equal, the
   * same regional stem, or the part number as a whole token inside it. Never a
   * model the part number merely contains (`1`, `A`, the family `SM-X520`),
   * never a shared prefix, never digits shared with the barcode. A page whose
   * barcode disagrees is never this, whatever its model says.
   *
   * 🔴 **Never a renewed, refurbished, used or pre-owned listing** (the lead):
   * accepted, it would report a second-hand price as the retailer's.
   *
   * 🔑 **Only pages the item already read**: nothing here buys a page.
   */
  type Stated = {
    candidate: ParsedCandidate;
    score: number;
    match: PageModelMatch;
  };
  let modelStated: Stated | null = null;
  const statedOnPage = (
    entry: { candidate: ParsedCandidate },
    published: readonly string[],
  ): Stated | null => {
    if (published.length !== 0) return null;
    if (isSecondHand(entry.candidate)) return null;
    const model = pages.get(entry.candidate.url)?.model?.trim() ?? "";
    if (model === "") return null;
    const match = pageModelNames(model, partNumbers);
    if (match === null) return null;
    // As it was compared: no bidi mark or stray spacing reaches the reviewer.
    const candidate = { ...entry.candidate, model: normalisePageModel(model) };
    return {
      candidate,
      score: scoreCandidate({ ...rankInput, candidate }),
      match,
    };
  };
  /** The stronger of two, the one already held where they are equal. */
  const stronger = (held: Stated | null, next: Stated | null): Stated | null =>
    next !== null &&
    (held === null ||
      PAGE_MODEL_STRENGTH[next.match] > PAGE_MODEL_STRENGTH[held.match])
      ? next
      : held;

  // 🔑 Over EVERY listing found, not only the candidates: a barcode this run
  // already read that agrees with the client's proves the pairing whatever
  // the brand reads as. Where the brand rule is off, the two lists are one.
  const remembered = rememberedAgreement(
    newFirst(
      adapter.querySupport.partNumberNeedsBrand
        ? probeOrder(rankCandidates([...pool.values()], rankInput))
        : ranked,
    ),
  );
  if (remembered !== null && !isSecondHand(remembered.entry.candidate)) {
    return {
      ...base,
      outcome: "verified",
      identity,
      queriesTried: tried,
      candidatesSeen,
      // No page was fetched to learn this, and the count must not claim one.
      probes,
      requests: limit.requests,
      match: evidenceOf(remembered.entry, remembered.known, "verified"),
      alternatives: alternativesFor({
        ranked,
        chosen: remembered.entry.candidate,
        probed: new Map([
          [
            remembered.entry.candidate.url,
            { retailerBarcode: remembered.known },
          ],
        ]),
        scoreInput: rankInput,
        isSecondHand,
      }),
    };
  }

  /**
   * Why a second-hand listing's agreeing barcode proves nothing yet, or `null`
   * where it stands.
   *
   * 🔴 **It is the fallback** (the lead, 2026-12-24): a refurbished copy
   * carries the new product's barcode, so where a new listing may be unseen the
   * item is a failure, which the run's retry asks for again.
   */
  const secondHandFailure = (candidate: ParsedCandidate): string | null => {
    if (!isSecondHand(candidate)) return null;
    if (newLeftUnopened()) return onlySecondHand("its page was not opened");
    return newMayBeUnseen() ? onlySecondHand(missFailure() ?? "") : null;
  };

  /** A pairing proven, or the failure a second-hand one is for now. */
  const verifiedOn = (
    entry: { candidate: ParsedCandidate; score: number },
    agreeing: string,
  ): Counted => {
    const found = {
      ...base,
      identity,
      queriesTried: tried,
      candidatesSeen,
      probes,
      requests: limit.requests,
    };
    const failure = secondHandFailure(entry.candidate);
    if (failure !== null) return { ...found, outcome: "not-found", failure };
    return {
      ...found,
      outcome: "verified",
      // The value that AGREED, not the field's first token — otherwise the
      // evidence a reviewer reads names a barcode that did not match.
      match: evidenceOf(entry, agreeing, "verified"),
      alternatives: alternativesFor({
        ranked: ranked.filter(stillSold),
        chosen: entry.candidate,
        probed: probeOutcomes,
        scoreInput: rankInput,
        isSecondHand,
      }),
    };
  };

  /**
   * `answer`, or the listing that looks like the item by its brand and name
   * (`lookAlikeWords`) and whose page publishes no barcode, for a person — the
   * one holding the most of the name's words, then not of another colour than
   * either name's, then the best-ranked.
   *
   * 🔴 **Only in place of a clean miss, or of a listing whose page publishes
   * another barcode.** Where a search went unanswered or a page unread, `answer`
   * stands, on the last try too: a failure stays one, because a new listing
   * nobody saw may still prove the pairing — but for the search by another
   * store's name (`reviewFailure`). Anything verified, or already for a person,
   * stands.
   *
   * The strongest look-alike is one whose title spells the client's own part
   * number (`spellsPartNumber`), whatever its brand; and, where a part number
   * names a product only with its brand, one of another brand stating it as its
   * model (`isUniquePartNumber`): a sub-brand's.
   *
   * Over every listing any answer held, a candidate or not. Where none read
   * looks like it, ONE page more is opened, where the limit leaves one: it can
   * prove the item, and unread it makes the miss a failure as any other page
   * does. Where the limit leaves none, one matched by a part number goes to a
   * person unopened, its barcode unknown; by its name, it stays a miss. Never
   * one this run already read another barcode on, for whichever item.
   *
   * One under no brand, whose title holds the whole name another store proved
   * (`unbrandedWords`), comes after every other, and after an unconfirmed one.
   *
   * 🔑 A marketplace listing with only its seller's own model or barcode against
   * it (`codesMayBeTheSellers`) is one too, but after every other, opened or
   * not: that page may still prove the item. It never takes the place of an
   * unconfirmed listing with no more than that against it, itself or another.
   */
  const orLookAlike = async (answer: () => Counted): Promise<Counted> => {
    const held = answer();
    if (
      (held.outcome !== "not-found" && held.outcome !== "unconfirmed") ||
      secondHandApart !== null ||
      // A listing with another barcode is no failure, so no retry follows it.
      reviewFailure(lastAttempt || held.outcome === "unconfirmed") !== null
    ) {
      return held;
    }
    const listings = new Map<string, ParsedCandidate>();
    for (const candidate of [...answers.values()].flatMap((a) => a ?? [])) {
      if (candidate.partialMatch || listings.has(candidate.url)) continue;
      if (!isOwnHostUrl(candidate.url, adapter.hosts)) continue;
      listings.set(candidate.url, candidate);
    }
    const inOrder = probeOrder(
      rankCandidates([...listings.values()], rankInput),
    );
    /** The page this item read of a listing, whichever words opened it. */
    const pageOf = (candidate: ParsedCandidate): ParsedProduct | undefined => {
      const read =
        openedApart.get(candidate.url) ??
        memory?.get(ownKey(candidate))?.page ??
        "gone";
      return pages.get(candidate.url) ?? (read === "gone" ? undefined : read);
    };
    /** Those that may still be one, best first: one not read is unopened, or its page went unread. */
    const lookAlikes = () =>
      inOrder
        .filter(stillSold)
        .filter(({ candidate }) => !isSecondHand(candidate))
        .map((entry) => {
          const { candidate } = entry;
          const page = pageOf(candidate);
          const model = page?.model ?? candidate.model;
          const partNumber = request.partNumber ?? "";
          const itsBrand = brandAgrees(itemBrand, candidate);
          const names = [request.productName ?? "", request.knownName ?? ""];
          const byPartNumber =
            spellsPartNumber(candidate.title, partNumber, names) ||
            (adapter.querySupport.partNumberNeedsBrand &&
              !itsBrand &&
              isUniquePartNumber(model ?? "", partNumber));
          const where = (sellers: boolean) => ({
            candidate,
            model,
            brand: itemBrand,
            names,
            partNumbers: [...partNumbers, ...(request.knownPartNumbers ?? [])],
            codesMayBeTheSellers: sellers,
          });
          const wordsWhere = (sellers: boolean): number =>
            byPartNumber
              ? Number.MAX_SAFE_INTEGER
              : lookAlikeWords(where(sellers)) ||
                unbrandedWords(where(sellers));
          const mayBeSellers = codesMayBeTheSellers(candidate);
          const by: keyof typeof MATCHED_BY = byPartNumber
            ? itsBrand
              ? "partNumber"
              : "subBrand"
            : lookAlikeWords(where(mayBeSellers)) > 0
              ? "look"
              : "name";
          const published = (
            page !== undefined
              ? barcodesOn(page)
              : (rememberedOf(candidate)?.barcodes ?? [])
          ).filter((value) => !mayBeSellers || holdsABarcode(value));
          const another =
            published.length > 0 &&
            (page !== undefined || agreeingIn(published) === null);
          const ruledOut =
            another && !(mayBeSellers && !published.some(isManufacturersGtin));
          const off = names.some((n) => anotherColour(n, candidate.title));
          return {
            ...entry,
            page,
            words: ruledOut ? 0 : wordsWhere(mayBeSellers),
            last:
              by === "name" ? 2 : Number(another || wordsWhere(false) === 0),
            unread: Number(page === undefined),
            offColour: Number(off),
            by,
            sellersCode: another,
          };
        })
        .filter(({ words }) => words > 0)
        .sort(
          (a, b) =>
            a.last - b.last ||
            a.unread - b.unread ||
            b.words - a.words ||
            a.offColour - b.offColour,
        );

    let [found] = lookAlikes();
    if (found === undefined) return held;
    if (found.page === undefined) {
      const best = found;
      const { url } = best.candidate;
      const agreeing = agreeingIn((await probe(best.candidate)) ?? []);
      if (agreeing !== null) return verifiedOn(best, agreeing);
      // The limit left it unopened: for a person as it is, by a part number.
      const asItIs =
        !probed.has(url) &&
        held.outcome === "not-found" &&
        (best.by === "partNumber" || best.by === "subBrand");
      found =
        lookAlikes().find(({ page }) => page !== undefined) ??
        (asItIs ? best : undefined);
      // Unread, it may still be the item: no other listing settles it.
      if (found === undefined || unreadNew.has(url)) return answer();
    }
    const { candidate, page } = found;
    // An unconfirmed listing has the client's part number. 🔴 One under no brand
    // never takes its place, nor one no better where it has only such a code too.
    const theirs = held.match?.retailerBarcode ?? null;
    if (
      theirs !== null &&
      (found.by === "name" || (found.last > 0 && !isManufacturersGtin(theirs)))
    ) {
      return answer();
    }
    if (page !== undefined) pages.set(candidate.url, page);
    // One whose page states the part number after all is filed as that.
    const stated = found.by === "subBrand" ? null : statedOnPage(found, []);
    // Its barcode is not absent but unknown, as the best listing's is below.
    const outcome = page === undefined ? "unconfirmed" : "unverifiable";
    const match = evidenceOf(stated ?? found, null, outcome);
    const why =
      stated === null && page !== undefined
        ? lookAlikeReason(found.by, found.sellersCode)
        : null;
    const reasons = [match.unverifiableReason, why];
    const reason = reasons.filter((r) => r !== null).join("; ");
    return {
      ...answer(),
      failure: null,
      outcome,
      match: {
        ...match,
        unverifiableReason: supplied(
          boundText(reason, MAX_UNVERIFIABLE_REASON_LENGTH),
        ),
      },
      alternatives: alternativesFor({
        ranked: ranked.filter(stillSold).filter(mayBeOffered),
        chosen: candidate,
        probed: probeOutcomes,
        scoreInput: rankInput,
        isSecondHand,
      }),
    };
  };

  /** A second-hand listing that agrees: see `secondHandFailure`. */
  let fallback = remembered;
  // Another model of the family after the rest of it, and 🔴 only among those
  // ranked together: a listing with no evidence keeps its rank and never passes
  // one, or the item's own under a part number we cannot match goes unopened.
  let run = 0;
  const inTurn = ranked
    .map((entry) => {
      const { candidate } = entry;
      if (!hasPartNumberEvidence({ ...rankInput, candidate })) run++;
      return { entry, run, last: Number(isAnotherModel(compared(candidate))) };
    })
    .sort((a, b) => a.run - b.run || a.last - b.last)
    .map(({ entry }) => entry);
  for (const entry of newFirst(inTurn)) {
    if (fallback !== null && isSecondHand(entry.candidate)) continue;
    // 🔑 A listing already opened, by the barcode or for another store's words,
    // costs nothing here: its answer is reused, never bought again.
    let published = probed.get(entry.candidate.url);
    if (published === undefined) published = await probe(entry.candidate);
    if (published === null) continue;

    const agreeing = agreeingIn(published);
    if (agreeing === null) continue;
    if (!isSecondHand(entry.candidate)) return verifiedOn(entry, agreeing);
    fallback ??= { entry, known: agreeing };
  }
  if (fallback !== null) return verifiedOn(fallback.entry, fallback.known);

  // 🔑 Then a part number the client's file cut short, without its cut end:
  // the product's own begins with what the client was left with. Last, and
  // only for an item nothing proved, so it takes nothing from one.
  let match: ResolutionEvidence | null = null;
  const trimmed = trimmedQuery(request, adapter.querySupport, foundNothing);
  if (trimmed !== null) {
    const partNumber = normalisePageModel(request.partNumber ?? "");
    match = await askApart([trimmed], (m) => m.startsWith(partNumber));
  }
  const before = { ...tally };
  // Then the part numbers as a seller lists them who writes no punctuation. Only
  // a listing that states one is opened: 24 of 26 measured answers held none.
  const plain = plainQueries(request, adapter.querySupport, answeredWith);
  if (match === null && plain.length > 0) {
    match = await askApart(
      plain,
      (model) => plain.includes(lettersAndDigits(model)),
      null,
      ({ title, model }) =>
        [title, model ?? ""]
          .map(lettersAndDigits)
          .some((stated) => plain.some((query) => stated.includes(query))),
    );
  }
  // And last the name another store uses, then what it shares with the client's:
  // that one is shorthand, and products Newegg sells were found by nothing else.
  const byName = nameQueries(request, adapter, answeredWith);
  if (match === null && byName.length > 0) {
    const partNumbersKnown = [
      request.partNumber ?? "",
      ...(request.knownPartNumbers ?? []),
    ];
    match = await askApart(
      byName,
      (model) => pageModelNames(model, partNumbersKnown) === "exact",
      request.knownName,
    );
    tried.push(...byName.filter((query) => answers.has(query)));
  }
  // 🔴 Their pages are all they buy: `orLookAlike` opens no other listing of them.
  for (const query of [...plain, ...byName]) {
    const opened = answers.get(query)?.filter((c) => openedApart.has(c.url));
    answers.set(query, opened ?? null);
  }
  askedLastUnheard = {
    unanswered: tally.unanswered - before.unanswered,
    unfetched: tally.unfetched - before.unfetched,
    notAResultsPage: tally.notAResultsPage - before.notAResultsPage,
  };
  if (match !== null) {
    return {
      ...base,
      outcome: "verified",
      identity,
      queriesTried: tried,
      candidatesSeen,
      probes,
      requests: limit.requests,
      match,
    };
  }
  // Nor does any listing go to a person while one left unopened may be the item new.
  if (secondHandApart !== null && newLeftUnopened())
    return notFound(missFailure());

  // Every page read, best-ranked first: the order proposals are chosen in,
  // whatever order the pages were opened in.
  let readOneWithoutBarcode = false;
  for (const entry of ranked) {
    const published = probed.get(entry.candidate.url) ?? null;
    if (published === null) continue;
    readOneWithoutBarcode ||= published.length === 0;
    if (!mayBeOffered(entry)) continue;
    // 🔴 No barcode at all is NOT a mismatch. Remember the best such listing:
    // if nothing verifies, this is an `unverifiable`, not an `unconfirmed`.
    if (published.length === 0 && noBarcodeFound === null) {
      noBarcodeFound = entry;
    }
    modelStated = stronger(modelStated, statedOnPage(entry, published));
  }

  // 🔴 Without the listings the loop found no longer sold: such a listing is
  // never the best, never re-read as the best, never offered or proposed.
  const live = ranked.filter(stillSold);
  const best = live[0];
  if (best === undefined) return miss();

  // Without part-number-level evidence the "best" candidate is just the top hit
  // for a vague phrase. Report nothing rather than something wrong.
  //
  // 🔴 Both conditions, not just the score. With the inherited weights, brand +
  // first-party + in-stock totals exactly the floor, so the numeric test alone
  // admitted a candidate with NO part-number evidence — the precise case this
  // guard exists to refuse.
  const bestHasEvidence = hasPartNumberEvidence({
    ...rankInput,
    candidate: best.candidate,
  });
  /**
   * 🔴 **The best listing's page, read once more where it was not read**,
   * where the limit leaves a page.
   *
   * A live Best Buy run (2026-11-10, Bright Data delivering 67 of 107
   * requests) proposed Kensington's best listing — the one the investigation
   * verified — as `unconfirmed` without ever reading it: the barcode stage's
   * read had failed, and the loop above reuses an answer rather than buying
   * it twice. Only a page that was READ can disagree. See `proposal` below
   * for what happens when this read fails too.
   *
   * Only when nothing verified, nothing read published no barcode — an
   * `unverifiable` already rests on a page that was read — and the best
   * listing clears the floor to be reported at all: one that does not is a
   * miss whose unread pages already make it a failure, which the run retries
   * after the rest of its list.
   */
  let bestRead = probed.get(best.candidate.url) ?? null;
  if (
    bestRead === null &&
    !readOneWithoutBarcode &&
    bestHasEvidence &&
    best.score >= MIN_EVIDENCE_TO_REPORT
  ) {
    bestRead = await probe(best.candidate);
    if (bestRead !== null) {
      const agreeing = agreeingIn(bestRead);
      if (agreeing !== null) return verifiedOn(best, agreeing);
      if (mayBeOffered(best)) {
        // Ranked first, so it is the best such listing whatever came before.
        if (bestRead.length === 0) noBarcodeFound = best;
        // Nothing was held: every page read before this one had a barcode.
        modelStated = stronger(modelStated, statedOnPage(best, bestRead));
      }
    }
  }

  /**
   * 🔴 **Jody's rule: a candidate without a barcode match goes to a person.**
   * A product index states no model, so an index candidate can never show
   * part-number evidence, and one whose page published no barcode would
   * otherwise be filed as not carried. Every index candidate matched the item
   * by its lead word — its brand, or its product line (`ProductIndex.
   * candidates`) — and that match is the floor for `unverifiable` ONLY: a
   * page whose barcode disagrees is another product, never `unconfirmed`, and
   * nothing but an agreeing barcode verifies.
   */
  const leadWordFloor = productIndex !== null && noBarcodeFound !== null;
  if (
    !leadWordFloor &&
    modelStated === null &&
    (best.score < MIN_EVIDENCE_TO_REPORT || !bestHasEvidence)
  ) {
    // A miss, so the same rule: weak candidates from the vague searches
    // that answered say nothing about the specific one that did not.
    return miss();
  }

  /**
   * Which listing without a barcode goes to the person.
   *
   * 🔑 **The best-ranked one stands, as it always did, where it has
   * part-number evidence of its own, is not second-hand, and its page does
   * not contradict it** —
   * a title that spells `MH304LL/A` above a lower "Case for iPad Air" whose
   * page states it. A page states a contradiction only by naming ANOTHER part
   * number (`CASE-77`); one describing the product in words
   * (`iPad Air 11 (M4)`) or stating nothing says nothing against it. Where it
   * stands and its own page names the part number, its evidence carries that
   * model.
   *
   * Otherwise the listing whose page states the part number, its evidence
   * carrying the page's model so the reviewer sees why — and with neither,
   * the best listing without a barcode.
   */
  const standsOnItsOwn = (entry: {
    candidate: ParsedCandidate;
    score: number;
  }): boolean => {
    if (!hasPartNumberEvidence({ ...rankInput, candidate: entry.candidate })) {
      return false;
    }
    // 🔴 A second-hand listing never keeps its place over a new one whose page
    // states the part number (the lead): accepted, it would report a renewed
    // price as the retailer's.
    if (isSecondHand(entry.candidate)) return false;
    const model = pages.get(entry.candidate.url)?.model?.trim() ?? "";
    return !(
      model !== "" &&
      looksLikePartNumber(model) &&
      pageModelNames(model, partNumbers) === null
    );
  };
  const unverifiable =
    noBarcodeFound !== null &&
    (modelStated === null || standsOnItsOwn(noBarcodeFound))
      ? (statedOnPage(noBarcodeFound, []) ?? noBarcodeFound)
      : modelStated;
  if (unverifiable !== null) {
    return {
      ...base,
      outcome: "unverifiable",
      identity,
      queriesTried: tried,
      candidatesSeen,
      probes,
      requests: limit.requests,
      match: evidenceOf(unverifiable, null, "unverifiable"),
      alternatives: alternativesFor({
        ranked: live.filter(mayBeOffered),
        chosen: unverifiable.candidate,
        probed: probeOutcomes,
        scoreInput: rankInput,
        isSecondHand,
      }),
    };
  }

  /**
   * What goes to a person as `unconfirmed`: a listing whose page was READ and
   * whose published barcode disagrees, or one the limit left unopened — never
   * one whose page went unread.
   *
   * 🔴 **The best listing that could be the product**; with none, the item is a
   * miss. Never opened, its barcode is unknown (`null`), and it goes to a person
   * as PRD CI-2.6 has it — once no second try could change that.
   *
   * Where its page went unread, even after the read above, **retry first** (the
   * lead, 2026-11-11):
   *
   * - **On a first attempt the item is a failure**, whatever else was read.
   *   Jody's rule is that a failed read is never a finding, and the best
   *   listing deserves its read: the failure sends the item to `runList`'s
   *   after-run retry, which reads it again once the run has stopped
   *   pressing the retailer.
   * - **On that last attempt**, a listing below the best is proposed instead
   *   when its page WAS read (so the disagreement a reviewer is shown is a
   *   fact) and it clears, on its own evidence, the floor the best had to
   *   clear: part-number evidence and the reporting score. A person then sees
   *   a real, read listing rather than nothing, with the unread best among
   *   the alternatives to choose instead. With none qualifying it stays a
   *   failure.
   *
   * Every page read here disagrees: an agreeing one returned `verified`, and an
   * empty one made this an `unverifiable` above.
   */
  const mayBeProposed = (entry: {
    candidate: ParsedCandidate;
    score: number;
  }): boolean =>
    entry.score >= MIN_EVIDENCE_TO_REPORT &&
    hasPartNumberEvidence({ ...rankInput, candidate: entry.candidate }) &&
    mayBeOffered(entry);
  const wasRead = ({ candidate }: { candidate: ParsedCandidate }): boolean =>
    (probed.get(candidate.url) ?? null) !== null;
  const lead = live.find(mayBeProposed);
  if (lead === undefined) return miss();
  const neverOpened = !probed.has(lead.candidate.url);
  const proposal =
    wasRead(lead) ||
    (neverOpened &&
      secondHandApart === null && // a second-hand one that agrees is the item
      (lastAttempt || missFailure() === null))
      ? lead
      : lastAttempt
        ? live.find((entry) => wasRead(entry) && mayBeProposed(entry))
        : undefined;

  if (proposal === undefined) {
    // 🔴 **A failure, never a proposal and never a miss.** The listing most
    // likely to be this item was never compared by barcode, so this is an
    // item nobody managed to look at — `runList` retries it after the rest of
    // the list, and the gateway files it as an error.
    const why = missFailure();
    return notFound(
      `the best candidate's page ` +
        (neverOpened
          ? `was never opened: the item's ${probes} product pages went to ` +
            `other listings`
          : `could not be read`) +
        (lastAttempt
          ? `, and no listing that was read clears the evidence floor, so ` +
            `none is proposed`
          : `, so the item is left for the run's retry rather than proposed`) +
        // The run's own account of what went unread follows, in the words
        // every other miss over an unread page uses.
        (why === null ? "" : `: ${why}`),
    );
  }

  const unconfirmed = (): Counted => ({
    ...base,
    outcome: "unconfirmed",
    identity,
    queriesTried: tried,
    candidatesSeen,
    probes,
    requests: limit.requests,
    // 🔴 **The barcode the proposal's page published — the evidence of the
    // disagreement — wherever it was read.** Each evidence call carries what its
    // outcome rests on: `verified` the value that agreed, `unverifiable`
    // nothing (its page published none), `unconfirmed` the primary value its
    // read page published. The gateway reads a `null` here as a page nobody
    // could read, so a hard-coded `null` described every real mismatch as an
    // unread page and left the portal's "theirs" column blank. `null` is the
    // listing the limit left unopened.
    match: evidenceOf(
      proposal,
      probed.get(proposal.candidate.url)?.[0] ?? null,
      "unconfirmed",
    ),
    alternatives: alternativesFor({
      ranked: live.filter(stillSold).filter(mayBeOffered),
      chosen: proposal.candidate,
      probed: probeOutcomes,
      scoreInput: rankInput,
      isSecondHand,
    }),
  });
  // Not where the best such candidate's own page was never opened: it may still
  // prove the pairing. Nor where the listing states the client's part number:
  // that, under another barcode, says more than a name. By letters and digits
  // alone, as the gateway compares them.
  const own = lettersAndDigits(request.partNumber ?? "");
  const { candidate } = proposal;
  const statesIt =
    own !== "" &&
    brandAgrees(itemBrand, candidate) &&
    [pages.get(candidate.url)?.model, candidate.model].some(
      (model) => lettersAndDigits(normalisePageModel(model ?? "")) === own,
    );
  return !wasRead(lead) || statesIt ? unconfirmed() : orLookAlike(unconfirmed);
}

/**
 * The price a page shows for the item whose barcode AGREED, or `null` where
 * the page states no per-barcode price for it.
 *
 * 🔴 **Only the agreeing barcode's own price.** A page listing several items
 * prices each one separately (`ParsedProduct.barcodePrices`); a sibling's
 * price is another item's, so a barcode the page does not price gets none
 * here — and the caller never falls back to the page's one price for it.
 */
function priceOfAgreeingBarcode(
  page: ParsedProduct | undefined,
  agreeing: string,
): number | null {
  const entry = page?.barcodePrices?.find((b) =>
    gtinMatches(agreeing, b.barcode),
  );
  return entry?.priceCents ?? null;
}

/**
 * What a reviewer sees about the chosen listing.
 *
 * 🔑 **Price and stock from the page that settled the pairing, where it says**
 * — the search result's otherwise. Newegg's and Amazon's page parses state
 * neither, so their evidence is the search result's, as it always was.
 *
 * 🔴 **A verified pairing takes the price of the item that matched** where
 * the page prices its items separately — Costco's pages of several colours —
 * and nothing else from that page; the page's one price only where it prices
 * no barcode separately. Only a verified pairing takes a barcode's price: the
 * barcode an `unconfirmed` one carries DISAGREES, so its item is not the
 * client's.
 *
 * 🔴 **A second-hand listing keeps its pairing and has no price or stock**, as
 * an Amazon page offering only a used copy has none: they are the used copy's,
 * never the new product's. 🔴 Nor has one for a person whose page nobody opened:
 * its card may show a used copy as new (2026-12-25).
 *
 * @param page The listing's product page as this item read it, or
 * `undefined` where it was never read (a pairing proven from the run's memory,
 * or a match nobody probed).
 */
function evidence(
  candidate: ParsedCandidate,
  score: number,
  /**
   * What the outcome rests on: for `verified` the value that agreed, for
   * `unconfirmed` the value that disagreed, for `unverifiable` nothing.
   */
  retailerBarcode: string | null,
  page: ParsedProduct | undefined,
  outcome: "verified" | "unverifiable" | "unconfirmed",
  /** Whether its card or its page says so, whichever item read that page. */
  secondHand: boolean,
  /** The model its page states, whichever item read that page. */
  pageModel: string | null,
): ResolutionEvidence {
  const matchedPrice =
    outcome === "verified" && retailerBarcode !== null
      ? priceOfAgreeingBarcode(page, retailerBarcode)
      : null;
  // 🔴 **Structural, not by invariant**: a page that prices per barcode
  // speaks only through the agreeing barcode's own price, so an unpriced
  // item never takes the page's one price, whatever an adapter sets there.
  const statedPrice =
    page?.barcodePrices !== undefined
      ? matchedPrice
      : (page?.priceCents ?? null);
  const pagePrice = secondHand ? null : statedPrice;
  const unopened = page === undefined && outcome !== "verified";
  const noOffer = secondHand || unopened;
  const cardPrice = noOffer ? null : candidate.priceCents;
  // 🔴 Held to the gateway's limits: every string here is a competitor's.
  return withinEvidenceLimits({
    itemId: candidate.itemId,
    url: candidate.url,
    title: candidate.title,
    brand: candidate.brand,
    // 🔑 Amazon's cards state no model and its pages do, and this is what the
    // other stores are asked by. Verified only: an unproven listing's evidence
    // is what it was chosen on.
    model:
      candidate.model ??
      (outcome === "verified"
        ? supplied(normalisePageModel(pageModel ?? ""))
        : null),
    priceCents: pagePrice ?? cardPrice,
    priceSource:
      pagePrice !== null
        ? "product_page"
        : cardPrice !== null
          ? "search_results_page"
          : null,
    inStock: noOffer ? null : (page?.inStock ?? candidate.inStock),
    // 🔑 The page's seller class first: a Best Buy card past the first few
    // states none, and its page does.
    isFirstParty: page?.isFirstParty ?? candidate.isFirstParty,
    sellerName: page?.sellerName ?? candidate.sellerName,
    imageUrl: candidate.imageUrl,
    retailerBarcode,
    score,
    unverifiableReason:
      outcome === "unverifiable" ? (page?.unverifiableReason ?? null) : null,
  });
}
