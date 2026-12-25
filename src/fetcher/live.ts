/**
 * The live fetcher: pages through a proxy that can reach retailers which refuse
 * a plain request, with every response cached to disk.
 *
 * 🔑 **The disk cache is not an optimisation, it is what makes a run
 * restartable.** A resolution run over a real client list is tens of thousands
 * of requests and hours of wall clock, all of it paid. Re-running after a crash,
 * a rate-limit stall or a redeploy must not re-buy what was already fetched.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  FetchFailed,
  isAccountRefusal,
  type Fetcher,
  type FetchProfile,
  type FetchResult,
  type Screenshot,
} from "./types.js";
import { withoutCredentials } from "../without-credentials.js";

export interface LiveFetcherOptions {
  readonly apiKey: string;
  readonly zone: string;
  readonly cacheDir: string;
  /** Attempts per url, including the first. */
  readonly attempts: number;
  /** Politeness delay bounds between requests, milliseconds. */
  readonly delayMinMs: number;
  readonly delayMaxMs: number;
  /**
   * Shortest body treated as a real page.
   *
   * A proxy returns a short error document with a 200 for a blocked or
   * throttled request, so status alone does not say whether a page arrived.
   * Accepting it would cache a failure permanently and report the item as a
   * clean miss.
   */
  readonly minBodyBytes: number;
  /**
   * How long to wait after a **silent throttle**, before doubling.
   *
   * 🔴 **Separate from the ordinary retry delay because the two are
   * different failures.** A 4xx or a dropped connection is worth another try
   * in a second; an empty 200 is the vendor saying *not now*, and a second is
   * nowhere near long enough.
   */
  readonly throttleDelayMs: number;
  /**
   * Whether a page already in the disk cache is served instead of fetched.
   *
   * 🔴 **Off for a read run.** A reading is a statement about the page *now*;
   * a cached page is a statement about whenever it was bought, and would reach
   * every watching list stamped with today's time. Resolution keeps it on: for
   * a run resumed after a crash, the cache is what stops it paying twice.
   */
  readonly serveFromCache: boolean;
}

/**
 * The largest response body the live fetcher reads.
 *
 * 🔴 **Read as a stream and stopped here, never read whole first.** A vendor
 * body is somebody else's bytes, and reading one of any size into memory
 * lets a single runaway response end the container mid-run. A body past this
 * is a failed attempt — retried and counted like any other — and never a cut
 * page, which would parse as a page lacking whatever was cut.
 *
 * 🔑 **12 MB, from measured page sizes**: Costco's product pages are the
 * largest any competitor serves, 2.8–3.8 MB, and Costco's whole product
 * sitemap is about 2 MB. Three times the largest leaves room for a page that
 * grows, while a body four times anything seen is not a page.
 */
export const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;

export const LIVE_DEFAULTS = {
  attempts: 3,
  delayMinMs: 500,
  delayMaxMs: 1500,
  minBodyBytes: 2000,
  /**
   * 🔑 **5 s, then 10 s — 15 s of waiting across three attempts, and the
   * figure is measured rather than chosen.** A barcode whose lookup returned
   * a zero-byte body twice in a row returned 338,079 bytes after a 15-second
   * wait; the old schedule waited 1 s then 2 s and gave up at 3.
   *
   * 🔴 **21% of a live 73-row run failed this way**, and those rows were never
   * searched at all — the single largest cause of that run reaching 28 verified
   * against the handover spike's 35 on identical rows.
   *
   * ⚠️ **The trade is run time.** A row that is throttled on every attempt now
   * costs 15 s of waiting instead of 3. On a list where a fifth of lookups are
   * throttled that is real, and it is the reason this is a constant rather
   * than a hardcoded number.
   */
  throttleDelayMs: 5000,
  serveFromCache: true,
} as const;

/** PNG signature. Four bytes, and the only honest test of an image body. */
const isPng = (bytes: Uint8Array): boolean =>
  bytes.length > 8 &&
  bytes[0] === 0x89 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x4e &&
  bytes[3] === 0x47;

