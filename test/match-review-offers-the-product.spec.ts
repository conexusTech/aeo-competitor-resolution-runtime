import { describe, expect, it } from "vitest";

import { amazonAdapter } from "../src/adapters/amazon.js";
import { bestbuyAdapter } from "../src/adapters/bestbuy.js";
import { neweggAdapter } from "../src/adapters/newegg.js";
import type {
  ParsedCandidate,
  ParsedProduct,
  RetailerAdapter,
} from "../src/adapters/types.js";
import {
  FetchFailed,
  type Fetcher,
  type FetchResult,
} from "../src/fetcher/types.js";
import {
  couldBeTheProduct,
  hasPartNumberEvidence,
  isAnotherModel,
  namesThePartNumber,
  scoreBreakdown,
} from "../src/ranking.js";
import {
  createProbeMemory,
  DEFAULT_OPTIONS,
  resolveItem,
  type ResolveRequest,
} from "../src/resolve.js";

/**
 * 🔴 **Match Review was offered listings that are plainly another product**: a
 * surveillance camera for a phone mount, a Disney mug for a mouse bungee, a
 * laptop's replacement screen for the laptop. The cases are production's, from
 * the 300-product sample of 2026-12-24.
 */
type Case = readonly [
  brand: string | null,
  partNumber: string,
  name: string,
  title: string,
  model: string | null,
];

const ANOTHER_PRODUCT: readonly Case[] = [
  [
    "NETGEAR",
    "CM2000-100NAS",
    "**NHAWK 2.5GBPS CABL MODE",
    "SMC CBL-NTWK-0688 Single-Mode Duplex Network Cable With LC Connector 3M",
    "TGM-CBL-NTWK-0688",
  ],
  [
    "Joby",
    "JB01752",
    "**GRPTGHT MNT F/MAGSAFE",
    "JOBY Wavo Boom Arm, Professional Boom Microphone Arm for Streamers and Podcasters, Silent Boom Arm, Cup and Headphones Holder, Table Clamp, Hidden Cable Chanel for Cable Management, Black",
    "GUHDB0BMFZ4KR6",
  ],
  [
    "Gator Frameworks",
    "GFW-MIC-CLMPBM1",
    '16" CLAMP-ON MINI BOOM',
    "Gator Frameworks Lightweight Tripod Mic Stand Bundle with Single Section Boom (GFW-MIC-1500) and Samson MB1 Mini Boom Stand",
    "GUHDB0D2CK8V47",
  ],
  [
    "BTI",
    "HP-250G4X3",
    "BTI 10.8V 2800MAH HP",
    "BatPower 120W DC Car Laptop Charger, Vehicle Auto Power Adapter DC 12V-24V Input Compatible with HP Laptops, Portable Car Notebook Charger",
    "AJM-C8JM0C2461",
  ],
  [
    "Scosche Industries",
    "0266MMV-RP",
    "MAGICMOUNT SELECT VENT",
    "AXIS M1135-E Mk II Box Camera, Outdoor-ready 2 MP surveillance camera | 02485-001",
    "02485-001",
  ],
  [
    "Audio-Technica",
    "ATH-S220BTBK",
    "ATH-S220 WRLS BT HDPH BLK",
    "Audio-Technica ATH-M50xSTS-WL Wireless Headset",
    null,
  ],
  [
    "Bambu Lab",
    "SL006",
    "LASER UPGRADE KIT H2D",
    "Bauer SL006 Replacement Keys: 2 Keys",
    "SL006",
  ],
  [
    "SmallRig",
    "3986",
    "UNIVERSAL TRIPOD DOLLY",
    'Sponsored Ad - Auveco # 3986 SAE Flat Washer 1/4" Bolt Size 9/32" Inside Diameter 5/8" O.D. Qty 100.',
    "3986",
  ],
  [
    "Lenovo",
    "83UR0084US",
    "IPS3I CU7355/24/1/15/H",
    'Laptop Screen Replacement for Lenovo 83UR0084US 15.3" WUXGA 60Hz Non-Touch',
    null,
  ],
  [
    "Lenovo",
    "83F500M6US",
    "LP7I CU9290HX/64/2/16/H",
    "Laptop Screws KIT for Lenovo Legion Pro 7 16IAX10H 83F5 83F500M6US",
    null,
  ],
  [
    "Lenovo",
    "83DR000TUS",
    "**IP5 8645HS/16/1/14/HT",
    'Replacement for Lenovo IdeaPad 5 14" 2-in-1 Gen 9 5-14AHP9 14IRU9 Type 83DT 83DR 83DR000TUS WUXGA 1920x1200 IPS 30Pin Laptop LCD Touch Screen Digitizer Assembly Bezel Panel Non-OLED',
    null,
  ],
  [
    "Lenovo",
    "21HHS1EM00",
    "**TP T16 1335U/16/1/16/P",
    'New KrystalPix LCD Display FITS- Replacement LCD for Lenovo ThinkPad T16 Gen 2 21HHS1EM00-N 16" FHD+ 1920x1200 LCD LED Screen (Non-Touch) 30 pins Panel Display 21HHS1EM00N',
    null,
  ],
  [
    "Dell",
    "LDB16250-9113BL",
    "DB16250 CU9288V/32/2/16/H",
    'Replacement LCD for Dell 16 Plus DB16250 LDB16250-9113BL LCD LED Screen 16" 2.5K 2560x1600 Non-Touch 40 pins eDP 120hz Display New',
    "LDB16250-9113BL LCD",
  ],
  [
    "Feelworld",
    "POE20X",
    "20X POE PTZ CAM",
    "Remote Control for Feelworld USB10X POE20X NDI20X UHD4K12X AI HD Video Conference PTZ Camera",
    null,
  ],
  [
    "Lenovo",
    "83RU0005US",
    "LP7 9955HX3D/64/2/16/H",
    'Laptop OLED Screen Replacement for Legion Pro 5 16AFR10 83F2 and Legion Pro 7 16AFR10H 83RU 16" WQXGA 2.5K 240Hz Non-Touch (83RU0005US)',
    null,
  ],
  [
    "beyerdynamic",
    "1003225",
    "AVENTHO Y WRLS HP PEACH",
    "Replacement for USHIO 1003225 Light Bulb by Technical Precision",
    "1003225",
  ],
  [
    "Lenovo",
    "21SK00FVUS",
    "TB16 CU5225U/16/1/16T/P",
    'Laptop Screen Replacement for Lenovo 21SK00FVUS 16" WUXGA 60Hz On-Cell Touch',
    null,
  ],
  [
    "SteelSeries",
    "60090",
    "MOUSE BUNGEE BLACK",
    "Geeki Tikis Disney The Haunted Mansion Ezra Ceramic Mug | Holds 12 Ounces - Green",
    "60090",
  ],
  // Another model of the family the part number is in, stating its own.
  [
    "Zotac",
    "ZT-B50800J2-10P",
    "RTX5080 SOLID CORE OC 16G",
    "ZOTAC - GeForce RTX 5090 SOLID OC 32GB GDDR7 Graphics Card, 2422 MHz, IceStorm 3.0 Cooling, DLSS 4, 8K, 3X DP 2.1, HDMI 2.1 - Black",
    "ZT-B50900J-10P",
  ],
  [
    "Alienware",
    "DACT1250-7663BL",
    "ACT1250 CU7265F/32/1/560T",
    "Alienware Aurora Gaming Desktop ACT1250 - Intel Core Ultra 9 285 Processor, Liquid Cooled, NVIDIA GeForce RTX 5080, 32GB DDR5 RAM, 1TB SSD, 1000W Platinum Rated PSU, Win 11 Home - Clear Panel",
    "DACT1250-9575BLK-PUS",
  ],
  [
    "Sapphire Technology",
    "11348-12-20G",
    "RX9070XT VALOR MORTIS 16G",
    "SAPPHIRE PULSE Radeon RX 9070 XT Graphics Card 11348-03-20G",
    "11348-03-20G",
  ],
  [
    "Sandisk",
    "SDSQXWG32GANCMA",
    "**32GB EXTREME+ MSDHC W/A",
    "SanDisk SDSQXCY-128G-GN6MA DCM 128GB 8p MSDXC r170MB/s w90MB/s Class 10 UHS-I U3 A2 V30 SanDisk Extreme Pro Micro Secure Digital Extended Capacity Card w/ Adapter Retail",
    "SDSQXCY-128G-GN6MA",
  ],
  [
    "WD",
    "WDBTBU0060BBL-W",
    "6TB MYPSPT USBC BLUE",
    "WD 6TB My Passport Portable Storage External Hard Drive USB-C Black (WDBTBU0060BBK-WESN)",
    "WDBTBU0060BBK-WESN",
  ],
  [
    "Phanteks",
    "PH-ES620PC_BK03",
    "ENTHOO PRO 2 SERVER V2 CL",
    "Phanteks - Enthoo Pro series PH-ES614PC_BK Black Steel / Plastic ATX Full Tower Computer Case (non-power supply cover) - Black",
    "PH-ES614PC_BK",
  ],
  [
    "Logitech G",
    "988-000104",
    "**YETI MIC WHITEOUT",
    "Blue Microphones - Yeti USB Microphone Bundle with Headphones and Pop Filter - 988-000101-K4",
    "988-000101-K4",
  ],
  [
    "Bitspower",
    "BP-MBWP-C89",
    "16MM FITTING MATT BLK",
    'Bitspower G1/4" Advanced Multi-Link Fitting, for 16mm OD Rigid Tubing, Matte Black, 4-pack',
    "BP-MBEMLA16-4P",
  ],
];

