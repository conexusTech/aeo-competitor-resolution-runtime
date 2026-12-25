/**
 * Capturing the page a resolution was decided on, and saying where it went.
 *
 * ── Per resolution, not per fetch ─────────────────────────────────────
 * 🔑 A run fetches search pages, catalogue pages and candidates it rejects. The
 * evidence worth keeping is the **one page the finding was decided on** —
 * capturing every fetch would spend the whole budget on pages nobody opens.
 *
 * ⚠️ So an outcome with no chosen page captures nothing, and that is correct
 * rather than a gap: there is no competitor page to be evidence of.
 *
 * ── The bytes cost nothing ────────────────────────────────────────────
 * The chosen page was fetched moments ago, so asking the fetcher for it again
 * is a **cache hit** — `LiveFetcher` reads it off disk and does not increment
 * `liveRequestCount`. That is what makes evidence free rather than a second
 * paid request per item.
 *
 * ── A capture failure never changes a finding ─────────────────────────
 * 🔴 The finding is the product; the evidence is a convenience. A run that
 * abandoned a verified pairing because an upload 500'd would trade the thing
 * worth money for the thing worth comfort. Every path here resolves to a
 * record; none throws at the caller.
 *
 * ── Two journals again, for the reason row 5 established ──────────────
 * 🔑 `captures.jsonl` holds what the **gateway accepted**, written after its
 * answer — so a resumed run does not re-post a page already stored. It is the
 * same shape as `reported.jsonl` and exists for the same reason: at-least-once
 * delivery to an idempotent receiver is the only pair that cannot lose data.
 */

import { isOwnHostUrl } from "../own-hosts.js";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  describeFailure,
  type Fetcher,
  type FetchProfile,
} from "../fetcher/types.js";
import {
  CAPTURE_QUOTA_EXHAUSTED,
  type CaptureFailure,
  type ReportOutcome,
} from "../gateway/client.js";
import type { Resolution } from "../resolve.js";
import { CaptureBudget } from "./budget.js";
import {
  artifactFrom,
  pictureProfile,
  tooLargeToKeep,
  type CapturePolicy,
  type CaptureRecord,
} from "./types.js";

export const CAPTURE_JOURNAL = "captures.jsonl";

/** What a picture larger than the gateway keeps is refused with, by it or us. */
const TOO_LARGE = 413;

/** Pages in a row that no picture came of, after which a run asks for no more. */
const MOST_UNREAD = 3;

/** What the gateway answers when handed a capture. */
export type CaptureUploadOutcome =
  | { readonly kind: "stored"; readonly storageKey: string }
  /** Refused in a way no retry fixes — a shape disagreement, or a full quota. */
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly detail: string;
    }
  /** Could not be reached. The budget is refunded; the record says `failed`. */
  | { readonly kind: "unreachable"; readonly detail: string };

export interface CapturerDeps {
  readonly policy: CapturePolicy;
  /**
   * Whether this item's page is worth keeping, per the gateway's rules.
   *
   * 🔴 **Required, with no default, deliberately.** A budget alone cannot
   * express *which* items — a run with a budget of 50 and no per-item answer
   * captures the first fifty findings it happens to make, which is precisely
   * the "whatever the run happened to do" the selection rules replace. A
   * default here would be a fail-open direction hidden in a constructor.
   */
  readonly isSelected: (clientSku: string) => boolean;
  readonly fetcher: Fetcher;
  /**
   * How the competitor's pages are fetched — its adapter's profile.
   *
   * 🔴 **Required, and used on both re-reads.** The capture fetched with no
   * profile, so a competitor whose pages need a country and a client timeout
   * was captured with neither: Best Buy's pages take one to three minutes and
   * the vendor's own limit is longer than the run can afford to wait.
   */
  readonly fetchProfile: FetchProfile;
  /**
   * The competitor's own hosts. 🔴 A page off them is never fetched: the
   * match's url came from a page the competitor controls (see
   * `isOwnHostUrl`).
   */
  readonly hosts: readonly string[];
  readonly runDir: string;
  readonly upload: (args: {
    readonly clientSku: string;
    readonly barcode: string;
    readonly artifact: ReturnType<typeof artifactFrom>;
  }) => Promise<CaptureUploadOutcome>;
  /**
   * Tells the gateway of a chosen screenshot that ended `failed`, so a person
   * sees it and can ask for it again. Never of one no rule chose, nor of one
   * the budget left out, which `leftOut` counts.
   */
  readonly reportFailure: (failure: CaptureFailure) => Promise<ReportOutcome>;
  readonly log?: (message: string) => void;
  readonly now?: () => Date;
}