/**
 * A response's body as bytes, read as a stream and abandoned at
 * `MAX_RESPONSE_BYTES` — or `null` when it is longer, or says it will be.
 */
async function boundedBytes(response: Response): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
    response.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * The status an answer stands for.
 *
 * 🔴 **A refusal of our account can arrive as a 200 with no body**, its real
 * status in the vendor's headers (recorded 2026-11-09), where it reads as a
 * throttle. The `client_` code (the vendor spells its header two ways) or its
 * "Auth Failed" is what makes it ours: without either, the status in the
 * header is the retailer's own answer, relayed.
 */
function statusOf(response: Response): number {
  const carried = response.headers.get("x-brd-status-code") ?? "";
  const code =
    response.headers.get("x-brd-err-code") ??
    response.headers.get("x-brd-error-code") ??
    "";
  const said = response.headers.get("x-brd-error") ?? "";
  const ours = code.startsWith("client_") || said.startsWith("Auth Failed");
  return ["401", "402", "407"].includes(carried) && ours
    ? 401
    : response.status;
}

/**
 * The address as `isOwnHostUrl` read it, never the raw text. One nobody can read
 * is a page not fetched, like any other: another error would end the run.
 */
function asRead(url: string): string {
  try {
    return new URL(url).href;
  } catch (error) {
    throw new FetchFailed(url, error, null, 0);
  }
}