const COULD_BE: readonly Case[] = [
  [
    "Audio-Technica",
    "ATH-GL3BK",
    "ATH-GL3 CLOSED-BACK",
    "ATH-GL3 Gaming Headset, Airtight Type, PC, PS4, PS5, Switch, Xbox One, Removable Microphone, 0.1 inch (3.5 mm) Stereo 4, Ultra Mini Plug, ATH-GL3 BK",
    "ATH-GL3BK",
  ],
  [
    "Minisforum",
    "UM890 PRO",
    "**UM890 PC 8945HS/16/512/",
    "MINISFORUM UM890 Pro Mini PC AMD Ryzen 9 8945HS(8C/16T, up to 5.2GHz) 32GB DDR5 2TB PCIe4.0 SSD, 2xUSB4(PD 8K)|1xHDMI|1xDP Four Outputs, 2x RJ45, BT5.2 4xUSB3.2 AMD Radeon 780M Graphics Micro Computer",
    null,
  ],
  [
    "maono",
    "E2 GEN2",
    "E2 GEN2 AUDIO MIXER",
    "MAONO USB XLR Condenser Microphone with Audio Interface: PC Computer Podcast Cardioid Metal Mic Kit for Recording, Studio, Singing, YouTube (A04 Gen2 White+E2 Gen2)",
    null,
  ],
  [
    "Alphacool",
    "13893",
    "APEX 1 CPU BLOCK",
    "Alphacool Apex 1 CPU Cooler - AM5 (13893)",
    null,
  ],
  [
    "KLEVV",
    "K02TBM2SP0-G56",
    "G560 2TB GEN5 SSD",
    "Genuine G560 2TB M.2 2280 NVMe PCIe Gen5x4 Internal SSD Heatsink Included, up to 14000MB/s with DRAM Cache (K02TBM2SP0-G56)",
    null,
  ],
  [
    "Wyze",
    "WBAT2",
    "REMOVABLE BATTERY PACK",
    "Removable Battery Pack",
    "WBAT2",
  ],
  [
    "ProMaster",
    "1716",
    "3N1 DIGITAL EXPOSURE SET",
    "ProMaster 3-in-1 Pocket Digital Exposure Set, (Model 1716)",
    "1716",
  ],
  [
    null,
    "ZORNHER  ZH980",
    "ZORNHER ZH980 BK",
    "ZORNHER ZH980 Mechanical Keyboard Wireless,95% Creamy Keyboard",
    "ZORNHER ZH980",
  ],
  [
    null,
    "AMS-H200",
    "H200 32 OHM MNT HDPH",
    "ADAM Audio H200 Closed-Back Studio Headphones",
    "AMS-H200",
  ],
  [
    null,
    "GL-BE9300",
    "TRI-BAND WI-FI 7 ROUTER",
    "GL.iNet GL-BE9300 Flint 3 Tri-Band Wi-Fi 7 Router 5 x 2.5G VPN Router",
    "GL-BE9300",
  ],
  [
    "Samsung",
    "SM-A075MZGDGTO",
    "SAMSUNG A07 64GB GREEN",
    'Samsung Galaxy A07 4G Ai (Compatible only with T-Mobile Mint Tello & Global) (64GB + 4GB) Unlocked SM-A075/DS Dual Sim Warranty Latin America 6.7" 50MP Dual Cam (Green SM-A075MZGDGTO)',
    null,
  ],
  [
    "Fuji",
    "16806262",
    "**INSTAX MINI 12 GRN",
    "Fujifilm Instax Mini 12 Instant Camera - Mint Green",
    "16806262",
  ],
  [
    "Keychron",
    "M6S-A23",
    "KEYCHRON M6S 8K ULTR BK",
    "Keychron M6 8K Wireless Gaming Mouse, 2.4G/Bluetooth/Wired, PixArt 3950 Sensor, 8000Hz Polling, Silent Clicks, 5 On-Board Memory Profiles for Plug & Play, Programmable for Mac/Win/Linux – Black",
    "M6S-A23",
  ],
  [
    "Zoom",
    "ZV3",
    "**V3 VOCAL PROCESSOR",
    "Bundle - Zoom - V3 Vocal Processor and Effects Pedal with 4 AA Batteries and Accessories (10 Items)",
    "ZV3-AG2-3",
  ],
  [
    "Razer",
    "RZ01-03600100-R",
    "NAGA V2 HYPRSPD GMG BLK",
    "Razer Naga V2 HyperSpeed Wireless Mouse",
    "RZ01-03600100-R3U1",
  ],
  [
    "TP-LINK",
    "ARCHER T4U",
    "T4U AC1300 DB USB ADAP",
    "TP-Link Archer T4U Plus AC1300 Wireless USB Adapter",
    "ARCHER T4U PLUS",
  ],
  [
    "Joby",
    "JB01752",
    "**GRPTGHT MNT F/MAGSAFE",
    "JOBY GripTight Tripod Mount for MagSafe",
    "JB01752",
  ],
  [
    "Bitspower",
    "BP-WTP-CT",
    "TEMP SENSOR SLV",
    'Bitspower G1/4" Temperature Sensor Stop Fitting, Silver Shining',
    "BP-WTP-CT",
  ],
];

