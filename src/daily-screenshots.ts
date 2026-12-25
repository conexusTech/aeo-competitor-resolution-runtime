/**
 * The screenshots a daily check was asked for, taken after its last reading is
 * filed and before it completes.
 *
 * 🔴 **One request a page, never repeated, and never the check's business.** A
 * picture the store did not give is reported and left; a gateway that takes
 * none ends the pictures, not the read. Nothing here throws.
 */

import type { ListingReader } from "./adapters/types.js";
import { Refusals } from "./capture/refusals.js";
import {
  artifactFrom,
  MOST_UNREAD,
  pictureProfile,
  tooLargeToKeep,
} from "./capture/types.js";
import type { Clock } from "./clock.js";
import {
  describeFailure,
  FetchFailed,
  isGone,
  type Fetcher,
} from "./fetcher/types.js";
import type {
  CaptureFailureReason,
  ReportOutcome,
  ReadCaptureFailure,
} from "./gateway/client.js";
import type { CaptureArtifact } from "./capture/types.js";
import { boundAfterStop, SHUTDOWN, type StopRequest } from "./stop-signal.js";

/**
 * How long the pictures may take. A batch's prices are filed only once it
 * completes, and its container is ended after three hours.
 */
const LIMITS = {
  /** None is begun this long after the first. */
  allMs: 60 * 60_000,
  /** Nor this long after the job began. */
  jobMs: 2 * 60 * 60_000,
} as const;

/** Where a read run's pictures go. */
export interface ScreenshotPort {
  postCapture(artifact: CaptureArtifact): Promise<ReportOutcome>;
  postCaptureFailed(failure: ReadCaptureFailure): Promise<ReportOutcome>;
}

export interface DailyScreenshotDeps {
  readonly client: ScreenshotPort;
  readonly reader: ListingReader;
  readonly fetcher: Fetcher;
  /** Why no picture may be taken of a page, or `null`. */
  readonly refusalOf: (url: string) => string | null;
  readonly pagesAtOnce: number;
  readonly now: () => Date;
  readonly stop: StopRequest;
  readonly clock: Clock;
  /** When the job began, on `clock`. */
  readonly jobBeganAt: number;
  readonly log: (message: string) => void;
}

export async function takeDailyScreenshots(
  urls: readonly string[],
  deps: DailyScreenshotDeps,
): Promise<void> {
  const { client, clock, fetcher, log } = deps;
  if (urls.length === 0) return;
  const take = fetcher.fetchScreenshot?.bind(fetcher);
  if (take === undefined) {
    log("no screenshots: a replayed run has no proxy to render them");
    return;
  }

  const profile = pictureProfile(deps.reader.fetchProfile);
  const until = Math.min(
    clock.now() + LIMITS.allMs,
    deps.jobBeganAt + LIMITS.jobMs,
  );
  let next = 0;
  let taken = 0;
  let failed = 0;
  /** Set when no more are asked for. One on its way may still be posted. */
  let ended = false;
  /** Set when none is posted either: the gateway takes none, or it is over. */
  let over = false;
  /** The pages no picture came of since the last one that did. */
  const unread = new Set<string>();
  // Two routes, so two counts: a failure told is no picture kept.
  const pictures = new Refusals();
  const tellings = new Refusals();
  const mayGoOn = (): boolean =>
    !ended &&
    clock.now() < until &&
    deps.stop.askedAt === null &&
    fetcher.accountRefused !== true;

  type NotTaken = Exclude<ReportOutcome, { kind: "applied" }>;
  const statusOf = (answer: NotTaken): number | null =>
    answer.kind === "refused"
      ? answer.status
      : answer.kind === "run-gone"
        ? 404
        : null;

  /** Said once. */
  const end = (why: string): void => {
    if (ended) return;
    ended = true;
    log(`no more screenshots in this check: ${why}`);
  };

  /** An answer every other picture would get too. */
  const takesNoMore = (answer: NotTaken): void => {
    over = true;
    const status = statusOf(answer);
    end(
      `the gateway did not take one ` +
        `(${status === null ? "" : `status ${status}: `}${answer.detail})`,
    );
  };

  const tell = async (
    sourceUrl: string,
    reason: CaptureFailureReason,
    detail: string,
  ): Promise<void> => {
    failed++;
    const answer = await client.postCaptureFailed({
      sourceUrl,
      reason,
      detail,
    });
    if (answer.kind === "applied") tellings.taken();
    else if (tellings.endTheRest(sourceUrl, statusOf(answer)))
      takesNoMore(answer);
  };

  const picture = async (url: string): Promise<void> => {
    const refusal = deps.refusalOf(url);
    if (refusal !== null) return tell(url, "page_not_opened", refusal);
    let bytes: Uint8Array;
    try {
      ({ bytes } = await take(url, profile, 1));
    } catch (error) {
      // 🔑 Our account, not the page: unsaid, the next check asks again.
      if (over || fetcher.accountRefused === true) return;
      const detail = describeFailure(error);
      // A page that is gone says nothing of the vendor.
      if (!(error instanceof FetchFailed && isGone(error.status))) {
        unread.add(url);
        if (unread.size === MOST_UNREAD) {
          end(`no picture came of ${MOST_UNREAD} pages in a row (${detail})`);
        }
      }
      return tell(url, "page_not_opened", detail);
    }
    unread.clear();
    if (over) return;
    const artifact = artifactFrom({
      sourceUrl: url,
      body: bytes,
      format: "png",
      now: deps.now,
    });
    const tooLarge = tooLargeToKeep(artifact);
    if (tooLarge !== null) return tell(url, "not_saved", tooLarge);
    const answer = await client.postCapture(artifact);
    if (answer.kind === "applied") {
      taken++;
      pictures.taken();
      return;
    }
    const status = statusOf(answer);
    if (pictures.endTheRest(url, status)) takesNoMore(answer);
    // Told only where the gateway knows us and the page.
    if (status === null || [401, 403, 404].includes(status)) failed++;
    else await tell(url, "not_saved", answer.detail);
  };

  const worker = async (): Promise<void> => {
    while (mayGoOn()) {
      const url = urls[next++];
      if (url === undefined) return;
      try {
        await picture(url);
      } catch (error) {
        log(
          `the screenshot of ${url} was given up on: ${describeFailure(error)}`,
        );
      }
    }
  };

  // 🔑 A stop ends the wait too: the readings are filed, so what is left is
  // the check's completion, and a page not asked for is chosen again.
  await boundAfterStop(
    Promise.all(
      Array.from({ length: Math.min(deps.pagesAtOnce, urls.length) }, worker),
    ),
    deps.stop,
    clock,
    SHUTDOWN.inFlightMs,
  );
  const outOfTime = !ended && next < urls.length && clock.now() >= until;
  ended = over = true;
  log(
    `${taken} of ${urls.length} chosen screenshot(s) taken, ${failed} could ` +
      `not be; ${urls.length - taken - failed} not tried` +
      (outOfTime ? ", out of time" : ""),
  );
}
