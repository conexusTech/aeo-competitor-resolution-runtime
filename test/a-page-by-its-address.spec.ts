import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { costcoAdapter } from "../src/adapters/costco.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type { Competitor } from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import { ReadRunClient, parseReadJob } from "../src/gateway/client.js";
import { statedAddress } from "../src/own-hosts.js";
import { runReadJob } from "../src/read-run.js";
import { record } from "./gateway-double.js";

/**
 * A page a person named by its address says what it sells.
 *
 * 🔴 Nothing is known of such a page beforehand, so what it says is shown to a
 * person who may pair with it: where it is not a product page of the store's US
 * shop, it says nothing at all.
 */

const raw = (name: string): string =>
  gunzipSync(
    readFileSync(
      fileURLToPath(new URL(`./raw/${name}.html.gz`, import.meta.url)),
    ),
  ).toString("utf8");

/** `page` with one stretch of it replaced; a stretch it lacks is a broken test. */
const edited = (page: string, from: string, to: string): string => {
  if (!page.includes(from)) throw new Error(`the page has no ${from}`);
  return page.replace(from, to);
};

describe("what a page says it sells", () => {
  it.each<[string, Competitor, string, unknown]>([
    [
      "Newegg, sold by a marketplace seller",
      neweggAdapter,
      raw("pdp-barcode-12"),
      {
        url: "https://www.newegg.com/startech-com-fpwfxbat-low-profile-tv-mount/p/N82E16886949047",
        title:
          'StarTech.com FPWFXBAT Low Profile TV Mount - Fixed - Anti-Theft - Flat Screen TV Wall Mount for 37" to 75" TVs - VESA Wall Mount',
        brand: "STARTECH",
        partNumber: "FPWFXBAT",
        sellerName: "NothingButSavings",
        isFirstParty: false,
        imageUrl:
          "https://c1.neweggimages.com/productimage/nb300/86-949-047-S01.jpg",
        secondHand: false,
      },
    ],
    [
      "Newegg, sold by Newegg",
      neweggAdapter,
      raw("pdp-barcode-14"),
      {
        url: "https://www.newegg.com/black-logitech-g920-wheel-pedals/p/N82E16826197074",
        title:
          "Logitech G920 Driving Force Racing Wheel for Xbox Series X|S, Xbox One and PC",
        brand: "Logitech",
        partNumber: "941-000121",
        sellerName: null,
        isFirstParty: true,
        imageUrl:
          "https://c1.neweggimages.com/productimage/nb300/26-197-074-07.jpg",
        secondHand: false,
      },
    ],
    [
      "Amazon",
      amazonAdapter,
      raw("amazon-pdp-gtin-labelled"),
      {
        url: "https://www.amazon.com/dp/B0BFGB2D2Z",
        title:
          "G.SKILL Flare X5 Series DDR5 RAM (AMD EXPO & Intel XMP 3.0) 32GB (2x16GB) Up to 6000MT/s* CL36-36-36-96 1.35V Desktop Computer Memory U-DIMM - Matte Black (F5-6000J3636F16GX2-FX5)",
        brand: "G.SKILL",
        partNumber: "F5-6000J3636F16GX2-FX5",
        sellerName: "RapidShip (S/N Recorder)",
        isFirstParty: false,
        imageUrl:
          "https://m.media-amazon.com/images/I/61gD0yqG+AL._AC_SX300_SY300_QL70_FMwebp_.jpg",
        secondHand: false,
      },
    ],
    [
      "Best Buy",
      bestbuyAdapter,
      raw("bestbuy-pdp-m310-described"),
      {
        url: "https://www.bestbuy.com/product/logitech-m310-wireless-optical-ambidextrous-mouse-wireless-silver/J7H7ZLV3V9/sku/1297054",
        title:
          "Logitech - M310 Wireless Optical Ambidextrous Mouse - Wireless - Silver",
        brand: "Logitech",
        partNumber: "910-001675",
        sellerName: "Best Buy",
        isFirstParty: true,
        imageUrl:
          "https://pisces.bbystatic.com/image2/BestBuy_US/images/products/28f549b4-f614-4865-abd0-4f571508851f.jpg",
        secondHand: false,
      },
    ],
    [
      "B&H",
      bhAdapter,
      raw("bh-pdp-m310"),
      {
        url: "https://www.bhphotovideo.com/c/product/731610-REG/Logitech_910_001675_M310_Wireless_Mouse.html",
        title: "Logitech M310 Wireless Mouse (Silver)",
        brand: "Logitech",
        partNumber: "910-001675",
        sellerName: "B&H Photo",
        isFirstParty: true,
        imageUrl:
          "https://static.bhphoto.com/images/images345x345/1519230103_731610.jpg",
        secondHand: false,
      },
    ],
  ])("%s", (_, reader, page, product) => {
    expect(reader.describeProduct(page)).toEqual(product);
  });

  // 🔑 The saved Costco pages were cut to what was read then: the brand, photo
  // and "Model" are put back as the 184 whole pages state them.
  const sl900uc = edited(
    raw("costco-pdp-sl900uc"),
    '"sku":"1752299"',
    '"sku":"1752299","brand":{"@type":"Brand","name":"CyberPower"},' +
      '"image":"https://gdx-assets.costco.com/adobe/assets/a/as/1752299.avif"',
  );
  const MODEL = (value: string): string =>
    `\\"productAttributes\\":[{\\"object\\":[{\\"key\\":\\"Brand\\",\\"value\\":\\"CyberPower\\"},{\\"key\\":\\"Model\\",\\"value\\":\\"${value}\\"}]}],`;

  it("Costco, whose one item states its model", () => {
    const page = edited(
      sl900uc,
      '\\"childCatalogData\\"',
      `${MODEL("SL900UC")}\\"childCatalogData\\"`,
    );
    expect(costcoAdapter.describeProduct(page)).toEqual({
      url: "https://www.costco.com/p/-/cyberpower-900va450w-simulated-sine-wave-slim-ups-battery-backup-with-surge-protection/4000193283",
      title:
        "CyberPower 900VA/450W Simulated Sine Wave Slim UPS Battery Backup with Surge Protection",
      brand: "CyberPower",
      partNumber: "SL900UC",
      sellerName: "Costco",
      isFirstParty: true,
      imageUrl: "https://gdx-assets.costco.com/adobe/assets/a/as/1752299.avif",
      secondHand: false,
    });
  });

  it("no part number for a Costco page of several items: it would be one item's", () => {
    const page = edited(
      raw("costco-pdp-ipad-air-11-several-items"),
      '\\"childCatalogData\\"',
      `${MODEL("MH304LL/A")}\\"childCatalogData\\"`,
    );
    expect(costcoAdapter.describeProduct(page)?.partNumber).toBeNull();
  });

  it("a brand, model, photo and seller nobody stated are null, never guessed", () => {
    expect(
      costcoAdapter.describeProduct(raw("costco-pdp-sl900uc")),
    ).toMatchObject({ brand: null, partNumber: null, imageUrl: null });
    expect(
      neweggAdapter.describeProduct(raw("newegg-pdp-adam-h200")),
    ).toMatchObject({
      brand: null,
      partNumber: null,
      sellerName: null,
      isFirstParty: null,
      imageUrl: null,
    });
    expect(
      amazonAdapter.describeProduct(
        raw("amazon-pdp-ipad-air-model-no-barcode"),
      ),
    ).toMatchObject({ sellerName: null, isFirstParty: null, imageUrl: null });
  });

  it.each<[string, Competitor, string]>([
    ["Newegg, used", neweggAdapter, "newegg-pdp-used-good"],
    ["Best Buy, refurbished", bestbuyAdapter, "bestbuy-pdp-refurbished"],
    [
      "Amazon, only a used copy for sale",
      amazonAdapter,
      "amazon-pdp-used-only-buy-box-b0bhbt5bd3",
    ],
  ])("%s: says it is not new", (_, reader, page) => {
    expect(reader.describeProduct(raw(page))?.secondHand).toBe(true);
  });

  it.each<[string, Competitor, string]>([
    ["Newegg", neweggAdapter, "newegg-pdp-new-zealand"],
    ["Best Buy", bestbuyAdapter, "bestbuy-search-part-number"],
    ["B&H", bhAdapter, "bh-search-text-m310"],
    ["Costco", costcoAdapter, "costco-pdp-shell-no-slug"],
    ["Amazon", amazonAdapter, "amazon-search-results"],
  ])("%s: nothing for a body that is no US product page", (_, reader, page) => {
    expect(reader.describeProduct(raw(page))).toBeNull();
  });
});

