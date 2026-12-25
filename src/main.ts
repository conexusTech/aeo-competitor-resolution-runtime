/**
 * The container entry point.
 *
 * Two ways in, one pipeline:
 *
 * - **Queue mode**, selected by `TASK_RECORD_ID` being present. The job is read
 *   from the queue **by reference** and the findings stream back to the gateway
 *   as they are made. This is how production runs.
 * - **File mode**, `RESOLUTION_JOB_FILE`. No queue, no gateway, output to
 *   standard output. This is how a local run, a manual re-run and every offline
 *   proof are driven, and it is why the whole suite needs neither service.
 *
 * ⚠️ **File mode is kept deliberately, not left behind.** The previous change's
 * exit criterion is met by replaying a committed corpus with no network;
 * removing the path that makes that possible would trade a free deterministic
 * check for a paid manual one.
 *
 * Deliberately thin: it reads the environment and picks a mode. The sequence a
 * queue run follows lives in `queue-run.ts`, where it can be tested without a
 * container — see that file's docblock for why that split exists.
 */

import { amazonAdapter } from "./adapters/amazon.js";
import { bestbuyAdapter } from "./adapters/bestbuy.js";
import { bhAdapter } from "./adapters/bh.js";
import { costcoAdapter } from "./adapters/costco.js";
import { neweggAdapter } from "./adapters/newegg.js";
import type {
  CategoryReading,
  ListingReader,
  RetailerAdapter,
} from "./adapters/types.js";
import {
  buildVersion,
  fetcherFromEnv,
  readFetcherFromEnv,
  replayDropAnswerEvery,
} from "./fetcher/select.js";
import { jobFileFromEnv, readJobEnvelope } from "./job-file.js";
import {
  GatewayClient,
  ReadRunClient,
  ReadRunGone,
  RunGone,
  gatewayFromEnv,
} from "./gateway/client.js";
import {
  bootstrapFromQueue,
  inQueueMode,
  type ReadDispatch,
} from "./queue/task-record.js";
import { runDispatchedJob } from "./queue-run.js";
import { runReadJob } from "./read-run.js";
import {
  processHooks,
  watchForTermination,
  type StopRequest,
} from "./stop-signal.js";
import { GatewayReporter } from "./reporting/reporter.js";
import {
  describeSearchTally,
  estimateRun,
  runList,
  RUN_DEFAULTS,
  tallySearches,
} from "./run.js";
import type { Resolution } from "./resolve.js";

/**
 * Retailer capability is a registry row in the gateway, not a constant here.
 * This map is the last place a retailer is named at all, and it maps a slug the
 * job supplies to the adapter that implements it — so adding a retailer is a
 * new adapter file and one entry, never a change to the engine.
 */
type Competitor = RetailerAdapter & ListingReader & CategoryReading;

const ADAPTERS: Record<string, Competitor> = {
  [neweggAdapter.slug]: neweggAdapter,
  [amazonAdapter.slug]: amazonAdapter,
  [bestbuyAdapter.slug]: bestbuyAdapter,
  [bhAdapter.slug]: bhAdapter,
  [costcoAdapter.slug]: costcoAdapter,
};

/**
 * Pick the adapter, refusing up front by name. Discovering this mid-run would
 * waste whatever had already been paid for.
 */
function requireAdapter(retailerSlug: string): Competitor {
  const adapter = ADAPTERS[retailerSlug];
  if (adapter === undefined) {
    throw new Error(
      `no adapter for retailer "${retailerSlug}"; this image carries: ` +
        `${Object.keys(ADAPTERS).join(", ")}`,
    );
  }
  return adapter;
}

/**
 * ⚠️ **Delegated rather than read here.** The same value is reported by the
 * gateway client from two other places, and a replayed run has to carry its
 * stamp on all three — see `fetcher/select.ts`.
 */
const version = (): string => buildVersion();

const runDir = (): string =>
  process.env["RESOLUTION_RUN_DIR"] ?? RUN_DEFAULTS.runDir;

