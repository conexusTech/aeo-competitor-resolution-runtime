/**
 * The gateway seam: where this container gets its job and sends its findings.
 *
 * One place knows that the envelope is snake_case, that Basic auth is the
 * credential, and what each status code means for retrying — because those are
 * the three things a second implementation would get subtly wrong.
 *
 * ── Two casings in one body, and neither is normalised ─────────────────
 * 🔑 The **envelope** is snake_case (`type`, `tenant_id`, `organization_id`) to
 * match the gateway's house runtime-callback contract. The **resolutions** it
 * carries are this runtime's own `Resolution` objects, camelCase, journalled to
 * disk and posted **byte for byte**. Renaming them at the boundary would put a
 * translation layer on the one payload whose whole value is that it is what the
 * pipeline actually produced, and every rename is a place to get a field wrong
 * silently.
 *
 * ── The status contract IS the retry policy ────────────────────────────
 * 🔴 Getting this backwards is silent in testing and expensive in production. A
 * container that retries a 400 retries forever; one that gives up on a 5xx
 * throws away findings it had already paid for.
 *
 * | status | meaning | what this does |
 * |---|---|---|
 * | 2xx | applied, including an idempotent replay | record the acknowledgement |
 * | 400 | malformed — this build and that build disagree | stop reporting; the run takes no new item |
 * | 401/403 | the credential is wrong | stop reporting; the run takes no new item |
 * | 404 | the run is not visible, or has ended | **stop the run** |
 * | 429 | the run's callback ceiling, or a blocked address | resend after `Retry-After` |
 * | 5xx / network | transient | resend after `Retry-After`, else after 5, 15, 30, 60, 120 s |
 *
 * 🔴 **A 429 was read as final until `resolution-runtime-retries-a-refused-batch`.**
 * The gateway holds each run to a per-minute ceiling and names the wait, so a
 * fast run was refused, stopped filing, and exited 0 with its findings lost.
 * Every resend is bounded — `ATTEMPTS` and `MAX_WAIT_MS` per request — so a
 * gateway that never takes the batch ends in `unreachable`, which the caller
 * turns into a run that never reports success.
 */

import {
  CAPTURE_DISABLED,
  parseCapturePolicy,
  type CaptureArtifact,
  type CapturePolicy,
} from "../capture/types.js";
import { MAX_UNVERIFIABLE_REASON_LENGTH } from "../adapters/types.js";
import {
  failureText,
  MAX_CAPTURE_DETAIL_LENGTH,
  MAX_CATEGORY_ERROR_LENGTH,
  MAX_FAILURE_LENGTH,
} from "../wire-limits.js";
import { withoutCredentials } from "../without-credentials.js";
import { buildVersion } from "../fetcher/select.js";
import {
  categoryKey,
  MAX_CATEGORY_PAGES_PER_JOB,
  plannedPages,
  type CategoryReport,
} from "../category-walk.js";
import type { ListingReading } from "../read-run.js";
import type { Resolution } from "../resolve.js";

export const GATEWAY_URL_ENV = "RESOLUTION_GATEWAY_URL";
export const GATEWAY_USER_ENV = "RESOLUTION_GATEWAY_USER";
export const GATEWAY_PASSWORD_ENV = "RESOLUTION_GATEWAY_PASSWORD";

/**
 * Resolutions per `resolutions` event.
 *
 * 🔑 **A cross-repo contract, and it matches the gateway's cap exactly.** The
 * receiving DTO declares `@ArrayMaxSize(250)`, so a larger batch is a 400 —
 * non-retryable, and therefore a batch of findings lost to a number. Matching
 * rather than guessing lower follows the precedent
 * `configurable-prospect-scanner` set for the scan-event cap, which cites the
 * gateway's own constant in a comment for exactly this reason.
 */
export const MAX_RESOLUTIONS_PER_EVENT = 250;

/**
 * The longest part number and brand a job item may carry — the gateway's own
 * limits for those columns (`aeo-backend` `dfa90cd`). A longer one is two
 * builds disagreeing, and refused like a value of the wrong type.
 */
export const MAX_PART_NUMBER_LENGTH = 128;
export const MAX_BRAND_LENGTH = 160;
/**
 * What the gateway may say other retailers' listings of an item state: this
 * many part numbers, and a name this long.
 */
export const MAX_KNOWN_PART_NUMBERS = 2;
export const MAX_KNOWN_NAME_LENGTH = 512;

/**
 * An optional text field of a job item: `null` where absent or null, the
 * string where it is one within `max`, and an error naming the field
 * otherwise.
 *
 * ⚠️ Tolerant of absence, strict about type and length — the rule
 * `productName` and `capture` follow: a missing value is a gateway that
 * predates the field, while a wrong one is two builds disagreeing and must
 * not be read as "not supplied".
 */
export function optionalItemText(
  item: Readonly<Record<string, unknown>>,
  key: string,
  max: number,
  where: string,
): string | null {
  const value = item[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${where} has a non-string '${key}'`);
  }
  if (value.length > max) {
    throw new Error(
      `${where} has a '${key}' longer than ${max} characters (${value.length})`,
    );
  }
  return value;
}

/**
 * A job item's `knownPartNumbers`: `[]` where absent or null, and an error
 * where it is anything but a short list of part numbers — `optionalItemText`'s
 * rule.
 */
export function knownPartNumbersOf(
  item: Readonly<Record<string, unknown>>,
  where: string,
): string[] {
  const value = item["knownPartNumbers"];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${where} has a 'knownPartNumbers' that is not a list`);
  }
  if (value.length > MAX_KNOWN_PART_NUMBERS) {
    throw new Error(
      `${where} has more than ${MAX_KNOWN_PART_NUMBERS} 'knownPartNumbers' ` +
        `(${value.length})`,
    );
  }
  return value.map((entry: unknown) => {
    if (
      typeof entry !== "string" ||
      entry === "" ||
      entry.length > MAX_PART_NUMBER_LENGTH
    ) {
      throw new Error(
        `${where} has a 'knownPartNumbers' entry that is not text of 1 to ` +
          `${MAX_PART_NUMBER_LENGTH} characters`,
      );
    }
    return entry;
  });
}

/** Attempts per request, including the first. */
export const ATTEMPTS = 6;
/**
 * The most one request may wait between its resends. A `Retry-After` that
 * would take it past this is not waited out: the request gives up at once.
 * This bounds the waiting only: each of the {@link ATTEMPTS} attempts may
 * also take up to `REQUEST_TIMEOUT_MS` (30 s) to answer, so a request that
 * never gets through ends after about 8 minutes in all.
 */
export const MAX_WAIT_MS = 5 * 60_000;
/**
 * The waits between attempts when the gateway names none: 5, 15, 30, 60 and
 * 120 s, about 3 min 50 s in all.
 *
 * 🔑 **Sized to outlast a gateway restart**, inside `MAX_WAIT_MS`. A
 * doubling from half a second gave up after 31 s — before a restarting
 * gateway answers — and a batch it gives up on is a failed leg.
 */
const BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;
const REQUEST_TIMEOUT_MS = 30_000;

