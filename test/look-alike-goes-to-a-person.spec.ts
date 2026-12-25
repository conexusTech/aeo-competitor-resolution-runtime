import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { bhAdapter } from "../src/adapters/bh.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import {
  MAX_UNVERIFIABLE_REASON_LENGTH,
  type ParsedCandidate,
  type ParsedProduct,
  type RetailerAdapter,
} from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import { lookAlikeWords } from "../src/ranking.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  LOOK_ALIKE_REASON,
  type ProbeMemory,
  SELLERS_CODE_REASON,
  SUB_BRAND_REASON,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";

/**
 * 🔴 **Amazon filed "not carried" for products it plainly sells.**
 *
 * Measured 2026-12-24 on its 85 misses: about 14 have a listing with the item's
 * brand and name whose page publishes neither a barcode nor the client's part
 * number, and each was filed as not carried. Such a listing goes to a person.
 * It is never a match: only a barcode the retailer's own page publishes is.
 */

const card = (
  itemId: string,
  title: string,
  extra: Partial<ParsedCandidate> = {},
): ParsedCandidate => ({
  itemId,
  url: `https://www.amazon.com/dp/${itemId}`,
  title,
  model: null,
  // As Amazon's cards state it: the title's first word.
  brand: title.split(/\s+/)[0] ?? null,
  priceCents: 4999,
  inStock: true,
  isFirstParty: null,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
  ...extra,
});

interface Pair {
  readonly brand: string;
  readonly name: string;
  readonly title: string;
  readonly partNumber: string;
  /** The model the listing's page states, as measured. */
  readonly model?: string;
  readonly knownName?: string;
  readonly knownPartNumber?: string;
}

/** The measured listings, titles and page models as Amazon served them. */
const A_PERSON: readonly Pair[] = [
  {
    brand: "Scosche",
    name: "MAGICMOUNT SELECT VENT",
    title:
      "SCOSCHE Industries MAGICMOUNT Select Magnetic Vent Phone Mount - Black",
    partNumber: "0266MMV-RP",
    model: "MMV-RP",
  },
  {
    brand: "Cooler Master",
    name: "CRYOFUZE THERMAL PASTE",
    title:
      "Cooler Master CryoFuze Premium Performance Thermal Paste, Nanoparticles, | 2 Grams",
    partNumber: "MGZNDSGN07MR2",
    model: "MGZ-NDSG-N07M-R2",
  },
  {
    brand: "Shelly",
    name: "BLU H+T ZB - IVORY",
    title: "Shelly BLU H&T ZB Ivory Temperature & Humidity Levels Sensor",
    partNumber: "3800238072414",
  },
  {
    brand: "Keychron",
    name: "KEYCHRON K10HE BK",
    title:
      "Keychron K10 HE Full-Size Hall Effect Keyboard Wireless, Rapid Trigger",
    partNumber: "K10H-F4",
  },
  {
    brand: "Epomaker",
    name: "EPOMAKER GALAXY100 BK",
    title:
      "EPOMAKER Galaxy100 QMK/VIA Wireless Gaming Keyboard, Aluminum Shell, BT/2.4Ghz/USB-C",
    partNumber: "GALAXY100 BLACK",
    model: "Galaxy100",
  },
  {
    brand: "Redragon",
    name: "REDRAGON MCM810MAX 3MODE",
    title:
      "Redragon M810 MAX Wireless RGB Gaming Mouse 12000 DPI Remapping Keys",
    partNumber: "MCM810RGB-MAX",
    model: "M810 PRO",
    knownName:
      "REDRAGON - M810 MAX Wireless RGB Gaming Mouse 12000 DPI Remapping Keys - Wireless - Black",
  },
  {
    brand: "Snapmaker",
    name: "U1 3D PRINTER",
    title: "SNAPMAKER U1 3D PRINTER, BIVOLT",
    partNumber: "SNAP U1",
    model: "SNAPMAKER CN",
  },
  {
    brand: "Kiwi Ears",
    name: "ORCHESTRA LITE IEM BLUE",
    title:
      "Linsoul Kiwi Ears Orchestra Lite Performance Custom 8BA in-Ear Monitor IEM(Blue)",
    partNumber: "KIWIEARS ORCHES",
    model: "Kiwi Ears Orchestra Lite",
  },
  {
    brand: "Dell",
    name: '27" IPS SE2726HS MONITOR',
    title:
      'Dell SE2726HS 27" IPS LCD FHD Monitor, 144Hz FreeSync, Height Adjustable, Dual HDMI, Black',
    partNumber: "V85DR",
    model: "SE2726HS",
  },
  {
    brand: "SmallRig",
    name: "VB50 MINI V-MNT BATT",
    title:
      "SMALLRIG V Mount Battery VB50, 50Wh / 3400mAh PD45W Mini V-Mount Battery",
    partNumber: "3579B",
    model: "VB50",
  },
  {
    brand: "Moza",
    name: "MOZA MFY YOKE",
    title:
      "MOZA Flight Controls MFY YOKE Aircraft Simulator Stick for PC, black",
    partNumber: "AS012",
    model: "AZAS012",
  },
  {
    brand: "ASUS",
    name: "**TUF GAMING B650M-PLUS W",
    title: "ASUS TUF GAMING B650M-PLUS WIFI AM5 Micro-ATX Motherboard",
    partNumber: "TUFB650MPLUSWF",
    model: "TUF GAMING B650M-PLUS WIFI",
  },
];

const NOT_CARRIED: readonly Pair[] = [
  {
    brand: "AOC",
    name: '27" IPS 27G10 MONITOR/G',
    title:
      'Vaxson 3-Pack Screen Protector, compatible with AOC 27G10 27" Monitor TPU Film',
    partNumber: "27G10",
  },
  {
    brand: "Lamzu",
    name: "LAMZU X AIMLABS MAYA X",
    title: "Superglide Skates for Lamzu Maya, Type-C, Set of 2",
    partNumber: "MAYA X AIMLABS",
    model: "SGFLZMYAGRC",
  },
  {
    brand: "Lenovo",
    name: "LOQ 13650HX/16/1/15/H",
    title:
      "Replacement for Lenovo LOQ 15AHP10 15IRX10 83JG 83JE 83Q1 144Hz LCD Screen",
    partNumber: "83JE01E2US",
  },
  {
    brand: "KeyChron",
    name: "KEYCHRON Q1 HE KEYBOARD",
    title: "4874960100 Water Filter Replacement",
    partNumber: "Q1H-P1",
  },
  {
    brand: "SanDisk",
    name: "32GB EXTREME+ MSDHC W/A",
    title:
      "SANDISK 64GB Extreme PLUS UHS-I microSDXC Memory Card with SD Adapter",
    partNumber: "SDSQXBG-032G-A",
  },
];
/** Not carried for what their page says, whatever their words say. */
const PHANTEKS: Pair = {
  brand: "Phanteks",
  name: "ENTHOO PRO 2 SERVER V2 CL",
  title: "Phanteks (PH-ES620PC_BK02) Enthoo Pro 2 Server Edition",
  partNumber: "PH-ES620PC_BK03",
  model: "PH-ES620PC_BK02",
};
const APPLE: Pair = {
  brand: "Apple",
  name: "IP 18 PRO 256GB SILVER",
  title: "Apple iPhone 18 Pro, 256GB, Silver - Unlocked (Renewed)",
  partNumber: "MJQ44LL/A",
};

const words = (pair: Omit<Pair, "partNumber"> & { partNumber?: string }) =>
  lookAlikeWords({
    candidate: card("B000000001", pair.title),
    model: pair.model ?? null,
    brand: pair.brand,
    names: [pair.name, pair.knownName ?? ""],
    partNumbers: [pair.partNumber ?? "", pair.knownPartNumber ?? ""],
  });