/**
 * Which pages this run has already had accepted, keyed by url.
 *
 * ⚠️ Keyed on the **url**, not on the item: two items can resolve to one
 * competitor listing, and storing that page twice would charge a quota twice
 * for one artefact.
 */
export async function readCaptureJournal(
  journalPath: string,
): Promise<Map<string, CaptureRecord>> {
  const done = new Map<string, CaptureRecord>();
  let text: string;
  try {
    text = await readFile(journalPath, "utf8");
  } catch {
    return done; // first run
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = JSON.parse(line) as CaptureRecord;
      // Only an accepted capture suppresses a retry. A `failed` one is worth
      // another go on a resume; a `skipped_*` one describes a rule, not a page.
      if (record.state === "captured" && record.sourceUrl !== null) {
        done.set(record.sourceUrl, record);
      }
    } catch {
      // A truncated final line is what a killed process leaves. Skipping it
      // costs one re-capture; refusing to start costs the whole run.
      continue;
    }
  }
  return done;
}

export class Capturer {
  private readonly budget: CaptureBudget;
  private readonly journalPath: string;
  private readonly log: (message: string) => void;
  private accepted = new Map<string, CaptureRecord>();
  private loaded = false;
  /** A gateway without the route answers 404 every time: said once. */
  private saidNotTold = false;
  /** One telling the gateway never answers waits about eight minutes. */
  private stoppedTelling = false;
  /** The last picture refused; `null` once one is kept. */
  private refused: { readonly status: number; readonly url: string } | null =
    null;
  /** The gateway would refuse any other: one on its way is not posted. */
  private takesNoMore = false;
  /** The pages that could not be read since the last one that was. */
  private readonly unread = new Set<string>();

  readonly records: CaptureRecord[] = [];

  constructor(private readonly deps: CapturerDeps) {
    this.budget = new CaptureBudget(deps.policy.budget, deps.policy.enabled);
    this.journalPath = path.join(deps.runDir, CAPTURE_JOURNAL);
    this.log = deps.log ?? console.warn;
  }

  /** Read what a previous attempt already had accepted. */
  async load(): Promise<void> {
    this.accepted = await readCaptureJournal(this.journalPath);
    this.loaded = true;
  }

  get acceptedCount(): number {
    return this.accepted.size;
  }

  get spent(): number {
    return this.budget.spent;
  }

  get remaining(): number {
    return this.budget.remaining;
  }

  /**
   * Chosen screenshots left out so far: a budget was spent, the gateway would
   * have refused them too, or no picture came of the pages before them.
   */
  get leftOut(): number {
    return tallyCaptures(this.records).skipped_quota;
  }

  /**
   * Offer one resolution's page.
   *
   * Returns the record for the caller's own accounting; it is also appended to
   * `records`, and — when accepted — journalled. One that ends `failed` is told
   * to the gateway, unless the job asked for no screenshots at all.
   */
  async offer(resolution: Resolution): Promise<CaptureRecord> {
    const record = await this.take(resolution);
    if (record.state === "failed" && this.deps.policy.enabled) {
      await this.tell(record);
    }
    return record;
  }

  private async tell(record: CaptureRecord): Promise<void> {
    if (this.stoppedTelling) return;
    let outcome: ReportOutcome;
    try {
      outcome = await this.deps.reportFailure({
        clientSku: record.clientSku,
        sourceUrl: record.sourceUrl ?? "",
        // A page that was read has a hash, so only keeping it failed.
        reason: record.sha256 === null ? "page_not_opened" : "not_saved",
        detail: record.failureReason ?? "",
      });
    } catch (error) {
      outcome = { kind: "unreachable", detail: describe(error) };
    }
    if (outcome.kind === "applied") return;
    if (outcome.kind === "unreachable") this.stoppedTelling = true;
    if (outcome.kind === "run-gone") {
      if (this.saidNotTold) return;
      this.saidNotTold = true;
    }
    this.log(
      `the gateway was not told of ${record.clientSku}'s failed screenshot: ` +
        outcome.detail,
    );
  }