/** One item of the client's list, as the gateway serves it. */
export interface JobItem {
  readonly barcode: string;
  readonly clientSku: string;
  /**
   * What the client calls this product, from their own list.
   *
   * 🔑 The query of last resort. On the first real customer list 454 of 494
   * items carried no part number at all, so for most of a list this is the
   * only key the plan has beyond a barcode derivation.
   *
   * ⚠️ **Absent means "no name", not an error.** The gateway deploys
   * separately from this container: a job served by a build that predates the
   * field must still run, resolving exactly as it did before.
   */
  readonly productName: string | null;
  /**
   * The manufacturer part number and brand the client's list states.
   *
   * 🔑 **The client's word, ahead of anything the runtime derives** — see
   * `ResolveRequest.partNumber`. ⚠️ Absent means not supplied, as for
   * `productName`: a gateway that predates the fields sends neither.
   */
  readonly partNumber: string | null;
  readonly brand: string | null;
  /**
   * What OTHER retailers' listings publishing this item's barcode state: see
   * `ResolveRequest.knownPartNumbers`. ⚠️ Absent means none is known.
   */
  readonly knownPartNumbers: readonly string[];
  readonly knownName: string | null;
  /**
   * Whether this item's page is worth keeping.
   *
   * 🔴 **Per item, because a budget alone cannot express "which".** A run with
   * a budget of 50 and no per-item answer captures the first fifty findings it
   * happens to make — which is exactly the "whatever the run happened to do"
   * that the selection rules exist to replace. The rules are the gateway's
   * (scoped by list, category or retailer); this flag is their answer for one
   * item.
   *
   * ⚠️ **Absent means not selected**, the same direction as the capture policy
   * itself: a gateway that predates selection marks nothing, and capturing
   * anyway would spend a budget against items no rule chose.
   */
  readonly capture: boolean;
}

/** The job for a live run. */
export interface ResolutionJob {
  readonly runId: string;
  readonly retailerSlug: string;
  readonly itemsTotal: number;
  readonly items: readonly JobItem[];
  /**
   * What evidence to keep, and how much of it.
   *
   * 🔑 **Handed over with the job rather than decided here**, because the two
   * halves of "within a budget" live in different places: the organization's
   * quota, the retailer's registry capability and the selection rules are the
   * gateway's to know, and the per-run ceiling is this container's to keep.
   * ⚠️ Absent means disabled — see `parseCapturePolicy`.
   */
  readonly capture: CapturePolicy;
  /**
   * How many pages this competitor may be read at once, from its registry row.
   *
   * 🔑 **The gateway's figure wins**, because it is operational tuning that has
   * to change without a rebuild. `null` means a gateway that predates the
   * field; the runtime then falls back to the adapter's own `pacing`. Either
   * way `pagesAtOnce()` clamps it to `MAX_PAGES_AT_ONCE`.
   */
  readonly pagesAtOnce: number | null;
  /**
   * Seconds after the job started past which this container takes no new
   * item, from 1 to a day. `null` is no budget: the container works the
   * whole list.
   *
   * 🔑 **What lets a list longer than one container's life finish.** The
   * queue kills a Job at its deadline and reports nothing to the gateway, so a
   * run that is still going then loses its work. With a budget, the container
   * stops taking items in good time, files what it found and answers
   * `yielded`, and the gateway hands the unfinished items to a fresh
   * container under the same run.
   */
  readonly stopTakingItemsAfterSec: number | null;
  /**
   * Which container of the run this is, as the gateway named it: a uuid, or
   * `null` from a gateway that names none.
   *
   * 🔑 **A run can span several containers, one after another**, and a late
   * callback from an earlier one must not be read as the current one's. So
   * every run event this container posts carries it back as `leg_id` — see
   * `GatewayClient.postEvent`. With none named, every body is unchanged.
   */
  readonly legId: string | null;
}

/** A uuid in its usual written form, either case. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The job's leg id: `null` when absent, the string when it is a uuid.
 *
 * ⚠️ Tolerant of absence, strict about type and form, like every optional
 * field on a job. A leg id the gateway cannot match would make every callback
 * from this container look like a stranger's.
 */
function parseLegId(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new Error(`${what} has a 'legId' that is not a uuid`);
  }
  return value;
}

/**
 * An optional whole number of at least one: `null` when absent, the number
 * when it is one.
 *
 * ⚠️ Tolerant of absence, strict about type — the rule every optional field on
 * a job follows. A zero, a fraction or a string is two builds disagreeing, and
 * reading it as "not said" would hide that behind a fallback.
 */
function parseWholeNumber(
  value: unknown,
  field: string,
  what: string,
  max: number = Number.POSITIVE_INFINITY,
): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > max
  ) {
    const range =
      max === Number.POSITIVE_INFINITY ? "of at least 1" : `from 1 to ${max}`;
    throw new Error(
      `${what} has a '${field}' that is not a whole number ${range}`,
    );
  }
  return value;
}

/**
 * The longest time budget a job may carry: a day.
 *
 * ⚠️ **Refused above it, not clamped.** No container lives that long, so a
 * larger figure is two builds disagreeing — most likely about the unit, a
 * budget sent in milliseconds — and honouring it would mean no budget at all
 * while the job claims one.
 */
export const MAX_STOP_TAKING_ITEMS_AFTER_SEC = 86_400;

/**
 * The job's pages-at-once figure.
 *
 * ⚠️ **A figure above the runtime's ceiling is NOT refused here**: it is a
 * legitimate registry value the runtime declines to honour in full, and
 * `pagesAtOnce()` clamps it.
 */
function parsePagesAtOnce(value: unknown, what: string): number | null {
  return parseWholeNumber(value, "pagesAtOnce", what);
}

/**
 * How a report ended.
 *
 * `retryable` never appears — by the time this returns, retries are spent. The
 * three outcomes are the three things a caller must do differently.
 */
export type ReportOutcome =
  /** Applied. Safe to record as acknowledged. */
  | { readonly kind: "applied" }
  /**
   * Refused in a way no retry fixes. The run continues and keeps journalling;
   * the findings are on disk and a later resume re-sends them.
   */
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly detail: string;
    }
  /**
   * The run is gone — cancelled, or never visible under this tenant. Continuing
   * to spend on it is waste, so the caller stops.
   */
  | { readonly kind: "run-gone"; readonly detail: string }
  /**
   * Still failing — 429, 5xx or the network — when the attempts or the
   * waiting ran out. Not acknowledged; the run cannot file it.
   */
  | { readonly kind: "unreachable"; readonly detail: string };

/**
 * How a capture upload ended.
 *
 * Deliberately the same three shapes as `ReportOutcome` minus `run-gone`: a
 * capture is evidence, so a run whose findings the gateway has stopped
 * accepting is handled where the findings are, not here.
 */
export type CaptureUpload =
  | { readonly kind: "stored"; readonly storageKey: string }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "unreachable"; readonly detail: string };

/** Why a chosen screenshot was not taken, in the gateway's own two codes. */
export type CaptureFailureReason = "page_not_opened" | "not_saved";

/** A chosen screenshot that ended failed. */
export interface CaptureFailure {
  readonly clientSku: string;
  readonly sourceUrl: string;
  readonly reason: CaptureFailureReason;
  /** This runtime's own words, for the gateway's log. */
  readonly detail: string;
}

/** The same of a daily check, whose pages belong to no product of a client. */
export type ReadCaptureFailure = Omit<CaptureFailure, "clientSku">;

/** The run is not there to report to. */
export class RunGone extends Error {
  constructor(readonly detail: string) {
    super(`the resolution run is no longer live: ${detail}`);
    this.name = "RunGone";
  }
}

