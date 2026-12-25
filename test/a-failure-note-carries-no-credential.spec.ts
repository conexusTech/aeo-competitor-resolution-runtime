/**
 * The words a failure is filed with reach the gateway, where a super user
 * reads them. Whatever an error quoted, no key, password or token goes with it.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { neweggAdapter } from "../src/adapters/newegg.js";
import { LiveFetcher, LIVE_DEFAULTS } from "../src/fetcher/live.js";
import { FetchFailed } from "../src/fetcher/types.js";
import { ReadRunClient } from "../src/gateway/client.js";
import { readListing, type ListingReading } from "../src/read-run.js";
import type { Resolution } from "../src/resolve.js";
import { withoutCredentials } from "../src/without-credentials.js";
import { gatewayDouble, record } from "./gateway-double.js";

// Made up here; none is a real credential.
const KEY = "0f0e0d0c-made-up-4a3b-9c2d-1e0f0e0d0c0b";
const PASSWORD = "made-up-zone-password";
const LISTING = { itemId: "N82E1", url: "https://www.newegg.com/p/N82E1" };

/** What an error could quote: a proxy login, a bearer key, a signed address. */
const LEAKY =
  `could not fetch https://www.newegg.com/p/N82E1 ` +
  `(connect http://brd-customer-x:${PASSWORD}@proxy.example:22225 refused; ` +
  `Authorization: Bearer ${KEY}; Bearer ${KEY} refused; ` +
  `https://api.example/request?zone=z&token=${KEY}&url=x)`;

const clean = (sent: unknown): void => {
  const text = JSON.stringify(sent);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(PASSWORD);
};

const failedFinding: Resolution = {
  barcode: "649532609635",
  clientSku: "A",
  outcome: "not-found",
  identity: null,
  alternatives: [],
  queriesTried: [],
  queryTrail: [],
  candidatesSeen: 0,
  probes: 0,
  requests: 1,
  match: null,
  failure: LEAKY,
  searchesUnfetched: 0,
  searchesNotResultsPage: 0,
  probesUnanswered: 0,
};

const failedReading: ListingReading = {
  itemId: "N82E1",
  pageItemId: null,
  readAt: "2026-12-26T06:00:00.000Z",
  pageFound: null,
  barcode: null,
  additionalBarcodes: [],
  priceCents: null,
  inStock: null,
  failure: `fetch-failed: ${LEAKY}`,
  priceSource: "product_page",
  category: null,
};

describe("a resolution run's failure notes", () => {
  it("carry no credential, and still say what happened", async () => {
    const gateway = gatewayDouble({});
    await gateway.client.reportResolutions([failedFinding]);
    await gateway.client.reportError(LEAKY);
    await gateway.client.postCaptureFailed({
      clientSku: "A",
      sourceUrl: LISTING.url,
      reason: "page_not_opened",
      detail: LEAKY,
    });

    clean([gateway.events, gateway.failures]);
    expect(String(gateway.events[1]?.["message"])).toBe(
      "could not fetch https://www.newegg.com/p/N82E1 " +
        "(connect http://brd-customer-x:[redacted]@proxy.example:22225 refused; " +
        "Authorization: [redacted]; Bearer [redacted] refused; " +
        "https://api.example/request?zone=z&token=[redacted]&url=x)",
    );
  });

  it("are sent as they are where there is nothing to hide", async () => {
    const plain = "could not fetch https://www.newegg.com/p/pl?d=812348010547";
    const gateway = gatewayDouble({});
    await gateway.client.reportResolutions([
      { ...failedFinding, failure: plain },
    ]);
    expect(gateway.events[0]?.["resolutions"]).toEqual([
      { ...failedFinding, failure: plain },
    ]);
  });
});

