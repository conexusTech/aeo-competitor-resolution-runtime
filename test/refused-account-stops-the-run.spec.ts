import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CategoryReader,
  CategoryReading,
  ListingReader,
  RetailerAdapter,
} from "../src/adapters/types.js";
import { LiveFetcher, LIVE_DEFAULTS } from "../src/fetcher/live.js";
import { ReadRunClient } from "../src/gateway/client.js";
import { runDispatchedJob } from "../src/queue-run.js";
import { runReadJob } from "../src/read-run.js";
import { GatewayReporter } from "../src/reporting/reporter.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import { StopSwitch } from "../src/stop-signal.js";
import { FakeClock } from "./fake-clock.js";
import { filed, gatewayDouble, record } from "./gateway-double.js";
import { ADAPTER, DISPATCH, barcodeOf, types } from "./run-doubles.js";

/**
 * A run stops when the vendor refuses our account.
 *
 * 🔴 **Measured in production, 2026-12-23:** the account was suspended, every
 * request answered 401, and each run went on through its whole list filing
 * every item as a failure. Now the first request still answered 401 or 402
 * after its attempts ends the run: nothing more is sent, what was proven is
 * filed, what the refusal cut off is left untried, and `error` says why.
 *
 * 🔑 **The real live fetcher, run and gateway clients**, over a stubbed vendor
 * endpoint: nothing leaves the machine, and the counts checked are the ones a
 * container would report. Every backoff runs at once.
 */

const PADDING = "x".repeat(3000);
const page = (text: string): string => `${text}|${PADDING}`;
const textOf = (html: string): string => html.slice(0, html.indexOf("|"));

/** A page's text, the status the vendor answers with, or its whole answer. */
type Answer = string | number | Response;

/** A refusal as it was recorded for our account: an empty 200 saying 401. */
const wrappedRefusal = (): Response =>
  new Response("", {
    status: 200,
    headers: { "x-brd-status-code": "401", "x-brd-err-code": "client_10050" },
  });

/** 🔑 No counts: a run spans containers, and one knows only its own. */
const STOPPED =
  "Our page-reading service refused our account, so this run stopped. " +
  "What it had not reached was not tried.";

const realSetTimeout = globalThis.setTimeout;
let dir = "";
/** Every url the vendor was asked for, attempts included. */
let sent: string[] = [];
/** Every search a run built, sent or not: which items it took. */
let lookedUp: string[] = [];
/** Settles once the fetcher has logged the refusal. */
let refused: Promise<void>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "refused-account-"));
  sent = [];
  lookedUp = [];
  let settle: () => void = () => undefined;
  refused = new Promise<void>((resolve) => {
    settle = resolve;
  });
  vi.spyOn(console, "warn").mockImplementation(() => settle());
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void) => {
    fn();
    return realSetTimeout(() => undefined, 0);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

const bodyOf = (init?: RequestInit): Record<string, unknown> =>
  record(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));

/** @param answer Called with the url asked for and the request's number, from 1. */
function vendor(
  answer: (url: string, n: number) => Answer | Promise<Answer>,
): void {
  vi.stubGlobal("fetch", async (_endpoint: string, init: RequestInit) => {
    const url = String(bodyOf(init)["url"]);
    sent.push(url);
    const given = await answer(url, sent.length);
    if (given instanceof Response) return given;
    return typeof given === "number"
      ? new Response("", { status: given })
      : new Response(page(given), { status: 200 });
  });
}

const fetcherOf = (serveFromCache: boolean): LiveFetcher =>
  new LiveFetcher({
    ...LIVE_DEFAULTS,
    apiKey: "test-key",
    zone: "test-zone",
    cacheDir: path.join(dir, "cache"),
    serveFromCache,
  });

const last = (events: readonly Record<string, unknown>[]) =>
  events[events.length - 1] ?? {};

// ── A resolution run ─────────────────────────────────────────────────