describe("the words of a look-alike", () => {
  it.each(A_PERSON)("$brand $name is alike", (pair) => {
    expect(words(pair)).toBeGreaterThan(0);
  });
  it.each(NOT_CARRIED)("🔴 $brand $name is not", (pair) => {
    expect(words(pair)).toBe(0);
  });

  const K10: Pair = {
    brand: "Keychron",
    name: "K10HE WRLS KEYBOARD MOUSE",
    title: "Keychron K10 HE Wireless Keyboard",
    partNumber: "K10H-F4",
  };
  it("🔴 needs 75% of the name's words", () => {
    // K10HE and KEYBOARD, of four.
    expect(words(K10)).toBe(0);
    expect(words({ ...K10, name: "K10HE KEYBOARD WIRELESS MOUSE" })).toBe(3);
  });
  it("🔴 needs two words, or one with a digit", () => {
    expect(words({ ...K10, name: "KEYCHRON KEYBOARD BK" })).toBe(0);
    expect(words({ ...K10, name: "KEYCHRON K10HE BK" })).toBe(1);
    expect(words({ ...K10, name: "WIRELESS KEYBOARD" })).toBe(2);
  });
  it("🔴 needs the brand in the first three words of the title, or stated", () => {
    expect(
      words({ ...K10, name: "K10HE", title: "K10 HE Keyboard by Keychron" }),
    ).toBe(0);
    expect(words({ ...K10, name: "K10HE", brand: "Epomaker" })).toBe(0);
    expect(
      lookAlikeWords({
        candidate: card("1", "K10 HE Keyboard", { brand: "KEYCHRON" }),
        model: null,
        brand: "Keychron",
        names: ["K10HE"],
        partNumbers: [],
      }),
    ).toBe(1);
  });
  it("🔴 a brand's first word further in is not the brand", () => {
    const pair = { brand: "Micro Center", name: "256GB MICROSD A2 1PK" };
    const title = "Micro SDXC UHS-I U3 A2 V30 Memory Card (256GB)";
    expect(words({ ...pair, title: `Extreme Pro ${title}` })).toBe(0);
    expect(words({ ...pair, title: `INLAND Micro Center ${title}` })).toBe(3);
  });
  it.each([null, "", "-"])("🔴 an unknown brand (%j) never agrees", (brand) => {
    expect(
      lookAlikeWords({
        candidate: card("1", "- K10 HE Keyboard"),
        model: null,
        brand,
        names: ["K10HE"],
        partNumbers: [],
      }),
    ).toBe(0);
  });
  it.each([
    "Keychron Keycaps for K10 HE Keyboard",
    "Case for Keychron K10 HE",
    "Keychron Cover Compatible with K10 HE",
    "Keychron Palm Rest, Fits K10 HE",
  ])("🔴 what it is made for is not what it is: %s", (title) => {
    expect(words({ ...K10, name: "KEYCHRON K10HE BK", title })).toBe(0);
  });
  it("🔴 an accessory is not the product, unless a name of it says so", () => {
    // Newegg's, offered for the printer in production on 2026-12-25.
    const pair = {
      brand: "Snapmaker",
      name: "U1 3D PRINTER",
      title:
        "Snapmaker U1 Filament Feeder Extension Module, Flexible 3D Printer Accessory",
    };
    expect(words(pair)).toBe(0);
    expect(
      words({ ...pair, title: pair.title.replace(" Accessory", "") }),
    ).toBeGreaterThan(0);
    const knownName = "Snapmaker U1 Extension, Accessories";
    expect(words({ ...pair, knownName })).toBeGreaterThan(0);
    // The last telling word of either name, whatever its colour.
    const called = { ...pair, name: "U1 SNAP PRNTR" };
    expect(
      words({ ...called, knownName: "Snapmaker U1 3D Printer, Black" }),
    ).toBe(0);
  });
  it.each([
    [
      "what kind of thing it is",
      "SteelSeries",
      "MOUSE BUNGEE BLACK",
      "SteelSeries Mouse Bungee - Gaming Accessory",
    ],
    [
      "where a shop keeps it",
      "Joby",
      "GRIPTIGHT MOUNT MAGSAFE",
      "Joby GripTight Mount, MagSafe Phone Holder, Desk Accessories",
    ],
    [
      "what comes with it",
      "Snapmaker",
      "U1 3D PRINTER",
      "Snapmaker U1 3D Printer and Accessories",
    ],
    [
      "what comes after a comma",
      "Snapmaker",
      "U1 3D PRINTER",
      "Snapmaker U1 3D Printer, Accessory Bundle",
    ],
  ])(
    "🔑 but the product still is, where the word says %s",
    (_, brand, name, title) => {
      expect(words({ brand, name, title })).toBeGreaterThan(0);
    },
  );
  it("🔴 a word starts where a word of the title does", () => {
    // "ExhausT FITTING" holds TFITTING, and is another product.
    expect(
      words({
        brand: "Bitspower",
        name: "T-FITTING MATTE BLK",
        title: "Bitspower Water Exhaust Fitting, Matte Black",
      }),
    ).toBe(0);
  });
  it("🔴 a listing stating another part number is not alike", () => {
    const pair = { ...K10, name: "KEYCHRON K10HE BK" };
    expect(words({ ...pair, model: "K10P-H1" })).toBe(0);
    // Its own words for the product, or none, say nothing against it.
    for (const model of ["K10 HE Full Size", "K10HE", "K10H-F4-US"])
      expect(words({ ...pair, model })).toBe(1);
  });
  it.each([
    ["32GB USB FLASH DRIVE", "SanDisk 64 GB USB Flash Drive", 0],
    ["4TB FLASH DRIVE", "SanDisk 2TB Flash Drive", 0],
    ["16GB/1TB FLASH DRIVE", "SanDisk Flash Drive 16GB 1TB Kit 512GB", 4],
    ["32GB FLASH DRIVE", "SanDisk Flash Drive 32 GB (2 x 16GB)", 3],
    ["256GB USB FLASH DRIVE", "SanDisk USB Flash Drive", 0],
  ])("🔴 another capacity is another product: %s, %s", (name, title, held) => {
    expect(words({ brand: "SanDisk", name, title })).toBe(held);
  });
  it("🔴 a capacity contradicts it whichever name states it", () => {
    const pair = { brand: "SanDisk", title: "SanDisk 64GB Flash Drive" };
    const knownName = "SanDisk Flash Drive";
    expect(words({ ...pair, name: "32GB FLASH DRIVE", knownName })).toBe(0);
  });
  it.each<[string, string, string, number]>([
    ["ASUS", "TUF GAMING B650M-PLUS WIFI", "ASUS TUF GAMING X870-PLUS WIFI", 0],
    [
      "MSI",
      "GEFORCE RTX 5070 VENTUS 3X OC",
      "MSI GeForce RTX 5080 VENTUS 3X OC 16G",
      0,
    ],
    ["Intel", "CORE ULTRA 7 265K CPU", "Intel Core Ultra 7 265F CPU", 0],
    ["Intel", "CORE ULTRA 7 265K CPU", "Intel Core Ultra 7 265KF CPU", 0],
    ["Intel", "CORE ULTRA 7 265K CPU", "Intel Core Ultra 7 265K CPU", 4],
    ["LG", '32" 4K OLED MONITOR', 'LG 27" 4K OLED Monitor, USB 3.2', 0],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 64GB (2x32GB) 6000MHz",
      0,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 64GB (2 x 32GB) 6000MHz",
      0,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 6000MHz Kit (2 x 32GB)",
      0,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 32GB (2 x 16GB) 6000MHz",
      4,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 64GB (32GB x 2) 6000MHz",
      0,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 6000MHz 64GB Kit 2 pcs 32GB",
      0,
    ],
    [
      "Corsair",
      "VENGEANCE 64GB DDR5 6000",
      "Corsair Vengeance DDR5 64GB (32GBx2) 6000MHz",
      4,
    ],
    [
      "Sandisk",
      "64GB ULTRA USB 3.0",
      "SanDisk 64GB Ultra USB 3.0 Flash Drive",
      4,
    ],
    ["Sandisk", "64GB ULTRA USB 3.0", "SanDisk 64GB Ultra USB 3.1", 0],
    [
      "Logitech",
      "G432 7.1 SURROUND WIRED",
      "Logitech G432 Wired Gaming Headset 7.1 Surround",
      4,
    ],
    // Not 850 pieces of 8TB.
    [
      "WD",
      "**8TB WD SN850X W/HS NVME",
      "WD Black SN850X 8TB 3D TLC NAND Flash PCIE GEN 4 X4 NVME M.2 2280",
      3,
    ],
    [
      "Corsair",
      "VENGEANCE 32GB DDR5 6000",
      "Corsair Vengeance DDR5 6000MHz Kit (2 × 32GB)",
      0,
    ],
    ["Samsung", "990 PRO 2TB", "Samsung 990 PRO 2 TB NVMe SSD", 3],
    ["Samsung", "990 PRO 2TB", "Samsung 990 PRO 4 TB NVMe SSD", 0],
    ["MSI", "RTX5070 VENTUS 16G", "MSI RTX 5070 VENTUS 16GB", 3],
    ["MSI", "RTX5070 VENTUS 16G", "MSI RTX 5070 VENTUS 12GB", 0],
  ])(
    "🔴 every word with a digit is in the title: %s %s, %s",
    (brand, name, title, held) => {
      expect(words({ brand, name, title })).toBe(held);
    },
  );
  it("🔴 reads 512 characters of a title or a name, and no more", () => {
    const pair = { ...K10, name: "K10HE" };
    const far = "x ".repeat(300);
    expect(words({ ...pair, title: `Keychron ${far} K10 HE` })).toBe(0);
    expect(words({ ...pair, title: `Keychron K10 HE ${far}` })).toBe(1);
    expect(
      words({
        ...K10,
        name: `K10HE ${" ".repeat(512)} MOUSE TRACKBALL`,
        title: "Keychron K10 HE",
      }),
    ).toBe(1);
  });
  it("counts the better of the two names", () => {
    expect(words({ ...K10, name: "KYCHRN KBRD" })).toBe(0);
    expect(
      words({
        ...K10,
        name: "KYCHRN KB",
        knownName: "Keychron K10HE Keyboard",
      }),
    ).toBe(2);
  });
});