const READ_RUN = "55555555-5555-4555-8555-555555555555";
const PAGE_READ = "77777777-7777-4777-8777-777777777777";
const MOUNT = "https://www.newegg.com/p/N82E16886949047?Item=9SIA6ZPK9U9854";
const LANDED = "did not open as a product page in the store's US store";

/** One read job over one page, driven through the real client. */
async function read(
  page: string | FetchFailed,
  opts: {
    readonly url?: string;
    readonly describe?: unknown;
    readonly reader?: Competitor;
    readonly beside?: readonly { itemId: string; url: string }[];
  } = {},
) {
  const { url = MOUNT, reader = neweggAdapter, beside = [] } = opts;
  const asked = "describe" in opts ? opts.describe : true;
  const events: Record<string, unknown>[] = [];
  const opened: string[] = [];
  const fetcher: Fetcher = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch: (address): Promise<FetchResult> => {
      opened.push(address);
      return typeof page === "string"
        ? Promise.resolve({
            url: address,
            body: page,
            cached: false,
            attempts: 1,
          })
        : Promise.reject(page);
    },
  };
  const client = new ReadRunClient(
    { baseUrl: "http://gateway.test", user: "u", password: "p" },
    READ_RUN,
    {
      fetch: (_, init) => {
        if (init?.method !== "POST") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                retailerSlug: reader.slug,
                listings: [
                  { itemId: PAGE_READ, url, describeProduct: asked },
                  ...beside,
                ],
              }),
            ),
          );
        }
        if (typeof init.body !== "string") throw new Error("no string body");
        events.push(record(JSON.parse(init.body)));
        return Promise.resolve(new Response("{}"));
      },
      sleep: () => Promise.resolve(),
      log: () => undefined,
    },
  );
  await runReadJob({
    client,
    readerFor: () => reader,
    fetcher,
    sleep: () => Promise.resolve(),
    log: () => undefined,
  });
  const sent: unknown = events[0]?.["readings"];
  if (!Array.isArray(sent) || sent.length !== 1 + beside.length) {
    throw new Error(`not one reading: ${JSON.stringify(events)}`);
  }
  return {
    reading: record(sent[0]),
    others: sent.slice(1).map(record),
    opened,
    events: events.map((e) => e["type"]),
  };
}

