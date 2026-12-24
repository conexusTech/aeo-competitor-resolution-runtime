/**
 * Running a whole client list.
 *
 * A run is tens of thousands of paid requests and hours of wall clock, so the
 * three properties that matter are: it survives being killed, it never re-buys
 * what it already has, and it can say what it spent.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { pagesAtOnce, type RetailerAdapter } from "./adapters/types.js";
import { RequestMeter } from "./fetcher/meter.js";
import type { Fetcher } from "./fetcher/types.js";
import { createIndexCache } from "./product-index.js";
import {
  DEFAULT_OPTIONS,
  createProbeMemory,
  resolveItem,
  type Resolution,
  type ResolveOptions,
  type ResolveRequest,
} from "./resolve.js";

/**
 * Measured request cost per row, from the handover's own 53-row run.
 *
 * ⚠️ **`USD_PER_1000_REQUESTS` has never been checked against an invoice.** The
 * request COUNTS are measured; the money is not. A figure derived from it is an
 * estimate and must never be presented to a client as a price.
 *
 * 🔴 **These are MEANS, not ceilings, and one caller labelled them
 * "worst-case" until 2026-09-11.** A live 3-row run spent 16 requests against
 * an estimate of 14. 🔑 **A miss costs more than a hit** — a verified row
 * stops when a candidate is proven, a not-found row exhausts every query
 * variant first — so a list with a worse hit rate than the spike's 53 rows
 * costs more per row than this predicts. Anything rendering these must not
 * call the result a maximum.
 */
export const COST = {
  /**
   * With a part number in hand: one search, roughly one probe.
   *
   * ⚠️ **NOT measured, and deliberately left alone.** The 53-row run this
   * module is derived from carries **no part numbers at all**, so every one of
   * its rows took the derived-identity path. This figure comes from the
   * handover's §8 as the baseline it compared inference against — reasoned,
   * not observed.
   *
   * 🔴 **It was tempting to "also bump this one" when the sibling below was
   * corrected, and that would have been the worse error**: laundering an
   * unmeasured number into a measured-looking one, in a block whose whole claim
   * is that its figures are traceable. It stays at 2 until a list WITH part
   * numbers is run.
   */
  requestsPerItemWithPartNumber: 2,
  /**
   * Without one: a search-engine lookup, the retailer searches, and the probes.
   *
   * 🔴 **This was 4.70 until 2026-09-11 and it was 42% low, because it
   * assumed ONE retailer search per row.** The old note read "one Google
   * resolve + one Newegg search + 2.70 product-page probes" — 1 + 1 + 2.70. But
   * the same 53-row fixture records **2.98 queries per row**, not one: a row
   * whose first query misses tries the next variant, up to
   * `MAX_QUERY_ATTEMPTS`.
   *
   * 🔑 **Corrected arithmetic over the same committed data:**
   * 1 lookup + 2.98 queries + 2.70 probes = **6.68**, rounded to 6.7.
   *
   * 🔑 **Three independent measurements agree and the old constant was the
   * outlier:**
   * - 6.68 — `test/fixtures/measured-run-53.json`, pinned by a check below
   * - 6.4 — the handover spike's OWN run log over its first 50 rows
   *   (322 requests, $0.32), in that repo at
   *   `recon/captures/newegg-upc/full-run.log`
   * - 6.2 — a live 10-row queue run on 2026-09-11
   *
   * ⚠️ **Rounded UP rather than down.** 6.7 slightly overstates 6.68, and for
   * a figure shown to a client before they authorise spend that is the safer
   * direction: a run that comes in under its estimate is a good surprise.
   */
  requestsPerItemDerivedIdentity: 6.7,
  usdPer1000Requests: 1,
} as const;

export interface RunProgress {
  readonly completed: number;
  readonly total: number;
  readonly outcomes: Readonly<Record<Resolution["outcome"], number>>;
  /** Requests sent to the vendor so far: every attempt. */
  readonly liveRequests: number;
  /** Of those, pages the vendor delivered. */
  readonly pagesDelivered: number;
  readonly estimatedUsd: number;
}