/** Finds each item by its barcode: one search, one product page. */
const RETAILER: RetailerAdapter = {
  ...ADAPTER,
  querySupport: {
    maxNumericQueryDigits: null,
    barcodeIsSearchable: true,
    partNumberNeedsBrand: false,
    partNumberPunctuationMatters: false,
  },
  buildSearchUrl: (q) => {
    lookedUp.push(q);
    return `https://r.test/s/${encodeURIComponent(q)}`;
  },
  parseSearchResults: (html) => {
    const [kind, id] = textOf(html).split(" ");
    const [card] = ADAPTER.parseSearchResults("SEARCH any") ?? [];
    return kind === "FOUND" && id !== undefined && card !== undefined
      ? [{ ...card, itemId: id, url: `https://r.test/p/${id}` }]
      : [];
  },
  parseProductPage: (html) => {
    const product = ADAPTER.parseProductPage("");
    const [kind, barcode] = textOf(html).split(" ");
    return kind !== "PAGE" || product === null
      ? null
      : { ...product, barcode: barcode === "none" ? null : (barcode ?? null) };
  },
};

const SEARCH = (i: number): string => `https://r.test/s/${barcodeOf(i)}`;
const PRODUCT = (i: number): string => `https://r.test/p/${i}`;

/** The retailer answering as it should: every item is found and proven. */
function healthy(url: string): Answer {
  const id = url.slice(url.lastIndexOf("/") + 1);
  if (url.startsWith("https://r.test/p/")) {
    return `PAGE ${barcodeOf(Number(id))}`;
  }
  return url.startsWith(`https://r.test/s/${barcodeOf(0).slice(0, -1)}`)
    ? `FOUND ${id.slice(-1)}`
    : "NONE";
}

interface Setup {
  readonly items: number;
  readonly pagesAtOnce?: number;
  /** Fields merged into the job. */
  readonly job?: Record<string, unknown>;
  /** Fields merged into every item of the job. */
  readonly item?: Record<string, unknown>;
  readonly answer: (
    url: string,
    n: number,
    run: { clock: FakeClock; stop: StopSwitch },
  ) => Answer | Promise<Answer>;
}