/** A reading of nothing: no title, no photo, no price. */
const NOTHING = {
  itemId: PAGE_READ,
  pageFound: null,
  pageItemId: null,
  barcode: null,
  additionalBarcodes: [],
  priceCents: null,
  inStock: null,
};

describe("a page a person named by its address", () => {
  it("is read once, named by the id it was given, with the page's own number beside it", async () => {
    const { reading, opened, events } = await read(raw("pdp-barcode-12"));
    expect(opened).toEqual([MOUNT]);
    expect(events).toEqual(["readings", "completed"]);
    expect(reading).toMatchObject({
      itemId: PAGE_READ,
      pageItemId: "N82E16886949047",
      pageFound: true,
      barcode: "065030870382",
      failure: null,
      product: {
        // Never the address as pasted: the page's own, without a query.
        url: "https://www.newegg.com/startech-com-fpwfxbat-low-profile-tv-mount/p/N82E16886949047",
        brand: "STARTECH",
        partNumber: "FPWFXBAT",
      },
    });
  });

  it.each([undefined, false, "true", 1])(
    "and any other listing's reading is what it always was (describeProduct %s)",
    async (asked) => {
      const { reading } = await read(raw("pdp-barcode-12"), {
        describe: asked,
      });
      expect(Object.keys(reading).sort()).toEqual([
        "additionalBarcodes",
        "barcode",
        "category",
        "failure",
        "inStock",
        "itemId",
        "pageFound",
        "pageItemId",
        "priceCents",
        "priceSource",
        "readAt",
      ]);
    },
  );

  it("and any other listing's reading does not turn on the address its page gives", async () => {
    const page = edited(
      raw("pdp-barcode-12"),
      'rel="canonical" href="https://www.newegg.com/',
      'rel="canonical" href="https://elsewhere.example/',
    );
    const { reading } = await read(page, { describe: false });
    expect(reading).toMatchObject({ pageFound: true, failure: null });
  });

  it("is never opened at a redirecting address, though it is on the store's own host", async () => {
    const { reading, opened, events } = await read(raw("pdp-barcode-12"), {
      reader: amazonAdapter,
      url: "https://www.amazon.com/gp/redirect.html/dp/B0BFGB2D2Z?location=https://elsewhere.example/",
    });
    expect(opened).toEqual([]);
    expect(events).toEqual(["readings", "completed"]);
    expect(reading).toMatchObject({
      ...NOTHING,
      failure: `not-a-product-page: ${LANDED} (its address is not one of the store's product pages)`,
    });
    expect(reading).not.toHaveProperty("product");
  });

  it.each([
    "https://www.newegg.ca/p/N82E16886949047",
    "https://elsewhere.example/p/N82E16886949047",
    "https://www.newegg.com/p/pl?d=mount",
    "https://www.newegg.com/global/nz-en/p/N82E16886949047",
  ])("is never opened at %s", async (url) => {
    const { reading, opened } = await read(raw("pdp-barcode-12"), { url });
    expect(opened).toEqual([]);
    expect(reading).toMatchObject(NOTHING);
    expect(reading["failure"]).toMatch(/^not-a-product-page: /);
  });

  it("and the job's other listings are read all the same", async () => {
    const { others, opened } = await read(raw("pdp-barcode-12"), {
      url: "https://www.newegg.ca/p/N82E16886949047",
      beside: [{ itemId: "9SIA6ZPK9U9854", url: MOUNT }],
    });
    expect(opened).toEqual([MOUNT]);
    expect(others).toMatchObject([
      { itemId: "9SIA6ZPK9U9854", pageFound: true, failure: null },
    ]);
  });

  it.each([
    ["elsewhere", "https://elsewhere.example/mount/p/N82E16886949047"],
    [
      "in another country's shop",
      "https://www.newegg.ca/startech-com-fpwfxbat-low-profile-tv-mount/p/N82E16886949047",
    ],
    ["at an address nobody can read", "//elsewhere.example/p/N82E16886949047"],
  ])("says nothing of itself when it landed %s", async (_, address) => {
    const page = edited(
      raw("pdp-barcode-12"),
      'rel="canonical" href="https://www.newegg.com/startech-com-fpwfxbat-low-profile-tv-mount/p/N82E16886949047"',
      `rel="canonical" href="${address}"`,
    );
    const { reading } = await read(page);
    expect(reading).toMatchObject({
      ...NOTHING,
      failure: `not-a-product-page: ${LANDED} (the page gives another address as its own)`,
    });
    expect(reading).not.toHaveProperty("product");
  });

  it("🔴 says nothing of itself when it gives no address of its own", async () => {
    const page = edited(raw("pdp-barcode-12"), 'rel="canonical"', 'rel="x"');
    const { reading } = await read(page);
    expect(reading).toMatchObject({
      ...NOTHING,
      failure: `not-a-product-page: ${LANDED} (the page gives no address as its own)`,
    });
    expect(reading).not.toHaveProperty("product");
    const ordinary = await read(page, { describe: false });
    expect(ordinary.reading).toMatchObject({ pageFound: true, failure: null });
  });

  // The one saved whole page without an address of its own: B&H's page for an
  // item it has discontinued. It carries nothing to pair with.
  it("is gone when it is B&H's page of a discontinued item, which gives no address", async () => {
    const page = raw("bh-pdp-discontinued-ct2000t705ssd5");
    expect(statedAddress(page)).toBeNull();
    const { reading } = await read(page, {
      reader: bhAdapter,
      url: "https://www.bhphotovideo.com/c/product/1809442-REG/crucial.html",
    });
    expect(reading).toMatchObject({ itemId: PAGE_READ, pageFound: false });
    expect(reading["failure"]).toMatch(/^not-found: /);
    expect(reading).not.toHaveProperty("product");
  });

  it("says nothing of itself when it is another country's page on the store's own host", async () => {
    const { reading } = await read(raw("newegg-pdp-new-zealand"));
    expect(reading).toMatchObject(NOTHING);
    expect(reading["failure"]).toMatch(/^not-a-product-page: /);
    expect(reading).not.toHaveProperty("product");
  });

  it("says nothing of itself when it is gone, or did not open", async () => {
    const gone = await read(new FetchFailed(MOUNT, null, 404, 1));
    expect(gone.reading).toMatchObject({ itemId: PAGE_READ, pageFound: false });
    expect(gone.reading).not.toHaveProperty("product");
    const refused = await read(new FetchFailed(MOUNT, null, 500, 3));
    expect(refused.reading["failure"]).toMatch(/^fetch-failed: /);
    expect(refused.reading).not.toHaveProperty("product");
  });

  it("sends an address, a photo and words the gateway can take, or none", async () => {
    const page = [
      ["startech-com-fpwfxbat-low-profile-tv-mount", "a?b"],
      ['"Manufactory":"STARTECH"', `"Manufactory":"${"B".repeat(161)}"`],
      ['"SellerName":"NothingButSavings"', `"SellerName":"${"S".repeat(256)}"`],
      ['"Model":"FPWFXBAT"', `"Model":"${"M".repeat(129)}"`],
      ['"Title":"StarTech.com', `"Title":"${"T".repeat(600)}`],
    ].reduce(
      (html, [from = "", to = ""]) => html.replaceAll(from, to),
      raw("pdp-barcode-12"),
    );
    const { reading } = await read(page);
    expect(reading["product"]).toMatchObject({
      url: null,
      title: `${"T".repeat(511)}…`,
      brand: null,
      partNumber: null,
      sellerName: null,
      isFirstParty: false,
    });
  });
});