const card = (
  itemId: string,
  title: string,
  over: Partial<ParsedCandidate> = {},
): ParsedCandidate => ({
  itemId,
  url: `https://www.amazon.com/dp/${itemId}`,
  title,
  brand: null,
  model: null,
  priceCents: 1999,
  inStock: true,
  isFirstParty: null,
  sellerName: null,
  imageUrl: null,
  partialMatch: false,
  ...over,
});

const DEATHADDER = [
  "Razer",
  "RZ01-04640100-R",
  "DEATHADDER V3 GMG MSE BLK",
] as const;
const MOUSE = card(
  "B0MOUSE000",
  "Razer DeathAdder V3 Wired Gaming Mouse, 8Khz, 59g, Black",
);

const LG_C4: Case = [
  "LG",
  "OLED55C4AUA",
  '55" LG OLED C4 AUA - R',
  'LG - 55" Class C4 Series OLED evo 4K UHD Smart webOS TV (2024)',
  "OLED55C4PUA",
];
const LAUNCHKEY_61: Case = [
  "Novation",
  "LAUNCHKEY49MK4",
  "LAUNCHKEY 49 MK4",
  "Novation Launchkey 61 MK4 USB MIDI Keyboard Controller (61 Keys)",
  "LAUNCHKEY-61-MK4",
];

const offer = (
  [brand, partNumber, name, title, model]: Case,
  {
    knownPartNumbers = [],
    anotherBarcodeSeen = false,
    answeredTheBarcode = false,
    barcode = "735858550444",
  }: {
    knownPartNumbers?: readonly string[];
    anotherBarcodeSeen?: boolean;
    answeredTheBarcode?: boolean;
    barcode?: string;
  } = {},
): Parameters<typeof couldBeTheProduct>[0] => ({
  candidate: card("B0LISTING0", title, { model }),
  model,
  brand,
  names: [name, ""],
  partNumber,
  partNumbers: [partNumber],
  knownPartNumbers,
  anotherBarcodeSeen,
  barcode,
  answeredTheBarcode,
});
const couldBe = (...asked: Parameters<typeof offer>): boolean =>
  couldBeTheProduct(offer(...asked));