/**
 * 🔴 **This said "worst-case" and the number is a MEAN.**
 * `requestsPerItemDerivedIdentity` is the average over the spike's 53 rows,
 * so a run can exceed it.
 *
 * ⚠️ **The number is deliberately not repeated here.** This comment said
 * "is 4.7" and went stale the moment the constant was corrected to 6.7 —
 * a third copy of a fact that already exists as the constant and in
 * `test/run.spec.ts`. Read `COST.requestsPerItemDerivedIdentity`.
 *
 * 🔴 **And the measurement this comment used to cite has DISSOLVED.** It
 * read: a live 3-row run spent 16 requests against an estimate of 14, over
 * by 14%. Against the corrected 6.7/row that same run is **below** an
 * estimate of 20.1, and a later 10-row queue run measured 6.2/row, also
 * below — both live runs to date came in under the corrected estimate.
 *
 * 🔑 **The claim survives because it rests on STRUCTURE rather than on that
 * coincidence**, which is the correction `test/run.spec.ts` already made and
 * this comment had not. A miss costs more than a hit: a verified row stops
 * as soon as a candidate is proven, while a not-found row spends a
 * search-engine lookup, every query variant and its whole probe budget. So a
 * list with a worse hit rate than the spike's costs MORE per row than this
 * predicts, whatever the constant happens to be.
 *
 * ⚠️ **The true ceiling is 132 pages for one try at an item**, far above the mean.
 * A store that answers a barcode can cost 27:
 *
 * - 4 where the retailer answers a barcode: its search, then
 *   `BARCODE_STAGE_PROBES` (2) pages, and one second-hand listing's;
 * - 2 to identify the item: the client's catalogue page and one search-engine
 *   lookup;
 * - 4 for what other stores state: `MAX_KNOWN_PART_NUMBERS` (2) searches, and
 *   `APART_PAGES` (2) pages;
 * - 7 searches: `MAX_QUERY_ATTEMPTS` (6), and the client's name spelled out;
 * - 10 product pages: `maxProbes` (8, or 3 at Best Buy, B&H and Costco), and past
 *   them one second-hand listing's and one that looks like the item by its name.
 *
 * Best Buy can ask the client's part number, with the brand and without, twice
 * more each (`RetailerAdapter.isLookAlikesOnly`); with five product pages fewer
 * it stays under 27.
 *
 * A store that answers none can cost 29. It spends none of the first four, and
 * up to three instead on a part number the client's file cut short, asked
 * without its end, and up to five on the name another store uses: that search,
 * the one by the words it shares with the client's, and `NAME_PAGES` (3) pages.
 * An item with a part number to cut needs neither the search-engine lookup nor
 * its name spelled out, two fewer.
 *
 * 🔴 Newegg can cost 132: five more, three searches for part numbers without
 * their punctuation and `APART_PAGES` pages; and each of its 14 searches can be
 * asked at seven more addresses (`RetailerAdapter.strictSearch`).
 *
 * An item that fails is tried once more after the run, so 264; and each page
 * is up to `LIVE_DEFAULTS.attempts` (3) requests, so 792. Pricing against that
 * would overstate every ordinary run, so the label is corrected rather than
 * the arithmetic.
 */
function announce(itemCount: number, adapter: RetailerAdapter): void {
  const { requests, usd } = estimateRun(itemCount, 0);
  console.log(
    `resolution-runtime ${version()}: ${itemCount} items against ` +
      `${adapter.slug}; ~${requests.toFixed(0)} requests ON AVERAGE ` +
      `(a mean, not a ceiling — a miss costs more than a hit), ` +
      `~${usd.toFixed(2)} ESTIMATED (the rate is not invoice-validated)`,
  );
}

/**
 * How many of a fetcher's failures were the vendor answering with nothing.
 *
 * ⚠️ Read defensively: only the live fetcher counts throttles, and a replayed
 * run has no vendor to be throttled by.
 */
function throttleCountOf(fetcher: unknown): number | null {
  const n = (fetcher as { throttleCount?: unknown })?.throttleCount;
  return typeof n === "number" ? n : null;
}