/** The body past the ceiling, as the attempt's error. */
const tooLarge = (status: number): Error =>
  new Error(
    `status=${status} body larger than ${MAX_RESPONSE_BYTES} bytes, not read`,
  );

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class LiveFetcher implements Fetcher {
  /**
   * Requests sent to the vendor: one per ATTEMPT, counted as it is sent,
   * before its answer is known — so a retry, a short-body 200 and a timeout
   * each count. See `Fetcher.liveRequestCount`.
   */
  liveRequestCount = 0;
  /** Pages and screenshots the vendor delivered. */
  pagesDelivered = 0;
  cacheHitCount = 0;
  failureCount = 0;
  /**
   * Requests the vendor answered with nothing.
   *
   * 🔑 Counted apart from `failureCount` because they are the actionable
   * half: a run reporting `failures: 16` says something went wrong, and one
   * reporting `16 throttled` says what to do about it.
   */
  throttleCount = 0;
  /** The status the vendor refused our account with, or `null`. */
  private refusal: number | null = null;

  constructor(private readonly options: LiveFetcherOptions) {}

  /** See `Fetcher.accountRefused`. Shared by every page and screenshot. */
  get accountRefused(): boolean {
    return this.refusal !== null;
  }

  /**
   * Note the vendor's answer to a request's last attempt: a refusal of our
   * account is kept, and logged once — the only place that names the vendor.
   */
  private noteLastAnswer(response: Response, bytes: Uint8Array | null): void {
    const status = statusOf(response);
    if (this.refusal !== null || !isAccountRefusal(status)) return;
    this.refusal = status;
    const headers = [...response.headers]
      .filter(([name]) => name.startsWith("x-brd-"))
      .map(([name, value]) => `${name}: ${value}`)
      .join(", ");
    const body = new TextDecoder().decode(bytes ?? new Uint8Array(0));
    console.warn(
      `Bright Data refused our account (status ${status}); nothing ` +
        `more is sent. Headers: ${this.withoutCredentials(headers) || "none"}. ` +
        `Body: ${this.withoutCredentials(body).slice(0, 300) || "empty"}`,
    );
  }

  /**
   * The vendor's text, safe to log and on one line: our key by its value, any
   * other credential by the form it is written in.
   *
   * 🔴 Each line of the key by itself: Node trims a key stored with a line break
   * at its end before it quotes it, so the key as stored is not in the text.
   * A piece of three characters or fewer gives nothing away, and is a word.
   */
  private withoutCredentials(text: string): string {
    const own = this.options.apiKey.split(/\s+/).filter((s) => s.length > 3);
    return withoutCredentials(
      own.reduce((safe, line) => safe.replaceAll(line, "[redacted]"), text),
    ).replace(/\s+/g, " ");
  }

  /** What one attempt threw, safe to file: Node can quote our key in it. */
  private safeError(error: unknown): unknown {
    return error instanceof Error
      ? new Error(this.withoutCredentials(error.message))
      : error;
  }

  /** Fail at once, sending nothing, when the account was refused. */
  private failIfRefused(url: string, sent: number): void {
    if (this.refusal === null) return;
    this.failureCount++;
    throw new FetchFailed(
      url,
      new Error("not sent: our account was refused"),
      this.refusal,
      sent,
    );
  }

  /** Whether this fetcher serves pages from its disk cache. */
  get servesFromCache(): boolean {
    return this.options.serveFromCache;
  }

  /**
   * A PNG of the page, rendered by the proxy.
   *
   * 🔴 **This exists because the refusal it replaces reasoned from a premise
   * that does not hold.** `capture/types.ts` declined a `png` capture on the
   * grounds that this runtime "holds no browser", and that a headless browser
   * inside a k8s Job "makes exactly the request the proxy exists to avoid".
   * The second half is true. The conclusion is not: the proxy renders it on
   * ITS side, so there is no browser here and no second vendor — the same
   * endpoint, the same zone, the same credential, one extra field.
   *
   * Measured 2026-09-13 on a real Amazon product page: 2,994,302 bytes,
   * 1529 × 10,621, the whole page.
   *
   * ⚠️ **Not cached, unlike `fetch`.** The page cache exists so a re-read
   * within a run is free; a screenshot is taken once per capture by a policy
   * that already meters it, and caching megabytes of PNG on a Job's ephemeral
   * disk buys nothing.
   *
   * 🔴 **The magic bytes are the check, not the length.** The vendor answers
   * a throttle with a 200 and a short JSON error, which is why the page path
   * tests body length — but a TRUNCATED png is long, so length would accept a
   * corrupt image. Four bytes settle it.
   *
   * 🔴 **A refusal of our account is asked again whatever `attempts` says**, as
   * often as a page is: noted, it ends the run, and one picture's single
   * answer must not.
   */
  async fetchScreenshot(
    url: string,
    profile?: FetchProfile,
    attempts: number = this.options.attempts,
  ): Promise<Screenshot> {
    // 🔑 The same profile rule `fetch` keeps: the country LAST and only when
    // set, a client timeout only when set, so a profile that sets neither
    // sends exactly the body it always did.
    const country = profile?.country ?? null;
    const timeoutMs = profile?.timeoutMs ?? null;
    const requestBody = JSON.stringify({
      zone: this.options.zone,
      url: asRead(url),
      format: "raw",
      data_format: "screenshot",
      ...(country === null ? {} : { country }),
    });
    let lastError: unknown = null;
    let status: number | null = null;
    let sent = 0;
    const most = this.options.attempts;
    for (
      let attempt = 0;
      attempt < attempts || (attempt < most && isAccountRefusal(status));
      attempt++
    ) {
      if (attempt > 0) await sleep(this.options.throttleDelayMs * attempt);
      this.failIfRefused(url, sent);
      status = null;
      // Counted as sent, before the answer: a refused screenshot was still
      // asked for.
      sent++;
      this.liveRequestCount++;
      try {
        const response = await globalThis.fetch(
          "https://api.brightdata.com/request",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.options.apiKey}`,
              "Content-Type": "application/json",
            },
            body: requestBody,
            // A fresh signal per attempt, as `fetch` does: a timeout abandons
            // THIS attempt and is retried like any other failure.
            ...(timeoutMs === null
              ? {}
              : { signal: AbortSignal.timeout(timeoutMs) }),
          },
        );
        const read = await boundedBytes(response);
        status = statusOf(response);
        if (attempt === most - 1) {
          this.noteLastAnswer(response, read);
        }
        if (read === null) {
          lastError = tooLarge(status);
          continue;
        }
        const bytes = read;
        if (status >= 400 || !isPng(bytes)) {
          // ⚠️ **Not counted here.** `fetch` counts one failure per URL, on
          // the terminal attempt — counting each retry would report failures
          // for a screenshot that ultimately succeeded, and the run's tally is
          // read by a person deciding whether the vendor is throttling us.
          lastError = new Error(
            `status=${status} bytes=${bytes.length}, not a png`,
          );
          continue;
        }
        this.pagesDelivered++;
        return { bytes, attempts: sent };
      } catch (error) {
        lastError = error;
      }
    }
    // One failure per url, on the way out — the convention `fetch` set.
    // 🔑 Always a `FetchFailed`, carrying what was sent, so a meter can charge
    // the attempts to the item that asked.
    this.failureCount++;
    throw new FetchFailed(url, this.safeError(lastError), status, sent);
  }

  private cachePath(url: string): string {
    const key = createHash("sha256").update(url).digest("hex").slice(0, 32);
    return path.join(this.options.cacheDir, `${key}.html`);
  }

  /**
   * 🔴 **Only a page the caller could read is cached or served from the cache.**
   * B&H answered searches with its own home page (2026-12-23), a whole page,
   * so it was cached — and the retry after the run read it off the disk and
   * failed for certain: 28 of 300 items. See `readable` on `Fetcher.fetch`.
   */
  async fetch(
    url: string,
    profile?: FetchProfile,
    readable: (body: string) => boolean = () => true,
  ): Promise<FetchResult> {
    const cached = this.cachePath(url);
    // 🔑 Built once, and with the country LAST and only when set, so a fetch
    // with no profile sends exactly the body it always did.
    const country = profile?.country ?? null;
    const timeoutMs = profile?.timeoutMs ?? null;
    const requestBody = JSON.stringify({
      zone: this.options.zone,
      url: asRead(url),
      format: "raw",
      ...(country === null ? {} : { country }),
    });
    if (this.options.serveFromCache) {
      try {
        const body = await readFile(cached, "utf8");
        if (readable(body)) {
          this.cacheHitCount++;
          return { url, body, cached: true, attempts: 0 };
        }
      } catch {
        // Not cached; fall through and pay for it.
      }
    }

    // 🔑 **Two backoffs, because there are two failures.** `throttled` is set
    // when the vendor answered with a body too short to be a page — measured
    // as a literal ZERO bytes on a 200 — and that needs a far longer wait than
    // a dropped connection does.
    let throttled = false;
    // The status of the LATEST attempt only: a 404 followed by a dropped
    // connection is a dropped connection, not a page that is gone.
    let status: number | null = null;
    /** Requests sent for this url, this call. */
    let sent = 0;
    for (let attempt = 0; attempt < this.options.attempts; attempt++) {
      status = null;
      if (attempt > 0) {
        await sleep(
          throttled
            ? this.options.throttleDelayMs * 2 ** (attempt - 1)
            : 500 * 2 ** attempt,
        );
      }
      this.failIfRefused(url, sent);
      // 🔴 Counted as SENT, before its answer is known. A 200 too short to be
      // a page, a 5xx and a dropped connection were each a request the vendor
      // was asked for — `resolution-runtime-counts-a-bought-request`.
      sent++;
      this.liveRequestCount++;
      try {
        const response = await globalThis.fetch(
          "https://api.brightdata.com/request",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.options.apiKey}`,
              "Content-Type": "application/json",
            },
            body: requestBody,
            // A fresh signal per attempt: a timeout abandons THIS attempt,
            // and the loop treats it like any other failure — retried, and
            // already counted as sent.
            ...(timeoutMs === null
              ? {}
              : { signal: AbortSignal.timeout(timeoutMs) }),
          },
        );
        const bytes = await boundedBytes(response);
        status = statusOf(response);
        if (attempt === this.options.attempts - 1) {
          this.noteLastAnswer(response, bytes);
        }
        // 🔴 Past the ceiling: a failed attempt, never a cut page — and not a
        // throttle, which a body too SHORT to be a page is.
        if (bytes === null) throw tooLarge(status);
        const body = new TextDecoder().decode(bytes);
        const fetchedAt = new Date();

        // Both conditions. A 200 carrying a 300-byte block notice is a failure
        // that looks like a success, and caching it makes the failure permanent.
        if (
          status >= 400 ||
          body.length < (profile?.minBodyBytes ?? this.options.minBodyBytes)
        ) {
          // 🔴 **A short body on a 2xx is a SILENT THROTTLE and the next attempt
          // must wait much longer.** Measured: the vendor answers the identity
          // lookup with `200` and **zero bytes** for about a fifth of requests
          // under an ordinary run's load, and the same url returns 338 KB after
          // a 15-second wait. Retrying it in one second simply spends again to
          // be told nothing a second time.
          throttled = status < 400;
          throw new Error(`status=${status} bytes=${body.length}`);
        }

        this.pagesDelivered++;
        // A read never serves the cache, so it does not write one either.
        if (this.options.serveFromCache) {
          await this.writeCache(cached, body, readable);
        }
        await this.jitter();
        return { url, body, cached: false, fetchedAt, attempts: sent };
      } catch (error) {
        if (attempt === this.options.attempts - 1) {
          this.failureCount++;
          // 🔑 Counted apart, because a run that says `16 throttled` tells an
          // operator what to change and one that says `16 failures` does not.
          if (throttled) this.throttleCount++;
          throw new FetchFailed(url, this.safeError(error), status, sent);
        }
      }
    }

    // Unreachable: the loop either returns or throws on its last attempt.
    this.failureCount++;
    throw new FetchFailed(url, undefined, status, sent);
  }

  /**
   * Keep a page for a later ask, if it could be read. Best effort: a `readable`
   * that throws is the caller's to meet when it parses the page itself.
   *
   * 🔴 **A page in hand is never bought again because the disk refused it.**
   * Inside the attempt loop a write failure read as a failed attempt: the
   * request was counted as paid, fetched and paid again, and on the last
   * attempt reported as a `FetchFailed` with status 200 — which read mode
   * takes for a throttle and re-reads. Losing the cache entry costs a later
   * run one request; losing the page costs this one up to twelve.
   */
  private async writeCache(
    file: string,
    body: string,
    readable: (body: string) => boolean,
  ): Promise<void> {
    try {
      if (!readable(body)) return;
      await mkdir(this.options.cacheDir, { recursive: true });
      await writeFile(file, body, "utf8");
    } catch {
      // Not cached. The page is still the page.
    }
  }

  private jitter(): Promise<void> {
    const { delayMinMs, delayMaxMs } = this.options;
    return sleep(delayMinMs + Math.random() * (delayMaxMs - delayMinMs));
  }
}

/**
 * Build a live fetcher from the environment, or explain what is missing.
 *
 * ⚠️ Read at call time, never at module load. A sibling runtime in this
 * workspace shipped a bug where a top-level `const x = process.env.X` captured
 * `undefined` because nothing had loaded the environment yet, and then served
 * its default forever — a correctly-set variable that did nothing.
 */
export function liveFetcherFromEnv(
  overrides: Partial<LiveFetcherOptions> = {},
): LiveFetcher {
  const apiKey = process.env["BRIGHTDATA_API_KEY"];
  const zone = process.env["BRIGHTDATA_UNLOCKER_ZONE"];
  if (apiKey == null || apiKey === "" || zone == null || zone === "") {
    throw new Error(
      "BRIGHTDATA_API_KEY and BRIGHTDATA_UNLOCKER_ZONE are required for a live " +
        "run. The test suite needs neither — it replays a committed corpus.",
    );
  }
  return new LiveFetcher({
    ...LIVE_DEFAULTS,
    cacheDir: process.env["RESOLUTION_CACHE_DIR"] ?? "./captures",
    ...overrides,
    apiKey,
    zone,
  });
}