export interface RunOptions extends ResolveOptions {
  /**
   * Items resolved at once — which is pages at once, since an item fetches its
   * pages one after another. Politeness, not throughput.
   *
   * 🔑 `null` means the adapter's own `pacing.pagesAtOnce`. A queue run sets
   * the job's figure here; whatever is set is clamped by `pagesAtOnce()` to
   * `MAX_PAGES_AT_ONCE`.
   */
  readonly concurrency: number | null;
  /** Directory for the journal. */
  readonly runDir: string;
  /** Journal filename within `runDir`. */
  readonly journalName: string;
  readonly onProgress?: ((progress: RunProgress) => void) | undefined;

  /**
   * Called once per resolution, **after** it is on disk.
   *
   * 🔑 The ordering is the point. A caller reporting a finding somewhere else —
   * the gateway — must never describe one the journal does not hold: a
   * container dying in that window would leave the finding filed remotely and
   * absent locally, so a resume would neither re-resolve it nor re-send it, and
   * nothing anywhere would say what became of that item.
   *
   * Awaited, so a slow consumer applies backpressure rather than growing an
   * unbounded queue behind a run that fetches for hours. A rejection is left to
   * propagate — the pipeline does not decide what a reporting failure means.
   */
  readonly onResolved?:
    ((resolution: Resolution) => void | Promise<void>) | undefined;

  /**
   * Asked before each item of the first pass whether to take another.
   *
   * What a caller can stop a run early with; the run stops itself only when
   * the vendor refuses our account. A queue run answers no when the
   * gateway says the run no longer exists — buying pages for findings nobody
   * will accept is pure waste — when the job's time budget is spent, and when
   * the cluster has told the container to stop, so the rest can go to a fresh
   * container. Either way an item already taken is finished, and an item
   * never taken is never bought.
   */
  readonly shouldContinue?: (() => boolean) | undefined;

  /**
   * Asked before each item of the end-of-run retry pass whether to retry it.
   * Absent, `shouldContinue` answers.
   *
   * 🔑 **Separate from `shouldContinue` because the two stop for different
   * reasons.** A spent time budget stops new items but not the retry: the
   * held-back items are this container's own, already paid for once, and
   * leaving them unfiled hands them to the next container — first in line,
   * re-bought by every container after it. Whatever this says no to is filed
   * with its first attempt's result: a failure with its reason, or a finding
   * held for this pass (`Resolution.heldForRetry`), never a miss.
   */
  readonly shouldRetry?: (() => boolean) | undefined;

  /**
   * Told of each item whose first attempt failed, or found what a better
   * listing would replace, and is held back for the retry pass. Every one is
   * later filed through `onResolved` — unless the caller stops waiting first or
   * the vendor refuses our account, and this is how it can say how many.
   */
  readonly onHeldBack?: ((item: ResolveRequest) => void) | undefined;
}

export const RUN_DEFAULTS: RunOptions = {
  ...DEFAULT_OPTIONS,
  concurrency: null,
  runDir: "./runs",
  journalName: "resolutions.jsonl",
};

/**
 * Every resolution already on disk for this run, keyed by barcode.
 *
 * 🔑 This is the resume. Without it a run killed at hour three restarts at
 * hour zero and pays for the first three hours again.
 */
export async function readJournal(
  journalPath: string,
): Promise<Map<string, Resolution>> {
  const done = new Map<string, Resolution>();
  let text: string;
  try {
    text = await readFile(journalPath, "utf8");
  } catch {
    return done; // first run
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const resolution = JSON.parse(line) as Resolution;
      done.set(resolution.barcode, resolution);
    } catch {
      // A truncated final line is what a killed process leaves behind. Skipping
      // it costs one re-resolution; refusing to start costs the whole run.
      continue;
    }
  }
  return done;
}

/** A run's unanswered searches, for its summary line. */
export interface SearchTally {
  readonly unfetched: number;
  readonly notAResultsPage: number;
  /** See `Resolution.searchesStrictOnly`. */
  readonly strictOnly: number;
  /** Items with at least one unanswered search. */
  readonly items: number;
}

