import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  Capturer,
  type CapturerDeps,
  type CaptureUploadOutcome,
} from "../src/capture/capturer.js";
import {
  CAPTURE_QUOTA_EXHAUSTED,
  GatewayClient,
  type CaptureFailure,
  type ReportOutcome,
} from "../src/gateway/client.js";
import type { Fetcher } from "../src/fetcher/types.js";
import { runDispatchedJob } from "../src/queue-run.js";
import { GatewayReporter } from "../src/reporting/reporter.js";
import type { Resolution } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import { FakeClock } from "./fake-clock.js";
import { gatewayDouble, record, RUN_IDENTITY } from "./gateway-double.js";
import {
  ADAPTER,
  barcodeOf,
  DISPATCH,
  ScriptedFetcher,
  type FetchScript,
} from "./run-doubles.js";

/**
 * A chosen screenshot that could not be taken is told to the gateway, once,
 * with why; one left out for the budget is counted instead.
 *
 * 🔴 Until then a failed screenshot was only in the container's own log: the
 * gallery showed nothing, and nobody could ask for it again.
 */

const PAGE = "https://www.newegg.com/p/N82E16820233852";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const found = (clientSku: string, url = PAGE): Resolution => ({
  barcode: "649532609635",
  clientSku,
  outcome: "verified",
  identity: null,
  queriesTried: [],
  queryTrail: [],
  alternatives: [],
  candidatesSeen: 1,
  probes: 1,
  requests: 2,
  match: {
    itemId: "N82E16820233852",
    url,
    title: "CyberPower CP1350PFCLCD",
    brand: "CyberPower",
    model: "CP1350PFCLCD",
    priceCents: 18999,
    priceSource: "product_page",
    inStock: true,
    isFirstParty: true,
    sellerName: "Newegg",
    imageUrl: null,
    retailerBarcode: "649532609635",
    score: 7,
    unverifiableReason: null,
  },
  failure: null,
  searchesUnfetched: 0,
  searchesNotResultsPage: 0,
  probesUnanswered: 0,
});

/** A fetcher whose picture arrives, or fails with what it is given. */
const shooting = (failure?: Error): Fetcher => ({
  liveRequestCount: 0,
  pagesDelivered: 0,
  fetch: () => Promise.reject(new Error("a picture never reads the markup")),
  fetchScreenshot: () =>
    failure === undefined
      ? Promise.resolve({ bytes: PNG, attempts: 1 })
      : Promise.reject(failure),
});