export interface GatewayCredentials {
  readonly baseUrl: string;
  readonly user: string;
  readonly password: string;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read the gateway credentials, or explain what is missing.
 *
 * ⚠️ **At call time, never at module load** — the same rule `liveFetcherFromEnv`
 * follows, and for the same measured reason.
 */
export function gatewayFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): GatewayCredentials {
  const baseUrl = env[GATEWAY_URL_ENV];
  const user = env[GATEWAY_USER_ENV];
  const password = env[GATEWAY_PASSWORD_ENV];
  const missing = [
    baseUrl == null || baseUrl === "" ? GATEWAY_URL_ENV : null,
    user == null || user === "" ? GATEWAY_USER_ENV : null,
    password == null || password === "" ? GATEWAY_PASSWORD_ENV : null,
  ].filter((name): name is string => name !== null);

  if (
    missing.length > 0 ||
    baseUrl == null ||
    user == null ||
    password == null
  ) {
    throw new Error(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required ` +
        `to report to the gateway. A run that cannot report is a run whose ` +
        `findings never reach the client, so this refuses at start rather ` +
        `than after spending.`,
    );
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), user, password };
}

/** The identity the gateway stamps every written row from. */
export interface RunIdentity {
  readonly runId: string;
  readonly tenantId: string;
  readonly organizationId: string;
}

/**
 * Seams a test needs, and one of them is not optional in practice.
 *
 * ⚠️ **`sleep` is injectable because the backoff is real.** Six attempts
 * with no wait named is about 3 min 50 s of genuine waiting, and a suite that pays
 * that per retry case is a suite nobody runs — so the retry policy would end up
 * untested, which is the one part of this file that must not be.
 */
export interface GatewayClientSeams {
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: (message: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class GatewayClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  /**
   * The leg the fetched job named, put on every run event. Remembered here
   * rather than passed to each report, so no event can be sent without it.
   */
  private legId: string | null = null;

  constructor(
    private readonly credentials: GatewayCredentials,
    private readonly identity: RunIdentity,
    seams: GatewayClientSeams = {},
  ) {
    this.fetchImpl = seams.fetch ?? globalThis.fetch;
    this.log = seams.log ?? console.warn;
    this.sleep = seams.sleep ?? sleep;
  }

  private get authHeader(): string {
    return basicAuth(this.credentials);
  }

  private get runUrl(): string {
    return `${this.credentials.baseUrl}/runtime/insights/runs/${encodeURIComponent(this.identity.runId)}`;
  }

  /**
   * The job: which adapter, and which items.
   *
   * ⚠️ **A 404 here means the run has ended**, and it is the guard that stops a
   * container restarted long after its run was cancelled from spending again —
   * the queue deleting a Job is not instantaneous and its retry policy is not
   * ours. Thrown rather than returned, because there is no useful work left.
   */
  async fetchJob(): Promise<ResolutionJob> {
    const response = await this.attempt(
      () =>
        this.fetchImpl(this.runUrl, {
          headers: { Authorization: this.authHeader },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      "fetch the job",
    );

    if (response.status === 404) {
      throw new RunGone(
        `the gateway serves no job for run ${this.identity.runId} — it has ` +
          `ended, so there is nothing to resolve`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `could not fetch the job for run ${this.identity.runId}: status ` +
          `${response.status}`,
      );
    }

    const body: unknown = await response.json();
    const job = parseJob(body, this.identity.runId);
    this.legId = job.legId;
    return job;
  }

  async reportProgress(args: {
    readonly itemsReported: number;
    readonly requestsSpent: number;
    readonly pagesDelivered?: number;
    readonly phase?: string;
  }): Promise<ReportOutcome> {
    return this.postEvent({
      type: "progress",
      items_reported: args.itemsReported,
      requests_spent: args.requestsSpent,
      ...delivered(args.pagesDelivered),
      ...(args.phase === undefined ? {} : { phase: args.phase }),
    });
  }

  /**
   * One batch of findings.
   *
   * The resolutions go in **as they are** — the same objects written to the
   * journal, with no field renamed. See the module docblock.
   *
   * @param requestsSpent What the run has bought **so far** — a running total,
   * not this batch's share. The gateway takes a `GREATEST` of it, which is what
   * makes it survive a resend and an out-of-order callback. Omitted, the
   * gateway falls back to summing the per-item figures, which under-reports by
   * every suppressed finding.
   * @param pagesDelivered Of those, the pages the vendor delivered — also a
   * running total. Omitted, the field is not sent.
   */
  async reportResolutions(
    resolutions: readonly Resolution[],
    requestsSpent?: number,
    pagesDelivered?: number,
  ): Promise<ReportOutcome> {
    if (resolutions.length === 0) return { kind: "applied" };
    if (resolutions.length > MAX_RESOLUTIONS_PER_EVENT) {
      // Refused here rather than sent and 400'd: the gateway's answer would be
      // non-retryable, so a caller that ignored the cap would lose the batch.
      throw new Error(
        `a resolutions event carries at most ${MAX_RESOLUTIONS_PER_EVENT} ` +
          `findings and this one carries ${resolutions.length} — the gateway ` +
          `answers a larger batch with a non-retryable 400`,
      );
    }
    return this.postEvent({
      type: "resolutions",
      resolutions: resolutions.map((resolution) => this.forTheWire(resolution)),
      ...(requestsSpent === undefined ? {} : { requests_spent: requestsSpent }),
      ...delivered(pagesDelivered),
    });
  }

  /**
   * One finding held to the gateway's limits, so no one field refuses the
   * batch it rides in. Everything else is sent as it is.
   *
   * - 🔴 **A failure past `MAX_FAILURE_LENGTH` is cut**, ending "…". It is the
   *   runtime's own words, and a cut failure is still a failure, which is the
   *   fact the gateway files.
   * - 🔴 **An unverifiable reason past `MAX_UNVERIFIABLE_REASON_LENGTH` is sent
   *   as `null`, and logged as an error naming the item.** Never cut: a cut
   *   reason is words no adapter wrote. And never refused: refusing it here
   *   lost the whole batch, exactly as the gateway's 400 would have. Without
   *   the reason the finding still goes to a person, under the gateway's own
   *   note. Every adapter's reasons are held to the limit in a test, so this
   *   is a defect's last line, not a path a run takes.
   */
  private forTheWire(resolution: Resolution): Resolution {
    let held = resolution;
    if (held.failure !== null) {
      held = {
        ...held,
        failure: failureText(held.failure, MAX_FAILURE_LENGTH),
      };
    }
    const reason = held.match?.unverifiableReason ?? null;
    if (
      held.match !== null &&
      reason !== null &&
      reason.length > MAX_UNVERIFIABLE_REASON_LENGTH
    ) {
      this.log(
        `error: item ${held.clientSku}'s unverifiableReason is ` +
          `${reason.length} characters, over the gateway's ` +
          `${MAX_UNVERIFIABLE_REASON_LENGTH}: it is sent as null so the ` +
          `batch is not refused`,
      );
      held = { ...held, match: { ...held.match, unverifiableReason: null } };
    }
    return held;
  }

  /**
   * Post one captured page and learn where the gateway put it.
   *
   * 🔴 **Its own request, not a field on a finding.** A resolutions batch
   * carries up to 250 findings, and 250 product pages is tens of megabytes
   * against an endpoint whose cap is a JSON body — so a batch that happened to
   * include captures would be refused with a non-retryable 400 and lose every
   * finding in it. One capture, one request.
   *
   * ⚠️ **A 409 is `stored`, not a failure.** The gateway keys an artefact on its
   * content hash, so a page two items resolved to — or one a resumed run
   * re-posts — is already there. That is the receiver being idempotent, which is
   * the property the whole reporting design rests on; reading it as an error
   * would make a correct retry look like a fault.
   *
   * 🔑 **A spent quota is refused rather than retried.** Its 429 carries
   * `CAPTURE_QUOTA_EXHAUSTED` and no `Retry-After`; asking again does not
   * change it, and a retry loop against a full quota would spend the run's
   * wall clock on evidence it cannot store. ⚠️ **Any other 429 is the run's
   * per-minute ceiling**, which names its wait and is resent like a findings
   * batch.
   */
  async postCapture(args: {
    readonly clientSku: string;
    readonly barcode: string;
    readonly artifact: CaptureArtifact;
  }): Promise<CaptureUpload> {
    const body = JSON.stringify({
      tenant_id: this.identity.tenantId,
      organization_id: this.identity.organizationId,
      runtime_version: buildVersion(),
      client_sku: args.clientSku,
      barcode: args.barcode,
      format: args.artifact.format,
      source_url: args.artifact.sourceUrl,
      captured_at: args.artifact.capturedAt,
      byte_size: args.artifact.byteSize,
      sha256: args.artifact.sha256,
      content_base64: args.artifact.contentBase64,
    });

    const sent = await withRetries(
      this.sleep,
      () =>
        this.fetchImpl(`${this.runUrl}/captures`, {
          method: "POST",
          headers: {
            Authorization: this.authHeader,
            "Content-Type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      async (response): Promise<Verdict<CaptureUpload>> => {
        if (response.ok || response.status === 409) {
          const key = await storageKeyOf(response);
          if (key !== null)
            return { done: { kind: "stored", storageKey: key } };
          // 🔴 A 2xx with no key is the gateway and this build disagreeing
          // about the response shape. Reported as refused rather than
          // invented, because a fabricated key would put an unopenable link on
          // a reviewer's screen.
          return {
            done: {
              kind: "refused",
              detail:
                `the gateway accepted the capture with status ` +
                `${response.status} and returned no storage key`,
            },
          };
        }
        const detail = `status ${response.status}: ${await safeText(response)}`;
        const retryAfter = response.headers.get("retry-after");
        // 🔑 A 429 is resent only when it is the run's ceiling: it names a
        // wait, and it is not the spent quota.
        const ceiling =
          response.status === 429 &&
          retryAfter !== null &&
          !detail.includes(CAPTURE_QUOTA_EXHAUSTED);
        if (response.status >= 500 || ceiling) {
          return { again: detail, retryAfter };
        }
        return { done: { kind: "refused", detail } };
      },
    );
    return "done" in sent
      ? sent.done
      : { kind: "unreachable", detail: sent.gaveUp };
  }

  /**
   * Tell the gateway a chosen screenshot was not taken, so a person sees it
   * and can ask for it again.
   *
   * 🔴 **Exactly the fields its DTO declares**: this route refuses any other
   * with a 400. ⚠️ A `run-gone` here is a 404, which an older gateway without
   * the route answers too, so it never ends the run.
   */
  async postCaptureFailed(failure: CaptureFailure): Promise<ReportOutcome> {
    return postWithRetries(
      { fetch: this.fetchImpl, sleep: this.sleep, auth: this.authHeader },
      `${this.runUrl}/captures/failed`,
      JSON.stringify({
        tenant_id: this.identity.tenantId,
        organization_id: this.identity.organizationId,
        runtime_version: buildVersion(),
        client_sku: failure.clientSku,
        source_url: failure.sourceUrl,
        reason: failure.reason,
        detail: failureText(failure.detail, MAX_CAPTURE_DETAIL_LENGTH),
      }),
      "the gateway has no such route, or no such run or product",
    );
  }

  /**
   * @param capturesSkipped The chosen screenshots this container left out
   * because their budget was spent. Omitted, the field is not sent, which
   * the gateway reads as a build that does not count them.
   */
  async reportCompleted(
    requestsSpent: number,
    pagesDelivered?: number,
    capturesSkipped?: number,
  ): Promise<ReportOutcome> {
    return this.postEvent({
      type: "completed",
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
      ...leftOut(capturesSkipped),
    });
  }

  /**
   * This container is handing the run back unfinished: its time budget is
   * spent, or the cluster told it to stop.
   *
   * 🔑 **Exactly `completed`'s fields, and this container's own totals.** The
   * gateway sums them across the run's containers and hands the items with no
   * finding to the next one, so `yielded` must arrive after every finding
   * this container filed — see `GatewayReporter.reportYielded`.
   */
  async reportYielded(
    requestsSpent: number,
    pagesDelivered?: number,
    capturesSkipped?: number,
  ): Promise<ReportOutcome> {
    return this.postEvent({
      type: "yielded",
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
      ...leftOut(capturesSkipped),
    });
  }

  /**
   * @param requestsSpent What the run bought before it died. 🔴 **A failed run
   * still spent money**, and without this the gateway recorded zero for one
   * that crashed before its first progress tick — and ticks are throttled, so a
   * short run may send none at all.
   */
  async reportError(
    message: string,
    context?: Record<string, unknown>,
    requestsSpent?: number,
    pagesDelivered?: number,
  ): Promise<ReportOutcome> {
    return this.postEvent({
      type: "error",
      ...(requestsSpent === undefined ? {} : { requests_spent: requestsSpent }),
      ...delivered(pagesDelivered),
      // The gateway stores 2,000 characters; a stack is longer and the tail is
      // the useless half.
      message: withoutCredentials(message).slice(0, 2000),
      ...(context === undefined ? {} : { context }),
    });
  }

  /**
   * Post one event, retrying only what retrying can fix.
   *
   * The envelope's identity fields are added here, from the dispatch — the
   * gateway ignores per-row identity and stamps everything from the run it
   * verified, so these exist to address the run rather than to describe it.
   */
  private async postEvent(
    event: Record<string, unknown>,
  ): Promise<ReportOutcome> {
    const body = JSON.stringify({
      tenant_id: this.identity.tenantId,
      organization_id: this.identity.organizationId,
      runtime_version: buildVersion(),
      // Absent, not null, when the job named no leg: the body is then exactly
      // what it was before legs existed.
      ...(this.legId === null ? {} : { leg_id: this.legId }),
      ...event,
    });

    const outcome = await postWithRetries(
      { fetch: this.fetchImpl, sleep: this.sleep, auth: this.authHeader },
      `${this.runUrl}/events`,
      body,
      `the gateway does not recognise run ${this.identity.runId} ` +
        `under this tenant, or it has ended`,
    );
    if (outcome.kind === "unreachable") {
      this.log(
        `the gateway did not take an event within ${ATTEMPTS} attempts and ` +
          `${MAX_WAIT_MS / 1000}s of waiting (${outcome.detail}) — it is not ` +
          `filed, and this container will not report success`,
      );
    }
    return outcome;
  }

  /** Retry a GET the same way, since the job fetch has the same failure modes. */
  private async attempt(
    send: () => Promise<Response>,
    what: string,
  ): Promise<Response> {
    return getWithRetries(this.sleep, send, what);
  }
}

/**
 * `pages_delivered`, or nothing.
 *
 * 🔑 **Beside `requests_spent`, never instead of it.** Since
 * `resolution-runtime-counts-a-bought-request`, `requests_spent` is every
 * attempt the vendor was asked for — what the registry's rates are measured
 * on — and this is the pages that came back. Absent when the caller has no
 * figure, so an event reads exactly as it did before rather than claiming a
 * zero.
 */
function delivered(pagesDelivered: number | undefined): {
  readonly pages_delivered?: number;
} {
  return pagesDelivered === undefined
    ? {}
    : { pages_delivered: pagesDelivered };
}

/** `captures_skipped`, or nothing: see `GatewayClient.reportCompleted`. */
function leftOut(capturesSkipped: number | undefined): {
  readonly captures_skipped?: number;
} {
  return capturesSkipped === undefined
    ? {}
    : { captures_skipped: capturesSkipped };
}

/** The `Authorization` header for the gateway's runtime callbacks. */
function basicAuth({ user, password }: GatewayCredentials): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

/** What both clients need to talk to the gateway. */
interface Transport {
  readonly fetch: typeof globalThis.fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly auth: string;
}

/**
 * POST one JSON body to an events route under the status contract in this
 * module's docblock.
 *
 * 🔑 **One implementation for both run kinds.** The contract is the retry
 * policy, and a second copy of it is the place a second run kind would come to
 * retry a 400 or give up on a 5xx.
 *
 * @param goneDetail What a 404 means for the caller's run, in its own words.
 */
async function postWithRetries(
  transport: Transport,
  url: string,
  body: string,
  goneDetail: string,
): Promise<ReportOutcome> {
  const sent = await withRetries(
    transport.sleep,
    () =>
      transport.fetch(url, {
        method: "POST",
        headers: {
          Authorization: transport.auth,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    async (response): Promise<Verdict<ReportOutcome>> => {
      if (response.ok) return { done: { kind: "applied" } };
      if (response.status === 404) {
        return { done: { kind: "run-gone", detail: goneDetail } };
      }
      const detail = await safeText(response);
      if (resendable(response)) {
        return {
          again: `status ${response.status}: ${detail}`,
          retryAfter: response.headers.get("retry-after"),
        };
      }
      // 🔴 Non-retryable by contract. A 400 means the shapes disagree and a
      // 401/403 means the credential is wrong; neither improves by asking
      // again, and a retry loop against either is the failure mode the
      // gateway's own docblock warns about.
      return { done: { kind: "refused", status: response.status, detail } };
    },
  );
  return "done" in sent
    ? sent.done
    : { kind: "unreachable", detail: sent.gaveUp };
}

/** A GET, resent on a 429, a 5xx or a transport failure; anything else is the answer. */
async function getWithRetries(
  sleepFor: (ms: number) => Promise<void>,
  send: () => Promise<Response>,
  what: string,
): Promise<Response> {
  const sent = await withRetries(sleepFor, send, (response) =>
    Promise.resolve<Verdict<Response>>(
      resendable(response)
        ? {
            again: `status ${response.status}`,
            retryAfter: response.headers.get("retry-after"),
          }
        : { done: response },
    ),
  );
  if ("done" in sent) return sent.done;
  throw new Error(`could not ${what} after every attempt: ${sent.gaveUp}`);
}

/** The gateway's code for a spent capture quota: final, never resent. */
export const CAPTURE_QUOTA_EXHAUSTED = "INSIGHTS_CAPTURE_QUOTA_EXHAUSTED";

/** A 429 (the run's ceiling, or a blocked address) or a 5xx: worth sending again. */
const resendable = (response: Response): boolean =>
  response.status === 429 || response.status >= 500;

/** What one answer means: final, or a reason to send again and the wait it named. */
type Verdict<T> =
  | { readonly done: T }
  | { readonly again: string; readonly retryAfter: string | null };

/**
 * Send until the answer is final, or the attempts or the waiting run out.
 *
 * 🔑 **The one place the resend policy lives**, for every request this
 * runtime makes to the gateway: a second copy is where a route would come to
 * retry a 400 or give up on a 429.
 */
async function withRetries<T>(
  sleepFor: (ms: number) => Promise<void>,
  send: () => Promise<Response>,
  judge: (response: Response) => Promise<Verdict<T>>,
): Promise<{ readonly done: T } | { readonly gaveUp: string }> {
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    let verdict: Verdict<T>;
    try {
      verdict = await judge(await send());
    } catch (error) {
      // A transport failure is the case retrying exists for.
      verdict = {
        again: error instanceof Error ? error.message : String(error),
        retryAfter: null,
      };
    }
    if ("done" in verdict) return verdict;
    const wait = nextWait(attempt, waited, verdict.retryAfter, Date.now());
    if (wait === null) return { gaveUp: verdict.again };
    await sleepFor(wait);
    waited += wait;
  }
}

/**
 * How long to wait before the next attempt, or `null` when the request has
 * had its `ATTEMPTS` or a wait would take it past `MAX_WAIT_MS`.
 *
 * 🔑 **The gateway's `Retry-After` wins over the backoff.** Sending sooner is
 * refused again, and waiting less than it names is how a resend loop uses up
 * its attempts inside one refusal.
 */
export function nextWait(
  attemptsMade: number,
  waitedMs: number,
  retryAfter: string | null,
  nowMs: number,
): number | null {
  if (attemptsMade >= ATTEMPTS) return null;
  const wait =
    retryAfterMs(retryAfter, nowMs) ??
    BACKOFF_MS[attemptsMade - 1] ??
    BACKOFF_MS[4];
  return waitedMs + wait > MAX_WAIT_MS ? null : wait;
}

/**
 * A `Retry-After` in milliseconds — whole delay-seconds or an HTTP-date — or
 * `null`, which means the backoff, for anything else: none, `1.5`, `-1`, or a
 * date that cannot be read.
 */
export function retryAfterMs(
  header: string | null,
  nowMs: number,
): number | null {
  // Bounded before it is parsed: the value is the network's.
  if (header === null || header.length > 64) return null;
  const text = header.trim();
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isFinite(ms) ? ms : null;
  }
  // Numeric but not whole seconds: `Date.parse` would read "1.5" as a date.
  if (!Number.isNaN(Number(text))) return null;
  const at = Date.parse(text);
  // A date before 1970 is no time the gateway could mean.
  return Number.isFinite(at) && at > 0 ? Math.max(0, at - nowMs) : null;
}

/**
 * The storage key out of a capture response, or `null` if there is none.
 *
 * ⚠️ Total: a body that is not JSON, or JSON without the field, is an absent
 * key rather than a thrown error. The caller has a `refused` outcome for that
 * and a throw here would turn a shape disagreement into a lost run.
 */
async function storageKeyOf(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (body === null || typeof body !== "object") return null;
    const key = (body as Record<string, unknown>)["storage_key"];
    return typeof key === "string" && key !== "" ? key : null;
  } catch {
    return null;
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return "(no body)";
  }
}

/**
 * Read the job, refusing a shape the run cannot work.
 *
 * An empty item list is refused rather than run: the gateway will not dispatch
 * one, so an empty list here means the two disagree, and a run that resolves
 * nothing is reported by the gateway as degraded — a confusing answer to a
 * problem that is really this.
 */
export function parseJob(body: unknown, runId: string): ResolutionJob {
  if (body === null || typeof body !== "object") {
    throw new Error(`the gateway's job for run ${runId} is not an object`);
  }
  const raw = body as Record<string, unknown>;
  const retailerSlug = raw["retailerSlug"];
  const items = raw["items"];

  if (typeof retailerSlug !== "string" || retailerSlug === "") {
    throw new Error(`the job for run ${runId} names no retailer`);
  }
  if (!Array.isArray(items)) {
    throw new Error(`the job for run ${runId} carries no items array`);
  }

  const parsed: JobItem[] = [];
  for (const [index, entry] of items.entries()) {
    if (entry === null || typeof entry !== "object") {
      throw new Error(`item ${index} of run ${runId} is not an object`);
    }
    const item = entry as Record<string, unknown>;
    const barcode = item["barcode"];
    const clientSku = item["clientSku"];
    if (typeof barcode !== "string" || typeof clientSku !== "string") {
      throw new Error(
        `item ${index} of run ${runId} is missing barcode or clientSku`,
      );
    }
    // ⚠️ Tolerant of absence, strict about type — the same rule as `capture`
    // below, and for the same reason: a null or missing name is a list without
    // a description column, while a name that arrives as a number is two
    // builds disagreeing and must not be read as "no name".
    const productName = item["productName"];
    if (
      productName !== undefined &&
      productName !== null &&
      typeof productName !== "string"
    ) {
      throw new Error(
        `item ${index} of run ${runId} has a non-string 'productName'`,
      );
    }
    const capture = item["capture"];
    if (capture !== undefined && typeof capture !== "boolean") {
      // Strict about presence, tolerant of absence — the same rule the capture
      // policy follows, and for the same reason: a malformed answer is two
      // builds disagreeing, and reading it as "not selected" would hide that.
      throw new Error(
        `item ${index} of run ${runId} has a non-boolean 'capture' flag`,
      );
    }
    const where = `item ${index} of run ${runId}`;
    const partNumber = optionalItemText(
      item,
      "partNumber",
      MAX_PART_NUMBER_LENGTH,
      where,
    );
    const brand = optionalItemText(item, "brand", MAX_BRAND_LENGTH, where);
    parsed.push({
      barcode,
      clientSku,
      productName: productName ?? null,
      partNumber,
      brand,
      knownPartNumbers: knownPartNumbersOf(item, where),
      knownName: optionalItemText(
        item,
        "knownName",
        MAX_KNOWN_NAME_LENGTH,
        where,
      ),
      capture: capture === true,
    });
  }

  if (parsed.length === 0) {
    throw new Error(
      `the job for run ${runId} carries no items — the gateway refuses to ` +
        `dispatch an empty list, so this build and that one disagree`,
    );
  }

  return {
    runId,
    retailerSlug,
    itemsTotal: parsed.length,
    items: parsed,
    // ⚠️ Absent is disabled, never enabled: a gateway that predates capture
    // support carries no block, and defaulting to on would spend a budget
    // nobody set. A MALFORMED block still throws — see `parseCapturePolicy`.
    capture: parseCapturePolicy(raw["capture"], runId),
    pagesAtOnce: parsePagesAtOnce(
      raw["pagesAtOnce"],
      `the job for run ${runId}`,
    ),
    // ⚠️ Absent is no budget, so a gateway that predates the field gets a run
    // that works the whole list, exactly as before.
    stopTakingItemsAfterSec: parseWholeNumber(
      raw["stopTakingItemsAfterSec"],
      "stopTakingItemsAfterSec",
      `the job for run ${runId}`,
      MAX_STOP_TAKING_ITEMS_AFTER_SEC,
    ),
    legId: parseLegId(raw["legId"], `the job for run ${runId}`),
  };
}

/** Re-exported so a caller needs one import for the disabled default. */
export { CAPTURE_DISABLED };

// ── Read runs ───────────────────────────────────────────────────────────

/**
 * Readings per `readings` event.
 *
 * 🔴 **A requirement on the gateway's read callback (T-7), not a description
 * of it:** its DTO must accept at least this many readings in one event. The
 * callback does not exist yet; this figure matches the resolutions cap so the
 * two callbacks agree, and a smaller cap there would answer a full batch with a
 * non-retryable 400.
 */
export const MAX_READINGS_PER_EVENT = 250;

/** One listing a read run must read: the retailer's own id and its page. */
export interface ReadListing {
  readonly itemId: string;
  readonly url: string;
  /**
   * A page a person named by its address: the reading also says what the page
   * sells. Its `itemId` is then the gateway's id for the ask, not the store's.
   */
  readonly describeProduct?: true;
}

/**
 * A watched listing the gateway chose to price from its category's page.
 *
 * 🔑 **It carries its own page** (contract point 8, 2026-11-12): a listing
 * whose card is missing or unpriced, or whose walk is invalid, is read from
 * its product page in the same container, and that read needs the address.
 */
export interface ReadCategoryListing {
  /** The gateway's id for the listing, a uuid. */
  readonly listingId: string;
  /** The retailer's own id, the one a card on the category page names. */
  readonly itemId: string;
  /** Its product page, for a fallback read. */
  readonly url: string;
}

/**
 * How much of a category a read job asks for.
 * - `walk`: every page, to price the watched listings from their cards;
 * - `size`: page 1 only, to learn the category's count and last page.
 */
export type CategoryReadKind = "walk" | "size";

/** One category a read job asks to read. */
export interface ReadCategory {
  /** The gateway's id for the category, a uuid. */
  readonly categoryId: string;
  /** The category's page 1, on the competitor's own host. */
  readonly url: string;
  readonly kind: CategoryReadKind;
  /**
   * The last page the gateway last knew the category to have, or `null`
   * where it knows none. The retailer's own figure, once a page states it,
   * wins over this one.
   */
  readonly lastPage: number | null;
  /**
   * The watched listings in this category to price from it. Never also in
   * the job's own `listings`: one listing is read at most once per job.
   */
  readonly listings: readonly ReadCategoryListing[];
}

/**
 * The most categories one read job may ask for.
 *
 * ⚠️ **Refused above it, not trimmed.** A job asking for more is two builds
 * disagreeing about the plan, and reading the first 200 of them would leave
 * the rest's listings neither priced nor read.
 */
export const MAX_CATEGORIES_PER_JOB = 200;

/** The most screenshots one daily check may be asked for, by its contract. */
export const MAX_SCREENSHOTS_PER_JOB = 200;

/** The job for a read run: one retailer, the listings to read on it. */
export interface ReadJob {
  readonly readRunId: string;
  readonly retailerSlug: string;
  readonly listings: readonly ReadListing[];
  /** As on `ResolutionJob`: the registry's figure, `null` from an older gateway. */
  readonly pagesAtOnce: number | null;
  /**
   * Categories to read from their own pages, each pricing the watched
   * listings it lists. Absent or empty: none, and the read is exactly what it
   * was before category reads.
   */
  readonly categories?: readonly ReadCategory[];
  /**
   * Pages to take one screenshot of once every reading is filed: at most
   * `MAX_SCREENSHOTS_PER_JOB`, each once, and not only pages of `listings`,
   * because a check's last batch has the whole check's.
   */
  readonly captures?: readonly string[];
}

/** The read run is not there to report to. */
export class ReadRunGone extends Error {
  constructor(readonly detail: string) {
    super(`the listing read run is no longer live: ${detail}`);
    this.name = "ReadRunGone";
  }
}

/**
 * The gateway, as a read run sees it.
 *
 * 🔴 **It carries no tenant, no organization and no list — by construction, not
 * by omission.** A read run belongs to no organization: it is the platform
 * reading pages several organizations may watch, and the readings it files are
 * global rows. So this client is addressed by the read run's id alone, and its
 * bodies have nowhere to put an organization even by mistake. Separate from
 * `GatewayClient` for that reason, sharing only the transport and the status
 * contract.
 */
export class ReadRunClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly log: (message: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly credentials: GatewayCredentials,
    private readonly readRunId: string,
    seams: GatewayClientSeams = {},
  ) {
    this.fetchImpl = seams.fetch ?? globalThis.fetch;
    this.log = seams.log ?? console.warn;
    this.sleep = seams.sleep ?? sleep;
  }

  private get authHeader(): string {
    return basicAuth(this.credentials);
  }

  private get readUrl(): string {
    return `${this.credentials.baseUrl}/runtime/insights/reads/${encodeURIComponent(this.readRunId)}`;
  }

  /**
   * The listings to read.
   *
   * ⚠️ **A 404 means the read run has ended**, and it is what stops a container
   * restarted after its read run was settled from buying the pages again.
   */
  async fetchJob(): Promise<ReadJob> {
    const response = await getWithRetries(
      this.sleep,
      () =>
        this.fetchImpl(this.readUrl, {
          headers: { Authorization: this.authHeader },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }),
      "fetch the read job",
    );
    if (response.status === 404) {
      throw new ReadRunGone(
        `the gateway serves no job for read run ${this.readRunId} — it has ` +
          `ended, so there is nothing to read`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `could not fetch the job for read run ${this.readRunId}: status ` +
          `${response.status}`,
      );
    }
    const body: unknown = await response.json();
    return parseReadJob(body, this.readRunId);
  }

  /**
   * One batch of readings, with what the container has bought so far.
   *
   * @param requestsSpent A running total, not this batch's share — the
   * gateway takes a `GREATEST` of it, as it does for a resolution run.
   */
  async reportReadings(
    readings: readonly ListingReading[],
    requestsSpent: number,
    pagesDelivered?: number,
  ): Promise<ReportOutcome> {
    if (readings.length === 0) return { kind: "applied" };
    if (readings.length > MAX_READINGS_PER_EVENT) {
      throw new Error(
        `a readings event carries at most ${MAX_READINGS_PER_EVENT} readings ` +
          `and this one carries ${readings.length} — the gateway answers a ` +
          `larger batch with a non-retryable 400`,
      );
    }
    return this.postEvent({
      type: "readings",
      readings: readings.map((reading) =>
        reading.failure === null
          ? reading
          : { ...reading, failure: withoutCredentials(reading.failure) },
      ),
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
    });
  }

  /**
   * What became of each category the job asked for, once, before the
   * terminal event. The pages a walk bought are already in `requestsSpent`:
   * a category carries no spend of its own.
   */
  async reportCategories(
    categories: readonly CategoryReport[],
    requestsSpent: number,
    pagesDelivered?: number,
  ): Promise<ReportOutcome> {
    if (categories.length === 0) return { kind: "applied" };
    return this.postEvent({
      type: "categories",
      categories: categories.map((category) =>
        category.error === null
          ? category
          : {
              ...category,
              error: failureText(category.error, MAX_CATEGORY_ERROR_LENGTH),
            },
      ),
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
    });
  }

  async reportCompleted(
    requestsSpent: number,
    pagesDelivered?: number,
  ): Promise<ReportOutcome> {
    return this.postEvent({
      type: "completed",
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
    });
  }

  /**
   * One picture the job asked for in `captures`.
   *
   * 🔴 Exactly the fields the route declares, as in `postCaptureFailed`: it
   * refuses any other. ⚠️ A `run-gone` is a page this read was not handed, or
   * a gateway without the route; it never ends the read.
   */
  async postCapture(artifact: CaptureArtifact): Promise<ReportOutcome> {
    return this.postPicture("captures", {
      source_url: artifact.sourceUrl,
      format: artifact.format,
      captured_at: artifact.capturedAt,
      byte_size: artifact.byteSize,
      sha256: artifact.sha256,
      content_base64: artifact.contentBase64,
    });
  }

  /** One page of `captures` no picture was kept of. */
  async postCaptureFailed(failure: ReadCaptureFailure): Promise<ReportOutcome> {
    return this.postPicture("captures/failed", {
      source_url: failure.sourceUrl,
      reason: failure.reason,
      detail: failureText(failure.detail, MAX_CAPTURE_DETAIL_LENGTH),
    });
  }

  private postPicture(
    route: "captures" | "captures/failed",
    body: Record<string, unknown>,
  ): Promise<ReportOutcome> {
    return postWithRetries(
      { fetch: this.fetchImpl, sleep: this.sleep, auth: this.authHeader },
      `${this.readUrl}/${route}`,
      JSON.stringify({ runtime_version: buildVersion(), ...body }),
      "the gateway has no such route, or did not ask for this page",
    );
  }

  /** @param requestsSpent A failed read run still spent money. */
  async reportError(
    message: string,
    requestsSpent: number,
    pagesDelivered?: number,
    context?: Record<string, unknown>,
  ): Promise<ReportOutcome> {
    return this.postEvent({
      type: "error",
      requests_spent: requestsSpent,
      ...delivered(pagesDelivered),
      message: withoutCredentials(message).slice(0, 2000),
      ...(context === undefined ? {} : { context }),
    });
  }

  private async postEvent(
    event: Record<string, unknown>,
  ): Promise<ReportOutcome> {
    const outcome = await postWithRetries(
      { fetch: this.fetchImpl, sleep: this.sleep, auth: this.authHeader },
      `${this.readUrl}/events`,
      JSON.stringify({ runtime_version: buildVersion(), ...event }),
      `the gateway does not recognise read run ${this.readRunId}, or it has ended`,
    );
    if (outcome.kind === "unreachable") {
      this.log(
        `the gateway did not take an event within ${ATTEMPTS} attempts and ` +
          `${MAX_WAIT_MS / 1000}s of waiting (${outcome.detail}) — it is not filed`,
      );
    }
    return outcome;
  }
}

