/**
 * Which candidate to spend a product-page probe on next.
 *
 * Probes are the expensive part of a run — measured at 2.70 per row on the
 * handover's own numbers — so the order matters more than the score. Pure.
 */

import type { ParsedCandidate } from "./adapters/types.js";
import { gtinCore, gtinMatches } from "./gtin.js";
import { manufacturerItemRef } from "./identity/from-barcode.js";
import { partNumberStem } from "./identity/from-search-results.js";
import { EVIDENCE_LIMITS } from "./wire-limits.js";

/**
 * Weights, ported from the handover with its reasoning intact. They are
 * ordinal, not calibrated: nothing here has been fitted, and the only property
 * that has been measured is the outcome split the whole pipeline produces.
 */
export const WEIGHTS = {
  /** The candidate's own model number appears inside the barcode. */
  partNumberInsideBarcode: 15,
  /** The retailer's model field equals a part number we believe in. */
  partNumberExact: 20,
  /** One contains the other — a regional variant, usually. */
  partNumberContains: 8,
  /** Shares a long prefix: `K72337US` against `K72337WW`. */
  partNumberSharedPrefix: 12,
  /** The part number appears somewhere in the listing's text. */
  partNumberInText: 5,
  /** Same brand as the identity. */
  brandMatch: 6,
  /** Per query token found in the listing. */
  queryToken: 2,
  /** Sold by the retailer itself. */
  firstParty: 3,
  inStock: 1,
} as const;

/**
 * Below this a candidate has no part-number-level evidence at all, and the
 * "best" candidate is merely the top hit for a vague phrase.
 *
 * 🔴 Load-bearing. Without it the handover once reported a **$3,727 server** as
 * the match for a **$13 accessory**, from a junk inferred identity. Reporting
 * nothing beats reporting something wrong, because a wrong pairing is
 * indistinguishable from a real one downstream.
 */
export const MIN_EVIDENCE_TO_REPORT = 10;

const sharedPrefixLength = (a: string, b: string): number => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

export interface ScoreInput {
  readonly candidate: ParsedCandidate;
  /** Part numbers believed for this item, best first. */
  readonly partNumbers: readonly string[];
  readonly brand: string | null;
  readonly barcode: string;
  /** Lowercased tokens from every query tried. */
  readonly queryTokens: readonly string[];
}

/**
 * Score, plus whether any of it came from part-number-level evidence.
 *
 * 🔴 **The flag exists because the numeric floor alone did not hold, and the
 * arithmetic is inherited from the handover.** With these weights a candidate
 * that is merely the right brand, first-party and in stock totals
 * `6 + 3 + 1 = 10` — **exactly** `MIN_EVIDENCE_TO_REPORT`. So the guard whose
 * stated purpose is "no part-number evidence, report nothing" was reachable
 * with no part-number evidence at all, and would have reported a same-brand
 * in-stock listing as a candidate for review. Caught by a check written about
 * the invariant rather than about the behaviour.
 *
 * Raising the floor to 11 would fix this instance and leave the next weight
 * change to break it again silently. Requiring the evidence explicitly cannot
 * drift.
 */
export interface CandidateScore {
  readonly score: number;
  readonly hasPartNumberEvidence: boolean;
}

export function scoreCandidateDetailed(input: ScoreInput): CandidateScore {
  const score = scoreCandidate(input);
  return { score, hasPartNumberEvidence: hasPartNumberEvidence(input) };
}

/**
 * Does the listing's model hold this part number, or the part number it?
 *
 * 🔴 One of fewer than `MIN_PAGE_MODEL_CHARS` letters and digits that the part
 * number merely holds says nothing, but of the item's own known brand: a LIONWEI
 * dock's `1` was in Elgato's `10GBN9901`, and a person was offered it.
 */
function holdsOrIsHeld(
  { candidate, brand }: ScoreInput,
  model: string,
  partNumber: string,
): boolean {
  if (model === "") return false;
  if (model.includes(partNumber)) return true;
  return (
    partNumber.includes(model) &&
    (alphanumericLength(model) >= MIN_PAGE_MODEL_CHARS ||
      (brandWord(brand ?? "") !== "" && brandAgrees(brand, candidate)))
  );
}

/** Did anything about the part number match, at any strength? */
export function hasPartNumberEvidence(input: ScoreInput): boolean {
  const { candidate, partNumbers, barcode } = input;
  const model = (candidate.model ?? "").toUpperCase();
  const haystack =
    `${candidate.title} ${candidate.model ?? ""} ${candidate.brand ?? ""}`.toLowerCase();

  const core = gtinCore(barcode);
  if (core !== "" && model !== "") {
    const digits = model.replace(/\D/g, "");
    if (digits.length >= 4 && core.padStart(12, "0").includes(digits))
      return true;
  }

  return partNumbers.some((partNumber) => {
    const p = partNumber.toUpperCase();
    if (holdsOrIsHeld(input, model, p)) return true;
    if (model !== "" && sharedPrefixLength(model, p) >= 5) return true;
    return haystack.includes(p.toLowerCase());
  });
}

/**
 * Does the listing NAME one of the item's part numbers — its model equals,
 * contains or is contained in one, or carries its regional stem as a prefix
 * (`K72337` of `K72337US`), or its text names one, or the barcode encodes its
 * model — rather than merely sharing a prefix with one?
 *
 * 🔴 **The stricter test, for a retailer where a part number needs the
 * brand.** A shared prefix is how a manufacturer numbers a FAMILY: at B&H a
 * search for Logitech's `980-000402` (the Z623) also lists the Z313
 * (`980-000382`), the Z625 (`980-001258`) and the Z533 (`980-001053`), all
 * Logitech, all sharing `980-00`, none the item. `hasPartNumberEvidence`
 * credits that prefix, and is left exactly as it is for every other retailer.
 */