function tally(
  results: readonly Resolution[],
  liveRequests: number,
  pagesDelivered: number,
  throttled: number | null = null,
): void {
  const byOutcome = results.reduce<Record<string, number>>((acc, r) => {
    acc[r.outcome] = (acc[r.outcome] ?? 0) + 1;
    return acc;
  }, {});
  const failures = results.filter((r) => r.failure !== null).length;

  console.log(`\n--- done ---`);
  console.log(`items:     ${results.length}`);
  for (const [outcome, count] of Object.entries(byOutcome)) {
    console.log(`  ${outcome.padEnd(14)} ${count}`);
  }
  console.log(`failures:  ${failures}`);
  // 🔴 **Broken out because it is the actionable half.** A run reporting
  // `failures: 16` says something went wrong; one reporting `16 of them
  // throttled` says the vendor refused and the backoff is the lever. A live
  // 73-row run had 16 failures and every one was this.
  if (throttled !== null && throttled > 0) {
    console.log(
      `  of which throttled: ${throttled} — the vendor answered with an ` +
        `empty body and would not yield within the backoff`,
    );
  }
  // 🔑 §11 asks for the second figure: searches a page that was not a results
  // page answered. Printed on every run, zeros included, so its absence is
  // never mistaken for "none".
  console.log(describeSearchTally(tallySearches(results)));
  console.log(`requests:  ${liveRequests} sent, ${pagesDelivered} delivered`);
}

/**
 * A listing read run: read each listing's page once and report the readings.
 *
 * 🔑 **Same image, same catalog entry, same credentials** — only the payload
 * differs. No reporter journal, no capturer and no run directory: a read is one
 * fetch per listing with nothing to resume and nothing to keep.
 */
async function readFromQueue(
  read: ReadDispatch,
  stop: StopRequest,
): Promise<number> {
  const client = new ReadRunClient(gatewayFromEnv(), read.listingReadRunId);
  // 🔴 The cache is off: a reading is the page now, never one bought earlier.
  const fetcher = readFetcherFromEnv();
  console.log(`resolution-runtime ${version()}: listing read mode`);
  const result = await runReadJob({
    client,
    readerFor: requireAdapter,
    fetcher,
    stop,
  });
  // A read run a person cancelled is gone, not failed: like a resolution
  // run the gateway says is gone, nothing is left to file.
  if (result.stoppedEarly) return 0;
  return result.undelivered + (result.categoriesLost ? 1 : 0);
}

/**
 * Run the queued job; what it made that the gateway never accepted.
 * Non-zero, and the container exits 1 — see `main`.
 */
async function runFromQueue(stop: StopRequest): Promise<number> {
  const queued = await bootstrapFromQueue();
  if (queued === null) {
    // Unreachable: the caller checked. An assertion rather than a non-null
    // cast, so the two checks cannot drift apart silently.
    throw new Error("queue mode was selected but no dispatch was resolved");
  }
  if (queued.mode === "read") return readFromQueue(queued.read, stop);
  const dispatch = queued.resolution;

  const client = new GatewayClient(gatewayFromEnv(), {
    runId: dispatch.resolutionRunId,
    tenantId: dispatch.tenantId,
    organizationId: dispatch.organizationId,
  });
  // 🔴 **Live unless the environment names a corpus.** Until this row, both
  // paths built the live fetcher unconditionally, so the committed corpus was
  // unreachable from the container and a dispatched run could not happen
  // without a paid credential.
  //
  // ⚠️ Built BEFORE the reporter now, because the reporter reads its counter.
  const fetcher = fetcherFromEnv();
  // Replay only, and refused here — before anything is bought — otherwise.
  const dropAnswerEvery = replayDropAnswerEvery();
  const reporter = new GatewayReporter(client, {
    runDir: runDir(),
    // 🔑 **Every event this run sends carries what it has bought so far**, and
    // the gateway takes a `GREATEST` of it. Without this the gateway summed the
    // per-item figures out of each batch, which under-reports by every
    // suppressed finding and double-counts a resend — and recorded nothing at
    // all for a run that died before its first progress tick.
    requestsSpent: () => fetcher.liveRequestCount,
    // 🔑 Beside it, never instead: `requestsSpent` is every attempt sent,
    // this is the pages that came back.
    pagesDelivered: () => fetcher.pagesDelivered,
    dropAnswerEvery,
  });

  const result = await runDispatchedJob({
    dispatch,
    client,
    reporter,
    adapterFor: requireAdapter,
    fetcher,
    runList,
    baseOptions: {
      ...RUN_DEFAULTS,
      runDir: runDir(),
      clientCatalogueUrlTemplate:
        process.env["RESOLUTION_CLIENT_CATALOGUE_URL_TEMPLATE"] ?? null,
    },
    stop,
  });

  tally(
    result.resolutions,
    result.liveRequests,
    fetcher.pagesDelivered,
    throttleCountOf(fetcher),
  );
  return result.unfiled;
}