describe("the capturer tells of a chosen screenshot that failed", () => {
  let runDir: string;
  beforeEach(async () => {
    runDir = await mkdtemp(path.join(tmpdir(), "failed-shot-"));
  });
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  const build = async (over: Partial<CapturerDeps> = {}) => {
    const told: CaptureFailure[] = [];
    const log: string[] = [];
    const capturer = new Capturer({
      policy: { enabled: true, budget: 10, format: "png" },
      isSelected: () => true,
      fetcher: shooting(),
      fetchProfile: { country: "us", timeoutMs: null },
      hosts: ["www.newegg.com"],
      runDir,
      upload: () => Promise.resolve({ kind: "stored", storageKey: "k" }),
      log: (line) => log.push(line),
      ...over,
      reportFailure: async (failure) => {
        told.push(failure);
        return (await over.reportFailure?.(failure)) ?? { kind: "applied" };
      },
    });
    await capturer.load();
    return { capturer, told, log };
  };

  it("as a page that could not be opened, when the picture did not come", async () => {
    const { capturer, told } = await build({
      fetcher: shooting(new Error("the vendor timed out")),
    });
    expect((await capturer.offer(found("A"))).state).toBe("failed");
    expect(told).toEqual([
      {
        clientSku: "A",
        sourceUrl: PAGE,
        reason: "page_not_opened",
        detail: "could not re-read the page: the vendor timed out",
      },
    ]);
  });

  it.each([
    ["not on the store's own hosts", "https://www.newegg.com.evil.example/p/1"],
    ["written with a space", "https://www.newegg.com/p/1 2"],
    ["written with a backslash", "https://www.newegg.com\\@evil.example/p/1"],
  ])(
    "as a page that could not be opened, when its address is %s",
    async (_, elsewhere) => {
      const { capturer, told } = await build();
      await capturer.offer(found("A", elsewhere));
      // The rest go on.
      expect((await capturer.offer(found("B"))).state).toBe("captured");
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({
        sourceUrl: elsewhere,
        reason: "page_not_opened",
      });
    },
  );

  it("as one that could not be saved, when the gateway did not take it", async () => {
    const refusals: CaptureUploadOutcome[] = [
      { kind: "refused", detail: "status 400: sha256 mismatch" },
      { kind: "unreachable", detail: "status 503: storage is down" },
    ];
    for (const outcome of refusals) {
      const { capturer, told } = await build({
        upload: () => Promise.resolve(outcome),
      });
      await capturer.offer(found("A"));
      expect(told).toEqual([
        {
          clientSku: "A",
          sourceUrl: PAGE,
          reason: "not_saved",
          detail: "detail" in outcome ? outcome.detail : "",
        },
      ]);
    }
  });

  it("🔴 never of one that is taken, not chosen, not asked for, or over the budget", async () => {
    const taken = await build();
    await taken.capturer.offer(found("A"));
    expect(taken.told).toEqual([]);

    const unselected = await build({ isSelected: () => false });
    await unselected.capturer.offer(found("A"));
    expect(unselected.told).toEqual([]);

    // Screenshots off: the page is off-host too, and still nobody asked.
    const off = await build({
      policy: { enabled: false, budget: 0, format: "png" },
    });
    await off.capturer.offer(found("A", "https://elsewhere.example/p/1"));
    expect(off.told).toEqual([]);

    const spent = await build({
      policy: { enabled: true, budget: 0, format: "png" },
    });
    // Another page: the first is already kept, and costs nothing again.
    const other = found("A", "https://www.newegg.com/p/N82E16820233999");
    expect((await spent.capturer.offer(other)).state).toBe("skipped_quota");
    expect(spent.told).toEqual([]);
    expect(spent.capturer.leftOut).toBe(1);
  });

  it("🔑 counts one the organization's spent limit refused as left out, not as failed", async () => {
    const { capturer, told } = await build({
      upload: () =>
        Promise.resolve({
          kind: "refused",
          detail: `status 429: {"code":"${CAPTURE_QUOTA_EXHAUSTED}"}`,
        }),
    });
    expect((await capturer.offer(found("A"))).state).toBe("skipped_quota");
    expect(told).toEqual([]);
    expect(capturer.leftOut).toBe(1);
  });

  it("🔴 tells one larger than the gateway takes as not saved, and never posts it", async () => {
    const posted: number[] = [];
    let size = 8 * 1024 * 1024 + 1;
    const { capturer, told } = await build({
      fetcher: {
        ...shooting(),
        fetchScreenshot: () =>
          Promise.resolve({ bytes: new Uint8Array(size), attempts: 1 }),
      },
      upload: ({ artifact }) => {
        posted.push(artifact.byteSize);
        return Promise.resolve({ kind: "stored", storageKey: "k" });
      },
    });
    const left = capturer.remaining;
    expect((await capturer.offer(found("A"))).state).toBe("failed");
    expect(posted).toEqual([]);
    expect(capturer.remaining).toBe(left);
    expect(told).toEqual([
      expect.objectContaining({
        clientSku: "A",
        reason: "not_saved",
        detail: expect.stringContaining("too large to keep") as unknown,
      }),
    ]);
    size--;
    expect((await capturer.offer(found("B", `${PAGE}?Item=B`))).state).toBe(
      "captured",
    );
    expect(posted).toEqual([size]);
  });

  it("🔴 and buys no other: every picture after it would be refused too", async () => {
    const bought: string[] = [];
    const fetcher = {
      ...shooting(),
      fetchScreenshot: (url: string) => {
        bought.push(url);
        return Promise.resolve({ bytes: PNG, attempts: 1 });
      },
    };
    let posted = 0;
    const { capturer, told } = await build({
      fetcher,
      upload: () =>
        Promise.resolve(
          ++posted === 1
            ? { kind: "refused", detail: "status 400: not this one" }
            : {
                kind: "refused",
                detail: `status 429: {"code":"${CAPTURE_QUOTA_EXHAUSTED}"}`,
              },
        ),
    });
    for (const sku of ["A", "B", "C", "D"]) {
      await capturer.offer(found(sku, `${PAGE}?Item=${sku}`));
    }
    expect(bought).toEqual([`${PAGE}?Item=A`, `${PAGE}?Item=B`]);
    expect(capturer.leftOut).toBe(3);
    expect(capturer.remaining).toBe(0);
    expect(told.map((f) => f.clientSku)).toEqual(["A"]);
  });

  it("🔴 an older gateway's 404 is logged once, and the next failure is still told", async () => {
    const gone: ReportOutcome = { kind: "run-gone", detail: "no such route" };
    const { capturer, told, log } = await build({
      fetcher: shooting(new Error("boom")),
      reportFailure: () => Promise.resolve(gone),
    });
    for (const sku of ["A", "B", "C"]) {
      expect((await capturer.offer(found(sku))).state).toBe("failed");
    }
    expect(told.map((f) => f.clientSku)).toEqual(["A", "B", "C"]);
    expect(log.filter((line) => line.includes("was not told"))).toHaveLength(1);
  });

  it("🔴 never lets a failure that cannot be told reach the run", async () => {
    const { capturer, log } = await build({
      fetcher: shooting(new Error("boom")),
      reportFailure: () => Promise.reject(new Error("the socket exploded")),
    });
    expect((await capturer.offer(found("A"))).state).toBe("failed");
    expect(log.join("\n")).toContain("the socket exploded");
  });

  it("🔴 waits out a gateway that does not answer for one failure, not for each", async () => {
    // One telling is resent for up to about eight minutes, inside the run.
    const { capturer, told } = await build({
      fetcher: shooting(new Error("boom")),
      reportFailure: () =>
        Promise.resolve({ kind: "unreachable", detail: "status 503" }),
    });
    await capturer.offer(found("A"));
    await capturer.offer(found("B"));
    expect(told.map((f) => f.clientSku)).toEqual(["A"]);
  });
});