export function namesThePartNumber(input: ScoreInput): boolean {
  const { candidate, partNumbers, barcode } = input;
  const model = (candidate.model ?? "").toUpperCase();
  const haystack =
    `${candidate.title} ${candidate.model ?? ""} ${candidate.brand ?? ""}`.toLowerCase();

  const core = gtinCore(barcode);
  if (core !== "" && model !== "") {
    const digits = model.replace(/\D/g, "");
    if (digits.length >= 4 && core.padStart(12, "0").includes(digits))
      return true;
  }

  return partNumbers.some((partNumber) => {
    const p = partNumber.toUpperCase();
    if (holdsOrIsHeld(input, model, p)) return true;
    const stem = partNumberStem(p);
    if (model !== "" && stem !== null && model.startsWith(stem)) return true;
    return haystack.includes(p.toLowerCase());
  });
}

/**
 * How a model a PRODUCT PAGE states names one of the item's part numbers,
 * strongest first — or `null` where it does not name one.
 *
 * 🔴 **Stricter than `hasPartNumberEvidence` and `namesThePartNumber`, and
 * on purpose.** Those judge a retailer's search card, and accept a model the
 * part number merely CONTAINS — so a page stating `Model Number: 1` named
 * `SM-S931UZKAXAA`, `A` named `MH304LL/A`, and the family `SM-X520` named
 * `SM-X520NZAAXAR` (Samsung encodes the colour in the suffix). A page's model
 * is the one thing that sends a listing with no barcode to a person, so it
 * names the part number only:
 *
 * - `exact` — equal, once case, spacing and bidi marks are set aside;
 * - `stem` — the same regional stem (`K72337WW` or `K72337` for `K72337US`);
 * - `token` — the part number inside the model as a whole token, bounded by
 *   spaces, brackets or separators (`MH304LL/A (Wi-Fi)`), and no OTHER
 *   part-number-shaped token beside it. A hyphen or slash is part of a part
 *   number, so `MH304LL/A-CASE` is another one.
 *
 * Never the reverse direction, never a shared prefix and never digits the
 * model shares with the barcode; and a model shorter than
 * `MIN_PAGE_MODEL_CHARS` letters and digits names nothing.
 */
export type PageModelMatch = "exact" | "stem" | "token";

/** Higher is stronger: what chooses between two pages that both name it. */
export const PAGE_MODEL_STRENGTH: Readonly<Record<PageModelMatch, number>> = {
  exact: 3,
  stem: 2,
  token: 1,
};

/** The fewest letters and digits a page's model needs to name anything. */
export const MIN_PAGE_MODEL_CHARS = 4;

/**
 * A page's model as `pageModelNames` compares it, and as a pairing's evidence
 * carries it: bidi marks (Amazon's `&lrm;`) and extra spacing gone, upper case.
 */