describe("parseReadJob", () => {
  it("keeps the ask only where the gateway said true", () => {
    const job = (describeProduct: unknown) =>
      parseReadJob(
        {
          retailerSlug: "newegg",
          listings: [{ itemId: PAGE_READ, url: MOUNT, describeProduct }],
        },
        READ_RUN,
      ).listings;
    expect(job(true)).toEqual([
      { itemId: PAGE_READ, url: MOUNT, describeProduct: true },
    ]);
    expect(job("yes")).toEqual([{ itemId: PAGE_READ, url: MOUNT }]);
  });
});

describe("the address a page gives as its own", () => {
  it.each([
    [
      '<link rel="canonical" href="https://a.example/x"/>',
      "https://a.example/x",
    ],
    [
      `<link data-rh="true" rel='canonical' sizes="1x1" href='https://a.example/y'>`,
      "https://a.example/y",
    ],
    [
      '<link href="https://a.example/z" rel="canonical">',
      "https://a.example/z",
    ],
    ['<link rel="stylesheet" href="https://a.example/x.css">', null],
    ['<link rel="canonical">', null],
    ["no link", null],
  ])("%s", (html, address) => {
    expect(statedAddress(html)).toBe(address);
  });

  it("is looked for once along a page, however broken", () => {
    const started = Date.now();
    expect(statedAddress("<link ".repeat(40_000))).toBeNull();
    expect(statedAddress(`<link ${"rel=".repeat(40_000)}`)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