/**
 * Why a listing url is refused, or `null` when it is acceptable.
 *
 * 🔴 **Parsed, not pattern-matched.** It is fetched through a paid proxy on the
 * job's say-so, so only `https`, no credentials in it and no explicit port.
 * Which host is the reader's to say — see `ListingReader.hosts`.
 */
function urlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "has a url that does not parse";
  }
  if (url.protocol !== "https:") return `has a non-https url (${url.protocol})`;
  if (url.username !== "" || url.password !== "") {
    return "has a url carrying credentials";
  }
  if (url.port !== "") return `has a url with an explicit port (${url.port})`;
  if (url.hostname === "") return "has a url with no host";
  return null;
}

/** A string field, or `null` when absent, empty or not a string. */
function textField(record: object, key: string): string | null {
  const value: unknown = Reflect.get(record, key);
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Read the read job, refusing a shape the container cannot work.
 *
 * 🔴 **A listing named twice is refused, not deduplicated.** The gateway builds
 * the list from distinct listings, so a repeat means the two builds disagree —
 * and reading it twice would buy the same page twice in one read run, the one
 * thing a read run exists to prevent. The same for two ids on one url.
 */
export function parseReadJob(body: unknown, readRunId: string): ReadJob {
  if (body === null || typeof body !== "object") {
    throw new Error(
      `the gateway's job for read run ${readRunId} is not an object`,
    );
  }
  const retailerSlug = textField(body, "retailerSlug");
  if (retailerSlug === null) {
    throw new Error(`the job for read run ${readRunId} names no retailer`);
  }
  const field: unknown = Reflect.get(body, "listings");
  if (!Array.isArray(field)) {
    throw new Error(
      `the job for read run ${readRunId} carries no listings array`,
    );
  }

  const listings: readonly unknown[] = field;
  const parsed: ReadListing[] = [];
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const [index, entry] of listings.entries()) {
    if (entry === null || typeof entry !== "object") {
      throw new Error(
        `listing ${index} of read run ${readRunId} is not an object`,
      );
    }
    const itemId = textField(entry, "itemId");
    const url = textField(entry, "url");
    const refusal =
      itemId === null
        ? "has no itemId"
        : url === null
          ? "has no url"
          : urlRefusal(url);
    if (refusal !== null || itemId === null || url === null) {
      throw new Error(
        `listing ${index} of read run ${readRunId} ${refusal ?? ""}`,
      );
    }
    if (ids.has(itemId) || urls.has(url)) {
      throw new Error(
        `listing ${index} of read run ${readRunId} names a listing twice ` +
          `(${itemId}) — reading it again would buy the same page twice`,
      );
    }
    ids.add(itemId);
    urls.add(url);
    parsed.push({
      itemId,
      url,
      ...(Reflect.get(entry, "describeProduct") === true
        ? { describeProduct: true as const }
        : {}),
    });
  }

  const categories = parseCategories(
    Reflect.get(body, "categories"),
    readRunId,
    { ids, urls },
  );
  // 🔑 A job may price every watched listing from its categories, so a job
  // with categories may carry no product reads of its own.
  if (parsed.length === 0 && categories.length === 0) {
    throw new Error(
      `the job for read run ${readRunId} carries no listings — a read run ` +
        `is created over listings, so this build and the gateway disagree`,
    );
  }
  return {
    readRunId,
    retailerSlug,
    listings: parsed,
    pagesAtOnce: parsePagesAtOnce(
      Reflect.get(body, "pagesAtOnce"),
      `the job for read run ${readRunId}`,
    ),
    categories,
    captures: parseCaptures(Reflect.get(body, "captures")),
  };
}