export const normalisePageModel = (value: string): string =>
  value
    .replace(/&(?:lrm|rlm);|[\u200e\u200f]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

const alphanumericLength = (value: string): number =>
  value.replace(/[^A-Z0-9]/gi, "").length;

/** What may bound a token: a space, a bracket or a list separator. */
const TOKEN_EDGE = /[\s()[\]{},;:|]/;
const TOKEN_EDGES = /[\s()[\]{},;:|]+/;

/**
 * Does the model hold a part-number-shaped token other than `part`?
 *
 * 🔴 **A page listing several models names none of them.** A screen
 * protector's page states `MH304LL/A, MH334LL/A, MH314LL/A` — every iPad Air
 * it fits — and the client's part number is among them as a whole token.
 */
const namesAnotherPartNumber = (model: string, part: string): boolean =>
  model
    .split(TOKEN_EDGES)
    .some(
      (piece) => piece !== "" && piece !== part && looksLikePartNumber(piece),
    );

/** `part` inside `model`, with an edge or the end of the text on both sides. */
function containsAsToken(model: string, part: string): boolean {
  for (
    let at = model.indexOf(part);
    at >= 0;
    at = model.indexOf(part, at + 1)
  ) {
    const before = at === 0 ? " " : (model[at - 1] ?? " ");
    const after = model[at + part.length] ?? " ";
    if (TOKEN_EDGE.test(before) && TOKEN_EDGE.test(after)) return true;
  }
  return false;
}

export function pageModelNames(
  model: string,
  partNumbers: readonly string[],
): PageModelMatch | null {
  const m = normalisePageModel(model);
  if (alphanumericLength(m) < MIN_PAGE_MODEL_CHARS) return null;
  let best: PageModelMatch | null = null;
  for (const partNumber of partNumbers) {
    const p = normalisePageModel(partNumber);
    if (alphanumericLength(p) < MIN_PAGE_MODEL_CHARS) continue;
    const stem = partNumberStem(p);
    const match: PageModelMatch | null =
      m === p
        ? "exact"
        : stem !== null && (m === stem || partNumberStem(m) === stem)
          ? "stem"
          : containsAsToken(m, p) && !namesAnotherPartNumber(m, p)
            ? "token"
            : null;
    if (
      match !== null &&
      (best === null || PAGE_MODEL_STRENGTH[match] > PAGE_MODEL_STRENGTH[best])
    ) {
      best = match;
    }
  }
  return best;
}

/**
 * Is a stated model shaped like a part number — one token, with a digit —
 * rather than a description such as `iPad Air 11 (M4)`?
 *
 * 🔑 A page stating ANOTHER part number contradicts a title that spells the
 * client's; a page describing the product in words does not.
 */
export function looksLikePartNumber(model: string): boolean {
  const m = normalisePageModel(model);
  return (
    m !== "" &&
    !/\s/.test(m) &&
    /\d/.test(m) &&
    alphanumericLength(m) >= MIN_PAGE_MODEL_CHARS
  );
}

/** The marks `isPreOwned` looks for, in a title whose spaces are single. */
const NOT_NEW: readonly RegExp[] = [
  // The words that say it alone, unless denied or naming what it is made for.
  /(?<!\b(?:not|never|non|no|for)[ -](?:an? |\w+ly )?)\b(?:renewed|re[ -]?(?:furbished|certified|conditioned|manufactured)|pre[ -]?owned|open[ -]box(?! end\b))\b/i,
  // "Used" and its condition: "Used - Like New", "(Used Very Good)".
  /(?<!\b(?:not|never|most|\w+ly)[ -])\bused ?[-–—:,]? (?:like new|very good|good|acceptable|fair|excellent)\b/i,
  // "Used" standing apart: "(Used)", "Canon EOS R6 - Used", "Used: Canon EOS R6".
  /(?:^|[([,:|] ?| [-–—] )used(?=$|[)\],:]| [-–—|])/i,
  // "Used" first: "Used Canon EOS R6", never "Used in Offices".
  /^used (?!(?:in|on|for|with|by|to|as|at|from)\b)/i,
];

/**
 * Does a listing's title carry a retailer's mark that it is not new: renewed,
 * refurbished, recertified, reconditioned, remanufactured, open-box, pre-owned
 * or used?
 *
 * 🔴 **Never proposed on a page's model alone** (the lead, 2026-11-12). The
 * committed Amazon search for `MH304LL/A` lists `B0H7LNKQ37`, "… (Renewed)",
 * beside the new iPad Air; a person accepting it would show a renewed price
 * as Amazon's price for the client's product.
 *
 * ⚠️ **"Used" alone says nothing**: "used in offices" or "most used" describes
 * a NEW product. It counts only as a mark: set apart by punctuation, with a
 * condition, or first. A denied mark ("Not Refurbished", "Never Used") does not.
 */
export function isPreOwned(title: string): boolean {
  const spaced = title.replace(/\s+/g, " ").trim();
  return NOT_NEW.some((mark) => mark.test(spaced));
}

/**
 * Whether a listing is not new, by the condition its retailer states or, where
 * it states none, by its title. 🔴 The one test of it: Newegg's title says so on
 * 3 of 137 such listings.
 */
export function isNotNew(listing: {
  readonly title: string | null;
  readonly secondHand?: boolean;
}): boolean {
  return listing.secondHand === true || isPreOwned(listing.title ?? "");
}

/** A signal the scorer can credit. The keys of `WEIGHTS`, and nothing else. */
export type ScoreSignal = keyof typeof WEIGHTS;

/**
 * The score, and which named signals produced it.
 *
 * 🔑 **`scoreCandidate` delegates to this rather than the reverse.** Two
 * implementations of this arithmetic is how a signal list comes to disagree
 * with the number it explains — and the number is load-bearing: the 53-row
 * replay's outcome split is the only property of this module anybody has
 * measured. A check pins the score against the corpus for exactly that
 * reason.
 *
 * ⚠️ `signals` is a SET, so `queryToken` appears once however many tokens
 * hit. The score still counts every one — it is computed in the same pass —
 * because the count is what ranks a candidate and the name is only what
 * explains it to a person.
 */
export interface ScoreBreakdown {
  readonly score: number;
  /** Which signals fired, strongest weight first. Deduplicated. */
  readonly signals: readonly ScoreSignal[];
}

export function scoreBreakdown(input: ScoreInput): ScoreBreakdown {
  const { candidate, partNumbers, brand, barcode, queryTokens } = input;
  const haystack =
    `${candidate.title} ${candidate.model ?? ""} ${candidate.brand ?? ""}`.toLowerCase();
  const model = (candidate.model ?? "").toUpperCase();
  let score = 0;
  const fired = new Set<ScoreSignal>();
  // 🔑 One helper, so a credit cannot be added without naming its signal.
  const credit = (signal: ScoreSignal): void => {
    score += WEIGHTS[signal];
    fired.add(signal);
  };

  // The manufacturer encoded its item reference in the barcode, and the
  // retailer's model field carries it — near-conclusive before spending a probe.
  const core = gtinCore(barcode);
  if (core !== "" && model !== "") {
    const digits = model.replace(/\D/g, "");
    if (digits.length >= 4 && core.padStart(12, "0").includes(digits)) {
      credit("partNumberInsideBarcode");
    }
  }

  for (const partNumber of partNumbers) {
    const p = partNumber.toUpperCase();
    if (model !== "" && model === p) credit("partNumberExact");
    else if (holdsOrIsHeld(input, model, p)) credit("partNumberContains");
    else if (model !== "" && sharedPrefixLength(model, p) >= 5)
      credit("partNumberSharedPrefix");
    else if (haystack.includes(p.toLowerCase())) credit("partNumberInText");
  }

  // Sibling variants cluster on consecutive barcodes, so once the brand is
  // right the exact item is usually a few probes away — rank the whole family
  // above cross-brand noise.
  if (
    brand !== null &&
    candidate.brand !== null &&
    candidate.brand.toLowerCase() === brand.toLowerCase()
  ) {
    credit("brandMatch");
  }

  for (const token of queryTokens) {
    if (haystack.includes(token)) credit("queryToken");
  }

  // 🔴 First-party outranks marketplace, and the reason is whose barcode the
  // page carries: a marketplace listing publishes the SELLER's barcode —
  // observed on a network-switch offer reporting an unrelated one. So a
  // first-party match is strong evidence and a marketplace mismatch is weak.
  // `null` means the retailer does not expose the distinction, and scores
  // nothing rather than being assumed either way.
  if (candidate.isFirstParty === true) credit("firstParty");
  // Only a stated `true`: unknown stock (`null`) earns nothing.
  if (candidate.inStock === true) credit("inStock");

  // Strongest weight first, so a reader sees the load-bearing signal first.
  const signals = [...fired].sort((a, b) => WEIGHTS[b] - WEIGHTS[a]);
  return { score, signals };
}

/**
 * The score alone.
 *
 * ⚠️ Delegates rather than duplicating: see `ScoreBreakdown`. Every existing
 * caller keeps this signature, so nothing about ranking changed.
 */
export function scoreCandidate(input: ScoreInput): number {
  return scoreBreakdown(input).score;
}

/** Best first. Ties keep their original order, so a run is deterministic. */
export function rankCandidates(
  candidates: readonly ParsedCandidate[],
  input: Omit<ScoreInput, "candidate">,
): { candidate: ParsedCandidate; score: number }[] {
  return candidates
    .map((candidate, index) => ({
      candidate,
      score: scoreCandidate({ ...input, candidate }),
      index,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ candidate, score }) => ({ candidate, score }));
}

/**
 * Does the pool already hold something conclusive enough that further searching
 * can only add noise? With no `barcode`, only a model that is a part number is.
 */
export function hasConclusiveCandidate(
  candidates: readonly ParsedCandidate[],
  partNumbers: readonly string[],
  barcode: string | null,
): boolean {
  const upper = partNumbers.map((p) => p.toUpperCase());
  return candidates.some((candidate) => {
    const model = (candidate.model ?? "").toUpperCase();
    if (model !== "" && upper.includes(model)) return true;
    return (
      barcode !== null &&
      scoreCandidate({
        candidate,
        partNumbers: [],
        brand: null,
        barcode,
        queryTokens: [],
      }) >= WEIGHTS.partNumberInsideBarcode
    );
  });
}

/** A brand's first word, upper-cased and stripped to letters and digits. */
export const brandWord = (value: string): string =>
  (value.trim().split(/\s+/)[0] ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Does a listing's brand agree with the item's — `true` when the item's brand
 * is unknown, because nothing then refutes it.
 *
 * 🔑 **First words, as the B&H investigation compared them**, because the two
 * sides spell one brand differently: the client's list says "IMAK Products"
 * and "CyberPower Systems" where the retailer says "IMAK" and "CyberPower". The
 * listing's brand where it states one, else its title's first word — a title
 * leads with the brand at every retailer read so far.
 */
export function brandAgrees(
  itemBrand: string | null,
  candidate: Pick<ParsedCandidate, "brand" | "title">,
): boolean {
  if (itemBrand === null) return true;
  const want = brandWord(itemBrand);
  if (want === "") return true;
  return brandWord(candidate.brand ?? candidate.title) === want;
}

/**
 * The colours a name states, each in the ways the client's list shortens it.
 * Not `BLU` or `IVORY`: they are all that names a "Shelly BLU H&T ZB Ivory".
 */
const COLOURS: readonly (readonly string[])[] = [
  ["BK", "BLK", "BCK", "BLACK"],
  ["WH", "WT", "WHT", "WHITE"],
  ["GRY", "GRAY", "GREY"],
  ["SLV", "SILVER"],
  ["BLUE"],
  ["RED"],
  ["PINK"],
  ["GREEN"],
];
/** A listing of the product often leaves out its colour or its pack size. */
const isColourOrPack = (word: string): boolean =>
  COLOURS.some((names) => names.includes(word)) ||
  /^\d*(?:PK|PACK)$/.test(word);

/** Does the title state another colour, and not the one the name states? */
export function anotherColour(name: string, title: string): boolean {
  const coloursOf = (text: string) => {
    const words = wordsOf(text, /[^a-z0-9]+/i);
    return COLOURS.filter((names) => names.some((n) => words.includes(n)));
  };
  const [ours, theirs] = [coloursOf(name), coloursOf(title)];
  return (
    ours.length > 0 &&
    theirs.length > 0 &&
    !ours.some((colour) => theirs.includes(colour))
  );
}

/** What follows is what a product is made for, not what it is. */
const MADE_FOR = /\b(?:for|fits|compatible)\b/i;
const whatItIs = (text: string): string => text.split(MADE_FOR)[0] ?? "";

export const lettersAndDigits = (text: string): string =>
  text.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** A decimal is one word, its point kept as a letter: `3.0` is `3P0`, not 30. */
const wordsOf = (text: string, between: RegExp): string[] =>
  text
    .replace(/(\d)\.(?=\d)/g, "$1P")
    .split(between)
    .map(lettersAndDigits)
    .filter(Boolean);

/**
 * Does the title state another capacity, and not one the name states? A kit is
 * what its pieces add up to: `2 x 32GB`, `2 pcs 32GB` and `32GB x 2` are 64GB,
 * but `SN850X 8TB` is 8TB.
 */
function anotherCapacity(name: string, title: string): boolean {
  const capacities = (text: string): string[] =>
    [
      ...text.matchAll(
        /(?:\b(\d\d?)\s*(?:[x×]|pcs?)\s*)?(\d+(?:\.\d+)?)\s*([GT]B)(?:\s*[x×]\s*(\d\d?))?\b/gi,
      ),
    ].map(
      ([, before, size, unit, after]) =>
        `${Number(before ?? after ?? 1) * Number(size)}${unit?.toUpperCase()}`,
    );
  const [ours, theirs] = [capacities(name), capacities(title)];
  return (
    ours.some((value) => !theirs.includes(value)) &&
    theirs.some((value) => !ours.includes(value))
  );
}

/** The fewest letters and digits that make a part number one product's alone. */
const MIN_UNIQUE_PART_NUMBER_CHARS = 7;

/**
 * Is a listing's stated model the client's own part number, and one no other
 * brand is likely to use: 7 characters or more, letters and digits both?
 *
 * 🔑 What tells a sub-brand (Dell's `AW2723DF`, listed as Alienware) from an
 * unrelated product (`60090`: a wrist rest's, and a pair of binoculars').
 */
export function isUniquePartNumber(model: string, partNumber: string): boolean {
  const own = normalisePageModel(partNumber);
  return (
    normalisePageModel(model) === own &&
    alphanumericLength(own) >= MIN_UNIQUE_PART_NUMBER_CHARS &&
    /[A-Z]/.test(own) &&
    /\d/.test(own)
  );
}

/** Does the text spell it in whole words, whatever its spaces and punctuation? */
function spells(text: string, partNumber: string): boolean {
  const own = lettersAndDigits(partNumber);
  const words = text.toUpperCase().split(/[^A-Z0-9]+/);
  return words.some((_, at) => {
    let run = "";
    for (let i = at; i < words.length && run.length < own.length; i++)
      run += words[i] ?? "";
    return run === own;
  });
}

/** The fewest letters and digits of one a title may spell with spaces. */
const MIN_SPELLED_PART_NUMBER_CHARS = 10;
/** 🔴 Not the accessories a product comes with: after "and", "with" or "&". */
const SPARE_PART =
  /\breplacement\b|(?<!(?:\band|\bwith|&)\s+)\baccessor(?:y|ies)\b/i;

/**
 * Does a title spell the client's own part number in whole words, whatever its
 * spaces and punctuation, before any "for"? `BLINK500PROXB2` is "Blink 500 Pro
 * X B2". Of 10 characters or more, letters and digits both, it is one
 * product's alone, whatever brand its seller states. 🔴 Never a replacement or
 * an accessory, unless a name of the item says it is one: a screen or ear pads
 * state the number of what they are made for.
 */
export function spellsPartNumber(
  title: string,
  partNumber: string,
  names: readonly string[],
): boolean {
  const own = lettersAndDigits(partNumber);
  return (
    (!SPARE_PART.test(title) || names.some((n) => SPARE_PART.test(n))) &&
    own.length >= MIN_SPELLED_PART_NUMBER_CHARS &&
    /[A-Z]/.test(own) &&
    /\d/.test(own) &&
    spells(whatItIs(title.slice(0, EVIDENCE_LIMITS.title)), own)
  );
}

/**
 * The words of a name that tell a product, and which of them a title holds.
 *
 * Not telling: the brand, a colour or pack size, a single letter, and two
 * letters with no digit. Only what stands before "for", "fits" or "compatible"
 * is read, so a case for the product is not the product.
 */
function tellingWords(
  name: string,
  listed: string,
  brand: string | null,
): { readonly telling: readonly string[]; readonly found: readonly string[] } {
  const title = wordsOf(whatItIs(listed), /[^a-z0-9]+/i);
  /**
   * From where a word of the title starts, run together where it is split:
   * `K10HE` in "K10 HE", `2TB` in "2 TB". One of 4 characters or more may be cut
   * short (`BATT`), unless letters end its number: 265K is not a 265KF. A short
   * number stands alone: 32 is not in "USB 3.2".
   */
  const startsAt = (word: string, at: number): boolean => {
    if (title[at] === word) return true;
    if (/^\d{1,3}$/.test(word)) return false;
    let run = "";
    for (let i = at; i < title.length && run.length < word.length; i++)
      run += title[i] ?? "";
    return (
      run === word ||
      (word.length >= 4 && !/\d[A-Z]+$/.test(word) && run.startsWith(word))
    );
  };
  const holds = (word: string): boolean =>
    title.some(
      (_, at) =>
        startsAt(word, at) ||
        // The client's list writes a card's memory `16G`.
        (/^\d+[GT]$/.test(word) && startsAt(`${word}B`, at)),
    );
  const brandWords = wordsOf(brand ?? "", /\s+/);
  const words = wordsOf(whatItIs(name), /[\s,/()+]+/).filter(
    (word) =>
      !brandWords.includes(word) &&
      !isColourOrPack(word) &&
      (word.length > 2 || (word.length === 2 && /\d/.test(word))),
  );
  const telling = [...new Set(words)];
  return { telling, found: telling.filter(holds) };
}

/** The share of a name's telling words a title holds to be opened by it. */
const NAMED_SHARE = 0.5;

/**
 * The listings whose title holds half of a name's telling words or more: the
 * most first, then those not of another colour, then the retailer's own, then
 * in the order given.
 */
export function listingsNamed(
  name: string,
  brand: string | null,
  listings: readonly ParsedCandidate[],
): ParsedCandidate[] {
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  return listings
    .map((candidate) => {
      const title = cut(candidate.title);
      const { telling, found } = tellingWords(cut(name), title, brand);
      return {
        candidate,
        share: found.length / Math.max(1, telling.length),
        offColour: Number(anotherColour(name, title)),
        notOwn: Number(candidate.isFirstParty !== true),
      };
    })
    .filter(({ share }) => share >= NAMED_SHARE)
    .sort(
      (a, b) =>
        b.share - a.share || a.offColour - b.offColour || a.notOwn - b.notOwn,
    )
    .map(({ candidate }) => candidate);
}

/** The share of a name's telling words a look-alike's title holds. */
const LOOK_ALIKE_SHARE = 0.75;

interface ItemAndListing {
  readonly candidate: ParsedCandidate;
  /** The model its page states, else its card's. */
  readonly model: string | null;
  readonly brand: string | null;
  /** What the item is called, by the client, then by another store. */
  readonly names: readonly string[];
  readonly partNumbers: readonly string[];
  /** See `QuerySupport.marketplaceCodesMayBeTheSellers`. Absent = no. */
  readonly codesMayBeTheSellers?: boolean;
}

/** Does its model hold, or is it held by, a part number or name of the item's? */
function statesItsOwn({ model, names, partNumbers }: ItemAndListing): boolean {
  const stated = lettersAndDigits(normalisePageModel(model ?? ""));
  return [
    ...partNumbers,
    ...names.map((text) => text.slice(0, EVIDENCE_LIMITS.title)),
  ]
    .map(lettersAndDigits)
    .some(
      (own) =>
        own.length >= MIN_PAGE_MODEL_CHARS &&
        (own.includes(stated) || stated.includes(own)),
    );
}

/**
 * Does the listing state another capacity, or another part number? A model that
 * may be its seller's own is one only where the title states it too.
 */
function contradicts(input: ItemAndListing): boolean {
  const { candidate, model, names } = input;
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  if (names.some((n) => anotherCapacity(cut(n), cut(candidate.title))))
    return true;
  const stated = lettersAndDigits(normalisePageModel(model ?? ""));
  if (
    input.codesMayBeTheSellers === true &&
    !lettersAndDigits(cut(candidate.title)).includes(stated)
  )
    return false;
  return looksLikePartNumber(model ?? "") && !statesItsOwn(input);
}

const ACCESSORY = /\baccessor(?:y|ies)\b/i;
/**
 * Does its title say it is an accessory of the item ("U1 3D Printer
 * Accessory"): the word right after a name's last telling word? 🔴 Elsewhere it
 * is what a shop calls the product, or what comes with it ("Gaming Accessory",
 * "and Accessories"). Before "bundle", "kit", "pack" or "with" it refuses
 * nothing: a camera's "Accessories Bundle" may hold the camera. Never where a
 * name of the item says it.
 */
function isAccessory({ candidate, names, brand }: ItemAndListing): boolean {
  if (names.some((name) => ACCESSORY.test(name))) return false;
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  const ofWhat = [
    ...cut(candidate.title).matchAll(
      /([^\s,]+)\s+accessor(?:y|ies)\b(?!\s+(?:bundle|kit|pack|with)\b)/gi,
    ),
  ].map(([, word = ""]) => lettersAndDigits(word));
  return names.some((name) => {
    const last = tellingWords(cut(name), "", brand).telling.at(-1);
    return last !== undefined && ofWhat.includes(lettersAndDigits(last));
  });
}

/**
 * How many telling words of the item's name a listing's title holds, where the
 * listing looks like the product by its brand and name — else `0`.
 *
 * 🔴 **Never proof, and never part-number evidence**: it sends a listing whose
 * page publishes no barcode to a person, instead of filing the item as not
 * carried (measured 2026-12-24: about 14 of Amazon's 85 misses).
 *
 * - The brand agrees on its first word, stated or leading the title, or stands
 *   whole from the title's second or third word ("Linsoul Kiwi Ears …", never
 *   "Extreme Pro Micro SDXC" for Micro Center). An unknown one never does,
 *   unlike `brandAgrees`.
 * - 75% of the name's telling words are in the title: two at least, or one with
 *   a digit; and every one with a digit is, because it is what tells an RTX 5070
 *   from an RTX 5080. The better of the names counts. Not telling: the brand, a
 *   colour or pack size, a single letter, and two letters with no digit.
 * - It contradicts no capacity a name states (`32GB`, `4TB`).
 * - Only what stands before "for", "fits" or "compatible" is read, so a case
 *   for the product is not the product; nor is its accessory (`isAccessory`).
 * - It states no other part number: one that is not the item's, nor its name's,
 *   nor holds or is held by either (`Galaxy100`, `AZAS012` for `AS012`); but
 *   one that may be its seller's own counts only where the title states it.
 *
 * A name and a title are read to 512 characters: they are a competitor's and a
 * client's, and matching takes the square of their length.
 */
export function lookAlikeWords(input: ItemAndListing): number {
  const { candidate } = input;
  const [listed = "", ...names] = [candidate.title, ...input.names].map(
    (text) => text.slice(0, EVIDENCE_LIMITS.title),
  );
  const brand = brandWord(input.brand ?? "");
  const brandWords = wordsOf(input.brand ?? "", /\s+/);
  const lead = wordsOf(whatItIs(listed), /\s+/);
  const agrees =
    brandWord(candidate.brand ?? "") === brand ||
    lead[0] === brand ||
    [1, 2].some((at) => brandWords.every((word, i) => lead[at + i] === word));
  if (brand === "" || !agrees) return 0;
  if (contradicts(input) || isAccessory(input)) return 0;

  const held = names.map((name) => {
    const { telling, found } = tellingWords(name, listed, input.brand);
    if (telling.some((word) => /\d/.test(word) && !found.includes(word)))
      return 0;
    return found.length >= telling.length * LOOK_ALIKE_SHARE &&
      (found.length >= 2 || found.some((word) => /\d/.test(word)))
      ? found.length
      : 0;
  });
  return Math.max(0, ...held);
}

/** The brand of a listing that names none. */
const NO_BRAND = /^(?:GENERIC(?:BRAND)?|UNBRANDED)?$/;
export const isNoBrand = (brand: string | null | undefined): boolean =>
  NO_BRAND.test(lettersAndDigits(brand ?? ""));
/** The fewest telling words that make another store's name one product's. */
const WHOLE_NAME_WORDS = 5;

/**
 * How many telling words of the name another store proved are in the title of a
 * listing under no brand, where all of them are: five at least, one with a
 * digit. Else `0`.
 *
 * 🔴 **Never proof**, and it comes after any look-alike of the item's brand.
 * Newegg sells Razer's Kraken Kitty V2 as "Generic Brand" (2026-12-25).
 */
export function unbrandedWords(input: ItemAndListing): number {
  const { candidate, brand } = input;
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  if (!isNoBrand(candidate.brand)) return 0;
  if (contradicts(input) || isAccessory(input)) return 0;
  const known = cut(input.names[1] ?? "");
  const { telling, found } = tellingWords(known, cut(candidate.title), brand);
  return telling.length >= WHOLE_NAME_WORDS &&
    found.length === telling.length &&
    telling.some((word) => /\d/.test(word))
    ? found.length
    : 0;
}

/**
 * A region's code ending a part number, after a separator: `-NA`, `.US`, HP's
 * `#ABA`; and JBL's `AM`, which has none (`JBLT235BTBLKAM`). 🔴 A closed list,
 * as `partNumberStem`'s: `-BK` and `-WT` are colours.
 */
const REGION_CODE =
  /(?:[^A-Z0-9](?:US|WW|EU|UK|CA|AU|JP|NA|INTL)|#AB[A-Z]|(?<=^JBL\w+)AM)$/i;

interface ItemAndOffer extends ItemAndListing {
  /** The client's own. */
  readonly partNumber: string | null;
  /** Those another store proved: a listing stating one contradicts nothing. */
  readonly knownPartNumbers: readonly string[];
  /** Whether its page was read, and shows a manufacturer's other barcode. */
  readonly anotherBarcodeSeen: boolean;
  readonly barcode: string;
  /** By a retailer whose answers to a barcode are never unrelated. */
  readonly answeredTheBarcode: boolean;
}

/** Does it name the item's part number, or did the barcode itself find it? */
const isNamed = (input: ItemAndOffer): boolean =>
  input.answeredTheBarcode ||
  namesThePartNumber({ ...input, queryTokens: [] }) ||
  pageModelNames(input.model ?? "", input.partNumbers) !== null;

/** The item with its part numbers and known ones, for any region. */
const inAnyRegion = (input: ItemAndOffer): ItemAndOffer => ({
  ...input,
  // Cut before its region, one is held by the same of any region.
  partNumbers: [...input.partNumbers, ...input.knownPartNumbers].flatMap(
    (own) => [own, own.replace(REGION_CODE, "")],
  ),
});

/** The length the client's file cuts every part number at. */
export const CUT_PART_NUMBER_LENGTH = 15;

/** The fewest letters and digits of a piece that names the whole by itself. */
const MIN_WHOLE_PIECE_CHARS = 5;

/**
 * Does it name a part number of the item's whole, or one for another region?
 *
 * - In its model, whatever its hyphens, or spelled in its title.
 * - By a whole piece of it as its model, a digit in it: `WD40EFZZ` is
 *   `WD40EFZZ-SPCPAN`, and `RS07` is no `RS072`. Of five characters or more:
 *   none of 119 such pieces is in two products of 300 (2026-12-25). Of four
 *   where a name of the item has it too: `H200` is Adam's `AMS-H200`, and
 *   `RZ04` is every Razer headset's.
 * - By a title that goes on where the client's file cut the number:
 *   `WDBTBU0060BBL-WESN` for `WDBTBU0060BBL-W`. 🔴 Never for one it did not:
 *   `BX80768265KF` is not a `BX80768265`.
 * - By the item's own barcode as its model.
 */
function namesOneWhole(input: ItemAndOffer): boolean {
  const { model, partNumbers } = inAnyRegion(input);
  const stated = lettersAndDigits(model ?? "");
  const title = input.candidate.title.slice(0, EVIDENCE_LIMITS.title);
  const cutShort = input.partNumber ?? "";
  const isPiece =
    stated.length >= MIN_WHOLE_PIECE_CHARS ||
    (stated.length === MIN_PAGE_MODEL_CHARS &&
      input.names.some((name) => spells(name, stated)));
  return (
    pageModelNames(model ?? "", partNumbers) !== null ||
    gtinMatches(stated, input.barcode) ||
    (cutShort.length === CUT_PART_NUMBER_LENGTH &&
      /^\S*\d\S*$/.test(cutShort) &&
      title.toUpperCase().includes(cutShort.toUpperCase())) ||
    partNumbers.some((text) => {
      const own = lettersAndDigits(text);
      return (
        own !== "" &&
        (stated.includes(own) ||
          spells(title, own) ||
          (isPiece && /\d/.test(stated) && spells(text, stated)))
      );
    })
  );
}

/** Does the title lack a number of each name the item has? */
function lacksANumber(input: ItemAndOffer): boolean {
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  const read = input.names
    .map((n) => tellingWords(cut(n), cut(input.candidate.title), input.brand))
    .filter(({ telling }) => telling.length > 0);
  return (
    read.length > 0 &&
    read.every(({ telling, found }) =>
      telling.some((word) => /\d/.test(word) && !found.includes(word)),
    )
  );
}

/** The fewest digits of a model inside the barcode that let it be offered. */
const MIN_OFFERED_BARCODE_DIGITS = 5;

/**
 * Could this listing be the product at all, so that a person may be offered it?
 *
 * 🔴 **Of what is OFFERED only, never of what is proven or opened.** Production
 * offered a surveillance camera for a phone mount, a Disney mug for a mouse
 * bungee and a laptop's replacement screen for the laptop (2026-12-24).
 *
 * - It is what the item is. It holds a word of its name before any "for" (one
 *   with a letter: a screen is 16 inches too), or states the client's own part
 *   number, one no other brand is likely to use. Or it is of the item's brand,
 *   named anywhere before any "for", and names the part number: JOBY makes a
 *   bracket too. An unknown brand agrees with nothing here.
 * - And it has evidence of its own: it names the part number, or the retailer
 *   answered the client's barcode with it. Or, where nothing contradicts it: by
 *   a part number that starts as the item's does, by its look, or by its brand
 *   and the model its name states (`V3`, never a measure or a kit: `32GB`,
 *   `2X16`). 🔴 The start is a family's: an RTX 5090 is `ZT-B50900J-10P`, and
 *   the RTX 5080 it was offered for `ZT-B50800J2-10P`. 🔴 Digits of its model
 *   inside the client's barcode are evidence here from five on: `2023`, a
 *   keyboard's year, is inside a mouse bungee's.
 * - That start is enough under another part number where the title holds the
 *   model its name states and every other number of it, until the page shows
 *   another barcode: LG's C4 is `OLED55C4PUA` and `OLED55C4AUA`.
 * - And 🔴 once its page shows another barcode, only one naming a part number
 *   of the item's whole is offered (`namesOneWhole`): not Moza's `RS07` for
 *   `RS072`, nor `WYZECGS`, the Cam OG, for `WYZECFL2`, the Floodlight v2. The
 *   right one may be under such a barcode too: a seller buys its own.
 */
export function couldBeTheProduct(input: ItemAndOffer): boolean {
  const { candidate, model, names, partNumber } = input;
  const cut = (text: string) => text.slice(0, EVIDENCE_LIMITS.title);
  const title = cut(candidate.title);
  const brand = brandWord(input.brand ?? "");
  const agrees = brand !== "" && brandAgrees(input.brand, candidate);
  // Away from the start, every word of it: a "Night Vision" camera is no Night Owl.
  const words = wordsOf(whatItIs(title), /\s+/);
  const ofBrand =
    agrees ||
    (brand !== "" &&
      wordsOf(input.brand ?? "", /\s+/).every((word) => words.includes(word)));
  const read = names.map((name) => tellingWords(cut(name), title, input.brand));
  const found = read
    .flatMap((words) => words.found)
    // `14P0` is 14.0: no letter in it.
    .filter((word) => /[A-Z]/.test(word.replace(/(\d)P(?=\d)/g, "$1")));
  const digits = (candidate.model ?? "").replace(/\D/g, "");
  const scored = {
    ...input,
    barcode: digits.length < MIN_OFFERED_BARCODE_DIGITS ? "" : input.barcode,
    queryTokens: [],
  };
  const named = isNamed(scored);
  const isOne =
    found.length > 0 ||
    isUniquePartNumber(model ?? "", partNumber ?? "") ||
    // Neither brand nor name known: nothing says it is another product.
    ((ofBrand || (brand === "" && names.every((n) => n.trim() === ""))) &&
      named);
  const isItsModel = (word: string): boolean =>
    /\d/.test(word) &&
    !/^\d+(?:P\d+)?[A-Z]*$/.test(word) &&
    !/^\d+X\d+$/.test(word);
  const holdsItsModel = read.some(({ telling, found: held }) => {
    const numbered = telling.filter((word) => /\d/.test(word));
    return (
      numbered.some(isItsModel) && numbered.every((word) => held.includes(word))
    );
  });
  return (
    isOne &&
    (!input.anotherBarcodeSeen || namesOneWhole(input)) &&
    (named ||
      (hasPartNumberEvidence(scored) &&
        (holdsItsModel || !contradicts(inAnyRegion(input)))) ||
      lookAlikeWords(input) > 0 ||
      (agrees &&
        found.some(isItsModel) &&
        !contradicts(input) &&
        !isAccessory(input)))
  );
}

/**
 * Is it another model of the item's family, whose page is asked after the rest
 * of the family's?
 *
 * LG's G6 and C6 took a C4's three pages at Best Buy, and its own was never
 * opened (2026-12-24). It states another part number that starts as the item's
 * does, and 🔴 its title lacks a number of each name the item has: two listings
 * proven for a 32GB card and a mouse mat state another part number too.
 */
export function isAnotherModel(input: ItemAndOffer): boolean {
  return (
    hasPartNumberEvidence({ ...input, queryTokens: [] }) &&
    !isNamed(input) &&
    contradicts(inAnyRegion(input)) &&
    lacksANumber(input)
  );
}

/** Probe first-party listings before marketplace ones at equal evidence. */
export function probeOrder(
  ranked: readonly { candidate: ParsedCandidate; score: number }[],
): { candidate: ParsedCandidate; score: number }[] {
  return [...ranked].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aOwn = a.candidate.isFirstParty === true ? 0 : 1;
    const bOwn = b.candidate.isFirstParty === true ? 0 : 1;
    return aOwn - bOwn;
  });
}

/** Exported for the query plan's token set. */
export function tokenise(queries: readonly string[]): string[] {
  const out = new Set<string>();
  for (const query of queries) {
    for (const token of query.toLowerCase().split(/\s+/)) {
      if (token.length >= 2) out.add(token);
    }
  }
  return [...out];
}

export { manufacturerItemRef };
