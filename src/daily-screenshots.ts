/**
 * The screenshots a daily check was asked for, taken after its last reading is
 * filed and before it completes.
 *
 * 🔴 **One request a page, never repeated, and never the check's business.** A
 * picture the store did not give is reported and left; a gateway that takes
 * none ends the pictures, not the read. Nothing here throws.
 */

import type { ListingReader } from "./adapters/types.js";
import { artifactFrom, tooLargeToKeep } from "./capture/types.js";
import type { Clock } from "./clock.js";
import { describeFailure, type Fetcher } from "./fetcher/types.js";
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
 *
 * 🔴 Without `pictureMs` a picture at a store whose pages have no limit of
 * their own (Newegg, Amazon) ends only at Node's: 300 seconds for the first
 * byte, and 300 more between any two. ⚠️ Reasoned, not measured: no full-page
 * picture has been timed. It is six times the gateway's estimate of one, and
 * past the slowest product page measured (150 s, Best Buy's and B&H's limit).
 */
const LIMITS = {
  /** For one picture, where the store's pages have no limit of their own. */
  pictureMs: 180_000,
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

  const { fetchProfile } = deps.reader;
  const profile = {
    ...fetchProfile,
    timeoutMs: fetchProfile.timeoutMs ?? LIMITS.pictureMs,
  };
  const until = Math.min(
    clock.now() + LIMITS.allMs,
    deps.jobBeganAt + LIMITS.jobMs,
  );
  let next = 0;
  let taken = 0;
  let failed = 0;
  /** Set when the gateway takes no more, or the check is over. */
  let over = false;
  /** The status the last picture was refused with; `null` once one is kept. */
  let refusedWith: number | null = null;
  const mayGoOn = (): boolean =>
    !over &&
    clock.now() < until &&
    deps.stop.askedAt === null &&
    fetcher.accountRefused !== true;

  /** An answer every other picture would get too: said once. */
  const end = (answer: Exclude<ReportOutcome, { kind: "applied" }>): void => {
    if (over) return;
    over = true;
    const status =
      answer.kind === "refused"
        ? `status ${answer.status}: `
        : answer.kind === "run-gone"
          ? "status 404: "
          : "";
    log(
      `no more screenshots in this check: the gateway did not take one ` +
        `(${status}${answer.detail})`,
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
    if (answer.kind !== "applied") end(answer);
  };

  const picture = async (url: string): Promise<void> => {
    const refusal = deps.refusalOf(url);
    if (refusal !== null) return tell(url, "page_not_opened", refusal);
    let bytes: Uint8Array;
    try {
      ({ bytes } = await take(url, profile, 1));
    } catch (error) {
      // 🔑 Our account, not the page: unsaid, the next check asks again.
      if (!over && fetcher.accountRefused !== true) {
        await tell(url, "page_not_opened", describeFailure(error));
      }
      return;
    }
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
      refusedWith = null;
      return;
    }
    if (answer.kind !== "refused" || [401, 403].includes(answer.status)) {
      return end(answer);
    }
    // 🔴 One refusal may be that page's; the same twice in a row is ours.
    if (answer.status === refusedWith) end(answer);
    refusedWith = answer.status;
    await tell(url, "not_saved", answer.detail);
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
  const outOfTime = !over && next < urls.length && clock.now() >= until;
  over = true;
  log(
    `${taken} of ${urls.length} chosen screenshot(s) taken, ${failed} could ` +
      `not be; ${urls.length - taken - failed} not tried` +
      (outOfTime ? ", out of time" : ""),
  );
}