/**
 * The pages to take a screenshot of, without what cannot be read.
 *
 * ⚠️ **Tolerant, unlike every other part of a job**: a screenshot never fails
 * the read, and one left out here is asked for again by the next check.
 */
function parseCaptures(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const entries: readonly unknown[] = value;
  const urls = entries.flatMap((entry) => {
    const url =
      entry !== null && typeof entry === "object"
        ? textField(entry, "url")
        : null;
    return url === null ? [] : [url];
  });
  return [...new Set(urls)].slice(0, MAX_SCREENSHOTS_PER_JOB);
}

const CATEGORY_READ_KINDS: ReadonlySet<string> = new Set(["walk", "size"]);

/**
 * Read the job's categories, refusing a shape the container cannot work.
 *
 * ⚠️ **Tolerant of absence, strict about everything present** — the rule every
 * optional field on a job follows. Absent or `null` is none; anything else
 * malformed refuses the whole job before anything is bought, because a
 * category is read through a paid proxy on the job's say-so.
 *
 * 🔴 **A listing is read at most once per job.** A watched listing named by
 * two categories, or by a category and the job's own listings, is refused
 * rather than deduplicated — the same rule as a listing named twice — and so
 * is a category asked for twice, whose walk would buy every page twice.
 *
 * @param seen The ids and urls of the job's own listings, extended in place.
 */