const BARCODE = "735858550444";
const ANOTHER = "036000291452";

const page = (
  barcode: string | null,
  extra: Partial<ParsedProduct> = {},
): ParsedProduct => ({
  barcode,
  additionalBarcodes: [],
  priceCents: null,
  inStock: null,
  title: null,
  sellerName: null,
  isFirstParty: null,
  unverifiableReason: null,
  category: null,
  ...extra,
});

interface Store {
  /** What each query answers; any other finds nothing. */
  readonly searches: Readonly<Record<string, readonly ParsedCandidate[]>>;
  /** What each listing's page says, by its id; any other publishes ANOTHER. */
  readonly pages?: Readonly<Record<string, ParsedProduct>>;
  /** Queries and listings nobody could read. */
  readonly unread?: readonly string[];
  /** Listings nobody could read the first time they were asked for. */
  readonly unreadOnce?: readonly string[];
  /** Listings whose page says they are no longer sold. */
  readonly gone?: readonly string[];
}

/** `adapter` and a fetcher answering as `store`, with every url asked for. */
function answeringAs(store: Store, adapter: RetailerAdapter) {
  const asked: string[] = [];
  const idOf = (url: string): string => url.split("/").at(-1) ?? "";
  const fetcher: Fetcher & { liveRequestCount: number } = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch(url: string): Promise<FetchResult> {
      const id = idOf(url);
      const first = !asked.includes(id);
      asked.push(id);
      this.liveRequestCount++;
      return store.unread?.includes(id) ||
        (first && store.unreadOnce?.includes(id))
        ? Promise.reject(new FetchFailed(url, undefined, null, 1))
        : Promise.resolve({ url, body: url, cached: false, attempts: 1 });
    },
  };
  const answering: RetailerAdapter = {
    ...adapter,
    buildSearchUrl: (query) => `https://www.amazon.com/s/${query}`,
    parseSearchResults: (url) => [...(store.searches[idOf(url)] ?? [])],
    parseProductPage: (url) =>
      store.gone?.includes(idOf(url))
        ? null
        : (store.pages?.[idOf(url)] ?? page(ANOTHER)),
    isNoLongerSoldPage: (url) => store.gone?.includes(idOf(url)) === true,
  };
  return { asked, fetcher, adapter: answering };
}

/** One item resolved at `store`, with every url asked for. */
async function resolve(
  item: Partial<ResolveRequest>,
  store: Store,
  {
    adapter = amazonAdapter,
    lastAttempt = false,
    memory = createProbeMemory(),
  }: {
    adapter?: RetailerAdapter;
    lastAttempt?: boolean;
    memory?: ProbeMemory;
  } = {},
) {
  const { asked, fetcher, adapter: answering } = answeringAs(store, adapter);
  const r = await resolveItem(
    { barcode: BARCODE, clientSku: "1", ...item },
    answering,
    fetcher,
    { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null },
    memory,
    undefined,
    lastAttempt,
  );
  return { r, asked, requests: () => fetcher.liveRequestCount };
}

const itemOf = (pair: Pair): Partial<ResolveRequest> => ({
  brand: pair.brand,
  productName: pair.name,
  partNumber: pair.partNumber,
  knownName: pair.knownName ?? null,
});
const K10HE = A_PERSON[3] as Pair;
const NAMED = card("B0LOOKSIT0", K10HE.title);
const NO_BARCODE = page(null);

describe("a listing that looks like the product and publishes no barcode", () => {
  it.each(A_PERSON)(
    "🔑 $brand $name, found by its barcode, goes to a person",
    async (pair) => {
      const { r } = await resolve(itemOf(pair), {
        searches: { [BARCODE]: [card("B0LOOKSIT0", pair.title)] },
        pages: { B0LOOKSIT0: page(null, { model: pair.model ?? null }) },
      });
      expect(r).toMatchObject({
        outcome: "unverifiable",
        failure: null,
        match: {
          itemId: "B0LOOKSIT0",
          retailerBarcode: null,
          priceCents: 4999,
          unverifiableReason: LOOK_ALIKE_REASON,
        },
      });
    },
  );

  it("🔑 goes to a person when the client's name finds it", async () => {
    // Under an EAN-13, which derives no part number to ask by before the name.
    const { r } = await resolve(
      { ...itemOf(K10HE), barcode: "4006381333931" },
      {
        searches: { [K10HE.name]: [NAMED] },
        pages: { B0LOOKSIT0: NO_BARCODE },
      },
      { adapter: { ...neweggAdapter, hosts: amazonAdapter.hosts } },
    );
    expect(r.outcome).toBe("unverifiable");
    expect(r.match?.itemId).toBe("B0LOOKSIT0");
  });

  it.each<[Pair, ParsedProduct]>([
    ...NOT_CARRIED.map((pair): [Pair, ParsedProduct] => [
      pair,
      page(null, { model: pair.model ?? null }),
    ]),
    [PHANTEKS, page(ANOTHER, { model: PHANTEKS.model ?? null })],
    [APPLE, page(ANOTHER)],
  ])("🔴 $brand $name stays not carried", async (pair, says) => {
    const { r } = await resolve(itemOf(pair), {
      searches: {
        // The best-ranked is another monitor: were it the screen protector,
        // its title's 27G10 is part-number evidence, as it always was.
        [pair.partNumber]: [
          card("B0SIBLING0", `${pair.brand} ${pair.name.replace("27G10", "")}`),
          card("B0LOOKSIT0", pair.title),
        ],
      },
      pages: { B0LOOKSIT0: says },
    });
    expect(r).toMatchObject({
      outcome: "not-found",
      match: null,
      failure: null,
    });
  });

  describe("where its title says accessory right after the name", () => {
    const RICOH = {
      brand: "Ricoh",
      partNumber: "15530",
      productName: "GR IV CAM BLK",
      knownName: "Ricoh GR IV Digital Camera",
    };
    const CAMERA = "Ricoh GR IV Digital Camera";
    const at = async (
      item: Partial<ResolveRequest>,
      listing: ParsedCandidate,
    ) => {
      const { r } = await resolve(
        item,
        {
          searches: { [item.partNumber ?? ""]: [listing] },
          pages: { [listing.itemId]: NO_BARCODE },
        },
        { adapter: { ...neweggAdapter, hosts: amazonAdapter.hosts } },
      );
      return r;
    };

    it.each([
      "Accessories Bundle with 64GB Card",
      "ACCESSORY KIT",
      "Accessory Pack, Black",
      "Accessories with 64GB Card",
    ])("🔑 one sold with some goes to a person: %s", async (sold) => {
      const r = await at(RICOH, card("B0LOOKSIT0", `${CAMERA} ${sold}`));
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: {
          itemId: "B0LOOKSIT0",
          unverifiableReason: LOOK_ALIKE_REASON,
        },
      });
    });

    it.each(["Accessory", "Accessories, Kit", "Accessories Packing Case"])(
      "🔴 an accessory of it is not carried: %s",
      async (what) => {
        const r = await at(RICOH, card("B0LOOKSIT0", `${CAMERA} ${what}`));
        expect(r).toMatchObject({
          outcome: "not-found",
          match: null,
          failure: null,
        });
      },
    );

    it("🔴 nor is the Snapmaker module, by its title on Newegg", async () => {
      const title =
        "Snapmaker U1 Filament Feeder Extension Module, 0.5m Extension Cable with Adapter Board and Mounting Screws, Flexible and Wear-Resistant 3D Printer Accessory";
      const U1 = {
        brand: "Snapmaker",
        partNumber: "SNAP U1",
        productName: "U1 3D PRINTER",
        knownName: "Snapmaker U1 3D Printer",
      };
      const sold = {
        brand: "LORDWORLD",
        model: "26-11CXY13-17",
        isFirstParty: false,
      };
      const r = await at(U1, card("298-00NE-001U7", title, sold));
      expect(r).toMatchObject({
        outcome: "not-found",
        match: null,
        failure: null,
      });
      // That word alone refuses it.
      const other = title.replace(" Accessory", "");
      expect((await at(U1, card("298-00NE-001U7", other, sold))).outcome).toBe(
        "unverifiable",
      );
    });
  });

  it("🔴 is never one whose page publishes another barcode", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: { [K10HE.partNumber]: [NAMED] },
      pages: { B0LOOKSIT0: page(ANOTHER) },
    });
    expect(r.outcome).toBe("not-found");
  });

  it.each<[string, ParsedCandidate, ParsedProduct]>([
    ["card", card("B0LOOKSIT0", `${K10HE.title} (Renewed)`), NO_BARCODE],
    ["page", NAMED, page(null, { secondHand: true })],
  ])("🔴 is never a second-hand one, by its %s", async (_, listing, says) => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: { [K10HE.partNumber]: [listing] },
      pages: { B0LOOKSIT0: says },
    });
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toBeNull();
  });

  it("🔴 is never a partial match", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: { [K10HE.partNumber]: [{ ...NAMED, partialMatch: true }] },
      pages: { B0LOOKSIT0: NO_BARCODE },
    });
    expect(r.outcome).toBe("not-found");
  });

  it.each<[string, Partial<ResolveRequest>]>([
    ["brand", { ...itemOf(K10HE), brand: null }],
    ["name", { ...itemOf(K10HE), productName: null }],
  ])("🔴 an item with no %s is decided as before", async (_, item) => {
    const { r } = await resolve(item, {
      searches: { [BARCODE]: [NAMED] },
      pages: { B0LOOKSIT0: NO_BARCODE },
    });
    expect(r.outcome).toBe("not-found");
  });

  it.each([
    ["discontinued", `discontinued; ${LOOK_ALIKE_REASON}`],
    ["d".repeat(190), null],
  ])(
    "🔴 keeps the reason its own page gives, and says ours",
    async (own, whole) => {
      const { r } = await resolve(itemOf(K10HE), {
        searches: { [BARCODE]: [NAMED] },
        pages: { B0LOOKSIT0: page(null, { unverifiableReason: own }) },
      });
      const reason = r.match?.unverifiableReason ?? "";
      expect(reason.startsWith(`${own}; m`)).toBe(true);
      if (whole !== null) expect(reason).toBe(whole);
      expect(reason.length).toBeLessThanOrEqual(MAX_UNVERIFIABLE_REASON_LENGTH);
    },
  );

  it.each([
    ["Black", "BK", "B0BLACK000"],
    ["White", "WHT", "B0WHITE000"],
    ["neither", "KEYBOARD", "B0WHITE000"],
  ])(
    "🔑 of two alike, takes the client's colour first: %s",
    async (_, colour, id) => {
      const { r } = await resolve(
        { ...itemOf(K10HE), productName: `KEYCHRON K10HE ${colour}` },
        {
          searches: {
            [BARCODE]: [
              card("B0WHITE000", "Keychron K10 HE Keyboard - White"),
              card("B0BLACK000", "Keychron K10 HE Keyboard - Black"),
            ],
          },
          pages: { B0WHITE000: NO_BARCODE, B0BLACK000: NO_BARCODE },
        },
      );
      expect(r.match?.itemId).toBe(id);
    },
  );
  it("🔴 and another colour alone is still one", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: { [BARCODE]: [card("B0WHITE000", "Keychron K10 HE - White")] },
      pages: { B0WHITE000: NO_BARCODE },
    });
    expect(r.outcome).toBe("unverifiable");
  });

  it.each([LOOK_ALIKE_REASON, SELLERS_CODE_REASON, SUB_BRAND_REASON])(
    "🔴 the reason fits the gateway's limit: %s",
    (reason) => {
      expect(reason.length).toBeLessThanOrEqual(MAX_UNVERIFIABLE_REASON_LENGTH);
    },
  );

  it("is the one holding the most of the name's words", async () => {
    const pair = A_PERSON[0] as Pair;
    const { r } = await resolve(
      { ...itemOf(pair), productName: "MAGICMOUNT SELECT VENT PHONE" },
      {
        searches: {
          [BARCODE]: [
            card("B0THREE000", "Scosche MagicMount Select Vent"),
            card("B0FOUR0000", "Scosche MagicMount Select Vent Phone Mount"),
          ],
        },
        pages: { B0THREE000: NO_BARCODE, B0FOUR0000: NO_BARCODE },
      },
    );
    expect(r.match?.itemId).toBe("B0FOUR0000");
  });

  it("🔴 where a part number must come with its brand, one found by name still can be", async () => {
    const at = { adapter: { ...bhAdapter, hosts: amazonAdapter.hosts } };
    const searches = { [K10HE.partNumber]: [NAMED] };
    const alike = await resolve(
      itemOf(K10HE),
      { searches, pages: { B0LOOKSIT0: NO_BARCODE } },
      at,
    );
    expect(alike.r.outcome).toBe("unverifiable");
    // Otherwise it is no candidate, as before.
    const other = await resolve(
      { ...itemOf(K10HE), brand: "Epomaker" },
      { searches, pages: { B0LOOKSIT0: NO_BARCODE } },
      at,
    );
    expect(other.r.outcome).toBe("not-found");
    expect(other.asked).not.toContain("B0LOOKSIT0");
  });
});