/**
 * Total the searches a run's retailer never answered.
 *
 * 🔑 **The count §11 asks for is the second one** — searches answered by a
 * page that was not a results page. A block that grows from a handful to
 * every search is the earliest sign a retailer's markup or its patience has
 * changed, and only a total across the run shows it.
 */
export function tallySearches(results: readonly Resolution[]): SearchTally {
  let unfetched = 0;
  let notAResultsPage = 0;
  let strictOnly = 0;
  let items = 0;
  for (const r of results) {
    unfetched += r.searchesUnfetched;
    notAResultsPage += r.searchesNotResultsPage;
    const strict = r.searchesStrictOnly ?? 0;
    strictOnly += strict;
    if (r.searchesUnfetched + r.searchesNotResultsPage + strict > 0) items++;
  }
  return { unfetched, notAResultsPage, strictOnly, items };
}

export function describeSearchTally(tally: SearchTally): string {
  return (
    `searches unanswered: ${tally.unfetched} could not be fetched, ` +
    `${tally.notAResultsPage} came back as not a results page, ` +
    (tally.strictOnly === 0
      ? ""
      : `${tally.strictOnly} never reached the retailer's full search, `) +
    `across ${tally.items} item(s)`
  );
}

export function estimateUsd(requests: number): number {
  return (requests / 1000) * COST.usdPer1000Requests;
}

/** What a list will cost before anything is fetched. */
export function estimateRun(
  itemCount: number,
  itemsWithPartNumber: number,
): { requests: number; usd: number } {
  const withPart = Math.min(itemsWithPartNumber, itemCount);
  const without = itemCount - withPart;
  const requests =
    withPart * COST.requestsPerItemWithPartNumber +
    without * COST.requestsPerItemDerivedIdentity;
  return { requests, usd: estimateUsd(requests) };
}