function parseCategories(
  value: unknown,
  readRunId: string,
  seen: { ids: Set<string>; urls: Set<string> },
): ReadCategory[] {
  if (value === undefined || value === null) return [];
  const where = `the job for read run ${readRunId}`;
  if (!Array.isArray(value)) {
    throw new Error(`${where} has 'categories' that is not an array`);
  }
  const entries: readonly unknown[] = value;
  if (entries.length > MAX_CATEGORIES_PER_JOB) {
    throw new Error(
      `${where} asks for ${entries.length} categories, more than the ` +
        `${MAX_CATEGORIES_PER_JOB} one job may read`,
    );
  }
  const categoryIds = new Set<string>();
  const categoryUrls = new Set<string>();
  const listingIds = new Set<string>();
  const categories = entries.map((entry, index): ReadCategory => {
    const what = `category ${index} of read run ${readRunId}`;
    if (entry === null || typeof entry !== "object") {
      throw new Error(`${what} is not an object`);
    }
    const categoryId: unknown = Reflect.get(entry, "categoryId");
    if (typeof categoryId !== "string" || !UUID.test(categoryId)) {
      throw new Error(`${what} has a 'categoryId' that is not a uuid`);
    }
    const url = textField(entry, "url");
    const urlProblem = url === null ? "has no url" : urlRefusal(url);
    if (urlProblem !== null || url === null) {
      throw new Error(`${what} ${urlProblem ?? ""}`);
    }
    const kind: unknown = Reflect.get(entry, "kind");
    if (typeof kind !== "string" || !CATEGORY_READ_KINDS.has(kind)) {
      throw new Error(`${what} has a 'kind' that is neither walk nor size`);
    }
    // 🔴 By its address in one spelling: a trailing slash, the host's case
    // or the query's order does not make a second category.
    const key = categoryKey(url);
    if (categoryIds.has(categoryId) || categoryUrls.has(key)) {
      throw new Error(
        `${what} names a category twice (${categoryId}) — reading it again ` +
          `would buy the same pages twice`,
      );
    }
    categoryIds.add(categoryId);
    categoryUrls.add(key);
    const lastPage = parseWholeNumber(
      Reflect.get(entry, "lastPage"),
      "lastPage",
      what,
    );
    const field: unknown = Reflect.get(entry, "listings");
    if (!Array.isArray(field)) {
      throw new Error(`${what} carries no listings array`);
    }
    const rows: readonly unknown[] = field;
    if (kind === "walk" && rows.length === 0) {
      throw new Error(
        `${what} is a walk with no listings — a walk is planned to price ` +
          `watched listings, and would buy its pages for nothing`,
      );
    }
    const listings = rows.map((row, at): ReadCategoryListing => {
      const which = `listing ${at} of ${what}`;
      if (row === null || typeof row !== "object") {
        throw new Error(`${which} is not an object`);
      }
      const listingId: unknown = Reflect.get(row, "listingId");
      if (typeof listingId !== "string" || !UUID.test(listingId)) {
        throw new Error(`${which} has a 'listingId' that is not a uuid`);
      }
      const itemId = textField(row, "itemId");
      const listingUrl = textField(row, "url");
      const refusal =
        itemId === null
          ? "has no itemId"
          : listingUrl === null
            ? "has no url — a listing priced from its category is read " +
              "from its own page when its card is not enough"
            : urlRefusal(listingUrl);
      if (refusal !== null || itemId === null || listingUrl === null) {
        throw new Error(`${which} ${refusal ?? ""}`);
      }
      if (
        listingIds.has(listingId) ||
        seen.ids.has(itemId) ||
        seen.urls.has(listingUrl)
      ) {
        throw new Error(
          `${which} names a listing the job already names (${itemId}) — one ` +
            `listing is read at most once per job`,
        );
      }
      listingIds.add(listingId);
      seen.ids.add(itemId);
      seen.urls.add(listingUrl);
      return { listingId, itemId, url: listingUrl };
    });
    return {
      categoryId,
      url,
      kind: kind === "walk" ? "walk" : "size",
      lastPage,
      listings,
    };
  });
  // 🔴 The job's whole plan, held to its page ceiling before anything is
  // bought: a walk with no known last page may read 60.
  const planned = categories.reduce((n, c) => n + plannedPages(c), 0);
  if (planned > MAX_CATEGORY_PAGES_PER_JOB) {
    throw new Error(
      `the job for read run ${readRunId} plans ${planned} category pages, ` +
        `more than the ${MAX_CATEGORY_PAGES_PER_JOB} one job may buy`,
    );
  }
  return categories;
}