describe("a look-alike never takes the place of a better answer", () => {
  it("🔴 a verified listing wins, whichever was read first", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: {
        [BARCODE]: [NAMED],
        [K10HE.partNumber]: [card("B0PROVEN00", "Mechanical Board")],
      },
      pages: { B0LOOKSIT0: NO_BARCODE, B0PROVEN00: page(BARCODE) },
    });
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B0PROVEN00");
  });

  it("🔴 a listing with the part number and no barcode keeps its place", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: {
        [`Keychron ${K10HE.partNumber}`]: [
          NAMED,
          card("B0PARTNO00", `Keychron K10HE ${K10HE.partNumber}`),
        ],
      },
      pages: { B0LOOKSIT0: NO_BARCODE, B0PARTNO00: NO_BARCODE },
    });
    expect(r.match).toMatchObject({
      itemId: "B0PARTNO00",
      unverifiableReason: null,
    });
  });

  it("🔴 but one whose page publishes another barcode does not", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: {
        [BARCODE]: [NAMED],
        [`Keychron ${K10HE.partNumber}`]: [
          card("B0PARTNO00", `Keychron Board ${K10HE.partNumber}`),
        ],
      },
      pages: { B0LOOKSIT0: NO_BARCODE, B0PARTNO00: page(ANOTHER) },
    });
    expect(r.outcome).toBe("unverifiable");
    expect(r.match).toMatchObject({
      itemId: "B0LOOKSIT0",
      unverifiableReason: LOOK_ALIKE_REASON,
    });
  });
});

describe("an unconfirmed listing stating the client's part number", () => {
  const ASUS = {
    brand: "ASUS",
    productName: "TUF GAMING B650M-PLUS W",
    partNumber: "TUFB650MPLUSWF",
  };
  const title = "ASUS TUF GAMING B650M-PLUS WIFI Motherboard";
  const at = (model: string, partNumber = ASUS.partNumber) =>
    resolve(
      { ...ASUS, partNumber },
      {
        searches: {
          [partNumber]: [
            card("B0PARTNO00", `${title} ${partNumber}`, { model }),
            card("B0LOOKSIT0", title),
          ],
        },
        pages: { B0LOOKSIT0: NO_BARCODE, B0PARTNO00: page(ANOTHER) },
      },
      { adapter: { ...bhAdapter, hosts: amazonAdapter.hosts } },
    );

  it.each([
    ["TUFB650MPLUSWF", "tufb650mpluswf"],
    ["TUF-B650M-PLUS-WF", "TUFB650MPLUSWF"],
  ])("🔴 keeps its place over a look-alike: %s, %s", async (own, model) => {
    const { r } = await at(model, own);
    expect(r.outcome).toBe("unconfirmed");
    expect(r.match).toMatchObject({
      itemId: "B0PARTNO00",
      retailerBarcode: ANOTHER,
    });
  });
  it("CONTROL: stating another model, it does not", async () => {
    const { r } = await at("TUFB650MPLUSWF2");
    expect(r.match?.itemId).toBe("B0LOOKSIT0");
  });
});

describe("where something went unread, today's rule stands", () => {
  const searches = {
    [BARCODE]: [NAMED],
    [K10HE.partNumber]: [card("B0OTHER000", "Desk Lamp")],
  };
  const pages = { B0LOOKSIT0: NO_BARCODE };

  it.each<[string, readonly string[]]>([
    ["an unanswered search", [K10HE.partNumber]],
    ["an unread page", ["B0OTHER000"]],
  ])(
    "🔴 %s is a failure on both tries, never a look-alike",
    async (_, unread) => {
      for (const lastAttempt of [false, true]) {
        const { r } = await resolve(
          itemOf(K10HE),
          { searches, pages, unread },
          { lastAttempt },
        );
        expect(r.outcome).toBe("not-found");
        expect(r.match).toBeNull();
        expect(r.failure).not.toBeNull();
      }
    },
  );

  it("🔴 nor is the item not carried where all it found is another model of its family", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches: {
        [K10HE.partNumber]: [
          card("B0FAMILY00", "Keychron K10 HE SE", { model: "K10H-F9" }),
        ],
      },
      unread: [BARCODE],
    });
    expect(r).toMatchObject({ outcome: "not-found", match: null });
    expect(r.failure).not.toBeNull();
  });

  it("🔴 and a listing whose page nobody read is not one", async () => {
    const { r } = await resolve(itemOf(K10HE), {
      searches,
      pages,
      unread: ["B0LOOKSIT0"],
    });
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toMatch(/could not be read/);
  });
});

