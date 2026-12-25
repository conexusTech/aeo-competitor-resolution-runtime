import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import { safeImageUrl } from "../src/adapters/types.js";

/**
 * 🔴 **An image url a competitor's page states is rendered into the portal's
 * `<img src>`, and is persisted globally** (`insights_listings.image_url`), so
 * whoever writes that page would choose which server every viewer's browser
 * calls. Only `https:` on the store's own hosts and its image host is published.
 */
describe("safeImageUrl", () => {
  const safe = (raw: string | null | undefined) =>
    safeImageUrl(raw, ["cdn.test"]);

  it("publishes an https url on a known host, as it was read", () => {
    expect(safe(" https://cdn.test/a.jpg ")).toBe("https://cdn.test/a.jpg");
    expect(safe("HTTPS://CDN.test/a.jpg")).toBe("https://cdn.test/a.jpg");
  });

  it("🔴 refuses plain http", () => {
    expect(safe("http://cdn.test/a.jpg")).toBeNull();
    expect(safe("HTTP://cdn.test/a.jpg")).toBeNull();
  });

  it("🔴 refuses any other host, and one that only looks like it", () => {
    for (const raw of [
      "https://evil.test/a.jpg",
      "https://cdn.test.evil.test/a.jpg",
      "https://xcdn.test/a.jpg",
      "https://cdn.test@evil.test/a.jpg",
      "https://cdn.test\\@evil.test/a.jpg",
      "https://cdn.test:8443/a.jpg",
    ]) {
      expect(safe(raw), raw).toBeNull();
    }
  });

  it("refuses every other scheme, a relative path and nothing", () => {
    for (const raw of [
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "//cdn.test/a.jpg",
      "/images/a.jpg",
      "ftp://cdn.test/a.jpg",
      "",
      null,
      undefined,
    ]) {
      expect(safe(raw), String(raw)).toBeNull();
    }
  });

  it("refuses one past 1,000 characters", () => {
    expect(safe(`https://cdn.test/${"a".repeat(1_000)}`)).toBeNull();
  });
});

/** The image host each store's saved pages use, and no other. */
describe("an image a store's page states", () => {
  const raw = (name: string): string =>
    gunzipSync(
      readFileSync(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ).toString("utf8");
  // The saved Costco pages were cut down to what is read of a price.
  const costco = (): string =>
    raw("costco-pdp-sl900uc").replace(
      '"@type":"Product"',
      '"@type":"Product","image":"https://gdx-assets.costco.com/a.jpg"',
    );

  it.each([
    ["amazon", amazonAdapter, "m.media-amazon.com", "amazon-pdp-gtin-labelled"],
    [
      "bestbuy",
      bestbuyAdapter,
      "pisces.bbystatic.com",
      "bestbuy-pdp-m310-described",
    ],
    ["bh", bhAdapter, "static.bhphoto.com", "bh-pdp-m310"],
    ["costco", costcoAdapter, "gdx-assets.costco.com", null],
  ] as const)(
    "🔴 $0's product page: kept on the store's hosts, none on another",
    (_store, adapter, host, name) => {
      const body = name === null ? costco() : raw(name);
      const image = (of: string) => adapter.describeProduct(of)?.imageUrl;
      expect(image(body)).toMatch(`https://${host}/`);
      const own = adapter.hosts[0] ?? "";
      expect(image(body.replaceAll(host, own))).toMatch(`https://${own}/`);
      expect(image(body.replaceAll(host, "evil.test"))).toBeNull();
    },
  );

  it.each([
    ["amazon", amazonAdapter, "m.media-amazon.com", "amazon-search-upc-265kf"],
    [
      "bestbuy",
      bestbuyAdapter,
      "pisces.bbystatic.com",
      "bestbuy-search-upc-first-party",
    ],
    ["bh", bhAdapter, "static.bhphoto.com", "bh-search-upc-m310"],
  ] as const)(
    "🔴 $0's search: kept on the store's hosts, none on another",
    (_store, adapter, host, name) => {
      const images = (of: string) =>
        adapter.parseSearchResults(of)?.map((card) => card.imageUrl);
      expect(images(raw(name))).toEqual([
        expect.stringMatching(`^https://${host}/`),
      ]);
      expect(images(raw(name).replaceAll(host, "evil.test"))).toEqual([null]);
    },
  );

  // Newegg states a file's name, not an address.
  it("newegg's is always on its own image host", () => {
    for (const name of ["search-many-results", "newegg-search-adam-h200"]) {
      const cards = neweggAdapter.parseSearchResults(raw(name)) ?? [];
      expect(cards.length).toBeGreaterThan(30);
      for (const { imageUrl } of cards) {
        expect(imageUrl).toMatch(/^https:\/\/c1\.neweggimages\.com\//);
      }
    }
  });
});