describe("the client's two routes for it", () => {
  const sending = (answer: () => Response) => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const client = new GatewayClient(
      { baseUrl: "http://gateway.test", user: "u", password: "p" },
      RUN_IDENTITY,
      {
        fetch: (input, init) => {
          if (typeof input !== "string" || typeof init?.body !== "string") {
            throw new Error("not a JSON post");
          }
          calls.push({ url: input, body: record(JSON.parse(init.body)) });
          return Promise.resolve(answer());
        },
        sleep: () => Promise.resolve(),
        log: () => undefined,
      },
    );
    return { client, calls };
  };
  const failure: CaptureFailure = {
    clientSku: "A",
    sourceUrl: PAGE,
    reason: "not_saved",
    detail: "x".repeat(501),
  };

  it("🔴 posts exactly the fields the gateway declares, its own words held to 500", async () => {
    const { client, calls } = sending(() => new Response("{}"));
    expect(await client.postCaptureFailed(failure)).toEqual({
      kind: "applied",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `http://gateway.test/runtime/insights/runs/${RUN_IDENTITY.runId}/captures/failed`,
    );
    const body = calls[0]?.body ?? {};
    // An undeclared field is a 400 on this route.
    expect(Object.keys(body).sort()).toEqual([
      "client_sku",
      "detail",
      "organization_id",
      "reason",
      "runtime_version",
      "source_url",
      "tenant_id",
    ]);
    expect(body).toMatchObject({
      tenant_id: RUN_IDENTITY.tenantId,
      client_sku: "A",
      source_url: PAGE,
      reason: "not_saved",
    });
    expect(String(body["detail"])).toHaveLength(500);
  });

  it("asks an older gateway once: a 404 is not resent", async () => {
    const { client, calls } = sending(() => new Response("", { status: 404 }));
    expect((await client.postCaptureFailed(failure)).kind).toBe("run-gone");
    expect(calls).toHaveLength(1);
  });
});