describe("what Match Review may be offered", () => {
  it.each(ANOTHER_PRODUCT)("🔴 never, for %s %s %s: %s", (...pair) => {
    expect(couldBe(pair)).toBe(false);
  });
  it.each(COULD_BE)("🔑 still, for %s %s %s: %s", (...pair) => {
    expect(couldBe(pair)).toBe(true);
  });

  it("🔴 never for its size alone: a screen is 14 inches too", () => {
    const title = '14" for Lenovo IdeaPad 5 83DR000TUS LCD Screen';
    const name = "**IP5 8645HS/16/1/14/HT";
    expect(couldBe(["Lenovo", "83DR000TUS", name, title, null])).toBe(false);
  });
  it("🔴 never for a decimal size alone", () => {
    const title = '14.0" for Lenovo IdeaPad 5 83DR000TUS LCD Screen';
    const name = '14.0" 8645HS/16/1';
    expect(couldBe(["Lenovo", "83DR000TUS", name, title, null])).toBe(false);
  });

  it.each<[string, Case]>([
    [
      "🔑 the brand anywhere before for, naming the part number",
      [
        "Ubiquiti",
        "UACC-DOME-FM-B",
        "UACC-DOME-FM-B FLSH MNT",
        "Flush Mount Dome Camera by Ubiquiti",
        "UACC-Dome-FM-B",
      ],
    ],
    [
      "🔑 its own model name, and no part number",
      [...DEATHADDER, MOUSE.title, null],
    ],
    [
      "🔑 its part number for another region",
      [
        "Kensington",
        "K72337US",
        "ORBIT TRACKBALL",
        "Kensington Orbit Optical Trackball",
        "K72337WW",
      ],
    ],
    [
      "🔑 a model holding the part number the client's file cut short",
      [
        "Razer",
        "RZ01-03600100-R",
        "NAGA V2 HS WRLS MSE",
        "Razer Naga HyperSpeed Wireless Mouse",
        "RZ01-03600100-R3U1",
      ],
    ],
    [
      "🔑 its part number in the title, under another model",
      [
        "Zotac",
        "ZT-B50800J2-10P",
        "RTX5080 SOLID CORE OC 16G",
        "ZOTAC GeForce RTX 5080 SOLID CORE ZT-B50800J2-10P",
        "ZT-B50900J-10P",
      ],
    ],
  ])("%s", (_, pair) => {
    expect(couldBe(pair)).toBe(true);
  });

  const RM750 = [
    "Corsair",
    "CP-9020231-NA",
    "**RM750 FM 80+G ATX WHITE",
    "CORSAIR RM750 750W 80 PLUS Gold Fully Modular ATX Power Supply White",
  ] as const;
  it.each<[string, Case]>([
    ["Corsair's -NA as -WW", [...RM750, "CP-9020231-WW"]],
    [
      "Corsair's -WW as -NA",
      [
        "Corsair",
        "CO-9051001-WW",
        "QX120 RGB PWM FAN 1PK BLK",
        "CORSAIR iCUE LINK QX120 RGB 120mm PWM Fan Black",
        "CO-9051001-NA",
      ],
    ],
    [
      "HP's #ABA as #ABB",
      [
        "HP",
        "18H24AA#ABA",
        "HP 230 WRLS KB MSE COMBO",
        "HP 230 Wireless Mouse and Keyboard Combo",
        "18H24AA#ABB",
      ],
    ],
  ])(
    "🔑 its part number for another region is its own, whatever the barcode: %s",
    (_, pair) => {
      expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(true);
    },
  );

  it.each<[string, Case]>([
    [
      "a letter before the region",
      [
        "Shokz",
        "C120-AC-BK-US",
        "OPENCOMM2 UC USB-C BLK",
        "SHOKZ OpenComm2 UC Open-Ear Headset, USB-C Dongle, Noise-Canceling Mic",
        "C120-AN-BK-US",
      ],
    ],
    [
      "a colour, which is no region",
      [RM750[0], "CP-9020231-WT", RM750[2], RM750[3], "CP-9020231-BK"],
    ],
    ["another number of the same region", [...RM750, "CP-9020292-NA"]],
  ])("🔴 but another model is not: %s", (_, pair) => {
    expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(false);
  });

  it.each<[string, Case]>([
    ["LG's C4 under another number", LG_C4],
    [
      "Montech's RX120 PRO under a shorter one",
      [
        "Montech",
        "RX120PROW",
        "RX120 PRO FAN WT 1PK",
        "Montech - RX120 PRO RX120PW 120mm ARGB Fan, 1600PWM - White",
        "RX120PW",
      ],
    ],
  ])(
    "🔑 one whose title holds the model its name states, until its page shows another barcode: %s",
    (_, pair) => {
      expect(couldBe(pair)).toBe(true);
      expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(false);
    },
  );

  it("🔑 a model another store proved, though the client's is another", () => {
    const pair: Case = [
      "KLEVV",
      "K02TBM2SP0-G56",
      "G560 2TB GEN5 SSD",
      "KLEVV CRAS 2TB, M.2 NVMe 2280, PCIe Gen5x4 with Heatsink",
      "K02TBM2SP0-56G",
    ];
    const known = { knownPartNumbers: ["K02TBM2SP0-56G"] };
    expect(couldBe(pair, known)).toBe(true);
    expect(couldBe(pair)).toBe(false);
  });

  it("🔴 never for the start of its part number, under another barcode, where its title lacks a number of the name", () => {
    const names = ["FLOODLIGHT V2 WHITE", "WYZE Floodlight Camera v2, 2K HD"];
    const wyze = (title: string, seen: boolean, called = names): boolean =>
      couldBeTheProduct({
        ...offer(["Wyze", "WYZECFL2", "", title, "WYZECGS"], {
          anotherBarcodeSeen: seen,
        }),
        names: called,
      });
    const OG = "Wyze Cam OG White / 1-Pack - Cameras";
    expect(wyze(OG, true)).toBe(false);
    // Nor with the number there, or none to lack: it names no whole one.
    expect(wyze("Wyze Cam v2 White Cameras", true)).toBe(false);
    expect(wyze(OG, true, ["FLOODLIGHT CAMERA"])).toBe(false);
    // As before: its page unread or silent.
    expect(wyze(OG, false)).toBe(true);
  });

  // Offered in production on 2026-12-25.
  it.each<[string, string, Case]>([
    [
      "a keyboard of 2023 for a mouse bungee",
      "813682023867",
      [
        "SteelSeries",
        "60090",
        "MOUSE BUNGEE BLACK",
        "New SteelSeries Apex Pro TKL 2023 Ed.- Mechanical Gaming Keyboard",
        "SteelSeries Apex Pro TKL 2023 Wired",
      ],
    ],
    [
      "an RTX 8000 for an RTX 5000",
      "618996800018",
      [
        "NVIDIA",
        "14648938",
        "NVIDIA RTX5000 48GB OEM",
        "PNY NVIDIA Quadro RTX 8000 Graphic Card - 48 GB GDDR6",
        "VCQRTX8000-PB",
      ],
    ],
  ])(
    "🔴 never for four digits of its model inside the barcode, five at least: %s",
    (_, barcode, pair) => {
      expect(couldBe(pair, { barcode })).toBe(false);
      const [brand, partNumber, name, title] = pair;
      const five = barcode.slice(4, 9);
      expect(couldBe([brand, partNumber, name, title, five], { barcode })).toBe(
        true,
      );
      // Its evidence is what it was: only the offer needs five.
      const four = offer(pair, { barcode });
      expect(hasPartNumberEvidence({ ...four, queryTokens: [] })).toBe(true);
    },
  );

  it.each<[string, Case]>([
    [
      "one its part number merely holds",
      [
        "Moza",
        "RS072",
        "CM2 RACING DASH",
        "MOZA Racing Quick Release Adapter",
        "RS07",
      ],
    ],
    [
      "the chip without its last letter",
      [
        "Intel",
        "BX80768265KF",
        "INTEL CORE ULTRA 7 265KF",
        "Intel Core Ultra 7 265 20-Core LGA 1851 Processor",
        "BX80768265",
      ],
    ],
    [
      "one with no digit, in pieces",
      [
        "Ubiquiti",
        "UACC-DOME-FM-B",
        "Ubiquiti AI Dome Camera Flush Mount (Black)",
        "Ubiquiti Ceiling Mount for Video Surveillance System - UACC-AI-Theta-CMS",
        "UACC-AI-Theta-CMS",
      ],
    ],
    [
      "one with a space in it",
      [
        "DJI",
        "CP.MA.00000584.",
        "**MINI 3 (GL)",
        "DJI Mini 3 Drone Fly More Combo with RC Remote Controller",
        "CP.MA.00000613.01 FM",
      ],
    ],
    [
      "the chip with a letter more, in its title",
      [
        "Intel",
        "BX80768265",
        "INTEL CORE ULTRA 7 265",
        "Intel Core Ultra 7 265 KF Desktop Processor BX80768265KF",
        null,
      ],
    ],
    [
      // The right mouse: Best Buy's page proves it by its barcode.
      "KNOWN LOSS, one letter more in its title, as a 265KF has over a 265",
      [
        "Adesso",
        "IMOUSE A30",
        "IMOUSE A30W WRLS BLK",
        "Adesso iMouse A30B Wireless Mouse with AI CoPilot Shortcut",
        null,
      ],
    ],
    [
      "words the client's file cut, and no part number",
      [
        "ASUS",
        "TUF GAMING B650",
        "TUF GAMING B650M-PLUS W",
        "ASUS TUF GAMING B650E-E WIFI Motherboard",
        null,
      ],
    ],
    [
      "a piece of it four characters long: every Razer headset's",
      [
        "Razer",
        "RZ04-04730200-R",
        "KRAKEN KITTY V2 USB QRTZ",
        "Razer Kraken V4 Wireless Gaming Headset",
        "RZ04",
      ],
    ],
    [
      "a piece of it three characters long, though its name has it",
      [
        "Canon",
        "R50-1845-BK",
        "EOS R50 W/18-45 BLK",
        "Canon EOS R50 Mirrorless Camera, Body Only",
        "R50",
      ],
    ],
    [
      "a piece of it with no digit: a colour",
      [
        "Logitech",
        "981-BLACK-X1",
        "ZONE VIBE 100 WRLS",
        "Logitech Zone Vibe 125 Headset",
        "BLACK",
      ],
    ],
    [
      "another maker's part number but for an AM, which is JBL's alone",
      [
        "Samsung",
        "MZ-V9P2T0BAM",
        "2TB 990 PRO NVME",
        "Samsung 990 PRO 2TB NVMe SSD",
        "MZ-V9P2T0B",
      ],
    ],
  ])(
    "🔴 never under another barcode, unless it names the whole part number: %s",
    (_, pair) => {
      expect(couldBe(pair)).toBe(true);
      expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(false);
      expect(
        couldBe(pair, { anotherBarcodeSeen: true, answeredTheBarcode: true }),
      ).toBe(false);
    },
  );

  const PRO_G40 = [
    "Sandisk",
    "SDPS31H004TGBC",
    "**4TB SANDISK PRO-G40 SSD",
  ] as const;
  it.each<[string, Case]>([
    [
      "its model holds it, whatever its hyphens",
      [
        ...PRO_G40,
        "SanDisk Professional PRO-G40 4TB Thunderbolt 3 Portable External SSD",
        "SDPS31H-004T-GBCND",
      ],
    ],
    [
      "its title spells it",
      [
        ...PRO_G40,
        "SanDisk Professional PRO-G40 4TB SSD, SDPS31H-004T-GBC",
        null,
      ],
    ],
    [
      "its title spells it after a for",
      [...PRO_G40, "SanDisk PRO-G40 4TB SSD for Mac (SDPS31H 004T GBC)", null],
    ],
    [
      "its model is it for another region, with no separator",
      [
        "Kensington",
        "K72337US",
        "ORBIT TRACKBALL",
        "Kensington Orbit Optical Trackball",
        "K72337WW",
      ],
    ],
    [
      "its model is a whole piece of it",
      [
        "Insta360",
        "CINSABTA-LUNA03",
        "LUNA ULTRA CRTR BDL BLK",
        "Insta360 - Luna Ultra Creator Bundle - Cosmic Black",
        "Luna03",
      ],
    ],
    [
      "its model is JBL's, but for the Americas",
      [
        "JBL",
        "JBLT235BTBLKAM",
        "TUNE 235BT INEAR BLK",
        "JBL Tune 235BT Wireless Earbud Headphones (Black)",
        "JBLT235BTBLK",
      ],
    ],
    [
      "its model is the item's own barcode",
      [
        "Thrustmaster",
        "2960882",
        "THRUSTMASTER AVA BASE",
        "Thrustmaster - AVA Base, Modular Flight Simulation Joystick",
        "735858550444",
      ],
    ],
    [
      "a bundle's model holds a short one",
      [
        "Zoom",
        "ZV3",
        "**V3 VOCAL PROCESSOR",
        "Bundle - Zoom - V3 Vocal Processor and Effects Pedal with 4 AA Batteries and Accessories (10 Items)",
        "ZV3-AG2-3",
      ],
    ],
  ])("🔑 still under another barcode where %s", (_, pair) => {
    expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(true);
  });

  it("🔴 a part number that is no more than a dash names nothing", () => {
    const pair: Case = [
      "Keychron",
      "-",
      "K10HE WIRELESS",
      "Keychron K10 HE Wireless Keyboard",
      null,
    ];
    expect(couldBe(pair)).toBe(true);
    expect(couldBe(pair, { anotherBarcodeSeen: true })).toBe(false);
  });

  it("🔑 and where it names one another store proved", () => {
    const pair: Case = [
      ...PRO_G40,
      "SanDisk PRO-G40 4TB SSD",
      "SDPS31H-004T-NBAAD",
    ];
    const seen = { anotherBarcodeSeen: true };
    expect(couldBe(pair, seen)).toBe(false);
    const knownPartNumbers = ["SDPS31H004TNBAAD"];
    expect(couldBe(pair, { ...seen, knownPartNumbers })).toBe(true);
  });

  it("🔴 never an accessory for its brand and the model its name states", () => {
    const module = "Snapmaker U1 Filament Feeder, 3D Printer";
    const called = (name: string, title: string) =>
      couldBe(["Snapmaker", "SNAP-X", name, title, null]);
    const name = "DUAL CLR KIT U1 3D PRINTER";
    expect(called(name, module)).toBe(true);
    expect(called(name, `${module} Accessory`)).toBe(false);
    expect(called(name, `${module} ACCESSORIES`)).toBe(false);
    expect(called(name, `${module}, Desk Accessory`)).toBe(true);
    expect(called(`ACCESSORY ${name}`, `${module} Accessory`)).toBe(true);
  });

  it.each<[string, Case]>([
    ["a 61-key Launchkey for the 49", LAUNCHKEY_61],
    [
      "the brand, and only the start of the part number",
      [
        "Joby",
        "JB01752",
        "**GRPTGHT MNT F/MAGSAFE",
        "JOBY Pan Tilt Bracket For Spin, Gray #JB01714",
        "JB01714",
      ],
    ],
    [
      "an unknown brand, and a bare part number",
      [
        null,
        "3986",
        "UNIVERSAL TRIPOD DOLLY",
        'Auveco # 3986 SAE Flat Washer 1/4" Bolt Size',
        "3986",
      ],
    ],
    [
      "the model name, stating another part number",
      [...DEATHADDER, MOUSE.title, "GM-2210B"],
    ],
    [
      "the model name, in another capacity",
      [
        "Samsung",
        "MU-PH1T0S",
        "PORTABLE T7 SHIELD 1TB",
        "Samsung T7 2TB External SSD",
        null,
      ],
    ],
    [
      "the model name of a brand nobody knows",
      [null, "RZ01-04640100-R", "DEATHADDER V3 GMG MSE BLK", MOUSE.title, null],
    ],
    [
      "a kit's size, which every sibling shares",
      [
        "Corsair",
        "CMH32GX5M2B6Z38",
        "32GB 2X16 6000 38 D5 R G",
        "CORSAIR Vengeance RGB RS 32GB (2x16GB) DDR4 3600",
        null,
      ],
    ],
    [
      "one word of the brand, away from the start",
      [
        "Night Owl",
        "3986",
        "4K DETERRENCE CAM WT",
        "Hanwha Night Vision Dome 3986",
        "3986",
      ],
    ],
    [
      "a measure, which every sibling shares",
      [
        "BTI",
        "HP-250G4X3",
        "BTI 10.8V 2800MAH HP",
        "BTI 10.8V Battery Pack",
        null,
      ],
    ],
  ])("🔴 never for %s", (_, pair) => {
    expect(couldBe(pair)).toBe(false);
  });
});