describe("a read run's failure notes", () => {
  it("carry no credential on a reading, a category or the ending event", async () => {
    const sent: Record<string, unknown>[] = [];
    const client = new ReadRunClient(
      { baseUrl: "http://gateway.test", user: "u", password: "p" },
      "44444444-4444-4444-8444-444444444444",
      {
        fetch: (_url, init) => {
          const body = init?.body;
          if (typeof body !== "string") throw new Error("no string body");
          sent.push(record(JSON.parse(body)));
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
      },
    );
    await client.reportReadings([failedReading], 1);
    await client.reportCategories(
      [
        {
          categoryId: "55555555-5555-4555-8555-555555555555",
          kind: "size",
          status: "failed",
          pagesRead: 0,
          productsSeen: 0,
          watchedFound: 0,
          total: null,
          lastPage: null,
          error: LEAKY,
        },
      ],
      1,
    );
    await client.reportError(LEAKY, 1);

    expect(sent).toHaveLength(3);
    clean(sent);
  });
});

/**
 * 🔴 Measured on Node: a key stored with a stray line break is quoted whole in
 * the error `fetch` throws, before anything is sent.
 */
describe("a key Node refuses to put in a header", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 🔴 Node trims the value before it quotes it, so the key as it is stored is
  // not in the words of the error where it ends in a break.
  it.each([
    ["broken in the middle", KEY.slice(0, 12), "\n", KEY.slice(12), ""],
    [
      "broken, and ending in a break",
      "aaaaaaaa-bbbb",
      "\n",
      "cccc-dddddddd",
      "\n",
    ],
    ["with a longer first line", KEY.slice(0, 24), "\n", KEY.slice(24), "\n"],
    [
      "from a file of another system",
      KEY.slice(0, 12),
      "\r\n",
      KEY.slice(12),
      "\r\n",
    ],
  ])(
    "is quoted by neither the fetcher's error nor its reading: %s",
    async (_, first, between, second, end) => {
      const broken = `${first}${between}${second}${end}`;
      vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
        new Headers(init.headers);
        throw new Error("a request was built from a key no header can carry");
      });
      const fetcher = new LiveFetcher({
        ...LIVE_DEFAULTS,
        apiKey: broken,
        zone: "z",
        cacheDir: "/nonexistent",
        attempts: 1,
        serveFromCache: false,
      });

      for (const ask of ["fetch", "fetchScreenshot"] as const) {
        const error: unknown = await fetcher[ask](LISTING.url).then(
          () => null,
          (e: unknown) => e,
        );
        if (!(error instanceof FetchFailed)) throw new Error("it did not fail");
        expect(error.cause).toBeInstanceOf(Error);
        expect(String(error.cause)).toContain("is an invalid header value");
        expect(String(error.cause)).not.toContain(first);
        expect(String(error.cause)).not.toContain(second);
      }

      const reading = await readListing(
        LISTING,
        neweggAdapter,
        fetcher,
        () => new Date(),
      );
      expect(reading.failure).toContain("is an invalid header value");
      expect(reading.failure).not.toContain(first);
      expect(reading.failure).not.toContain(second);
    },
  );
});

describe("the forms a credential is written in", () => {
  it.each([
    [
      "JSON inside JSON",
      `{"body":"{\\"token\\":\\"${PASSWORD}\\",\\"zone\\":\\"z\\"}"}`,
    ],
    [
      "an address inside an address",
      `proxy=http%3A%2F%2Fzone%3A${PASSWORD}%40proxy.example%3A22225 refused`,
    ],
    ["a slash in it", `http://zone:${PASSWORD}/${PASSWORD}@proxy.example`],
    ["a colon in it", `http://zone:${PASSWORD}:${PASSWORD}@proxy.example`],
    ["pwd", `pwd=${PASSWORD}`],
    ["key", `zone_key=${PASSWORD}&url=x`],
    ["access key", `accessKey: "${PASSWORD}"`],
    ["credentials", `credentials: ${PASSWORD}`],
  ])("%s", (_, text) => {
    const safe = withoutCredentials(text);
    expect(safe).not.toContain(PASSWORD);
    expect(safe).toContain("[redacted]");
  });

  it.each([
    `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
    "status=401 bytes=0",
    "monkey: banana; the keyword is x; our credentials were refused",
    "https://www.newegg.com/p/pl?d=812348010547 at 12:30:45",
    "could not fetch https://www.costco.com/p/-/usb%3A-hub/100%25",
    "https://h:8080/p https%3A%2F%2Fwww.newegg.com%2Fp%2FN82E1",
  ])("leaves ordinary words alone: %s", (text) => {
    expect(withoutCredentials(text)).toBe(text);
  });

  it("reads a long text once, however it is made", () => {
    const started = Date.now();
    for (const piece of [":a", "%3Aa", "token=", "key", "bearer "]) {
      withoutCredentials(piece.repeat(100_000));
    }
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