describe("a dispatched run", () => {
  let runDir: string;
  beforeEach(async () => {
    runDir = await mkdtemp(path.join(tmpdir(), "failed-shot-run-"));
  });
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  const run = async (args: {
    readonly budget: number;
    readonly script?: FetchScript;
    readonly stopTakingItemsAfterSec?: number;
    readonly clock?: FakeClock;
  }) => {
    const gateway = gatewayDouble({
      runId: DISPATCH.resolutionRunId,
      retailerSlug: "fake",
      items: [0, 1, 2].map((i) => ({
        barcode: barcodeOf(i),
        clientSku: `SKU-${i}`,
        capture: true,
      })),
      capture: { enabled: true, budget: args.budget, format: "page_html" },
      ...(args.stopTakingItemsAfterSec === undefined
        ? {}
        : { stopTakingItemsAfterSec: args.stopTakingItemsAfterSec }),
    });
    await runDispatchedJob({
      dispatch: DISPATCH,
      client: gateway.client,
      reporter: new GatewayReporter(gateway.client, {
        runDir,
        log: () => undefined,
      }),
      adapterFor: () => ADAPTER,
      fetcher: new ScriptedFetcher({
        distinctListings: true,
        ...args.script,
      }),
      runList,
      baseOptions: { ...RUN_DEFAULTS, runDir },
      log: () => undefined,
      ...(args.clock === undefined ? {} : { clock: args.clock }),
    });
    return gateway;
  };

  const ending = (
    gateway: ReturnType<typeof gatewayDouble>,
    type: string,
  ): Record<string, unknown> | undefined =>
    gateway.events.find((event) => event["type"] === type);

  it("says on `completed` how many screenshots its budget left out", async () => {
    const gateway = await run({ budget: 1 });
    expect(gateway.captures).toHaveLength(1);
    expect(gateway.failures).toEqual([]);
    expect(ending(gateway, "completed")?.["captures_skipped"]).toBe(2);
  });

  it("🔑 says 0 when none was left out: absent would mean it does not count them", async () => {
    const gateway = await run({ budget: 3 });
    expect(ending(gateway, "completed")?.["captures_skipped"]).toBe(0);
  });

  it("says it on `yielded` too", async () => {
    const clock = new FakeClock();
    const gateway = await run({
      budget: 0,
      stopTakingItemsAfterSec: 60,
      clock,
      // The first item's page moves the clock past the budget.
      script: { onFetch: () => clock.tick(61_000) },
    });
    expect(ending(gateway, "completed")).toBeUndefined();
    expect(ending(gateway, "yielded")?.["captures_skipped"]).toBe(1);
  });

  it("tells the gateway of the page it could not open, and still completes", async () => {
    const seen = new Set<string>();
    const gateway = await run({
      budget: 3,
      // A listing's page is served once, then refused: the second read of it
      // is the one that keeps it as evidence.
      script: {
        refuse: (url) => {
          if (!url.includes("/p/")) return false;
          if (seen.has(url)) return true;
          seen.add(url);
          return false;
        },
      },
    });
    expect(gateway.captures).toEqual([]);
    expect(gateway.failures.map((f) => f["client_sku"]).sort()).toEqual([
      "SKU-0",
      "SKU-1",
      "SKU-2",
    ]);
    for (const failure of gateway.failures) {
      expect(failure["reason"]).toBe("page_not_opened");
    }
    expect(ending(gateway, "completed")?.["captures_skipped"]).toBe(0);
  });
});