describe("a model of under four letters and digits that a part number holds", () => {
  const DOCK = ["10GBN9901", "**USB DOCK F/STREAM DECK+"] as const;
  const LIONWEI = "Docking Station Dual Monitor 4K HDMI 13-in-1 USB C Hub";
  /** Whether each rule counts it, where the listing states its own brand. */
  const counted = (
    brand: string | null,
    partNumber: string,
    model: string,
    listed = "LIONWEI",
  ) => {
    const input = {
      candidate: card("B0LISTING0", LIONWEI, { brand: listed, model }),
      brand,
      partNumbers: [partNumber],
      barcode: "840006686644",
      queryTokens: [],
    };
    return [
      hasPartNumberEvidence(input),
      namesThePartNumber(input),
      scoreBreakdown(input).signals.some((s) =>
        /^partNumber(Exact|Contains)$/.test(s),
      ),
    ];
  };
  const YES = [true, true, true];
  const NO = [false, false, false];

  it.each<[string, Parameters<typeof counted>, boolean[]]>([
    ["🔴 is nothing under another brand", ["Elgato", DOCK[0], "1"], NO],
    ["🔴 nor under one nobody knows", [null, DOCK[0], "1"], NO],
    ["🔴 nor with its marks counted", ["Elgato", "10-BN9901", "10-B"], NO],
    ["🔑 is one of the item's brand", ["Elgato", DOCK[0], "1", "Elgato"], YES],
    ["🔑 four are one, as before", ["Elgato", DOCK[0], "9901"], YES],
    ["🔑 the whole of a short one too", ["Elgato", "T7", "T7"], YES],
    ["🔑 and a model holding it", ["Elgato", "T7", "T7B"], YES],
  ])("%s", (_, asked, expected) => {
    expect(counted(...asked)).toEqual(expected);
  });

  it("🔴 so a LIONWEI dock is never offered for Elgato's", () => {
    expect(couldBe(["Elgato", ...DOCK, LIONWEI, "1"])).toBe(false);
    expect(couldBe(["Elgato", ...DOCK, "Elgato Dock", "10G"])).toBe(true);
  });
});

const page = (
  barcode: string | null,
  model: string | null = null,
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
  model,
});
const ANOTHER = page("036000291452");
const NO_BARCODE = page(null);