describe("the one page more", () => {
  /** Where a listing must name the part number to be one of the item's own. */
  const BH = { adapter: { ...bhAdapter, hosts: amazonAdapter.hosts } };
  const LATER = ["B0LATER001", "B0LATER002"].map((id) => card(id, K10HE.title));
  const searches = { [K10HE.partNumber]: LATER };
  const run = (
    pages: Readonly<Record<string, ParsedProduct>>,
    unread: readonly string[] = [],
  ) => resolve(itemOf(K10HE), { searches, pages, unread }, BH);

  it("🔑 is opened beside the item's own, and counted", async () => {
    const { r, asked, requests } = await run({ B0LATER001: NO_BARCODE });
    expect(r.outcome).toBe("unverifiable");
    expect(r.match?.itemId).toBe("B0LATER001");
    expect(asked.filter((id) => id.startsWith("B0"))).toEqual(["B0LATER001"]);
    expect(r.probes).toBe(1);
    expect(r.requests).toBe(requests());
  });

  it("🔴 is not opened once the item's own took its three pages", async () => {
    const own = ["B0OWN00001", "B0OWN00002", "B0OWN00003"];
    const { r, asked } = await resolve(
      itemOf(K10HE),
      {
        searches: {
          [K10HE.partNumber]: [
            ...LATER,
            ...own.map((id) => card(id, `Keychron ${K10HE.partNumber} ${id}`)),
          ],
        },
        pages: { B0LATER001: NO_BARCODE },
      },
      BH,
    );
    expect(asked.filter((id) => id.startsWith("B0"))).toEqual(own);
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: own[0], retailerBarcode: ANOTHER },
      stoppedAtLimit: true,
    });
  });

  it("🔴 is one, never two", async () => {
    const { r, asked } = await run({ B0LATER002: NO_BARCODE });
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
    expect(asked).not.toContain("B0LATER002");
  });

  it("🔑 proves the item where it publishes its barcode", async () => {
    const { r } = await run({ B0LATER001: page(BARCODE) });
    expect(r.outcome).toBe("verified");
    expect(r.match?.itemId).toBe("B0LATER001");
  });

  it("🔴 is a failure where nobody could read it, never a miss", async () => {
    const { r } = await run({}, ["B0LATER001"]);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).toMatch(/1 of 1 product pages could not be read/);
  });

  it("🔴 is a clean miss where its page says it is no longer sold", async () => {
    const { r, asked } = await resolve(
      itemOf(K10HE),
      { searches, gone: ["B0LATER001"], pages: { B0LATER002: NO_BARCODE } },
      BH,
    );
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      probesUnanswered: 0,
    });
    expect(asked).toContain("B0LATER001");
    expect(asked).not.toContain("B0LATER002");
  });

  it.each<[string, Pick<Store, "unread" | "gone">, number]>([
    ["unread", { unread: ["B0LOOKSIT0"] }, 1],
    ["no longer sold", { gone: ["B0LOOKSIT0"] }, 0],
  ])(
    "🔴 %s, it leaves an unconfirmed listing as it was",
    async (state, says, unanswered) => {
      // As one of the item's own, and as the page more beside them.
      for (const [how, title, offered] of [
        [{}, `${K10HE.title} ${K10HE.partNumber}`, true],
        [BH, K10HE.title, false],
      ] as const) {
        const { r } = await resolve(
          itemOf(K10HE),
          {
            searches: {
              [`Keychron ${K10HE.partNumber}`]: [
                card("B0PARTNO00", `Keychron K10HE ${K10HE.partNumber}`),
                card("B0LOOKSIT0", title),
              ],
            },
            ...says,
          },
          how,
        );
        expect(r).toMatchObject({
          outcome: "unconfirmed",
          failure: null,
          probes: 2,
          probesUnanswered: unanswered,
          match: { itemId: "B0PARTNO00", retailerBarcode: ANOTHER },
        });
        // One no longer sold is never offered instead.
        expect(r.alternatives).toHaveLength(
          offered && state === "unread" ? 1 : 0,
        );
      }
    },
  );

  it("🔴 is never a listing this run read another barcode on", async () => {
    const memory = createProbeMemory();
    memory.remember("B0LATER001", [ANOTHER]);
    const { r, asked } = await resolve(
      itemOf(K10HE),
      { searches, pages: { B0LATER002: NO_BARCODE } },
      { ...BH, memory },
    );
    expect(asked).not.toContain("B0LATER001");
    expect(r.match?.itemId).toBe("B0LATER002");
  });

  it("🔑 stating the client's part number, it is filed as that", async () => {
    const { r } = await run({ B0LATER001: page(null, { model: "K10H-F4" }) });
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: {
        itemId: "B0LATER001",
        model: "K10H-F4",
        unverifiableReason: null,
      },
    });
  });

  it("🔴 is not opened where one already read looks like the product", async () => {
    // Another store's part number has two pages of its own.
    const { r, asked } = await resolve(
      { ...itemOf(K10HE), knownPartNumbers: ["K10HE-US"] },
      {
        searches: { "K10HE-US": [card("B0LAMP0000", "Desk Lamp"), ...LATER] },
        pages: { B0LATER001: NO_BARCODE },
      },
      BH,
    );
    expect(r.match?.itemId).toBe("B0LATER001");
    expect(r.probes).toBe(2);
    expect(asked).not.toContain("B0LATER002");
  });

  it("🔴 is not opened for a listing that does not look like it", async () => {
    const { asked } = await resolve(
      itemOf(K10HE),
      {
        searches: { [K10HE.partNumber]: [card("B0LAMP0000", "Desk Lamp")] },
      },
      BH,
    );
    expect(asked).not.toContain("B0LAMP0000");
  });
});

describe("a sub-brand, where a part number must come with its brand", () => {
  const BH: RetailerAdapter = { ...bhAdapter, hosts: amazonAdapter.hosts };
  const DELL = {
    brand: "Dell",
    productName: '**27" IPS AW2723DF MON/G',
    partNumber: "AW2723DF",
  };
  const ALIENWARE = card(
    "B0ALIEN000",
    'Alienware AW2723DF 27" 1440p 280Hz Gaming Monitor (Lunar Light)',
    { model: "AW2723DF" },
  );
  const at = (
    item: Partial<ResolveRequest>,
    listing: ParsedCandidate,
    says: ParsedProduct,
    adapter = BH,
  ) =>
    resolve(
      item,
      {
        searches: { [item.partNumber ?? ""]: [listing] },
        pages: { B0ALIEN000: says },
      },
      { adapter },
    );

  it("🔑 goes to a person by the client's own part number, for one page", async () => {
    const { r, asked } = await at(DELL, ALIENWARE, NO_BARCODE);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      probes: 1,
      match: { itemId: "B0ALIEN000", unverifiableReason: SUB_BRAND_REASON },
    });
    expect(asked.filter((id) => id === "B0ALIEN000")).toHaveLength(1);
  });

  it("🔑 is proven where its page publishes the barcode", async () => {
    const { r } = await at(DELL, ALIENWARE, page(BARCODE));
    expect(r.outcome).toBe("verified");
  });

  it.each<[string, Partial<ResolveRequest>, ParsedCandidate, ParsedProduct]>([
    ["its page publishes another barcode", DELL, ALIENWARE, page(ANOTHER)],
    ["it is second-hand", DELL, { ...ALIENWARE, secondHand: true }, NO_BARCODE],
    [
      "it is a partial match",
      DELL,
      { ...ALIENWARE, partialMatch: true },
      NO_BARCODE,
    ],
    [
      "its model only holds the part number",
      DELL,
      { ...ALIENWARE, model: "AW2723DF-B" },
      NO_BARCODE,
    ],
  ])("🔴 is not carried where %s", async (_, item, listing, says) => {
    const { r } = await at(item, listing, says);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });

  it.each([
    ["60090", "Celestron Binoculars"],
    ["29538", "C2G Cable"],
    ["29538291", "C2G Cable"],
    ["AS012", "Aquatica Port"],
    ["MONITOR", "Aquatica Port"],
  ])(
    "🔴 part number %s names no product without its brand",
    async (partNumber, title) => {
      const { r, asked } = await at(
        { ...DELL, partNumber },
        { ...ALIENWARE, title, brand: "Other", model: partNumber },
        NO_BARCODE,
      );
      expect(r).toMatchObject({ outcome: "not-found", failure: null });
      expect(asked).not.toContain("B0ALIEN000");
    },
  );
});

