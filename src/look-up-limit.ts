/**
 * What one look-up of one product may ask of a store: a number per store, and
 * three and three where a store states none (PRD CI-2.6, lines 283-285). A few
 * more matches are not worth many requests a product (the lead, 2026-12-25).
 *
 * 🔴 **Every page a look-up buys is bought here, and the fetcher is reachable
 * nowhere else in it**, so a step added later cannot pass the limit.
 *
 * ⚠️ Outside it: the vendor's own repeats of one page (`LIVE_DEFAULTS.attempts`),
 * the one second try `runList` gives an item that failed, which is a look-up of
 * its own, a store's product index, read once a run for every item, and the page
 * kept as evidence of a finding (`Capturer`): one request more where it is a
 * picture, under the job's own budget. That buys no page the limit refused.
 */

import { RequestMeter } from "./fetcher/meter.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchProfile,
} from "./fetcher/types.js";
import type { IndexCache, IndexRead } from "./product-index.js";

/** The most one look-up may buy at one store. */
export interface PerLookUp {
  /**
   * Every page that is not a product page of the store: each search of it, the
   * search-engine look-up, the client's catalogue page.
   */
  readonly searches: number;
  /** Product pages of the store. */
  readonly pages: number;
}
/** Jody's rule, at every store that states no other (`Pacing.perLookUp`). */
export const PER_LOOK_UP: PerLookUp = { searches: 3, pages: 3 };

/**
 * A page's body, or which nothing came instead.
 *
 * 🔴 `failed` and `past the limit` are different: the first may answer the
 * item's second try, and the second was never asked, so it is no failure.
 */
export type Bought =
  | { readonly body: string }
  | { readonly body: null; readonly why: "failed" | "past the limit" };

export class LookUpLimit {
  private readonly left: { search: number; page: number };
  private readonly meter: RequestMeter;
  /** Whether anything was asked for once its kind was spent. */
  reached = false;

  constructor(fetcher: Fetcher, { searches, pages }: PerLookUp = PER_LOOK_UP) {
    this.left = { search: searches, page: pages };
    this.meter = new RequestMeter(fetcher);
  }

  /** Requests sent, the product index's read among them. */
  get requests(): number {
    return this.meter.liveRequestCount;
  }

  readIndex(index: IndexCache): Promise<IndexRead> {
    return index.read(this.meter);
  }

  async buy(
    kind: "search" | "page",
    url: string,
    /**
     * The competitor's profile, for a competitor's page only. 🔴 Never for the
     * client's catalogue or the search engine: a competitor's country and
     * timeout say nothing about how those pages are fetched.
     */
    profile: FetchProfile | undefined,
    /** Whether the body told its reader anything; see `Fetcher.fetch`. */
    readable: (body: string) => boolean,
  ): Promise<Bought> {
    if (this.left[kind] <= 0) {
      this.reached = true;
      return { body: null, why: "past the limit" };
    }
    this.left[kind]--;
    try {
      return { body: (await this.meter.fetch(url, profile, readable)).body };
    } catch (error) {
      if (error instanceof FetchFailed) return { body: null, why: "failed" };
      throw error; // a corpus gap is a defect, not a network problem
    }
  }
}