/** One item, every search answering with the same listings. */
async function resolve(
  [brand, partNumber, productName, knownPartNumbers = []]: readonly [
    brand: string | null,
    partNumber: string,
    productName: string,
    knownPartNumbers?: readonly string[],
  ],
  listings: readonly (readonly [ParsedCandidate, ParsedProduct | "unread"])[],
  options: Partial<typeof DEFAULT_OPTIONS> = {},
  {
    memory = createProbeMemory(),
    adapter = amazonAdapter,
    answersBarcode = true,
  }: {
    memory?: ReturnType<typeof createProbeMemory>;
    adapter?: RetailerAdapter;
    answersBarcode?: boolean;
  } = {},
) {
  const pages = new Map(listings.map(([c, says]) => [c.url, says]));
  const opened: string[] = [];
  const fetcher: Fetcher & { liveRequestCount: number } = {
    liveRequestCount: 0,
    pagesDelivered: 0,
    fetch(url: string): Promise<FetchResult> {
      this.liveRequestCount++;
      if (pages.has(url)) opened.push(url.split("/").at(-1) ?? "");
      return pages.get(url) === "unread"
        ? Promise.reject(new FetchFailed(url, undefined, null, 1))
        : Promise.resolve({ url, body: url, cached: false, attempts: 1 });
    },
  };
  const request: ResolveRequest = {
    barcode: "735858550444",
    clientSku: "1",
    brand,
    partNumber,
    productName,
    knownPartNumbers,
  };
  const r = await resolveItem(
    request,
    {
      ...adapter,
      hosts: amazonAdapter.hosts,
      buildSearchUrl: (query) => `https://www.amazon.com/s/${query}`,
      parseSearchResults: (url) =>
        answersBarcode || !url.endsWith("735858550444")
          ? listings.map(([c]) => c)
          : [],
      parseProductPage: (url) => {
        const says = pages.get(url);
        return says === undefined || says === "unread" ? null : says;
      },
    },
    fetcher,
    { ...DEFAULT_OPTIONS, clientCatalogueUrlTemplate: null, ...options },
    memory,
  );
  return { r, opened };
}

const SCOSCHE = [
  "Scosche Industries",
  "0266MMV-RP",
  "MAGICMOUNT SELECT VENT",
] as const;
const BUNGEE = ["SteelSeries", "60090", "MOUSE BUNGEE BLACK"] as const;
const LENOVO = ["Lenovo", "83UR0084US", "IPS3I CU7355/24/1/15/H"] as const;
const FEELWORLD = ["Feelworld", "POE20X", "20X POE PTZ CAM"] as const;

const CAMERA = card("B0CAMERA00", "AXIS M1135-E Mk II Box Camera", {
  model: "02485-001",
});
const MUG = card("B0MUG00000", "Geeki Tikis Disney Haunted Mansion Mug", {
  model: "60090",
});
const SCREEN = card(
  "B0SCREEN00",
  'Laptop Screen Replacement for Lenovo 83UR0084US 15.3"',
);
const REMOTE = card(
  "B0REMOTE00",
  "Remote Control for Feelworld USB10X POE20X PTZ Camera",
);
const PTZ = card("B0PTZ00000", "Sponsored Ad - POE20X 20X Zoom PoE PTZ Camera");

describe("a listing that is plainly another product is not carried", () => {
  it("🔴 one with no evidence of its own, beside another that has some", async () => {
    // A screw whose part number shares its first five characters ranks best.
    const screw = card("B0SCREW000", "MIDWEST FASTENER 0266M Machine Screw", {
      model: "0266M",
      isFirstParty: true,
    });
    const { r } = await resolve(SCOSCHE, [
      [screw, ANOTHER],
      [CAMERA, NO_BARCODE],
    ]);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      match: null,
    });
  });

  it.each([
    ["no barcode", NO_BARCODE],
    ["another barcode", ANOTHER],
    ["no barcode, and the part number", page(null, "60090")],
  ])("🔴 another brand's bare part number: %s", async (_, says) => {
    const { r } = await resolve(BUNGEE, [[MUG, says]]);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });

  it.each([
    ["no barcode", NO_BARCODE],
    ["another barcode", ANOTHER],
    ["what it is for as its model", page(null, "83UR0084US LCD")],
  ])("🔴 an accessory for the product: %s", async (_, says) => {
    const { r } = await resolve(LENOVO, [[SCREEN, says]]);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });
});

describe("the right listing, under a barcode its seller bought", () => {
  // A valid barcode of a maker's kind, and not this product's.
  const SELLERS = page("810084694435");
  const WD = ["WD", "WD40EFZZ-SPCPAN", "4TB WD RED PLUS NAS HDD"] as const;
  const LIAN_LI = ["Lian Li", "G89.GA2L24RB.00", "GAII LITE 240 RGB"] as const;
  const PASSPORT = ["WD", "WDBTBU0060BBL-W", "6TB MYPSPT USBC BLUE"] as const;
  const SHUTTLE = ["WD", "SDPH34H-048T-NB", "48TB G-RAID SHUTTLE 4 BAY"];

  it.each([
    [
      "its model is the client's, but for how it is packed",
      neweggAdapter,
      WD,
      'WD Red Plus 4TB 3.5" 5400RPM SATA Internal Hard Disk Drive - WD40EFZZ',
      "WD40EFZZ",
    ],
    [
      "its model is the middle of the client's",
      neweggAdapter,
      LIAN_LI,
      "Lian Li GA II LITE 240mm AIO Liquid CPU Cooler",
      "GA2L24RB",
    ],
    [
      "its title goes on where the client's file cut the part number",
      amazonAdapter,
      PASSPORT,
      "WD 6TB My Passport Portable Hard Drive, Blue WDBTBU0060BBL-WESN",
      null,
    ],
    [
      "the same, for the last of 15 characters",
      amazonAdapter,
      SHUTTLE,
      "WD SanDisk Professional 48TB G-RAID Shuttle 4 Drive SDPH34H-048T-NBAAB",
      null,
    ],
  ] as const)(
    "🔴 is still filed for a person: %s",
    async (
      _,
      adapter,
      [brand = "", partNumber = "", name = ""],
      title,
      model,
    ) => {
      const listing = card("B0RIGHT000", title, { brand, model });
      const { r } = await resolve(
        [brand, partNumber, name],
        [[listing, SELLERS]],
        {},
        { adapter },
      );
      expect(r).toMatchObject({
        outcome: "unconfirmed",
        match: { itemId: "B0RIGHT000", retailerBarcode: "810084694435" },
      });
    },
  );

  // Adam's, whose client names no brand: Best Buy states `H200` as its model.
  it.each([bestbuyAdapter, neweggAdapter])(
    "🔴 nor is one lost whose model is four characters of the part number, where the name has them too: $slug",
    async (adapter) => {
      const h200 = card(
        "B0ADAMH200",
        "ADAM Audio - H200 Dynamic Closed-Back Circumaural Over Ear Studio Headphones, Black",
        { brand: "ADAM Audio", model: "H200" },
      );
      const { r } = await resolve(
        [null, "AMS-H200", "H200 32 OHM MNT HDPH"],
        [[h200, SELLERS]],
        {},
        { adapter },
      );
      expect(r).toMatchObject({
        outcome: "unconfirmed",
        match: { itemId: "B0ADAMH200", retailerBarcode: "810084694435" },
      });
    },
  );

  it("🔴 but four that its name has not are every Razer headset's: not carried", async () => {
    const title = "Razer Kraken V4 Wireless Gaming Headset";
    const { r } = await resolve(
      ["Razer", "RZ04-04730200-R", "KRAKEN KITTY V2 USB QRTZ"],
      [[card("B0KRAKENV4", title, { model: "RZ04" }), SELLERS]],
    );
    expect(r).toMatchObject({
      outcome: "not-found",
      match: null,
      failure: null,
    });
  });
});