describe("a title that spells the client's own part number, whatever its spaces", () => {
  // Newegg sells it under a brand nobody knows, with no barcode (2026-12-25).
  const BLINK = {
    brand: "Saramonic",
    productName: "**BLINK 500 B2 PROX MIC S",
    partNumber: "BLINK500PROXB2",
  };
  const TITLE =
    "Blink 500 Pro X B2 Wireless Microphone for iPhone, 2-Person Clip-On, Black";
  const listed = (title = TITLE, over: Partial<ParsedCandidate> = {}) =>
    card("B0BLINK500", title, {
      brand: "LORDWORLD",
      model: "26-7CXY27-180",
      ...over,
    });
  const at = (
    listing: ParsedCandidate,
    over: Partial<ResolveRequest> = {},
    says = NO_BARCODE,
    adapter: RetailerAdapter = amazonAdapter,
  ) =>
    resolve(
      { ...BLINK, ...over },
      {
        searches: { [over.partNumber ?? BLINK.partNumber]: [listing] },
        pages: { B0BLINK500: says },
      },
      { adapter: { ...adapter, hosts: amazonAdapter.hosts } },
    );

  it.each([amazonAdapter, bestbuyAdapter, bhAdapter, neweggAdapter])(
    "🔑 goes to a person, at $slug",
    async (adapter) => {
      const { r } = await at(listed(), {}, NO_BARCODE, adapter);
      expect(r).toMatchObject({
        outcome: "unverifiable",
        failure: null,
        match: {
          itemId: "B0BLINK500",
          retailerBarcode: null,
          unverifiableReason: SUB_BRAND_REASON,
        },
      });
    },
  );

  it("🔑 is matched by part number where the brand is not another", async () => {
    for (const [brand, item] of [
      ["Saramonic", {}],
      ["LORDWORLD", { brand: null }],
    ] as const) {
      const { r } = await at(listed(TITLE, { brand }), item);
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: {
          itemId: "B0BLINK500",
          unverifiableReason:
            "matched by part number: the page publishes no barcode",
        },
      });
    }
  });

  it.each([
    ["Saramonic", BLINK.partNumber, null],
    ["LORDWORLD", "26-7CXY27-180", SUB_BRAND_REASON],
  ])(
    "🔑 is filed as stating it where its page does too, unless it is another brand's: %s",
    async (brand, model, unverifiableReason) => {
      // Its page is the one more that is opened.
      const says = page(null, { model: BLINK.partNumber });
      const { r } = await at(listed(TITLE, { brand }), {}, says, bhAdapter);
      expect(r.match).toMatchObject({ model, unverifiableReason });
    },
  );

  it.each([
    "with Charging Case and Accessories, Black",
    "with Accessories",
    "& Accessories",
  ])("🔑 goes to a person where it comes with some: %s", async (sold) => {
    const title = `Blink 500 Pro X B2 Wireless Microphone ${sold}`;
    const { r } = await at(listed(title));
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0BLINK500", unverifiableReason: SUB_BRAND_REASON },
    });
  });

  it("🔑 says where the page shows only the seller's own code", async () => {
    const sellers = { isFirstParty: false, sellerName: "TechDen" };
    const says = page("482819823528");
    const { r } = await at(listed(TITLE, sellers), {}, says, neweggAdapter);
    expect(r.match).toMatchObject({
      retailerBarcode: null,
      unverifiableReason:
        "matched by part number under another brand: the page shows only the seller's own code",
    });
  });

  it("🔑 comes before one that only looks like the product", async () => {
    const { r } = await resolve(BLINK, {
      searches: {
        [BLINK.partNumber]: [
          card("B0LOOKSIT0", "Saramonic Blink 500 B2 ProX Mic System"),
          listed(),
        ],
      },
      pages: { B0LOOKSIT0: NO_BARCODE, B0BLINK500: NO_BARCODE },
    });
    expect(r.match?.itemId).toBe("B0BLINK500");
  });

  it("is proven where its page publishes the barcode", async () => {
    expect((await at(listed(), {}, page(BARCODE))).r.outcome).toBe("verified");
  });

  it.each<[string, ParsedCandidate, Partial<ResolveRequest>?, ParsedProduct?]>([
    ["its page publishes another barcode", listed(), {}, page(ANOTHER)],
    ["it is second-hand", listed(`${TITLE} (Renewed)`)],
    [
      "that is what it is made for",
      listed("Windscreen for Blink 500 Pro X B2 Microphone"),
    ],
    ["a word goes on", listed("Blink 500 Pro X B25 Wireless Microphone")],
    ["it starts within a word", listed("iBlink 500 Pro X B2 Microphone")],
    ["a word stands between", listed("Blink 500 Pro 2 X B2 Microphone")],
    ["it is an accessory", listed(`${TITLE}, Microphone Accessories`)],
    [
      "it is one worn on a neckband",
      listed("Blink 500 Pro X B2 Neckband Accessory"),
    ],
    [
      "it is a spare part and another",
      listed("Blink 500 Pro X B2 Windscreen and Replacement Clip"),
    ],
    [
      "the part number is under ten characters",
      listed("Blink 500 B Microphone"),
      { partNumber: "BLINK500B" },
    ],
    [
      "it has no digit",
      listed("Blink Pro X Ultra Microphone"),
      { partNumber: "BLINKPROXULTRA" },
    ],
    [
      "it has no letter",
      listed("Microphone 500 2400 1000"),
      { partNumber: "50024001000" },
    ],
    [
      "only another store proved it",
      listed(),
      { partNumber: "SR-9981", knownPartNumbers: ["BLINK500PROXB2"] },
    ],
  ])("🔴 but not where %s", async (_, listing, over, says) => {
    const { r } = await at(listing, over, says);
    expect(r).toMatchObject({
      outcome: "not-found",
      match: null,
      failure: null,
    });
  });
});

describe("a spare part whose title states the product's own part number", () => {
  const at = async (
    title: string,
    item: Partial<ResolveRequest>,
    adapter: RetailerAdapter = amazonAdapter,
  ) => {
    const { r } = await resolve(
      item,
      {
        searches: {
          [`${item.brand} ${item.partNumber}`]: [card("B0SPARE000", title)],
        },
        pages: { B0SPARE000: NO_BARCODE },
      },
      { adapter: { ...adapter, hosts: amazonAdapter.hosts } },
    );
    return r;
  };
  const LOQ = {
    brand: "Lenovo",
    partNumber: "83JE01E2US",
    productName: "LOQ 13650HX/16/1/15/H",
  };
  const PADS = "Ear Pads Cushions Replacement RZ04-04730200-R";
  const KITTY = {
    brand: "Razer",
    partNumber: "RZ04-04730200-R",
    productName: "KRAKEN KITTY V2 USB QRTZ",
  };

  it.each([
    [
      "a laptop's screen, at Amazon",
      amazonAdapter,
      "Vaxson LCD Screen Replacement 83JE01E2US 15.6 144Hz Display Panel",
      LOQ,
    ],
    [
      "a headset's ear pads, at Newegg",
      neweggAdapter,
      `${PADS} Headset Accessory`,
      KITTY,
    ],
    ["the same, called a replacement alone", neweggAdapter, PADS, KITTY],
    [
      "the same, called an accessory alone",
      neweggAdapter,
      "Ear Pads Cushions RZ04-04730200-R Headset Accessory",
      KITTY,
    ],
  ])("🔴 is not carried: %s", async (_, adapter, title, item) => {
    expect(await at(title, item, adapter)).toMatchObject({
      outcome: "not-found",
      match: null,
      failure: null,
    });
  });

  it.each([
    ["the client's", { productName: "KITTY REPLACEMENT PADS" }],
    ["another store's", { knownName: "Razer Replacement Ear Pads" }],
  ])("🔑 but is where %s name of the item says it is one", async (_, over) => {
    expect(await at(PADS, { ...KITTY, ...over })).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0SPARE000" },
    });
  });
});

