import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter, parseSitemap } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type { CategoryReading, ListingReader } from "../src/adapters/types.js";
import { LIVE_DEFAULTS, LiveFetcher } from "../src/fetcher/live.js";
import { RequestMeter } from "../src/fetcher/meter.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchProfile,
  type FetchResult,
  type Screenshot,
} from "../src/fetcher/types.js";
import {
  MAX_SCREENSHOTS_PER_JOB,
  ReadRunClient,
  parseReadJob,
} from "../src/gateway/client.js";
import { isProductAddress } from "../src/own-hosts.js";
import { runReadJob, type ReadRunResult } from "../src/read-run.js";
import { SHUTDOWN, StopSwitch } from "../src/stop-signal.js";
import { FakeClock, settle } from "./fake-clock.js";
import { record } from "./gateway-double.js";

/**
 * A daily check takes the screenshots an organization chose, last and once.
 *
 * 🔑 Driven through the real `ReadRunClient`, so what is checked is what the
 * gateway reads: its two capture routes refuse any field they do not declare.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const READ_RUN = "55555555-5555-4555-8555-555555555555";

/** Newegg's four saved pages, each the listing it is asked for as. */
const MOUNT = "https://www.newegg.com/p/N82E16886949047";
const WHEEL = "https://www.newegg.com/p/N82E16826197074";
const SAVED = new Map([
  [MOUNT, raw("pdp-barcode-12")],
  [WHEEL, raw("pdp-barcode-14")],
]);
const LISTINGS = [
  { itemId: "N82E16886949047", url: MOUNT },
  { itemId: "N82E16826197074", url: WHEEL },
];
/** Pages of the check that an earlier batch read. */
const OTHER = "https://www.newegg.com/p/N82E16820233852";
const ANOTHER = "https://www.newegg.com/p/N82E16820233853";

interface Script {
  readonly pages?: ReadonlyMap<string, string>;
  /** What passes while a page is read. */
  readonly onPage?: () => void;
  /** What a picture request answers: a picture unless it says otherwise. */
  readonly picture?: (url: string) => Promise<Screenshot>;
}

const taken = (): Promise<Screenshot> =>
  Promise.resolve({ bytes: PNG, attempts: 1 });

class PictureFetcher implements Fetcher {
  accountRefused = false;
  pagesDelivered = 0;
  liveRequestCount = 0;
  /** Every picture asked for: the page, and how often it may be asked. */
  readonly shots: { url: string; profile: unknown; attempts: unknown }[] = [];
  inFlight = 0;
  most = 0;
  constructor(
    private readonly happened: string[],
    private readonly script: Script,
  ) {}
  fetch(url: string): Promise<FetchResult> {
    this.liveRequestCount++;
    this.script.onPage?.();
    const body = (this.script.pages ?? SAVED).get(url);
    if (body === undefined) {
      return Promise.reject(new FetchFailed(url, null, 404, 1));
    }
    return Promise.resolve({ url, body, cached: false, attempts: 1 });
  }
  async fetchScreenshot(
    url: string,
    profile?: FetchProfile,
    attempts?: number,
  ): Promise<Screenshot> {
    this.happened.push(`asked ${url}`);
    this.shots.push({ url, profile, attempts });
    this.liveRequestCount++;
    this.most = Math.max(this.most, ++this.inFlight);
    try {
      return await (this.script.picture ?? taken)(url);
    } finally {
      this.inFlight--;
    }
  }
}

type Route = "events" | "captures" | "captures/failed";
interface Posted {
  readonly route: Route;
  readonly body: Record<string, unknown>;
}

const DEFAULT_JOB = {
  retailerSlug: "newegg",
  pagesAtOnce: 1,
  listings: LISTINGS,
};

function check(
  captures: unknown,
  opts: Script & {
    readonly job?: Record<string, unknown>;
    readonly answer?: (posted: Posted) => Response | undefined;
    readonly stop?: StopSwitch;
    readonly clock?: FakeClock;
    readonly noPictures?: boolean;
  } = {},
) {
  const happened: string[] = [];
  const posted: Posted[] = [];
  const log: string[] = [];
  const fetcher = new PictureFetcher(happened, opts);
  const client = new ReadRunClient(
    { baseUrl: "http://gateway.test", user: "u", password: "p" },
    READ_RUN,
    {
      fetch: (input, init) => {
        if (init?.method !== "POST") {
          return Promise.resolve(
            new Response(
              JSON.stringify({ ...DEFAULT_JOB, captures, ...opts.job }),
            ),
          );
        }
        const { body } = init;
        if (typeof body !== "string" || typeof input !== "string") {
          throw new Error("not a string body posted to a string address");
        }
        const at = `http://gateway.test/runtime/insights/reads/${READ_RUN}/`;
        const route = input.slice(at.length);
        if (
          !input.startsWith(at) ||
          (route !== "events" &&
            route !== "captures" &&
            route !== "captures/failed")
        ) {
          throw new Error(`posted to ${input}`);
        }
        const one: Posted = { route, body: record(JSON.parse(body)) };
        posted.push(one);
        happened.push(
          route === "events" ? String(one.body["type"]) : `posted ${route}`,
        );
        return Promise.resolve(opts.answer?.(one) ?? new Response("{}"));
      },
      sleep: () => Promise.resolve(),
      log: (line) => log.push(line),
    },
  );
  const adapters: Record<string, ListingReader & CategoryReading> = {
    newegg: neweggAdapter,
    amazon: amazonAdapter,
    bestbuy: bestbuyAdapter,
  };
  let result: ReadRunResult | null = null;
  const done = runReadJob({
    client,
    readerFor: (slug) => {
      const reader = adapters[slug];
      if (reader === undefined) throw new Error(slug);
      return reader;
    },
    fetcher: opts.noPictures
      ? {
          liveRequestCount: 0,
          pagesDelivered: 0,
          fetch: (url) => fetcher.fetch(url),
        }
      : fetcher,
    sleep: () => Promise.resolve(),
    log: (line) => log.push(line),
    ...(opts.stop === undefined ? {} : { stop: opts.stop }),
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
  }).then((r) => (result = r));
  const of = (route: Route) =>
    posted.filter((p) => p.route === route).map((p) => p.body);
  return {
    done,
    happened,
    fetcher,
    log,
    isDone: () => result !== null,
    pictures: () => of("captures"),
    failures: () => of("captures/failed"),
    events: () => of("events"),
  };
}