describe("a listing stating another model of the item's family", () => {
  const [brand, partNumber, name, title, model] = LAUNCHKEY_61;
  const LAUNCHKEY = [brand, partNumber, name] as const;
  const SIXTY_ONE = card("B0SIXTYONE", title, { model, isFirstParty: true });
  const TWENTY_FIVE = card("B0TWENTY50", "Novation Launchkey 25 MK4 Keyboard", {
    model: "LAUNCHKEY-25-MK4",
    isFirstParty: true,
  });
  const LOOKS_IT = card("B0LOOKSIT0", "Novation Launchkey 49 MK4 Keyboard");

  it.each([
    ["no barcode", NO_BARCODE],
    ["another barcode", ANOTHER],
  ])("🔴 is not carried: %s", async (_, says) => {
    const { r } = await resolve(LAUNCHKEY, [[SIXTY_ONE, says]]);
    expect(r).toMatchObject({
      outcome: "not-found",
      failure: null,
      match: null,
    });
  });

  it("🔴 but is a failure while its page is unread, and proven by its barcode", async () => {
    const unread = await resolve(LAUNCHKEY, [[SIXTY_ONE, "unread"]]);
    expect(unread.r.outcome).toBe("not-found");
    expect(unread.r.failure).toMatch(/could not be read/);
    const { r } = await resolve(LAUNCHKEY, [[SIXTY_ONE, page("735858550444")]]);
    expect(r.outcome).toBe("verified");
  });

  it.each([
    ["read beside it", {}],
    // The barcode's search opens two pages of its own: the others'.
    ["opened after it", { maxProbes: 0 }],
  ])(
    "🔑 leaves its place to one that looks like it, %s",
    async (_, options) => {
      const { r } = await resolve(
        LAUNCHKEY,
        [
          [SIXTY_ONE, NO_BARCODE],
          [TWENTY_FIVE, NO_BARCODE],
          [LOOKS_IT, NO_BARCODE],
        ],
        options,
      );
      expect(r).toMatchObject({
        outcome: "unverifiable",
        match: { itemId: "B0LOOKSIT0" },
        alternatives: [],
      });
    },
  );

  describe("whose title holds the model the item's name states", () => {
    const [lg, own, tv, c4, c4Model] = LG_C4;
    const LG = [lg, own, tv] as const;
    const C4 = card("B0LGC40000", c4, { model: c4Model });
    const B6E = card("B0LGB60000", 'LG - 55" Class B6E OLED AI 4K Smart TV', {
      model: "OLED55B6EUA",
      isFirstParty: true,
    });
    const G6 = card("B0LGG60000", 'LG - 55" Class G6 OLED evo AI 4K Smart TV', {
      model: "OLED55G6WUA",
      isFirstParty: true,
    });

    it.each<[string, ParsedProduct, string]>([
      ["no barcode", NO_BARCODE, "unverifiable"],
      ["only a shop's own barcode", page("482819823528"), "unconfirmed"],
      ["another product's", ANOTHER, "not-found"],
    ])("🔑 read, publishing %s", async (_, says, outcome) => {
      const { r } = await resolve(LG, [
        [B6E, ANOTHER],
        [C4, says],
      ]);
      expect(r).toMatchObject({ outcome, failure: null });
      expect(r.match?.itemId ?? null).toBe(
        outcome === "not-found" ? null : "B0LGC40000",
      );
    });

    it("🔴 is a failure while nobody opened it, never not carried", async () => {
      const { r, opened } = await resolve(
        LG,
        [
          [B6E, ANOTHER],
          [G6, ANOTHER],
          [C4, NO_BARCODE],
        ],
        { maxProbes: 0 },
      );
      expect(opened).toEqual(["B0LGB60000", "B0LGG60000"]);
      expect(r.outcome).toBe("not-found");
      expect(r.failure).toMatch(/was never opened/);
    });

    it("🔴 unless an earlier item read another product's barcode on it", async () => {
      const memory = createProbeMemory();
      memory.remember("B0LGC40000", ["036000291452"]);
      const { r } = await resolve(
        LG,
        [
          [B6E, ANOTHER],
          [G6, ANOTHER],
          [C4, ANOTHER],
        ],
        { maxProbes: 0 },
        { memory },
      );
      expect(r).toMatchObject({ outcome: "not-found", failure: null });
    });
  });

  it("🔑 leaves its place under another barcode too, stating a number the title lacks", async () => {
    const { r } = await resolve(
      ["Wyze", "WYZECFL2", "FLOODLIGHT CAMERA V2 WHITE"],
      [
        [
          card("B0WYZEOG00", "Wyze Cam OG - Cameras", { model: "WYZECGS" }),
          ANOTHER,
        ],
        [card("B0WYZEFL20", "Wyze Floodlight Camera v2"), NO_BARCODE],
      ],
    );
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0WYZEFL20" },
      alternatives: [],
    });
  });

  it("🔑 goes to a person where another store proved that model", async () => {
    const { r } = await resolve(
      [...LAUNCHKEY, ["LAUNCHKEY-61-MK4"]],
      [[SIXTY_ONE, ANOTHER]],
    );
    expect(r).toMatchObject({
      outcome: "unconfirmed",
      match: { itemId: "B0SIXTYONE" },
    });
  });
});

describe("what is another model of the item's family", () => {
  const isAnother = (...asked: Parameters<typeof offer>): boolean =>
    isAnotherModel(offer(...asked));
  const FIVE_K90: Case = [
    "Zotac",
    "ZT-B50800J2-10P-US",
    "RTX5080 SOLID CORE OC 16G",
    "ZOTAC GeForce RTX 5090 SOLID OC 32GB Graphics Card",
    "ZT-B50900J-10P",
  ];
  const [brand, partNumber, name, title] = FIVE_K90;

  it("🔑 one stating another part number, whose title lacks a number of the name", () => {
    expect(isAnother(FIVE_K90)).toBe(true);
    expect(isAnother(LAUNCHKEY_61)).toBe(true);
  });

  it.each<[string, ...Parameters<typeof offer>]>([
    [
      "its part number for another region",
      [brand, partNumber, name, title, "ZT-B50800J2-10P-WW"],
    ],
    [
      "one another store proved",
      FIVE_K90,
      { knownPartNumbers: ["ZT-B50900J-10P"] },
    ],
    [
      "one another store proved, for another region",
      [brand, partNumber, name, title, "ZT-B50900J-10P-WW"],
      { knownPartNumbers: ["ZT-B50900J-10P-US"] },
    ],
    [
      "its part number in the title, beside another model",
      [brand, partNumber, name, `${title} ${partNumber}`, "ZT-B50900J-10P"],
    ],
    [
      "the listing the retailer answered the barcode with",
      FIVE_K90,
      { answeredTheBarcode: true },
    ],
    [
      "a title holding every number of the name",
      [brand, partNumber, "RTX5090", title, "ZT-B50900J-10P"],
    ],
    [
      "a name with no number",
      [brand, partNumber, "SOLID CORE", title, "ZT-B50900J-10P"],
    ],
    ["no name at all", [brand, partNumber, "", title, "ZT-B50900J-10P"]],
    [
      "no evidence to go by: a listing of nothing alike",
      [brand, partNumber, name, title, "AXIS-02485"],
    ],
  ])("🔴 never %s", (_, ...asked) => {
    expect(isAnother(...asked)).toBe(false);
  });

  it("🔴 nor where another store's name holds its numbers", () => {
    const names = ["RTX5080 SOLID", "ZOTAC RTX 5090 SOLID"];
    expect(isAnotherModel({ ...offer(FIVE_K90), names })).toBe(false);
  });
});