describe("a listing under no brand, holding the whole name another store proved", () => {
  // Newegg sells it as "Generic Brand", with no barcode (2026-12-25).
  const KITTY = {
    brand: "Razer",
    productName: "KRAKEN KITTY V2 USB QRTZ",
    partNumber: "RZ04-04730200-R",
    knownName:
      "Razer Kraken Kitty V2 USB Wired Headset, Chroma RGB Kitty Ears, Pink",
  };
  const TITLE =
    "Kraken Kitty V2 USB Wired Headset, Chroma RGB Kitty Ears, Pink | 7.1 Sound";
  const listed = (over: Partial<ParsedCandidate> = {}) =>
    card("B0KITTY000", TITLE, { brand: "Generic Brand", ...over });
  const at = (
    listings: readonly ParsedCandidate[],
    over: Partial<ResolveRequest> = {},
    pages: Store["pages"] = { B0KITTY000: NO_BARCODE },
    more: Parameters<typeof resolve>[2] = {},
  ) =>
    resolve(
      { ...KITTY, ...over },
      {
        searches: { [over.partNumber ?? KITTY.partNumber]: listings },
        pages,
      },
      more,
    );

  it.each([null, "", "-", "Generic", "Generic Brand", "UNBRANDED"])(
    "🔑 goes to a person under the brand %j",
    async (brand) => {
      const { r } = await at([listed({ brand })]);
      expect(r).toMatchObject({
        outcome: "unverifiable",
        failure: null,
        match: {
          itemId: "B0KITTY000",
          retailerBarcode: null,
          unverifiableReason:
            "matched by another store's name only, under no brand: the page publishes no barcode",
        },
      });
    },
  );

  it("🔑 where the client names no brand either", async () => {
    // Its name's "Razer" is then a word to hold.
    const title = `${TITLE}, Razer`;
    const { r } = await at([listed({ title })], { brand: null });
    expect(r.outcome).toBe("unverifiable");
    expect((await at([listed()], { brand: null })).r.outcome).toBe("not-found");
  });

  it("is proven where its page publishes the barcode", async () => {
    const proves = { B0KITTY000: page(BARCODE) };
    expect((await at([listed()], {}, proves)).r.outcome).toBe("verified");
  });

  it.each<[string, Partial<ParsedCandidate>, Partial<ResolveRequest>?]>([
    ["another brand is stated", { brand: "LORDWORLD" }],
    ["a brand only starts so", { brand: "Generic Power Tools" }],
    ["one word is not in its title", { title: TITLE.replace("Chroma ", "") }],
    ["it is past what is read of a title", { title: " ".repeat(512) + TITLE }],
    [
      "only the client's own name has them all",
      {},
      { productName: KITTY.knownName, knownName: null },
    ],
    [
      "the name has four words to hold",
      {},
      { knownName: "Razer Kraken Kitty V2 USB Pink" },
    ],
    [
      "none of them has a digit",
      {},
      { knownName: "Razer Kraken Kitty USB Wired Headset, Chroma RGB" },
    ],
    ["it states another part number", { model: "HP-9999X" }],
    ["that is what it is made for", { title: `Case for ${TITLE}` }],
    [
      "it is an accessory",
      { title: TITLE.replace("Ears, Pink", "Ears Accessory, Pink") },
    ],
    ["it is second-hand", { secondHand: true }],
  ])("🔴 but not where %s", async (_, over, item) => {
    const { r } = await at([listed(over)], item);
    expect(r).toMatchObject({
      outcome: "not-found",
      match: null,
      failure: null,
    });
  });

  it("🔑 and where its title says accessory of anything else", async () => {
    const { r } = await at([listed({ title: `${TITLE}, Gaming Accessory` })]);
    expect(r.outcome).toBe("unverifiable");
  });

  it("🔴 nor where its page publishes another barcode", async () => {
    const { r } = await at([listed()], {}, { B0KITTY000: page(ANOTHER) });
    expect(r.outcome).toBe("not-found");
  });

  it("🔴 comes after one of the item's brand, whose page is opened first", async () => {
    const branded = card("B0BRANDED0", "Razer Kraken Kitty V2 USB Headset");
    const pages = { B0KITTY000: NO_BARCODE, B0BRANDED0: NO_BARCODE };
    const both = [listed(), branded];
    expect((await at(both, {}, pages)).r.match?.itemId).toBe("B0BRANDED0");
  });

  it("🔴 nor in place of one with the client's part number, under its seller's own barcode", async () => {
    const sold = { isFirstParty: false, sellerName: "Plush Joyhip" };
    const stating = card("B0STATING0", "Razer Kraken RZ04-0473", sold);
    const { r } = await at(
      [listed(sold), stating],
      { partNumber: "RZ04-0473" },
      { B0KITTY000: NO_BARCODE, B0STATING0: page("482819823528") },
      { adapter: { ...neweggAdapter, hosts: amazonAdapter.hosts } },
    );
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: "B0STATING0" },
    });
  });

  it("🔴 nor in place of any unconfirmed listing, one under a maker's own kind of barcode too", async () => {
    // The seller's own barcode, bought and valid.
    const stating = "Razer Kraken Kitty Headset RZ04-04730200-R Quartz";
    const both = [card("B0STATING0", stating), listed()];
    const pages = { B0KITTY000: NO_BARCODE, B0STATING0: page("810084694435") };
    const { r } = await at(both, {}, pages);
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: "B0STATING0", retailerBarcode: "810084694435" },
    });

    // Its page is still opened, and may prove the item instead.
    const proves = { ...pages, B0KITTY000: page(BARCODE) };
    expect((await at(both, {}, proves)).r).toMatchObject({
      outcome: "verified",
      match: { itemId: "B0KITTY000" },
    });
  });

  it("🔑 of two, takes the colour the other store's name states first", async () => {
    const black = card("B0BLACK000", TITLE.replace("Pink", "Black"), {
      brand: "Generic Brand",
    });
    const pages = { B0KITTY000: NO_BARCODE, B0BLACK000: NO_BARCODE };
    const { r } = await at([black, listed()], {}, pages);
    expect(r.match?.itemId).toBe("B0KITTY000");
    expect((await at([black], {}, pages)).r.match?.itemId).toBe("B0BLACK000");
  });
});