const shots = (...urls: string[]) => urls.map((url) => ({ url }));

describe("a daily check takes its chosen screenshots", () => {
  it("after every reading is reported and before it completes, each posted as it is taken", async () => {
    const run = check(shots(MOUNT, OTHER));
    await run.done;
    expect(run.happened).toEqual([
      "readings",
      `asked ${MOUNT}`,
      "posted captures",
      `asked ${OTHER}`,
      "posted captures",
      "completed",
    ]);
  });

  it("with one request each, the way the store's pages are fetched", async () => {
    const run = check(shots(MOUNT, OTHER));
    await run.done;
    expect(run.fetcher.shots).toEqual(
      [MOUNT, OTHER].map((url) => ({
        url,
        profile: { country: "us", timeoutMs: 180_000 },
        attempts: 1,
      })),
    );
  });

  it("each given up on after the store's own limit, where it has one", async () => {
    const url = "https://www.bestbuy.com/product/a-mouse/J7KQ2X8Z/sku/1297054";
    const run = check(shots(`${url}1`), {
      job: {
        retailerSlug: "bestbuy",
        listings: [{ itemId: "1297054", url }],
      },
    });
    await run.done;
    expect(run.fetcher.shots.map((s) => s.profile)).toEqual([
      { country: "us", timeoutMs: 150_000 },
    ]);
  });

  it("posts exactly the fields the route declares, and counts the requests", async () => {
    const run = check(shots(OTHER));
    await run.done;
    const [picture] = run.pictures();
    expect(Object.keys(picture ?? {}).sort()).toEqual([
      "byte_size",
      "captured_at",
      "content_base64",
      "format",
      "runtime_version",
      "sha256",
      "source_url",
    ]);
    expect(picture).toMatchObject({
      source_url: OTHER,
      format: "png",
      byte_size: PNG.length,
      sha256: createHash("sha256").update(PNG).digest("hex"),
      content_base64: Buffer.from(PNG).toString("base64"),
    });
    // Two pages read, one picture.
    expect(run.events().at(-1)).toMatchObject({
      type: "completed",
      requests_spent: 3,
    });
  });

  it("CONTROL: a check that chose none asks for none and ends as it always did", async () => {
    const run = check(undefined);
    await run.done;
    expect(run.happened).toEqual(["readings", "completed"]);
  });

  it("never more pictures at once than the store's pages", async () => {
    const many = Array.from({ length: 9 }, (_, i) => `${OTHER}${i}`);
    const slow = (): Promise<Screenshot> =>
      new Promise((resolve) =>
        setImmediate(() => resolve({ bytes: PNG, attempts: 1 })),
      );
    for (const pagesAtOnce of [1, 3]) {
      const run = check(shots(...many), {
        picture: slow,
        job: { pagesAtOnce },
      });
      await run.done;
      expect(run.fetcher.shots).toHaveLength(9);
      expect(run.fetcher.most).toBe(pagesAtOnce);
    }
  });

  it("takes none on a replayed run, which has nothing to render them", async () => {
    const run = check(shots(OTHER), { noPictures: true });
    await run.done;
    expect(run.happened).toEqual(["readings", "completed"]);
  });
});

