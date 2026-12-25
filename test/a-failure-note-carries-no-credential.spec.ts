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
import { replaced, withoutCredentials } from "../src/without-credentials.js";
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
    ["pass", `pass=${PASSWORD}`],
    ["passwd", `zone_passwd: ${PASSWORD}`],
    ["passphrase", `passphrase=${PASSWORD}`],
    ["pw", `{"pw":"${PASSWORD}"}`],
    ["an encoded equals sign", `token%3D${PASSWORD}%26url%3Dx`],
    ["encoded JSON", `%7B%22token%22%3A%22${PASSWORD}%22%7D`],
    ["an encoded space after its scheme", `Bearer%20${KEY}`],
    ["an encoded header", `Authorization%3A%20Bearer%20${PASSWORD}`],
    ["a scheme of another name", `Authorization: Token ${PASSWORD}`],
    [
      "a header with parts",
      `Authorization: Digest username="z", response="${PASSWORD}"`,
    ],
    [
      "credentials of two parts",
      `{"credentials":{"user":"z","pass":"${PASSWORD}"}}`,
    ],
    [
      "credentials whose names are unknown",
      `{"credentials":{"zone":"z","word":"a}b;${PASSWORD}"},"to":1}`,
    ],
    ["after a space", `password=first ${PASSWORD}`],
    ["after a comma", `password: first, ${PASSWORD}`],
    ["after a comma, quoted", `{"password":"a \\"b\\", & ; <${PASSWORD}"}`],
    ["after an apostrophe, quoted", `{ password: 'it's ${PASSWORD}' }`],
    [
      "after a comma, in JSON inside JSON",
      `"{\\"pwd\\":\\"a, ${PASSWORD}\\"}"`,
    ],
    ["an unclosed quote", `password="first; ${PASSWORD}`],
    [
      "over 200 characters",
      `http://z:${"p".repeat(300)}${PASSWORD}@proxy.example`,
    ],
    [
      "over 200 characters, no scheme",
      `z:${"p".repeat(300)}${PASSWORD}@proxy.example`,
    ],
    ["an @ in an address", `http://z:a@${PASSWORD}@proxy.example`],
    ["a quote in an address", `http://z:a"b${PASSWORD}@proxy.example`],
    ["an apostrophe in an address", `http://z:a'${PASSWORD}@proxy.example`],
    ["a < in an address", `http://z:${PASSWORD}<b@proxy.example`],
    [
      "a quote in an encoded address",
      `http%3A%2F%2Fz%3A${PASSWORD}"b%40proxy.example`,
    ],
    ["a bare key for want of one", `missing key: ${KEY}`],
    ["a named one for want of one", `missing key: token: ${PASSWORD}`],
    ["one with a dot for want of one", `missing token: abc.${KEY}`],
    ["one that begins with a word", `Bearer key-${KEY}`],
    ["one that begins with a word and a dot", `Bearer token.${KEY}`],
    ["a basic one that begins with a word", `Basic abc.${KEY}`],
  ])("%s", (_, text) => {
    const safe = withoutCredentials(text);
    expect(safe).not.toContain(PASSWORD);
    expect(safe).not.toContain(KEY);
    expect(safe).toContain("[redacted]");
  });

  it.each([
    ["Bearer s3cret", "Bearer [redacted]"],
    ["bearer abcdef refused", "bearer [redacted] refused"],
    ["Basic dTpw", "Basic [redacted]"],
    ["Basic%20dTpw refused", "Basic%20[redacted] refused"],
  ])("a short bare one: %s", (text, safe) => {
    expect(withoutCredentials(text)).toBe(safe);
  });

  it.each([
    [
      `token=${KEY} refused by the zone`,
      "token=[redacted] refused by the zone",
    ],
    [
      `token%3D${KEY}%26url%3Dx refused`,
      "token%3D[redacted]%26url%3Dx refused",
    ],
    [
      `{"password":"a, b","zone":"z1"}`,
      `{"password":"[redacted]","zone":"z1"}`,
    ],
    [
      `{"url":"https://h/p","proxy":"http://z:${PASSWORD}@h:1","n":"x"}`,
      `{"url":"https://h/p","proxy":"http://z:[redacted]@h:1","n":"x"}`,
    ],
    [
      `password=a b; status 407; pass=a&url=x`,
      "password=[redacted]; status 407; pass=[redacted]&url=x",
    ],
    ["token=QUJD== refused by it", "token=[redacted] refused by it"],
    // The price of the rule below: "abcdef" reads as a name.
    ["token=abcdef: refused by it", "token=[redacted] by it"],
  ])("keeps the words around it: %s", (text, safe) => {
    expect(withoutCredentials(text)).toBe(safe);
  });

  // 🔴 The name nearest the value need not be one we know: taken for the value,
  // it left the value after it to be filed.
  it.each(
    ["missing key", "token", "credentials", "signature"].flatMap((first) =>
      ["x-api-key", "access_token", "user", "sha256"].map(
        (second) => [first, second] as const,
      ),
    ),
  )("🔴 finds a value after two names: %s, %s", (first, second) => {
    for (const between of [": ", " : ", "= "]) {
      for (const value of [PASSWORD, `Bearer ${KEY}`, `"${PASSWORD} ${KEY}"`]) {
        for (const name of [second, `"${second}"`, `'${second}'`]) {
          const text = `${first}: ${name}${between}${value}`;
          const safe = withoutCredentials(text);
          expect(safe, text).not.toContain(PASSWORD);
          expect(safe, text).not.toContain(KEY);
        }
      }
    }
  });

  it.each([
    "missing key: productPrice",
    `the page's JSON is missing key: "offers.price"`,
    "Unexpected token : in JSON at position 5",
    "a compass: north, bypass=1, 3 tests pass",
    "Bearer token expired; a bearer credential is required",
    `WWW-Authenticate: Bearer realm="zone"`,
    "Basic authentication is required; the Basic plan.",
    `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
    "status=401 bytes=0",
    "monkey: banana; the keyword is x; our credentials were refused",
    "https://www.newegg.com/p/pl?d=812348010547 at 12:30:45",
    "could not fetch https://www.costco.com/p/-/usb%3A-hub/100%25",
    "https://h:8080/p https%3A%2F%2Fwww.newegg.com%2Fp%2FN82E1",
  ])("leaves ordinary words alone: %s", (text) => {
    expect(withoutCredentials(text)).toBe(text);
  });

  /** The fastest of three, in ms. */
  const took = (text: string): number =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const began = performance.now();
        replaced(text);
        return performance.now() - began;
      }),
    );

  it.each([
    "key=x%26",
    "token=a%22",
    "key%3Dx%26",
    "%22key%22%3A%22x",
    "key=%26",
    "%26token=",
    "key:\\a_bx:%22",
    ":a",
    "%3Aa",
    "//a:",
    "%2F%2Fa",
    "token=",
    "key",
    "key: ",
    "bearer ",
    "bearer%20",
    'password="',
    "password ",
    "credentials:{",
    'credentials:{"',
    "missing key: ",
    "missing ",
    "key: x-api-",
    "key: a ",
    'key: "a" ',
    "key:         ",
  ])("reads a text of %s once, however long", (piece) => {
    for (const [before, after] of [
      ["", ""],
      ["@", ""],
      ["", "@"],
    ] as const) {
      const short = took(before + piece.repeat(2_500) + after);
      const long = took(before + piece.repeat(10_000) + after);
      // Four times the text. Read again from every name, it takes sixteen
      // times as long; read once, four. ⚠️ Under 20 ms is noise.
      expect(long).toBeLessThan(Math.max(20, short * 8));
    }
  });

  it("🔴 reads no more of a long text than anything files of it", () => {
    // A refused account's answer may be 12 MB, and is logged to 300 characters.
    const longest = "word ".repeat(400);
    expect(withoutCredentials(longest)).toBe(longest);
    expect(withoutCredentials("word ".repeat(100_000)).length).toBeLessThan(
      5_000,
    );
  });

  it("🔴 keeps no half of a password the text was cut in", () => {
    // What is taken out before it moves it up into the part that is filed.
    const before = `token=${"a".repeat(3_000)} ${"word ".repeat(180)}`;
    for (const start of [3_960, 3_970, 3_980]) {
      const text = `${before.padEnd(start, "w ")}http://z:${PASSWORD}@h ${"x".repeat(9_000)}`;
      expect(withoutCredentials(text)).not.toContain(PASSWORD.slice(0, 5));
    }
  });
});