export async function runList(
  items: readonly ResolveRequest[],
  adapter: RetailerAdapter,
  fetcher: Fetcher,
  options: RunOptions = RUN_DEFAULTS,
): Promise<Resolution[]> {
  const journalPath = path.join(options.runDir, options.journalName);
  await mkdir(options.runDir, { recursive: true });

  const done = await readJournal(journalPath);
  const pending = items.filter((item) => !done.has(item.barcode));

  const outcomes: Record<Resolution["outcome"], number> = {
    verified: 0,
    unverifiable: 0,
    unconfirmed: 0,
    "not-found": 0,
  };
  for (const resolution of done.values()) outcomes[resolution.outcome]++;

  /**
   * 🔑 **One memory for the whole run, and that is the entire point.** A probe
   * made for item 3 answers item 17 for free, which is the case this was built
   * for: a live Amazon run read the verifying listing for one item and filed a
   * different item as an unproven proposal against a listing publishing
   * nothing.
   *
   * ⚠️ Created here rather than passed in, so it cannot outlive the run. A
   * retailer's published barcode is a fact about a page fetched minutes ago.
   */
  const memory = createProbeMemory();

  /**
   * 🔑 **One read of the retailer's product index for the whole run**, beside
   * the memory and for the same reason: every item asks it the same question.
   * Single-flight, so workers that ask at once share one read. See
   * `IndexCache`.
   */
  const index =
    adapter.productIndex === null
      ? undefined
      : createIndexCache(adapter.productIndex, adapter.fetchProfile);

  let cursor = 0;
  /** What a deferred item's first attempt spent and went unanswered, by barcode. */
  const carried = new Map<string, Resolution>();
  let completed = 0;

  /**
   * Items whose pipeline could not complete, held back for one retry after
   * the run has stopped pressing.
   *
   * 🔴 **Measured: the throttle is OURS.** A live 73-row run left 6 items
   * whose identity lookup the vendor answered with an empty body even after
   * the 15-second backoff — and every one of those six returned 250-390 KB on
   * the FIRST attempt, with no wait, once the run was over. The vendor is not
   * blocking those urls; it is rate-limiting us while three workers press it.
   *
   * 🔑 **So the retry waits for the pressure to stop rather than for a timer.**
   * A second pass at the end, one at a time, costs only the failed rows — 8%
   * of that run — and asks at the moment the evidence says the answer is
   * available.
   *
   * ⚠️ **Deferred BEFORE being reported, not retried after.** `offer` skips a
   * clientSku the gateway has already acknowledged, so a sweep that ran after
   * reporting would be silently dropped — and, worse, would appear to work on
   * a short, fast list, because nothing is flushed until 100 findings have
   * piled up or the oldest has waited a minute.
   */
  //
  // ⚠️ **Each carries what the first attempt already spent.** A retry's meter
  // starts at zero, so settling on it alone would drop the first attempt's
  // requests — the same spend-vanishing defect the per-item meter was built to
  // remove, reintroduced by the retry. A check caught exactly that.
  const deferred: { item: ResolveRequest; first: Resolution }[] = [];

  /**
   * Settle one item: journal it, then tell the caller.
   *
   * Journalled per item, before anything else — a run must survive being
   * killed between any two items — and `onResolved` only after: see it on why
   * that ordering is the correctness argument rather than a preference.
   */
  const settle = async (resolution: Resolution): Promise<void> => {
    done.set(resolution.barcode, resolution);
    outcomes[resolution.outcome]++;
    completed++;
    await appendFile(journalPath, `${JSON.stringify(resolution)}\n`, "utf8");
    await options.onResolved?.(resolution);
    options.onProgress?.({
      completed,
      total: pending.length,
      outcomes: { ...outcomes },
      liveRequests: fetcher.liveRequestCount,
      pagesDelivered: fetcher.pagesDelivered,
      estimatedUsd: estimateUsd(fetcher.liveRequestCount),
    });
  };

  const mayRetry = options.shouldRetry ?? options.shouldContinue;

  const worker = async (
    queue: readonly ResolveRequest[],
    isRetry = false,
  ): Promise<void> => {
    while (cursor < queue.length) {
      // 🔴 A refused account buys nothing more, in either pass.
      if (fetcher.accountRefused) return;
      // Checked before taking an item rather than after finishing one, so a
      // stop costs at most the item already in flight.
      if ((isRetry ? mayRetry : options.shouldContinue)?.() === false) return;
      const item = queue[cursor++];
      if (item === undefined) return;

      let resolution: Resolution;
      // 🔴 **Metered out here as well as inside `resolveItem`, because the
      // catch branch below needs a number and `resolveItem`'s own meter is
      // unreachable by the time it throws.** Without this the branch reported
      // `requests: 0` for an item whose pipeline had already bought pages —
      // the spend was real and vanished from the meter, which is the one
      // direction a cost figure must never be wrong in.
      const meter = new RequestMeter(fetcher);
      try {
        resolution = await resolveItem(
          item,
          adapter,
          meter,
          options,
          memory,
          index,
          // The after-run retry is the item's last attempt.
          isRetry,
        );
      } catch (error) {
        // The pipeline could not complete. Recorded as a failure with its
        // reason — never as a clean miss, which would report "this retailer
        // does not carry it" for an item nobody managed to look up.
        resolution = {
          barcode: item.barcode,
          clientSku: item.clientSku,
          outcome: "not-found",
          identity: null,
          // A pipeline that could not complete has no ranking to offer.
          alternatives: [],
          // Nothing it asked can be reported, so neither list says anything.
          queriesTried: [],
          queryTrail: [],
          candidatesSeen: 0,
          probes: 0,
          // What it had already bought when it threw — not zero. See the
          // meter above.
          requests: meter.liveRequestCount,
          match: null,
          failure: error instanceof Error ? error.message : String(error),
          // It threw before saying; unknown is counted as none rather than
          // guessed. The failure above is what the run reports for it.
          searchesUnfetched: 0,
          searchesNotResultsPage: 0,
          probesUnanswered: 0,
        };
      }

      // 🔴 Unless the retry proves the item, what the first attempt found stands
      // where it is a proof, where the retry failed, found nothing or was cut
      // short by our refused account, and where it stated a part number (no
      // reason given) and the retry has only a look-alike by name (a reason).
      const first = carried.get(item.barcode);
      const firstStands =
        first?.failure === null &&
        resolution.outcome !== "verified" &&
        (first.outcome === "verified" ||
          resolution.outcome === "not-found" ||
          meter.accountRefused ||
          (first.match?.unverifiableReason === null &&
            resolution.match?.unverifiableReason !== null));

      // 🔴 The refused account cut THIS item's look-up short, so whatever it
      // came to is not what a whole one would have said: neither journalled
      // nor filed, and still untried. Only a barcode proof stands on its own.
      if (
        meter.accountRefused &&
        resolution.outcome !== "verified" &&
        !firstStands
      )
        continue;

      // ⚠️ One retry per item, and only for a pipeline that could not
      // complete, or a finding held for it — never for a clean miss, which is
      // a finding.
      const { heldForRetry, ...attempt } = resolution;
      if ((attempt.failure !== null || heldForRetry === true) && !isRetry) {
        deferred.push({ item, first: attempt });
        options.onHeldBack?.(item);
        continue;
      }

      // A retried item is charged for both attempts, because both were paid —
      // and keeps both attempts' unanswered searches, because both happened
      // in this run and the run reports them.
      if (first !== undefined) {
        const strictOnly =
          (resolution.searchesStrictOnly ?? 0) +
          (first.searchesStrictOnly ?? 0);
        resolution = {
          ...(firstStands ? first : resolution),
          requests: resolution.requests + first.requests,
          searchesUnfetched:
            resolution.searchesUnfetched + first.searchesUnfetched,
          searchesNotResultsPage:
            resolution.searchesNotResultsPage + first.searchesNotResultsPage,
          ...(strictOnly > 0 && { searchesStrictOnly: strictOnly }),
          probesUnanswered:
            resolution.probesUnanswered + first.probesUnanswered,
        };
      }

      await settle(resolution);
    }
  };

  const workers = pagesAtOnce(options.concurrency, adapter.pacing);
  await Promise.all(
    Array.from({ length: Math.min(workers, pending.length) }, () =>
      worker(pending),
    ),
  );

  // ── The second pass ────────────────────────────────────────────────
  //
  // 🔑 **One worker, not three.** The whole reason these failed is that three
  // of them pressing at once is what the vendor rate-limits; retrying them
  // three at a time would recreate the condition being recovered from.
  //
  // ⚠️ Every held-back item is settled after this pass — `isRetry` stops it
  // being deferred a second time, so the queue cannot grow. The exception is
  // a refused account: no container follows an `error`, so an item still owed
  // its retry is left untried rather than filed as a failure. A finding held
  // for the retry is no failure, and is filed.
  //
  // 🔴 **And one the pass does not reach is filed with its first attempt.**
  // `shouldRetry` can say no — a cap past a spent budget, a stop, a run the
  // gateway ended — and until 2026-11-11 such items were simply left unfiled.
  // Unfiled is unfinished, and the gateway serves unfinished items first: a
  // budget yield handed every persistent failure to the next container, which
  // bought it again before any new work, leg after leg. The first attempt is
  // what a failed retry would have filed too: a failure with its reason, or
  // the finding it held.
  if (deferred.length > 0) {
    const held = deferred.splice(0, deferred.length);
    for (const d of held) carried.set(d.item.barcode, d.first);
    cursor = 0;
    // An index that could not be read in the first pass is read once more,
    // now that the run has stopped pressing — by the retry's first item only.
    index?.forgetFailure();
    await worker(
      held.map((d) => d.item),
      true,
    );
    for (const d of held) {
      if (fetcher.accountRefused && d.first.failure !== null) continue;
      if (!done.has(d.item.barcode)) await settle(d.first);
    }
  }

  // Emit in input order regardless of completion order, so a run's output is
  // comparable across runs.
  return items
    .map((item) => done.get(item.barcode))
    .filter((r): r is Resolution => r !== undefined);
}