describe("a marketplace listing's own model and barcode, at Newegg", () => {
  const NEWEGG: RetailerAdapter = {
    ...neweggAdapter,
    hosts: amazonAdapter.hosts,
  };
  const WYZE: Pair = {
    brand: "Wyze",
    name: "FLOODLIGHT V2 WHITE",
    title:
      "WYZE Floodlight Camera v2, 2K HD Outdoor Security Camera with 2800 Lumens",
    partNumber: "WYZECFL2",
    model: "439558643784",
  };
  const XC5: Pair = {
    brand: "ASUS",
    name: "**XC5 1PK AX3000 WI6 W/MO",
    title:
      "ASUS ZenWiFi AX Hybrid(XC5) AX3000 + MoCA 2.5 Mesh WiFi 6 System (1pk)",
    partNumber: "XC5 (W-1-PK)",
    knownName:
      "ASUS ZenWiFi AX Hybrid(XC5) AX3000 + MoCA 2.5 Mesh WiFi 6 System (1pk)",
    model: "916268491743",
  };
  const SATECHI: Pair = {
    brand: "Satechi",
    name: "SLIM EX WRLS MSE BLACK",
    title: "Satechi Slim EX Wireless Mouse, Bluetooth & 2.4 GHz, Space Black",
    partNumber: "ST-MEXC",
    knownName: "Satechi Slim EX Wireless Mouse (Space Black)",
    model: "AIWU482819823528",
  };
  /** Codes a shop makes up for itself, as Newegg's sellers published them. */
  const IN_STORE = "482819823528";
  const NO_CODE = "Does not apply";
  const soldBy = (
    itemId: string,
    { title, model = null }: { title: string; model?: string | null },
    isFirstParty: boolean | null = false,
  ) => card(itemId, title, { model, isFirstParty, sellerName: "A seller" });
  /** The item, its part number answered with these listings. */
  const at = (
    pair: Pair,
    listings: readonly ParsedCandidate[],
    store: Omit<Store, "searches">,
    how: Parameters<typeof resolve>[2] = {},
  ) =>
    resolve(
      itemOf(pair),
      {
        searches: { [pair.partNumber]: listings },
        ...store,
      },
      { adapter: NEWEGG, ...how },
    );
  const NOT_FOUND = { outcome: "not-found", match: null, failure: null };

  it.each([WYZE, XC5, { ...XC5, model: "CLOLB0CPQXK86B" }])(
    "🔑 $brand, under a model its title does not state ($model), goes to a person",
    async (pair) => {
      const { r } = await at(pair, [soldBy("B0LOOKSIT0", pair)], {
        pages: { B0LOOKSIT0: NO_BARCODE },
      });
      expect(r).toMatchObject({
        outcome: "unverifiable",
        failure: null,
        match: {
          itemId: "B0LOOKSIT0",
          retailerBarcode: null,
          unverifiableReason: LOOK_ALIKE_REASON,
        },
      });
    },
  );

  it.each<[string, Partial<Pair>, boolean | null]>([
    [
      "a model its title states",
      { title: `${WYZE.title} 4395-58643784` },
      false,
    ],
    ["the store's own listing", {}, true],
    ["a listing nobody says who sells", {}, null],
  ])("🔴 %s still names another product", async (_, over, isFirstParty) => {
    const { r } = await at(
      WYZE,
      [soldBy("B0LOOKSIT0", { ...WYZE, ...over }, isFirstParty)],
      { pages: { B0LOOKSIT0: NO_BARCODE } },
    );
    expect(r).toMatchObject(NOT_FOUND);
  });

  it.each([
    ["a shop's own number", IN_STORE],
    ["a number with a wrong check digit", "572734132878"],
  ])("🔑 publishing only %s, goes to a person and says so", async (_, code) => {
    const { r } = await at(SATECHI, [soldBy("B0LOOKSIT0", SATECHI)], {
      pages: { B0LOOKSIT0: page(code) },
    });
    expect(r).toMatchObject({
      outcome: "unverifiable",
      failure: null,
      match: {
        itemId: "B0LOOKSIT0",
        // The gateway reads a barcode here as one that was compared.
        retailerBarcode: null,
        unverifiableReason: SELLERS_CODE_REASON,
      },
    });
  });

  it("🔑 publishing words for a barcode, publishes none", async () => {
    for (const title of [SATECHI.title, `${SATECHI.title} ST-MEXC`]) {
      const { r } = await at(SATECHI, [soldBy("B0LOOKSIT0", { title })], {
        pages: { B0LOOKSIT0: page(NO_CODE) },
      });
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: { retailerBarcode: null, unverifiableReason: LOOK_ALIKE_REASON },
      });
    }
  });

  it.each<[string, ParsedProduct, boolean | null]>([
    ["another product's barcode", page(ANOTHER), false],
    ["it twice in one field", page(`${ANOTHER} 0${ANOTHER}`), false],
    ["one of each", page(IN_STORE, { additionalBarcodes: [ANOTHER] }), false],
    ["a shop's own number on the store's own listing", page(IN_STORE), true],
  ])("🔴 publishing %s, is not carried", async (_, says, isFirstParty) => {
    const { r } = await at(
      SATECHI,
      [soldBy("B0LOOKSIT0", SATECHI, isFirstParty)],
      { pages: { B0LOOKSIT0: says } },
    );
    expect(r).toMatchObject(NOT_FOUND);
  });

  it.each([amazonAdapter, bestbuyAdapter, bhAdapter])(
    "🔴 at $slug neither changes anything",
    async (other) => {
      const adapter = { ...other, hosts: amazonAdapter.hosts };
      const noModel = { title: SATECHI.title };
      for (const [pair, listing, says] of [
        [WYZE, WYZE, NO_BARCODE],
        [SATECHI, noModel, page(IN_STORE)],
        [SATECHI, noModel, page(NO_CODE)],
      ] as const) {
        const { r } = await at(
          pair,
          [soldBy("B0LOOKSIT0", listing)],
          { pages: { B0LOOKSIT0: says } },
          { adapter },
        );
        expect(r).toMatchObject(NOT_FOUND);
      }
    },
  );

  describe("comes after every listing nothing is said against", () => {
    const SELLERS = soldBy("B0SELLERS0", { title: SATECHI.title });
    const CLEAN = soldBy("B0CLEAN000", { title: `${SATECHI.title}, Quiet` });
    const run = (store: Omit<Store, "searches">, listings = [SELLERS, CLEAN]) =>
      at(SATECHI, listings, {
        ...store,
        pages: { B0SELLERS0: page(IN_STORE), ...store.pages },
      });

    it.each<[string, string | null, ParsedProduct]>([
      ["barcode", null, page(IN_STORE)],
      ["model", "AIWU482819823528", NO_BARCODE],
    ])(
      "🔴 a seller's own %s leaves the one page more to it, and it proves the item",
      async (_, model, says) => {
        const { r } = await run(
          { pages: { B0SELLERS0: says, B0CLEAN000: page(BARCODE) } },
          [{ ...SELLERS, model }, CLEAN],
        );
        expect(r.outcome).toBe("verified");
        expect(r.match?.itemId).toBe("B0CLEAN000");
      },
    );
    it("🔴 and unread, it is still a failure", async () => {
      const { r } = await run({ unread: ["B0CLEAN000"] });
      expect(r.outcome).toBe("not-found");
      expect(r.failure).toMatch(/could not be read/);
    });
    it.each<[string, Omit<Store, "searches">]>([
      ["another product's", {}],
      ["no longer sold", { gone: ["B0CLEAN000"] }],
    ])("🔑 ruled out as %s, it leaves the seller's", async (_, store) => {
      const { r, asked } = await run(store);
      expect(asked).toContain("B0CLEAN000");
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: {
          itemId: "B0SELLERS0",
          unverifiableReason: SELLERS_CODE_REASON,
        },
      });
    });
    it("🔴 read, it is the one, whichever holds more of the name", async () => {
      const { r } = await run({ pages: { B0CLEAN000: NO_BARCODE } }, [
        SELLERS,
        // Not "Space": three of the four words.
        { ...CLEAN, title: "Satechi Slim EX Wireless Mouse" },
      ]);
      expect(r.match).toMatchObject({
        itemId: "B0CLEAN000",
        unverifiableReason: LOOK_ALIKE_REASON,
      });
    });
    it("🔴 with one read, no page is opened for a second", async () => {
      // Ranked behind, and holding more of the name.
      const read = { ...SELLERS, title: "Satechi Slim EX Wireless Mouse" };
      const second = { ...SELLERS, itemId: "2", url: `${SELLERS.url}2` };
      // Found by another store's part number, which has two pages of its own.
      const { r, asked } = await resolve(
        { ...itemOf(SATECHI), knownPartNumbers: ["ST-MEXCK"] },
        {
          searches: {
            "ST-MEXCK": [
              card("B0LAMP0000", "Desk Lamp"),
              read,
              { ...second, brand: null, model: "C7CC-SY-101605" },
            ],
          },
          pages: { B0SELLERS0: page(IN_STORE) },
        },
        { adapter: NEWEGG },
      );
      expect(r.match?.itemId).toBe("B0SELLERS0");
      expect(r.probes).toBe(2);
      expect(asked).not.toContain("B0SELLERS02");
    });
  });

  it("🔑 is opened again where an earlier item read the seller's code", async () => {
    const memory = createProbeMemory();
    memory.remember("B0LOOKSIT0", [IN_STORE]);
    const { r, requests } = await at(
      SATECHI,
      [
        card("B0OTHER001", `Satechi ${SATECHI.name}`),
        soldBy("B0LOOKSIT0", SATECHI),
      ],
      { pages: { B0LOOKSIT0: page(IN_STORE) } },
      { memory },
    );
    expect(r.match?.itemId).toBe("B0LOOKSIT0");
    expect(r.requests).toBe(requests());
  });

  it("🔑 takes the place of one publishing another product's barcode", async () => {
    const { r } = await at(
      SATECHI,
      [
        soldBy("B0PARTNO00", {
          title: `Satechi Stand ${SATECHI.partNumber}`,
        }),
        soldBy("B0LOOKSIT0", SATECHI),
      ],
      { pages: { B0LOOKSIT0: page(IN_STORE) } },
    );
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0LOOKSIT0", unverifiableReason: SELLERS_CODE_REASON },
    });
  });

  describe("beside a listing with the client's own part number", () => {
    const SELLERS = soldBy("B0SELLERS0", SATECHI);
    const NAMED_BY_PART = soldBy("B0PARTNO00", {
      title: SATECHI.title,
      model: SATECHI.partNumber,
    });

    it("🔴 leaves one nobody could read to the run's retry, which proves it", async () => {
      const { asked, fetcher, adapter } = answeringAs(
        {
          searches: { [SATECHI.partNumber]: [NAMED_BY_PART, SELLERS] },
          pages: { B0PARTNO00: page(BARCODE), B0SELLERS0: NO_BARCODE },
          unreadOnce: ["B0PARTNO00"],
        },
        NEWEGG,
      );
      const runDir = mkdtempSync(path.join(tmpdir(), "sellers-own-codes-"));
      const [r] = await runList(
        [{ barcode: BARCODE, clientSku: "1", ...itemOf(SATECHI) }],
        adapter,
        fetcher,
        { ...RUN_DEFAULTS, clientCatalogueUrlTemplate: null, runDir },
      );
      rmSync(runDir, { recursive: true, force: true });
      expect(r).toMatchObject({
        outcome: "verified",
        match: { itemId: "B0PARTNO00", retailerBarcode: BARCODE },
      });
      expect(asked.filter((id) => id === "B0PARTNO00")).toHaveLength(2);
    });

    it("🔴 never takes the place of one publishing another barcode", async () => {
      const { r } = await at(SATECHI, [NAMED_BY_PART, SELLERS], {
        pages: { B0SELLERS0: NO_BARCODE },
      });
      expect(r).toMatchObject({
        outcome: "unconfirmed",
        match: { itemId: "B0PARTNO00", retailerBarcode: ANOTHER },
      });
    });

    it.each<[string, readonly ParsedCandidate[], ParsedProduct]>([
      ["alone", [], NO_BARCODE],
      ["beside a seller's own model", [SELLERS], NO_BARCODE],
      [
        "beside another seller's own barcode",
        [{ ...SELLERS, model: null }],
        page(IN_STORE),
      ],
    ])(
      "🔴 nor of one with only its own seller's barcode, %s",
      async (_, others, says) => {
        const { r } = await at(
          SATECHI,
          [
            // Fewer of the name's words than the other holds.
            soldBy("B0PARTNO00", { title: "Satechi Slim EX Mouse ST-MEXC" }),
            ...others,
          ],
          { pages: { B0PARTNO00: page(IN_STORE), B0SELLERS0: says } },
        );
        expect(r).toMatchObject({
          outcome: "unconfirmed",
          match: { itemId: "B0PARTNO00", retailerBarcode: IN_STORE },
        });
      },
    );

    it("🔑 which gives way to one nothing is said against", async () => {
      const { r } = await at(
        SATECHI,
        [
          soldBy("B0PARTNO00", { title: "Satechi Slim EX Mouse ST-MEXC" }),
          SELLERS,
          soldBy("B0CLEAN000", { title: SATECHI.title }),
        ],
        {
          pages: {
            B0PARTNO00: page(IN_STORE),
            B0SELLERS0: NO_BARCODE,
            B0CLEAN000: NO_BARCODE,
          },
        },
      );
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: { itemId: "B0CLEAN000" },
      });
    });
  });
});