  private async take(resolution: Resolution): Promise<CaptureRecord> {
    const at = (this.deps.now?.() ?? new Date()).toISOString();
    const { match, outcome: found, stoppedAtLimit } = resolution;
    // 🔴 Nor one the look-up's limit left unopened, whose barcode is unknown:
    // this would buy the page the limit refused, and compare nothing.
    const neverOpened =
      stoppedAtLimit === true &&
      found === "unconfirmed" &&
      match?.retailerBarcode === null;
    const url = neverOpened ? null : (match?.url ?? null);

    // No chosen page: nothing to be evidence of. Recorded as disabled rather
    // than failed — nothing went wrong.
    if (url === null) {
      return this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state: "skipped_disabled",
        sourceUrl: null,
        storageKey: null,
        byteSize: null,
        sha256: null,
        failureReason: null,
        at,
      });
    }

    // 🔴 No rule chose this item, so its page is not evidence anybody asked
    // for. Recorded before the budget is touched: a rule is not a quota, and
    // charging one against the other would make an unselected item look like a
    // reason the budget ran out.
    if (!this.deps.isSelected(resolution.clientSku)) {
      return this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state: "skipped_unselected",
        sourceUrl: url,
        storageKey: null,
        byteSize: null,
        sha256: null,
        failureReason: null,
        at,
      });
    }

    // 🔴 Off the competitor's own hosts: never fetched, and never charged
    // to the budget, since nothing is stored (security finding 5).
    if (!isOwnHostUrl(url, this.deps.hosts)) {
      return this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state: "failed",
        sourceUrl: url,
        storageKey: null,
        byteSize: null,
        sha256: null,
        failureReason:
          "the page is not an https page on the competitor's own hosts, " +
          "with no userinfo and no port, so it was not fetched",
        at,
      });
    }

    // Already stored by an earlier attempt of this run.
    const already = this.accepted.get(url);
    if (already !== undefined) {
      return this.remember({ ...already, clientSku: resolution.clientSku, at });
    }

    const skipped = (state: "skipped_disabled" | "skipped_quota") =>
      this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state,
        sourceUrl: url,
        storageKey: null,
        byteSize: null,
        sha256: null,
        failureReason: null,
        at,
      });

    // 🔑 The budget is taken here — before the page is read and before anything
    // is posted. Asked afterwards it would be a report rather than a budget.
    const answer = this.budget.request();
    if (answer.kind !== "allowed") {
      return skipped(
        answer.kind === "disabled" ? "skipped_disabled" : "skipped_quota",
      );
    }

    let body: string | Uint8Array;
    try {
      // A cache hit in every ordinary case — the page was fetched moments ago.
      if (this.deps.policy.format === "png") {
        // 🔑 **A picture, rendered by the proxy — not by us.** One extra field
        // on the request this runtime already makes; no browser here and no
        // second vendor. Measured on a real product page: 2,994,302 bytes.
        //
        // ⚠️ **The markup is NOT also fetched.** It would be a second paid
        // request for bytes this branch discards.
        //
        // 🔴 **Asked once, and with a limit**: every ask is paid for.
        const shot = await this.deps.fetcher.fetchScreenshot?.(
          url,
          pictureProfile(this.deps.fetchProfile),
          1,
        );
        if (shot === undefined) {
          throw new Error(
            "the capture policy asks for a png and this fetcher cannot take " +
              "one — a replayed run has no proxy to render it",
          );
        }
        body = shot.bytes;
      } else {
        const fetched = await this.deps.fetcher.fetch(
          url,
          this.deps.fetchProfile,
        );
        body = fetched.body;
      }
    } catch (error) {
      // The page cannot be re-read. The budget is handed back: nothing was
      // stored, so nothing should be charged. 🔴 So the budget never ends a run
      // whose pictures all fail: this does.
      this.budget.refund();
      this.unread.add(url);
      if (this.unread.size === MOST_UNREAD) {
        this.end(
          `no picture came of ${MOST_UNREAD} pages in a row ` +
            `(${describeFailure(error)})`,
        );
      }
      return this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state: "failed",
        sourceUrl: url,
        storageKey: null,
        byteSize: null,
        sha256: null,
        failureReason: `could not re-read the page: ${describe(error)}`,
        at,
      });
    }

    this.unread.clear();
    if (this.takesNoMore) return skipped("skipped_quota");

    const artifact = artifactFrom({
      sourceUrl: url,
      body,
      format: this.deps.policy.format,
      ...(this.deps.now === undefined ? {} : { now: this.deps.now }),
    });

    let outcome: CaptureUploadOutcome;
    const tooLarge = tooLargeToKeep(artifact);
    try {
      outcome =
        tooLarge === null
          ? await this.deps.upload({
              clientSku: resolution.clientSku,
              barcode: resolution.barcode,
              artifact,
            })
          : { kind: "refused", status: TOO_LARGE, detail: tooLarge };
    } catch (error) {
      // ⚠️ The upload seam is allowed to throw; a capture is not allowed to
      // take the run down with it. See the module docblock.
      outcome = { kind: "unreachable", detail: describe(error) };
    }

    if (outcome.kind !== "stored") {
      // 🔴 One too large arrived and was paid for: handed back, it buys another.
      if (outcome.kind !== "refused" || outcome.status !== TOO_LARGE) {
        this.budget.refund();
      }
      this.log(
        `capture failed for ${resolution.clientSku} (${url}): ` +
          `${outcome.detail}`,
      );
      // 🔴 The organization's own limit, spent since the job was built: a budget
      // that ran out, not a screenshot that went wrong.
      const limitSpent = outcome.detail.includes(CAPTURE_QUOTA_EXHAUSTED);
      if (limitSpent || (tooLarge === null && this.endsTheRest(url, outcome))) {
        this.takesNoMore = true;
        this.end(`the gateway would refuse the others too (${outcome.detail})`);
      }
      return this.remember({
        clientSku: resolution.clientSku,
        barcode: resolution.barcode,
        state: limitSpent ? "skipped_quota" : "failed",
        sourceUrl: url,
        storageKey: null,
        byteSize: artifact.byteSize,
        sha256: artifact.sha256,
        failureReason: outcome.detail,
        at,
      });
    }

    const record: CaptureRecord = {
      clientSku: resolution.clientSku,
      barcode: resolution.barcode,
      state: "captured",
      sourceUrl: url,
      storageKey: outcome.storageKey,
      byteSize: artifact.byteSize,
      sha256: artifact.sha256,
      failureReason: null,
      at,
    };

    // Journalled only now — after the gateway's answer. Written before it, a
    // container dying in the window would mark a page stored that never was,
    // and a resume would skip evidence nobody holds.
    this.refused = null;
    await this.journal(record);
    this.accepted.set(url, record);
    return this.remember(record);
  }

  /** The rest are left out, and counted. Said once. */
  private end(why: string): void {
    if (this.budget.isClosed) return;
    this.budget.close();
    this.log(`no more screenshots in this run: ${why}`);
  }

  /**
   * Whether every other picture would get this answer too: each is paid for
   * before it is posted. One refusal may be that page's own; the same one twice
   * in a row, for two pages, is not. ⚠️ A 404 too: the gateway answers it for a
   * product removed from the list mid-run. In `takeDailyScreenshots`, whose
   * route does not, one is enough.
   */
  private endsTheRest(
    url: string,
    outcome: Exclude<CaptureUploadOutcome, { kind: "stored" }>,
  ): boolean {
    if (outcome.kind === "unreachable") return true;
    const { status } = outcome;
    if ([401, 403].includes(status)) return true;
    const before = this.refused;
    this.refused = { status, url };
    return before?.status === status && before.url !== url;
  }

  private remember(record: CaptureRecord): CaptureRecord {
    this.records.push(record);
    return record;
  }

  private async journal(record: CaptureRecord): Promise<void> {
    if (!this.loaded) {
      // A journal written before it was read would be appended to a file whose
      // existing contents this run has never seen — so a resume's suppression
      // set would be wrong in exactly the direction that re-posts pages.
      throw new Error("Capturer.load() must be called before offering a page");
    }
    await mkdir(this.deps.runDir, { recursive: true });
    await appendFile(this.journalPath, `${JSON.stringify(record)}\n`, "utf8");
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A tally an operator can read, and the shape the run's summary carries. */
export function tallyCaptures(
  records: readonly CaptureRecord[],
): Record<CaptureRecord["state"], number> {
  const tally: Record<CaptureRecord["state"], number> = {
    captured: 0,
    failed: 0,
    skipped_quota: 0,
    skipped_disabled: 0,
    skipped_unselected: 0,
  };
  for (const record of records) tally[record.state] += 1;
  return tally;
}