async function resolve(setup: Setup) {
  const clock = new FakeClock();
  const stop = new StopSwitch(clock);
  vendor((url, n) => setup.answer(url, n, { clock, stop }));
  const fetcher = fetcherOf(true);
  const { client, events, captures } = gatewayDouble({
    retailerSlug: "fake",
    pagesAtOnce: setup.pagesAtOnce ?? 1,
    items: Array.from({ length: setup.items }, (_, i) => ({
      // Only the first ten are ever asked for.
      barcode: i < 10 ? barcodeOf(i) : String(700_000_000_000 + i),
      clientSku: `SKU-${i}`,
      ...setup.item,
    })),
    ...setup.job,
  });
  const logged: string[] = [];
  const error = await runDispatchedJob({
    dispatch: DISPATCH,
    client,
    reporter: new GatewayReporter(client, {
      runDir: dir,
      log: () => undefined,
      requestsSpent: () => fetcher.liveRequestCount,
      pagesDelivered: () => fetcher.pagesDelivered,
      clock,
    }),
    adapterFor: () => RETAILER,
    fetcher,
    runList,
    baseOptions: { ...RUN_DEFAULTS, runDir: dir },
    clock,
    stop,
    log: (line) => logged.push(line),
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  return { error, events, captures, fetcher, logged };
}

describe("a resolution run whose account is refused", () => {
  it("🔴 stops at once on a 401, a 402 or a refusal wrapped in a 200, files what was proven and says why", async () => {
    for (const refusal of [() => 401, () => 402, wrappedRefusal]) {
      sent = [];
      await rm(dir, { recursive: true, force: true });
      // Two requests an item: items 0 and 1 are proven, item 2 is refused.
      const { error, events, fetcher, logged } = await resolve({
        items: 1200,
        answer: (url, n) => (n <= 4 ? healthy(url) : refusal()),
      });

      expect(sent).toEqual([
        SEARCH(0),
        PRODUCT(0),
        SEARCH(1),
        PRODUCT(1),
        ...Array<string>(3).fill(SEARCH(2)),
      ]);
      // No further item was even started.
      expect(lookedUp).toContain(barcodeOf(2));
      expect(lookedUp).not.toContain(barcodeOf(3));
      expect(filed(events)).toEqual(["SKU-0", "SKU-1"]);
      expect(types(events)).toEqual(["resolutions", "error"]);
      expect(last(events)).toMatchObject({
        message: STOPPED,
        context: { reason: "account_refused" },
        requests_spent: 7,
        pages_delivered: 4,
      });
      expect(fetcher.liveRequestCount).toBe(7);
      // How far this container got is in its log.
      expect(logged.join("\n")).toContain("2 of 1200 item(s)");
      // As any run that ends in `error`: thrown on, so the container exits 1.
      expect(error).toBeInstanceOf(Error);
    }
  });

  it("🔴 leaves an item the refusal cut short untried, though what it had read looks like an answer", async () => {
    // Item 0's page publishes no barcode, and the client's part number is its
    // model: with the rest of its searches refused that reads `unverifiable`,
    // where a whole lookup might still have proven it.
    const item = { partNumber: "CF-08LB", brand: "Kingwin" };
    const noBarcode = (url: string): Answer =>
      url === PRODUCT(0) ? "PAGE none" : healthy(url);
    const { events } = await resolve({
      items: 1,
      item,
      answer: (url, n) => (n <= 2 ? noBarcode(url) : 401),
    });
    expect(types(events)).toEqual(["error"]);
    expect(last(events)["message"]).toBe(STOPPED);
    // Nothing on disk either: a restarted container finds it untried.
    await expect(
      readFile(path.join(dir, "resolutions.jsonl"), "utf8"),
    ).rejects.toThrow(/ENOENT/);

    // CONTROL: with every search answered, the same item is filed as that.
    const whole = await resolve({ items: 1, item, answer: noBarcode });
    expect(types(whole.events)).toEqual(["resolutions", "completed"]);
    expect(JSON.stringify(whole.events[0])).toContain('"unverifiable"');
  });

  it("🔴 with several items in flight, files the one its page still proves and no other", async () => {
    let asked: () => void = () => undefined;
    const productAsked = new Promise<void>((settle) => {
      asked = settle;
    });
    const { events, fetcher } = await resolve({
      items: 6,
      pagesAtOnce: 3,
      answer: async (url) => {
        if (url === PRODUCT(0)) asked();
        if (url === SEARCH(1)) {
          await productAsked;
          return 401;
        }
        // Asked for before the refusal, answered after it.
        if (url === PRODUCT(0) || url === SEARCH(2)) await refused;
        return healthy(url);
      },
    });
    // Item 0's page was the last it needed; item 2 still needed one.
    expect(filed(events)).toEqual(["SKU-0"]);
    expect(types(events)).toEqual(["resolutions", "error"]);
    expect(last(events)["message"]).toBe(STOPPED);
    expect([...sent].sort()).toEqual(
      [
        SEARCH(0),
        PRODUCT(0),
        SEARCH(1),
        SEARCH(1),
        SEARCH(1),
        SEARCH(2),
      ].sort(),
    );
    expect(last(events)).toMatchObject({
      requests_spent: 6,
      pages_delivered: fetcher.pagesDelivered,
    });
  });

  it("ends in `error` when the refusal lands on the last item", async () => {
    const { events } = await resolve({
      items: 2,
      answer: (url, n) => (n <= 2 ? healthy(url) : 401),
    });
    expect(filed(events)).toEqual(["SKU-0"]);
    expect(types(events)).toEqual(["resolutions", "error"]);
    expect(last(events)["message"]).toBe(STOPPED);
  });

  it("completes when the refusal leaves nothing undone: only the last picture was refused", async () => {
    const { error, events, captures } = await resolve({
      items: 1,
      item: { capture: true },
      job: { capture: { enabled: true, budget: 5, format: "png" } },
      answer: (url, n) => (n <= 2 ? healthy(url) : 401),
    });
    // The search, the page, and its picture three times.
    expect(sent).toHaveLength(5);
    expect(captures).toEqual([]);
    expect(filed(events)).toEqual(["SKU-0"]);
    expect(types(events)).toEqual(["resolutions", "completed"]);
    expect(error).toBeNull();
  });

  it("🔴 one refusal of a picture, then the picture, costs the run nothing", async () => {
    const png = () => new Response(Buffer.from("89504e470d0a1a0a00", "hex"));
    const { error, events, captures } = await resolve({
      items: 2,
      item: { capture: true },
      job: { capture: { enabled: true, budget: 5, format: "png" } },
      // Each item: a search, a page, its picture. The first is asked for twice.
      answer: (url, n) =>
        n === 3 ? 401 : n === 4 || n === 7 ? png() : healthy(url),
    });
    expect(error).toBeNull();
    expect(sent).toHaveLength(7);
    expect(filed(events)).toEqual(["SKU-0", "SKU-1"]);
    expect(types(events).at(-1)).toBe("completed");
    expect(captures).toHaveLength(2);
  });

  it("🔴 three in a row for a picture end it, as for a page: what is proven is filed", async () => {
    const { events } = await resolve({
      items: 2,
      item: { capture: true },
      job: { capture: { enabled: true, budget: 5, format: "png" } },
      answer: (url, n) => (n <= 2 ? healthy(url) : 401),
    });
    expect(sent).toHaveLength(5);
    expect(filed(events)).toEqual(["SKU-0"]);
    expect(types(events)).toEqual(["resolutions", "error"]);
    expect(last(events)["message"]).toBe(STOPPED);
  });

  it("🔴 makes no end-of-run retry, and files no failure for an item still owed one", async () => {
    // Item 0's first attempt fails for a reason of its own, so it is held
    // back for the retry pass. The account is refused at item 2, before that
    // pass; and with only two items, on the retry itself.
    for (const [items, refusedAt] of [
      [3, SEARCH(2)],
      [2, SEARCH(0)],
    ] as const) {
      sent = [];
      await rm(dir, { recursive: true, force: true });
      const { events, logged } = await resolve({
        items,
        answer: (url) => {
          if (sent.includes(PRODUCT(1)) && url === refusedAt) return 401;
          return url === SEARCH(0) || url.includes("google")
            ? 500
            : healthy(url);
        },
      });
      expect(filed(events)).toEqual(["SKU-1"]);
      expect(types(events)).toEqual(["resolutions", "error"]);
      expect(logged.join("\n")).toContain(`1 of ${items} item(s)`);
      // The refused request's three attempts are the last thing sent.
      expect(sent.slice(sent.indexOf(PRODUCT(1)) + 1)).toEqual(
        Array<string>(3).fill(refusedAt),
      );
      expect(logged.join("\n")).toMatch(
        /1 item\(s\) whose first attempt failed/,
      );
    }
  });

  it("🔴 never hands the run back: `error` even when its time ran out or the cluster stopped it", async () => {
    for (const also of ["budget", "stop"] as const) {
      sent = [];
      await rm(dir, { recursive: true, force: true });
      const { events } = await resolve({
        items: 4,
        job: { stopTakingItemsAfterSec: 60 },
        answer: (url, n, { clock, stop }) => {
          if (n <= 2) return healthy(url);
          if (also === "budget") clock.tick(61_000);
          else stop.request();
          return 401;
        },
      });
      expect(filed(events)).toEqual(["SKU-0"]);
      expect(types(events)).toEqual(["resolutions", "error"]);
      expect(last(events)["context"]).toEqual({ reason: "account_refused" });
    }
  });

  it("CONTROL: a 401 answered on the retry, and a 403 on every attempt, change nothing", async () => {
    const once = await resolve({
      items: 3,
      answer: (url, n) => (n === 3 ? 401 : healthy(url)),
    });
    expect(filed(once.events)).toEqual(["SKU-0", "SKU-1", "SKU-2"]);
    expect(types(once.events)).toEqual(["resolutions", "completed"]);

    sent = [];
    await rm(dir, { recursive: true, force: true });
    const forbidden = await resolve({
      items: 3,
      answer: (url, n) => (n <= 2 ? healthy(url) : 403),
    });
    // Each is tried, retried at the end and filed as the failure it was.
    expect(filed(forbidden.events)).toEqual(["SKU-0", "SKU-1", "SKU-2"]);
    expect(types(forbidden.events)).toEqual(["resolutions", "completed"]);
  });
});

// ── A listing read ───────────────────────────────────────────────────

const CATEGORY_READER: CategoryReader = {
  pageUrl: (url, n) => (n === 1 ? url : `${url}?page=${n}`),
  // `CAT <last page> <item id> <item id>…`, each card at 500 cents.
  readCategoryPage: (html) => {
    const [, lastPage, ...ids] = textOf(html).split(" ");
    return {
      kind: "page",
      page: {
        products: ids.map((itemId) => ({
          itemId,
          priceCents: 500,
          inStock: true,
        })),
        total: null,
        lastPage: Number(lastPage),
      },
    };
  },
};

const READER: ListingReader & CategoryReading = {
  categoryReader: CATEGORY_READER,
  slug: "fake",
  hosts: ["r.test"],
  productPath: /^\/p\//,
  describeProduct: () => null,
  pacing: { pagesAtOnce: 1 },
  fetchProfile: { country: null, timeoutMs: null },
  readListingPage: (html) => ({
    kind: "page",
    page: {
      pageItemId: textOf(html),
      barcode: null,
      additionalBarcodes: [],
      priceCents: 999,
      inStock: true,
      category: null,
    },
  }),
};

const LISTING = (id: string) => ({
  itemId: id,
  url: `https://r.test/p/${id}`,
});
const uuid = (n: number): string =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function read(
  job: Record<string, unknown>,
  answer: (url: string, n: number) => Answer | Promise<Answer>,
  gatewayTakesReadings = true,
) {
  const logged: string[] = [];
  vendor(answer);
  const fetcher = fetcherOf(false);
  const events: Record<string, unknown>[] = [];
  const client = new ReadRunClient(
    { baseUrl: "http://gateway.test", user: "u", password: "p" },
    uuid(9),
    {
      fetch: (_input, init) => {
        if (init?.method !== "POST") {
          return Promise.resolve(
            new Response(
              JSON.stringify({ retailerSlug: "fake", listings: [], ...job }),
            ),
          );
        }
        const event = bodyOf(init);
        events.push(event);
        const taken = gatewayTakesReadings || event["type"] !== "readings";
        return Promise.resolve(
          new Response("{}", { status: taken ? 200 : 400 }),
        );
      },
      sleep: () => Promise.resolve(),
      log: () => undefined,
    },
  );
  // A re-read's wait moves the clock it is measured on.
  let time = 0;
  const error = await runReadJob({
    client,
    readerFor: () => READER,
    fetcher,
    now: () => new Date(time),
    sleep: (ms) => {
      time += ms;
      return Promise.resolve();
    },
    log: (line) => logged.push(line),
  }).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  const readings = events.flatMap((e) =>
    Array.isArray(e["readings"]) ? e["readings"].map(record) : [],
  );
  return { error, events, readings, logged };
}

const eventTypes = (events: readonly Record<string, unknown>[]) =>
  events.map((e) => e["type"]);
const itemIds = (readings: readonly Record<string, unknown>[]) =>
  readings.map((r) => r["itemId"]);

describe("a listing read whose account is refused", () => {
  it("🔴 files the readings it has, none for a page the refusal cut off, and says why", async () => {
    const { error, events, readings, logged } = await read(
      { listings: ["A", "B", "C", "D", "E"].map(LISTING) },
      (url, n) => (n <= 2 ? url.slice(-1) : 401),
    );
    expect(itemIds(readings)).toEqual(["A", "B"]);
    expect(eventTypes(events)).toEqual(["readings", "error"]);
    expect(last(events)).toMatchObject({
      message: STOPPED,
      context: { reason: "account_refused" },
      requests_spent: 5,
      pages_delivered: 2,
    });
    expect(logged.join("\n")).toContain("2 of 5 listing(s)");
    expect(sent.slice(2)).toEqual(Array<string>(3).fill("https://r.test/p/C"));
    expect(error).toBeInstanceOf(Error);
  });

  it("files a page in flight that still arrives, and leaves a throttled one waiting to be read again unread", async () => {
    const { events, readings } = await read(
      { listings: ["A", "B", "C", "D"].map(LISTING), pagesAtOnce: 2 },
      async (url) => {
        const id = url.slice(-1);
        // Throttled, so set aside to be read again after the rest.
        if (id === "A") return 429;
        if (id === "B") await refused;
        return id === "B" ? "B" : 401;
      },
    );
    expect(itemIds(readings)).toEqual(["B"]);
    expect(eventTypes(events)).toEqual(["readings", "error"]);
    expect(last(events)["message"]).toBe(STOPPED);
    expect(sent).not.toContain("https://r.test/p/D");
  });

  it("🔴 a walk the refusal cuts off reports nothing and its listings are not read one by one", async () => {
    const watched = (...ids: string[]) =>
      ids.map((id) => ({ listingId: uuid(id.charCodeAt(0)), ...LISTING(id) }));
    const category = (n: number, listings: unknown) => ({
      categoryId: uuid(n),
      url: `https://r.test/c/${n}`,
      kind: "walk",
      lastPage: null,
      listings,
    });
    const { events, readings } = await read(
      {
        listings: [LISTING("Z")],
        categories: [
          category(1, watched("A", "B")),
          category(2, watched("C", "D")),
          category(3, watched("E")),
        ],
      },
      (url) =>
        url.endsWith("/c/1")
          ? "CAT 1 A B"
          : url.endsWith("/c/2")
            ? "CAT 2 C"
            : 401,
    );
    // Category 1 finished: its cards' prices and its outcome are filed.
    expect(itemIds(readings)).toEqual(["A", "B"]);
    expect(eventTypes(events)).toEqual(["readings", "categories", "error"]);
    expect(events[1]?.["categories"]).toMatchObject([
      { categoryId: uuid(1), status: "valid" },
    ]);
    expect(last(events)["message"]).toBe(STOPPED);
    // Category 2 stopped on its second page; nothing after it was asked for.
    expect(sent).toEqual([
      "https://r.test/c/1",
      "https://r.test/c/2",
      ...Array<string>(3).fill("https://r.test/c/2?page=2"),
    ]);
  });

  it("🔴 never says `completed` when what the refusal cut off is a category's size, which has no listing", async () => {
    const size = (n: number) => ({
      categoryId: uuid(n),
      url: `https://r.test/c/${n}`,
      kind: "size",
      lastPage: null,
      listings: [],
    });
    const { events, logged } = await read(
      { listings: [], categories: [size(1), size(2)] },
      (url) => (url.endsWith("/c/1") ? "CAT 1 A B" : 401),
    );
    expect(eventTypes(events)).toEqual(["categories", "error"]);
    expect(last(events)).toMatchObject({
      message: STOPPED,
      context: { reason: "account_refused" },
    });
    expect(logged.join("\n")).toContain("1 of 2 categories");
  });

  it("still names the readings the gateway did not take, as any read run does", async () => {
    const { events } = await read(
      { listings: ["A", "B", "C"].map(LISTING) },
      (url, n) => (n <= 2 ? url.slice(-1) : 401),
      false,
    );
    expect(eventTypes(events)).toEqual(["readings", "error"]);
    expect(last(events)["message"]).toBe(
      `${STOPPED.slice(0, -1)}; 2 reading(s) were not accepted by the gateway.`,
    );
  });
});