describe("another model of the item's family is opened after the rest of it", () => {
  const CLIENTS = page("735858550444");
  const [lg, ownNumber, tv, c4, c4Model] = LG_C4;
  const LG = [lg, ownNumber, tv] as const;
  const sibling = (tvModel: string) =>
    card(`B0LG${tvModel}0000`, `LG - 55" Class ${tvModel} OLED evo AI 4K TV`, {
      isFirstParty: true,
      model: `OLED55${tvModel}PUA`,
    });
  const [B6E, G6, C6] = [sibling("B6"), sibling("G6"), sibling("C6")];
  const C4 = card("B0LGC40000", c4, { model: c4Model });
  /** Where the store's barcode search finds nothing: 3 pages at Best Buy, 8 at Newegg. */
  const at = (
    adapter: RetailerAdapter,
    item: Parameters<typeof resolve>[0],
    listings: Parameters<typeof resolve>[1],
  ) => resolve(item, listings, {}, { adapter, answersBarcode: false });
  /** More listings than the store has pages for, none of the item's family. */
  const unrelated = (
    adapter: RetailerAdapter,
    brand: string | null,
    title: string,
  ) =>
    Array.from(
      { length: (adapter.maxProbes ?? DEFAULT_OPTIONS.maxProbes) + 1 },
      (_, n) =>
        [
          card(`B0OTHER${n}00`, `${title} ${n}`, { brand, isFirstParty: true }),
          ANOTHER,
        ] as const,
    );

  it("🔑 LG's C4 is opened first, and the client's barcode proves it", async () => {
    const { r, opened } = await at(bestbuyAdapter, LG, [
      [B6E, ANOTHER],
      [G6, ANOTHER],
      [C6, ANOTHER],
      [C4, CLIENTS],
    ]);
    expect(opened).toEqual(["B0LGC40000"]);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "B0LGC40000" },
    });
  });

  it("🔴 and is not carried under another barcode, for no page more", async () => {
    const { r, opened } = await at(bestbuyAdapter, LG, [
      [B6E, ANOTHER],
      [G6, ANOTHER],
      [C6, ANOTHER],
      [C4, ANOTHER],
    ]);
    expect(opened).toEqual(["B0LGC40000", "B0LGB60000", "B0LGG60000"]);
    expect(r).toMatchObject({ outcome: "not-found", failure: null });
  });

  it("🔑 is still opened where nothing else is left, and can be proven", async () => {
    const { r, opened } = await at(bestbuyAdapter, LG, [
      [G6, CLIENTS],
      [C4, ANOTHER],
    ]);
    expect(opened).toEqual(["B0LGC40000", "B0LGG60000"]);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "B0LGG60000" },
    });
  });

  describe.each([
    ["Newegg", neweggAdapter],
    ["Best Buy", bestbuyAdapter],
  ])("🔴 but never behind unrelated ones, at %s", (_, store) => {
    it.each<Case>([
      [
        "Corsair",
        "CMH32GX5M2B56WK",
        "**32GB 2X16 5600 36 R W T",
        "CORSAIR Vengeance RGB 32GB (2 x 16GB) DDR5 5600 C36 Desktop Memory White",
        "CMH32GX5M2B5600C36WK",
      ],
      // These two were proven in production, under another part number.
      [
        "Razer",
        "RZ02-05490900-3",
        "ATLAS PRO GLASS MPAD",
        "Razer Atlas Pro Tempered Glass Gaming Mouse Mat (Black)",
        "RZ02-05760100-R3U1",
      ],
      [
        "Sandisk",
        "SDSQXWG32GANCMA",
        "**32GB EXTREME+ MSDHC W/A",
        "SANDISK - Extreme PLUS 32GB microSDHC UHS-I Memory Card",
        "SDSQXWG-032G-ANCMA",
      ],
    ])("%s %s", async (brand, partNumber, name, title, model) => {
      const { r, opened } = await at(
        store,
        [brand, partNumber, name],
        [
          ...unrelated(store, brand, "Something else"),
          [card("B0THEITEM0", title, { model }), CLIENTS],
        ],
      );
      expect(opened).toEqual(["B0THEITEM0"]);
      expect(r.outcome).toBe("verified");
    });

    // Of the item's brand, they hold more of its words than the C4's title does.
    it.each([
      ["new", "TV"],
      ["renewed", "TV (Renewed)"],
    ])(
      "nor where one of its family, %s, ranks below them",
      async (_, title) => {
        const low = { model: c4Model, inStock: false };
        const { r, opened } = await at(store, LG, [
          [G6, CLIENTS],
          ...unrelated(store, "LG", 'LG 55" OLED C4 AUA wall mount'),
          [card("B0LGC40000", `55" C4 ${title}`, low), ANOTHER],
        ]);
        expect(opened).toEqual(["B0LGG60000"]);
        expect(r.outcome).toBe("verified");
      },
    );
  });
});

describe("what goes to a person instead", () => {
  it("🔴 the product, whose title says it is a gaming accessory", async () => {
    const title = "SteelSeries Mouse Bungee - Gaming Accessory";
    const { r } = await resolve(BUNGEE, [
      [card("B0BUNGEE00", title), NO_BARCODE],
    ]);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0BUNGEE00" },
    });
  });

  it.each([
    ["no barcode", NO_BARCODE, "unverifiable"],
    ["another barcode", ANOTHER, "unconfirmed"],
  ])("🔑 the best-ranked that could be it: %s", async (_, says, outcome) => {
    const { r } = await resolve(FEELWORLD, [
      [{ ...REMOTE, isFirstParty: true }, says],
      [PTZ, says],
    ]);
    expect(r.outcome).toBe(outcome);
    expect(r.match?.itemId).toBe("B0PTZ00000");
    expect(r.alternatives).toEqual([]);
  });

  it("🔴 one whose page alone states the part number", async () => {
    const { r } = await resolve(
      ["Ubiquiti", "UACC-DOME-FM-B", "UACC-DOME-FM-B FLSH MNT"],
      [
        [
          card("B0DOME0000", "Flush Mount Dome Camera by Ubiquiti"),
          page(null, "UACC-Dome-FM-B"),
        ],
      ],
    );
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0DOME0000", model: "UACC-DOME-FM-B" },
    });
  });

  it("🔴 the product, over an accessory that spells its part number", async () => {
    const accessory = card(
      "B0CASE0000",
      "Replacement Case for Razer RZ01-04640100-R",
    );
    const { r } = await resolve(DEATHADDER, [
      [accessory, ANOTHER],
      [MOUSE, NO_BARCODE],
    ]);
    expect(r).toMatchObject({
      outcome: "unverifiable",
      match: { itemId: "B0MOUSE000" },
      alternatives: [],
    });
  });

  it("🔴 a failure while one that could be it is unread", async () => {
    const { r } = await resolve(FEELWORLD, [
      [{ ...REMOTE, isFirstParty: true }, NO_BARCODE],
      [PTZ, "unread"],
    ]);
    expect(r.outcome).toBe("not-found");
    expect(r.failure).not.toBeNull();
  });

  it("🔴 and a barcode that agrees proves a listing, whatever its title", async () => {
    const { r } = await resolve(LENOVO, [[SCREEN, page("735858550444")]]);
    expect(r).toMatchObject({
      outcome: "verified",
      match: { itemId: "B0SCREEN00" },
    });
  });

  it("🔴 and the pages opened are those it always opened", async () => {
    // The best listing unread is not read again once one without a barcode is,
    // though that one is never offered.
    const { opened } = await resolve(FEELWORLD, [
      [{ ...PTZ, isFirstParty: true }, "unread"],
      [REMOTE, NO_BARCODE],
    ]);
    expect(opened).toEqual(["B0PTZ00000", "B0REMOTE00"]);
  });
});
