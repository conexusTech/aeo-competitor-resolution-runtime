/**
 * The screenshots a daily check was asked for, taken after its last reading is
 * filed and before it completes.
 *
 * 🔴 **One request a page, never repeated, and never the check's business.** A
 * picture the store did not give is reported and left; a gateway that takes
 * none ends the pictures, not the read. Nothing here throws.
 */

import type { ListingReader } from "./adapters/types.js";
import { artifactFrom } from "./capture/types.js";
import type { Clock } from "./clock.js";
import { describeFailure, type Fetcher } from "./fetcher/types.js";
import type {
  CaptureFailureReason,
  ReportOutcome,
  ReadCaptureFailure,
} from "./gateway/client.js";
import type { CaptureArtifact } from "./capture/types.js";
import { boundAfterStop, SHUTDOWN, type StopRequest } from "./stop-signal.js";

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
  readonly log: (message: string) => void;
}

export async function takeDailyScreenshots(
  urls: readonly string[],
  deps: DailyScreenshotDeps,
): Promise<void> {
  const { client, fetcher, log } = deps;
  if (urls.length === 0) return;
  const take = fetcher.fetchScreenshot?.bind(fetcher);
  if (take === undefined) {
    log("no screenshots: a replayed run has no proxy to render them");
    return;
  }

  let next = 0;
  let taken = 0;
  let failed = 0;
  /** Set when the gateway takes no more, or the check is over. */
  let over = false;
  /** Pictures refused as wrong (400), one after another. */
  let wrongInARow = 0;
  const mayGoOn = (): boolean =>
    !over && deps.stop.askedAt === null && fetcher.accountRefused !== true;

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
      ({ bytes } = await take(url, deps.reader.fetchProfile, 1));
    } catch (error) {
      // 🔑 Our account, not the page: unsaid, the next check asks again.
      if (!over && fetcher.accountRefused !== true) {
        await tell(url, "page_not_opened", describeFailure(error));
      }
      return;
    }
    if (over) return;
    const answer = await client.postCapture(
      artifactFrom({
        sourceUrl: url,
        body: bytes,
        format: "png",
        now: deps.now,
      }),
    );
    if (answer.kind === "applied") {
      taken++;
      wrongInARow = 0;
      return;
    }
    if (answer.kind !== "refused" || [401, 403].includes(answer.status)) {
      return end(answer);
    }
    // 🔴 One refused as wrong may be that page's; two in a row are ours.
    wrongInARow = answer.status === 400 ? wrongInARow + 1 : 0;
    if (wrongInARow === 2) end(answer);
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
    deps.clock,
    SHUTDOWN.inFlightMs,
  );
  over = true;
  log(
    `${taken} of ${urls.length} chosen screenshot(s) taken, ${failed} could ` +
      `not be; ${urls.length - taken - failed} not tried`,
  );
}