describe("a daily check's screenshots have an hour", () => {
  const MINUTE = 60_000;
  const FIVE = [1, 2, 3, 4, 5].map((n) => `${OTHER}${n}`);
  const slowly = (clock: FakeClock) => () => {
    clock.tick(25 * MINUTE);
    return taken();
  };

  it("🔴 begins none after it, tells nothing of the rest, and completes", async () => {
    const clock = new FakeClock();
    const run = check(shots(...FIVE), { clock, picture: slowly(clock) });
    await run.done;
    expect(run.fetcher.shots.map((s) => s.url)).toEqual(FIVE.slice(0, 3));
    expect(run.pictures()).toHaveLength(3);
    expect(run.failures()).toEqual([]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
    expect(run.log.at(-1)).toMatch(/2 not tried, out of time$/);
  });

  it("🔴 nor one two hours after the check began, however long its pages took", async () => {
    const clock = new FakeClock();
    const run = check(shots(...FIVE), {
      clock,
      onPage: () => clock.tick(40 * MINUTE),
      picture: slowly(clock),
    });
    await run.done;
    // Read by minute 80: pictures begun at 80 and 105, none at 130.
    expect(run.fetcher.shots).toHaveLength(2);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it("CONTROL: says nothing of the time when all are taken within it", async () => {
    const clock = new FakeClock();
    const run = check(shots(...FIVE.slice(0, 2)), {
      clock,
      picture: slowly(clock),
    });
    await run.done;
    expect(run.pictures()).toHaveLength(2);
    expect(run.log.at(-1)).toMatch(/0 not tried$/);
  });
});

describe("a screenshot that could not be taken", () => {
  it("is reported as a page that did not open, asked for once, and the rest go on", async () => {
    const run = check(shots(OTHER, ANOTHER), {
      picture: (url) =>
        url === OTHER
          ? Promise.reject(
              new FetchFailed(url, new Error("status=502 bytes=0"), 502, 1),
            )
          : taken(),
    });
    await run.done;
    const failures = run.failures();
    expect(failures).toHaveLength(1);
    expect(Object.keys(failures[0] ?? {}).sort()).toEqual([
      "detail",
      "reason",
      "runtime_version",
      "source_url",
    ]);
    expect(failures[0]).toMatchObject({
      source_url: OTHER,
      reason: "page_not_opened",
    });
    expect(failures[0]?.["detail"]).toContain("status=502");
    expect(run.fetcher.shots.filter((s) => s.url === OTHER)).toHaveLength(1);
    expect(run.pictures().map((p) => p["source_url"])).toEqual([ANOTHER]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it("🔴 at an address it will not open costs that page alone: one failed reading, one failed picture, nothing bought", async () => {
    // Node reads it as Newegg's; another reader as evil.example's.
    const odd = "https://www.newegg.com\\@evil.example/p/N82E16800000000";
    const run = check(shots(odd, OTHER), {
      job: { listings: [{ itemId: "ODD", url: odd }, ...LISTINGS] },
    });
    await run.done;
    const readings = run
      .events()
      .flatMap((e): unknown[] =>
        Array.isArray(e["readings"]) ? e["readings"] : [],
      )
      .map(record);
    expect(readings.map((r) => [r["itemId"], r["pageFound"]])).toEqual([
      ["ODD", null],
      ["N82E16886949047", true],
      ["N82E16826197074", true],
    ]);
    expect(readings[0]?.["failure"]).toMatch(/^fetch-failed: not opened: /);
    expect(run.failures()).toHaveLength(1);
    expect(run.failures()[0]).toMatchObject({
      source_url: odd,
      reason: "page_not_opened",
    });
    expect(run.pictures().map((p) => p["source_url"])).toEqual([OTHER]);
    // Two pages and one picture.
    expect(run.fetcher.liveRequestCount).toBe(3);
    expect(run.events().at(-1)).toMatchObject({
      type: "completed",
      requests_spent: 3,
    });
  });

  it("is reported as not saved where the gateway refuses it, and the rest go on", async () => {
    const run = check(shots(OTHER, ANOTHER), {
      answer: ({ route, body }) =>
        route === "captures" && body["source_url"] === OTHER
          ? new Response("the size is not the bytes'", { status: 400 })
          : undefined,
    });
    await run.done;
    expect(run.failures()).toEqual([
      expect.objectContaining({
        source_url: OTHER,
        reason: "not_saved",
        detail: "the size is not the bytes'",
      }),
    ]);
    expect(run.fetcher.shots).toHaveLength(2);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  const ends = (log: readonly string[]): string[] =>
    log.filter((line) => /no more screenshots/.test(line));

  for (const [what, status] of [
    ["is not answering", 503],
    ["does not know us", 401],
    ["does not let us", 403],
  ] as const) {
    it(`ends the pictures, not the check, when the gateway ${what}`, async () => {
      const run = check(shots(OTHER, ANOTHER, `${OTHER}1`), {
        answer: ({ route }) =>
          route === "events" ? undefined : new Response("no", { status }),
      });
      const result = await run.done;
      expect(run.fetcher.shots).toHaveLength(1);
      expect(run.failures()).toEqual([]);
      expect(ends(run.log)).toEqual([
        expect.stringContaining(`status ${status}`),
      ]);
      expect(run.events().at(-1)?.["type"]).toBe("completed");
      expect(result.undelivered).toBe(0);
    });
  }

  describe("🔴 a 404 is that page's own, until two pages in a row get one", () => {
    const PAGES = [OTHER, ANOTHER, `${OTHER}1`, `${OTHER}2`] as const;
    /** Answers 404 to the pictures of `gone`, and to failures of `untold`. */
    const checking = (
      pages: readonly string[],
      gone: readonly string[],
      over: { untold?: readonly string[]; down?: readonly string[] } = {},
    ) =>
      check(shots(...pages), {
        ...(over.down === undefined
          ? {}
          : {
              picture: (url: string) =>
                over.down?.includes(url) === true
                  ? // The page's own reason, so only the telling can end them.
                    Promise.reject(new FetchFailed(url, null, 404, 1))
                  : Promise.resolve({ bytes: PNG, attempts: 1 }),
            }),
        answer: ({ route, body }) => {
          const url = String(body["source_url"]);
          return (route === "captures" && gone.includes(url)) ||
            (route === "captures/failed" && over.untold?.includes(url) === true)
            ? new Response("no such page", { status: 404 })
            : undefined;
        },
      });

    const asked = (run: ReturnType<typeof check>): string[] =>
      run.fetcher.shots.map((shot) => shot.url);

    it("one page's costs that picture alone, and nobody is told of it", async () => {
      const run = checking(PAGES, [OTHER]);
      await run.done;
      expect(asked(run)).toEqual(PAGES);
      expect(run.failures()).toEqual([]);
      expect(ends(run.log)).toEqual([]);
      expect(run.log).toContain(
        "3 of 4 chosen screenshot(s) taken, 1 could not be; 0 not tried",
      );
      expect(run.events().at(-1)?.["type"]).toBe("completed");
    });

    it("nor do two with a picture kept between them", async () => {
      const run = checking(PAGES, [PAGES[0], PAGES[2]]);
      await run.done;
      expect(asked(run)).toEqual(PAGES);
      expect(ends(run.log)).toEqual([]);
    });

    it("two in a row end the pictures, said once, and the check completes", async () => {
      const run = checking(PAGES, PAGES);
      await run.done;
      expect(asked(run)).toEqual(PAGES.slice(0, 2));
      expect(run.failures()).toEqual([]);
      expect(ends(run.log)).toEqual([expect.stringContaining("status 404")]);
      expect(run.events().at(-1)?.["type"]).toBe("completed");
    });

    it("a failure told between them is no picture kept", async () => {
      const run = checking(PAGES, PAGES, { down: [ANOTHER] });
      await run.done;
      expect(asked(run)).toEqual(PAGES.slice(0, 3));
      expect(ends(run.log)).toHaveLength(1);
    });

    it("so does a failure the gateway knows no page of: one goes on, two in a row end them", async () => {
      const one = checking(PAGES, [], { untold: [OTHER], down: [OTHER] });
      await one.done;
      expect(asked(one)).toEqual(PAGES);
      expect(ends(one.log)).toEqual([]);

      const two = checking(PAGES, [], { untold: PAGES, down: PAGES });
      await two.done;
      expect(asked(two)).toEqual(PAGES.slice(0, 2));
      expect(ends(two.log)).toHaveLength(1);
      expect(two.events().at(-1)?.["type"]).toBe("completed");
    });

    it("and one that is taken between two starts the count again", async () => {
      const run = checking(PAGES, [], {
        untold: [PAGES[0], PAGES[2]],
        down: PAGES,
      });
      await run.done;
      expect(asked(run)).toEqual(PAGES);
      expect(ends(run.log)).toEqual([]);
    });
  });

  describe("🔴 pages the vendor gives no picture of end the check's pictures", () => {
    const PAGES = ["", 1, 2, 3, 4, 5].map((n) => `${OTHER}${n}`);
    /** `down` answers for each page: a status, or `null` where it comes. */
    const checking = (
      down: (url: string) => number | null,
      pages: readonly string[] = PAGES,
    ) =>
      check(shots(...pages), {
        picture: (url) => {
          const status = down(url);
          return status === null
            ? taken()
            : Promise.reject(new FetchFailed(url, null, status, 1));
        },
      });

    it("after three in a row, each told; of the rest nothing is said", async () => {
      const run = checking(() => 502);
      await run.done;
      expect(run.fetcher.shots.map((s) => s.url)).toEqual(PAGES.slice(0, 3));
      expect(run.failures().map((f) => [f["source_url"], f["reason"]])).toEqual(
        PAGES.slice(0, 3).map((url) => [url, "page_not_opened"]),
      );
      expect(ends(run.log)).toEqual([
        expect.stringContaining("no picture came of 3 pages in a row"),
      ]);
      expect(run.log).toContain(
        "0 of 6 chosen screenshot(s) taken, 3 could not be; 3 not tried",
      );
      expect(run.events().at(-1)?.["type"]).toBe("completed");
    });

    it("CONTROL: not where a picture came between them", async () => {
      const run = checking((url) => (url === PAGES[2] ? null : 502));
      await run.done;
      expect(run.fetcher.shots).toHaveLength(6);

      const five = PAGES.slice(0, 5);
      const kept = checking((url) => (url === PAGES[2] ? null : 502), five);
      await kept.done;
      expect(kept.fetcher.shots).toHaveLength(5);
      expect(ends(kept.log)).toEqual([]);
    });

    it.each([404, 410])(
      "CONTROL: nor where the pages are gone, a %i: that says nothing of the vendor",
      async (status) => {
        const run = checking(() => status);
        await run.done;
        expect(run.fetcher.shots).toHaveLength(6);
        expect(run.failures()).toHaveLength(6);
        expect(ends(run.log)).toEqual([]);
      },
    );

    it("CONTROL: nor for pages that are never opened", async () => {
      const search = [1, 2, 3].map((n) => `https://www.newegg.com/p/pl?d=${n}`);
      const run = checking(() => null, [...search, OTHER]);
      await run.done;
      expect(run.failures()).toHaveLength(3);
      expect(run.pictures()).toHaveLength(1);
    });

    it("a picture already on its way is kept, and a failure told", async () => {
      const late = new Map<string, (ok: boolean) => void>();
      const [slow = "", lost = "", ...rest] = PAGES;
      const run = check(shots(...PAGES), {
        job: { pagesAtOnce: 3 },
        picture: (url) =>
          url === slow || url === lost
            ? new Promise((resolve, reject) => {
                late.set(url, (ok) =>
                  ok
                    ? resolve({ bytes: PNG, attempts: 1 })
                    : reject(new FetchFailed(url, null, 502, 1)),
                );
              })
            : Promise.reject(new FetchFailed(url, null, 502, 1)),
      });
      await vi.waitFor(() => expect(ends(run.log)).toHaveLength(1));
      late.get(slow)?.(true);
      late.get(lost)?.(false);
      await run.done;
      expect(run.fetcher.shots).toHaveLength(5);
      expect(run.pictures().map((p) => p["source_url"])).toEqual([slow]);
      expect(run.failures().map((f) => f["source_url"])).toEqual([
        ...rest.slice(0, 3),
        lost,
      ]);
      expect(ends(run.log)).toHaveLength(1);
    });
  });

  it("🔴 is reported as not saved, and never posted, when it is larger than the gateway takes", async () => {
    // 8 MB: the gateway's MAX_CAPTURE_CONTENT_BYTES.
    const most = 8 * 1024 * 1024;
    const run = check(shots(OTHER, ANOTHER), {
      picture: (url) =>
        Promise.resolve({
          bytes: new Uint8Array(url === OTHER ? most + 1 : most),
          attempts: 1,
        }),
    });
    await run.done;
    expect(run.pictures().map((p) => p["source_url"])).toEqual([ANOTHER]);
    expect(run.failures()).toEqual([
      expect.objectContaining({
        source_url: OTHER,
        reason: "not_saved",
        detail:
          "the screenshot is too large to keep: 8388609 bytes, and 8388608 is the most",
      }),
    ]);
    expect(ends(run.log)).toEqual([]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it("🔴 ends the pictures when two in a row are refused as wrong, each told", async () => {
    const run = check(shots(OTHER, ANOTHER, `${OTHER}1`, `${OTHER}2`), {
      answer: ({ route }) =>
        route === "captures" ? new Response("no", { status: 400 }) : undefined,
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(2);
    expect(run.failures().map((f) => f["reason"])).toEqual([
      "not_saved",
      "not_saved",
    ]);
    expect(ends(run.log)).toEqual([expect.stringContaining("status 400")]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it.each([413, 422])(
    "🔴 ends them the same way when two in a row are refused with a %i",
    async (status) => {
      const run = check(shots(OTHER, ANOTHER, `${OTHER}1`, `${OTHER}2`), {
        answer: ({ route }) =>
          route === "captures" ? new Response("no", { status }) : undefined,
      });
      await run.done;
      expect(run.fetcher.shots).toHaveLength(2);
      expect(run.failures()).toHaveLength(2);
      expect(ends(run.log)).toEqual([
        expect.stringContaining(`status ${status}`),
      ]);
      expect(run.events().at(-1)?.["type"]).toBe("completed");
    },
  );

  it("goes on where two in a row are refused each for another reason", async () => {
    const run = check(shots(OTHER, ANOTHER, `${OTHER}1`), {
      answer: ({ route, body }) =>
        route === "captures"
          ? new Response("no", {
              status: body["source_url"] === ANOTHER ? 413 : 400,
            })
          : undefined,
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(3);
    expect(ends(run.log)).toEqual([]);
  });

  it("goes on where the one after a refused one is kept", async () => {
    const run = check(shots(OTHER, ANOTHER, `${OTHER}1`, `${OTHER}2`), {
      answer: ({ route, body }) =>
        route === "captures" &&
        [OTHER, `${OTHER}1`].includes(String(body["source_url"]))
          ? new Response("no", { status: 400 })
          : undefined,
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(4);
    expect(ends(run.log)).toEqual([]);
  });

  it("🔴 ends the pictures when the gateway twice refuses to be told of a failure", async () => {
    const run = check(shots(OTHER, ANOTHER, `${OTHER}1`), {
      picture: (url) => Promise.reject(new FetchFailed(url, null, 502, 1)),
      answer: ({ route }) =>
        route === "captures/failed"
          ? new Response("no", { status: 400 })
          : undefined,
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(2);
    expect(ends(run.log)).toEqual([expect.stringContaining("status 400")]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it("says it once however many were under way", async () => {
    const run = check(shots(OTHER, ANOTHER, `${OTHER}1`, `${OTHER}2`), {
      job: { pagesAtOnce: 3 },
      answer: ({ route }) =>
        route === "events" ? undefined : new Response("no", { status: 404 }),
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(3);
    expect(ends(run.log)).toHaveLength(1);
  });

  it("🔴 a picture under way when the gateway refuses us is not posted", async () => {
    let arrive = (): void => undefined;
    const run = check(shots(OTHER, ANOTHER), {
      job: { pagesAtOnce: 2 },
      picture: (url) =>
        url === OTHER
          ? taken()
          : new Promise((resolve) => {
              arrive = () => resolve({ bytes: PNG, attempts: 1 });
            }),
      answer: ({ route }) =>
        route === "events" ? undefined : new Response("no", { status: 401 }),
    });
    await vi.waitFor(() => expect(ends(run.log)).toHaveLength(1));
    arrive();
    await run.done;
    expect(run.fetcher.shots).toHaveLength(2);
    expect(run.pictures().map((p) => p["source_url"])).toEqual([OTHER]);
    expect(run.failures()).toEqual([]);
  });

  it("ends the pictures too when it is a failure the gateway does not take", async () => {
    // Two pages never opened: told, and bought nothing.
    const search = "https://www.newegg.com/p/pl?d=";
    const run = check(shots(`${search}x`, `${search}y`, OTHER), {
      answer: ({ route }) =>
        route === "events" ? undefined : new Response("no", { status: 404 }),
    });
    await run.done;
    expect(run.fetcher.shots).toEqual([]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it("is not told where our account was refused: the page was never answered", async () => {
    const run = check(shots(OTHER, ANOTHER), {
      picture: (url) => {
        run.fetcher.accountRefused = true;
        return Promise.reject(new FetchFailed(url, null, 401, 1));
      },
    });
    await run.done;
    expect(run.fetcher.shots).toHaveLength(1);
    expect(run.failures()).toEqual([]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });
});

describe("no picture is taken before every reading is filed", () => {
  it("takes none when the gateway refused a batch of readings", async () => {
    const run = check(shots(OTHER), {
      answer: ({ body }) =>
        body["type"] === "readings"
          ? new Response("bad shape", { status: 400 })
          : undefined,
    });
    await run.done;
    expect(run.fetcher.shots).toEqual([]);
    expect(run.events().at(-1)?.["type"]).toBe("error");
  });
});

/**
 * 🔴 The proxy says nothing of where a page landed after a redirect, so the
 * address itself and what the page said when it was read are the guard.
 */
describe("a picture is only ever of a product page in the store's US store", () => {
  const ASIN = "B0BFGB2D2Z";
  it.each([
    [
      "the store's own redirect",
      `https://www.amazon.com/gp/redirect.html/dp/${ASIN}?location=https://elsewhere.example/`,
    ],
    ["another country's store", `https://www.amazon.co.uk/dp/${ASIN}`],
    ["a look-alike host", `https://www.amazon.com.evil.example/dp/${ASIN}`],
    ["a port", `https://www.amazon.com:8443/dp/${ASIN}`],
    ["a user name", `https://www.amazon.com@evil.example/dp/${ASIN}`],
    ["http", `http://www.amazon.com/dp/${ASIN}`],
    ["a search", `https://www.amazon.com/s?k=${ASIN}`],
    ["no address", "not an address"],
  ])("%s is reported and never opened", async (_what, url) => {
    const run = check(shots(url), {
      job: {
        retailerSlug: "amazon",
        listings: [
          { itemId: ASIN, url: `https://www.amazon.com/dp/${ASIN}?th=1` },
        ],
      },
      pages: new Map([
        [
          `https://www.amazon.com/dp/${ASIN}?th=1`,
          raw("amazon-pdp-gtin-labelled"),
        ],
      ]),
    });
    await run.done;
    expect(run.fetcher.shots).toEqual([]);
    expect(run.failures()).toEqual([
      expect.objectContaining({
        source_url: url,
        reason: "page_not_opened",
        detail: "not the address of a product page in the store's US store",
      }),
    ]);
    expect(run.events().at(-1)?.["type"]).toBe("completed");
  });

  it.each([
    ["another country's store", raw("newegg-pdp-new-zealand"), /NZL/],
    ["a search page", raw("search-many-results"), /no product detail/],
    ["another product's page", raw("pdp-barcode-14"), /another product's page/],
  ])(
    "a page this check read as %s is reported, with no picture of it",
    async (_what, body, why) => {
      const run = check(shots(MOUNT, WHEEL), {
        pages: new Map([
          [MOUNT, body],
          [WHEEL, SAVED.get(WHEEL) ?? ""],
        ]),
      });
      await run.done;
      expect(run.fetcher.shots.map((s) => s.url)).toEqual([WHEEL]);
      const [failure, ...rest] = run.failures();
      expect(rest).toEqual([]);
      expect(failure).toMatchObject({
        source_url: MOUNT,
        reason: "page_not_opened",
      });
      expect(failure?.["detail"]).toMatch(
        /^did not open as a product page in the store's US store/,
      );
      expect(failure?.["detail"]).toMatch(why);
    },
  );

  it("CONTROL: a product page whose price could not be read is pictured", async () => {
    const wheel = SAVED.get(WHEEL) ?? "";
    const priceless = wheel.replace(/"FinalPrice":[\d.]+/g, '"FinalPrice":0');
    expect(priceless).not.toBe(wheel);
    const run = check(shots(WHEEL), {
      pages: new Map([...SAVED, [WHEEL, priceless]]),
    });
    await run.done;
    expect(JSON.stringify(run.events()[0])).toContain("unreadable-offer: ");
    expect(run.pictures().map((p) => p["source_url"])).toEqual([WHEEL]);
  });

  it("a page that has gone is reported, with no picture of it", async () => {
    const run = check(shots(MOUNT), {
      pages: new Map([[WHEEL, SAVED.get(WHEEL) ?? ""]]),
    });
    await run.done;
    expect(run.fetcher.shots).toEqual([]);
    expect(run.failures()).toHaveLength(1);
  });
});

describe("a product page's address, at each store", () => {
  it.each([
    [amazonAdapter, "https://www.amazon.com/dp/B0BFGB2D2Z"],
    [
      amazonAdapter,
      "https://www.amazon.com/MSI-B850/dp/B0DQX5K8ZT/ref=sr_1_1?th=1",
    ],
    [amazonAdapter, "https://www.amazon.com/gp/product/B0DQX5K8ZT"],
    [amazonAdapter, "https://www.amazon.com/-/es/MSI-B850/dp/B0DQX5K8ZT"],
    // A name of one word, and one that begins with a letter we do not have.
    [amazonAdapter, "https://www.amazon.com/Catan/dp/B0DQX5K8ZT"],
    [amazonAdapter, "https://www.amazon.com/%C3%89cran/dp/B0DQX5K8ZT"],
    [neweggAdapter, "https://www.newegg.com/p/1W7-00T2-01021"],
    [neweggAdapter, "https://www.newegg.com/msi-b850/p/N82E16813144700?Item=9"],
    [
      bestbuyAdapter,
      "https://www.bestbuy.com/product/msi-b850/J3K7GQ1234/sku/6612345",
    ],
    [
      bestbuyAdapter,
      "https://www.bestbuy.com/site/msi-b850/6612345.p?skuId=6612345",
    ],
    [
      bhAdapter,
      "https://www.bhphotovideo.com/c/product/1866789-REG/msi_b850.html",
    ],
    [costcoAdapter, "https://www.costco.com/p/-/msi-b850/4000312345"],
    [costcoAdapter, "https://www.costco.com/msi-b850.product.4000312345.html"],
  ])("%# is one", (reader, url) => {
    expect(isProductAddress(url, reader)).toBe(true);
  });

  it.each([
    [amazonAdapter, "https://www.amazon.com/gp/redirect.html/dp/B0BFGB2D2Z"],
    // Amazon's own pages, not a product's name before `/dp/`.
    [amazonAdapter, "https://www.amazon.com/s/dp/B0BFGB2D2Z"],
    [amazonAdapter, "https://www.amazon.com/redirect.html/dp/B0BFGB2D2Z"],
    [amazonAdapter, "https://www.amazon.com\\@evil.example/dp/B0BFGB2D2Z"],
    // Read one way here, and another by the server that answers.
    [amazonAdapter, "https://www.amazon.com/MSI-B850%2Fs/dp/B0BFGB2D2Z"],
    [amazonAdapter, "https://www.amazon.com/MSI-B850%5cs/dp/B0BFGB2D2Z"],
    [
      amazonAdapter,
      "https://www.amazon.com/gp/redirect.html/../../dp/B0BFGB2D2Z",
    ],
    [neweggAdapter, "https://www.newegg.com/redirect/%2e%2e/p/N82E16813144"],
    [neweggAdapter, "https://www.newegg.com/./p/N82E16813144"],
    [amazonAdapter, "https://www.amazon.com/b?node=172500"],
    [neweggAdapter, "https://www.newegg.com/p/pl?d=812348010547"],
    [neweggAdapter, "https://www.newegg.com/global/uk-en/msi/p/N82E16813144"],
    [bestbuyAdapter, "https://www.bestbuy.com/site/searchpage.jsp?st=msi"],
    [bhAdapter, "https://www.bhphotovideo.com/c/search?q=msi"],
    [costcoAdapter, "https://www.costco.com/motherboards.html"],
  ])("%# is none", (reader, url) => {
    expect(isProductAddress(url, reader)).toBe(false);
  });

  // 🔴 `%73` is an `s` to the server that answers, and no letter to the rule: a
  // plain character written in code is there to be read two ways.
  describe.each([
    ["Amazon", amazonAdapter, "https://www.amazon.com/", "/dp/B0BFGB2D2Z"],
    ["Newegg", neweggAdapter, "https://www.newegg.com/", "/p/N82E16813144700"],
    [
      "Best Buy",
      bestbuyAdapter,
      "https://www.bestbuy.com/product/",
      "/J3K7GQ1234/sku/6612345",
    ],
    [
      "B&H",
      bhAdapter,
      "https://www.bhphotovideo.com/c/product/1866789-REG/",
      ".html",
    ],
    ["Costco", costcoAdapter, "https://www.costco.com/p/-/", "/4000312345"],
  ])(
    "at %s, with a character of its path in code",
    (_, reader, before, after) => {
      it.each([
        ["a letter", "%73"],
        ["the first letter", "%61-b"],
        ["the last letter", "%7A-b"],
        ["a capital", "%47p-x"],
        ["the last capital", "%5a-x"],
        ["a letter among others", "%72edirect%2ehtml"],
        ["a digit", "MSI-%38"],
        ["a dot", "MSI-B850%2Ehtml"],
        ["a hyphen", "MSI%2dB850"],
        ["a slash in code twice", "%252Fs"],
        ["a percent sign", "MSI-100%25"],
      ])("%s is none", (_name, name) => {
        expect(isProductAddress(before + name + after, reader)).toBe(false);
      });

      it.each([
        "%C3%89cran-MSI",
        "MSI-%E2%84%A2-B850",
        "MSI-%28B850%29",
        "MSI%20B850-x",
        "MSI-B850",
      ])("CONTROL: a name written %s is one", (name) => {
        expect(isProductAddress(before + name + after, reader)).toBe(true);
      });
    },
  );

  it("CONTROL: what its query holds in code says nothing of its path", () => {
    const url = "https://www.amazon.com/dp/B0BFGB2D2Z?keywords=%73%25";
    expect(isProductAddress(url, amazonAdapter)).toBe(true);
  });

  /** 🔴 A rule stricter than the stores would refuse a page we pair with. */
  it("is what every listing on the saved search pages has", () => {
    const listed = [
      [neweggAdapter, "search-many-results"],
      [amazonAdapter, "amazon-search-results"],
      [bestbuyAdapter, "bestbuy-search-part-number"],
      [bhAdapter, "bh-search-text-m310"],
    ] as const;
    for (const [reader, page] of listed) {
      const found = reader.parseSearchResults(raw(page)) ?? [];
      expect(found.length).toBeGreaterThan(0);
      for (const { url } of found) {
        expect([url, isProductAddress(url, reader)]).toEqual([url, true]);
      }
    }
    const sitemap = gunzipSync(
      readFileSync(
        fileURLToPath(
          new URL("./raw/costco-sitemap-p-mod-full.xml.gz", import.meta.url),
        ),
      ),
    ).toString("utf8");
    const products = parseSitemap(sitemap) ?? [];
    expect(products.length).toBeGreaterThan(1000);
    expect(
      products.filter(({ url }) => !isProductAddress(url, costcoAdapter)),
    ).toEqual([]);
  });
});

describe("a check stopped while it takes pictures", () => {
  it("takes no more, tells nothing of the rest, and completes: its readings are filed", async () => {
    const clock = new FakeClock();
    const stop = new StopSwitch(clock);
    const run = check(shots(OTHER, ANOTHER), {
      clock,
      stop,
      picture: () => {
        stop.request();
        return new Promise(() => undefined);
      },
    });
    await stop.asked;
    await settle();
    await clock.advance(SHUTDOWN.inFlightMs - 1);
    expect(run.isDone()).toBe(false);
    await clock.advance(1);
    const result = await run.done;
    expect(run.fetcher.shots).toHaveLength(1);
    expect(run.pictures()).toEqual([]);
    expect(run.failures()).toEqual([]);
    expect(run.happened.at(-1)).toBe("completed");
    expect(result.stopped).toBe(false);
  });

  it("keeps the picture under way when it arrives in time, and asks for no other", async () => {
    const clock = new FakeClock();
    const stop = new StopSwitch(clock);
    const run = check(shots(OTHER, ANOTHER), {
      clock,
      stop,
      picture: () => {
        stop.request();
        return taken();
      },
    });
    await run.done;
    expect(run.pictures().map((p) => p["source_url"])).toEqual([OTHER]);
    expect(run.fetcher.shots).toHaveLength(1);
    expect(run.happened.at(-1)).toBe("completed");
  });

  it("posts nothing after it completed, even when the picture arrives late", async () => {
    const clock = new FakeClock();
    const stop = new StopSwitch(clock);
    const run = check(shots(OTHER), {
      clock,
      stop,
      picture: () => {
        stop.request();
        return new Promise((resolve) =>
          clock.after(22_000, () => resolve({ bytes: PNG, attempts: 1 })),
        );
      },
    });
    await stop.asked;
    await settle();
    await clock.advance(SHUTDOWN.inFlightMs);
    await run.done;
    await clock.advance(5_000);
    await settle();
    expect(run.happened.at(-1)).toBe("completed");
    expect(run.pictures()).toEqual([]);
  });
});

describe("what a job says of its screenshots", () => {
  const parse = (captures?: unknown) =>
    parseReadJob(
      { ...DEFAULT_JOB, ...(captures === undefined ? {} : { captures }) },
      READ_RUN,
    ).captures;

  it("is none when it names none", () => {
    expect(parse()).toEqual([]);
    expect(parse(null)).toEqual([]);
  });

  it("never fails the read: what cannot be read is left out, a page named twice is taken once", () => {
    expect(parse("all")).toEqual([]);
    expect(
      parse([null, {}, { url: 7 }, { url: "" }, ...shots(OTHER, MOUNT, OTHER)]),
    ).toEqual([OTHER, MOUNT]);
  });

  it("is held to the most a check may have", () => {
    const many = Array.from(
      { length: MAX_SCREENSHOTS_PER_JOB + 5 },
      (_, i) => `${OTHER}${i}`,
    );
    expect(MAX_SCREENSHOTS_PER_JOB).toBe(200);
    expect(parse(shots(...many))).toEqual(many.slice(0, 200));
  });
});

describe("one picture, one request", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const failing = () => {
    let sent = 0;
    vi.stubGlobal("fetch", () => {
      sent++;
      return Promise.resolve(new Response("", { status: 502 }));
    });
    const fetcher = new LiveFetcher({
      ...LIVE_DEFAULTS,
      apiKey: "k",
      zone: "z",
      cacheDir: tmpdir(),
      throttleDelayMs: 0,
    });
    return { fetcher, sent: () => sent };
  };

  it("is asked for once when once is what it was given, through the meter too", async () => {
    for (const wrap of [
      (f: LiveFetcher): Fetcher => f,
      (f: LiveFetcher): Fetcher => new RequestMeter(f),
    ]) {
      const { fetcher, sent } = failing();
      await expect(
        wrap(fetcher).fetchScreenshot?.(OTHER, neweggAdapter.fetchProfile, 1),
      ).rejects.toThrow(FetchFailed);
      expect(sent()).toBe(1);
    }
  });

  it("CONTROL: is asked for as often as a page where it was given no number", async () => {
    const { fetcher, sent } = failing();
    await expect(fetcher.fetchScreenshot(OTHER)).rejects.toThrow(FetchFailed);
    expect(sent()).toBe(3);
  });

  describe("🔴 only a refusal of our account is asked again", () => {
    /** Answers in turn, the last for good. */
    const answering = async (...answers: readonly (number | "png")[]) => {
      let sent = 0;
      vi.stubGlobal("fetch", () => {
        const answer = answers[Math.min(sent++, answers.length - 1)] ?? 502;
        return Promise.resolve(
          answer === "png"
            ? new Response(Buffer.from([...PNG, 0]))
            : new Response("", { status: answer }),
        );
      });
      const fetcher = new LiveFetcher({
        ...LIVE_DEFAULTS,
        apiKey: "k",
        zone: "z",
        cacheDir: tmpdir(),
        throttleDelayMs: 0,
      });
      const kept = await fetcher.fetchScreenshot(OTHER, undefined, 1).then(
        () => true,
        () => false,
      );
      return { kept, sent, refused: fetcher.accountRefused };
    };
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([401, 402])(
      "one %i, then the picture: it is kept, and the account is not refused",
      async (status) => {
        expect(await answering(status, "png")).toEqual({
          kept: true,
          sent: 2,
          refused: false,
        });
      },
    );

    it.each([401, 402])(
      "three %is in a row: the account is refused",
      async (status) => {
        expect(await answering(status)).toEqual({
          kept: false,
          sent: 3,
          refused: true,
        });
      },
    );

    it("any other failure ends it there, first or after one", async () => {
      expect(await answering(502)).toMatchObject({ sent: 1, refused: false });
      expect(await answering(200)).toMatchObject({ sent: 1, refused: false });
      expect(await answering(401, 502)).toEqual({
        kept: false,
        sent: 2,
        refused: false,
      });
    });
  });
});