/** A local or manual run: no queue, no gateway, output to the console. */
async function runFromFile(): Promise<void> {
  const envelope = await readJobEnvelope(jobFileFromEnv());
  const adapter = requireAdapter(envelope.retailerSlug);
  announce(envelope.items.length, adapter);

  const fetcher = fetcherFromEnv();
  const results = await runList(envelope.items, adapter, fetcher, {
    ...RUN_DEFAULTS,
    runDir: runDir(),
    clientCatalogueUrlTemplate: envelope.clientCatalogueUrlTemplate ?? null,
    onProgress: (progress) => {
      if (progress.completed % 25 !== 0) return;
      console.log(
        `[${progress.completed}/${progress.total}] ` +
          `verified=${progress.outcomes.verified} ` +
          `unverifiable=${progress.outcomes.unverifiable} ` +
          `unconfirmed=${progress.outcomes.unconfirmed} ` +
          `not-found=${progress.outcomes["not-found"]} | ` +
          `${progress.liveRequests} requests, ` +
          `~$${progress.estimatedUsd.toFixed(2)}`,
      );
    },
  });

  tally(
    results,
    fetcher.liveRequestCount,
    fetcher.pagesDelivered,
    throttleCountOf(fetcher),
  );
}

async function main(): Promise<void> {
  if (!inQueueMode()) {
    await runFromFile();
    return;
  }
  // 🔴 **Listening before anything else.** The cluster sends SIGTERM at the
  // queue's deadline, on a cancel, on a node drain and on an eviction; with no
  // listener Node dies on the spot and every buffered finding goes with it.
  // File mode does not listen: it reports to standard output and resumes from
  // its journal.
  const stop = watchForTermination(processHooks());
  let unfiled = 0;
  try {
    unfiled = await runFromQueue(stop);
  } catch (error) {
    if (!(error instanceof RunGone || error instanceof ReadRunGone)) {
      throw error;
    }
    // Not a failure of this container. The run ended before it started, so
    // there is nothing to report and nothing to retry.
    console.log(error.message);
  } finally {
    stop.dispose();
  }
  // 🔴 **A run that could not file never reports success** — not even with
  // the queue's exit code. 1 marks the task failed, so the gateway ends this
  // leg at once; a resolution run's next leg serves the unfiled items.
  const code = unfiled > 0 ? 1 : 0;
  if (stop.askedAt !== null) {
    // 🔴 **Leave now, inside the grace period.** An item abandoned in flight
    // is still running, and left alone it would go on fetching after the
    // hand-back (the sealed reporter sends nothing for it). Exit 1 when
    // anything made went unfiled — a batch still waiting out a resend when
    // the closing steps gave up at 27 s included. Exit 0 says every finding
    // was filed, NOT that `yielded` reached the gateway: a hand-back the
    // gateway did not answer was abandoned at 27 s and still ends here. The
    // backstop's exit 1 at 28.5 s is only for a wait nothing else bounds,
    // such as the job fetch.
    process.exit(code);
  }
  if (code !== 0) process.exitCode = code;
}

await main();
