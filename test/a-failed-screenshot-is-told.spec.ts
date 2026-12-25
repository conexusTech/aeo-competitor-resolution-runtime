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
import { FetchFailed, type Fetcher } from "../src/fetcher/types.js";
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
      { kind: "refused", status: 400, detail: "status 400: sha256 mismatch" },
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
          status: 429,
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
    // 🔴 It arrived, so it was paid for: handed back, it would buy another.
    expect(capturer.remaining).toBe(left - 1);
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
            ? { kind: "refused", status: 400, detail: "status 400: no" }
            : {
                kind: "refused",
                status: 429,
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

  describe("🔴 a refusal every other picture would get too ends the run's pictures", () => {
    const refused = (status: number): CaptureUploadOutcome => ({
      kind: "refused",
      status,
      detail: `status ${status}: no`,
    });
    const kept: CaptureUploadOutcome = { kind: "stored", storageKey: "k" };
    /** Six chosen pages, one picture at a time, posted for these answers in turn. */
    const six = async (
      answers: readonly (CaptureUploadOutcome | Error)[],
      pageOf = (sku: string) => `${PAGE}?Item=${sku}`,
    ) => {
      const bought: string[] = [];
      const { capturer, told, log } = await build({
        fetcher: {
          ...shooting(),
          fetchScreenshot: (url) => {
            bought.push(url);
            return Promise.resolve({ bytes: PNG, attempts: 1 });
          },
        },
        upload: () => {
          const answer = answers[bought.length - 1] ?? kept;
          return answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(answer);
        },
      });
      for (const sku of ["A", "B", "C", "D", "E", "F"]) {
        await capturer.offer(found(sku, pageOf(sku)));
      }
      return {
        bought: bought.length,
        told: told.map((f) => f.clientSku),
        leftOut: capturer.leftOut,
        ended: log.filter((line) => line.startsWith("no more screenshots")),
      };
    };

    it.each<[string, CaptureUploadOutcome | Error]>([
      ["401", refused(401)],
      ["403", refused(403)],
      ["no answer", { kind: "unreachable", detail: "status 503: store down" }],
      ["a request that throws", new Error("the socket exploded")],
    ])("at once, for %s", async (_, answer) => {
      const run = await six([answer]);
      expect(run).toMatchObject({ bought: 1, told: ["A"], leftOut: 5 });
      expect(run.ended).toHaveLength(1);
    });

    it.each([400, 404, 413, 422])(
      "at the second in a row, for a %i",
      async (status) => {
        const run = await six([kept, refused(status), refused(status)]);
        expect(run).toMatchObject({ bought: 3, told: ["B", "C"], leftOut: 3 });
        expect(run.ended).toEqual([
          expect.stringContaining(`status ${status}`),
        ]);
      },
    );

    it.each<[string, CaptureUploadOutcome[]]>([
      [
        "one refused between two that are kept",
        [refused(400), kept, refused(400)],
      ],
      [
        "two refused in a row for different reasons",
        [refused(400), refused(413)],
      ],
      ["one product removed from the list mid-run", [refused(404)]],
    ])("CONTROL: not for %s", async (_, answers) => {
      const run = await six(answers);
      expect(run).toMatchObject({ bought: 6, leftOut: 0, ended: [] });
    });

    it("CONTROL: nor for one page two products chose, refused for both", async () => {
      const run = await six([refused(400), refused(400)], (sku) =>
        sku === "B" ? `${PAGE}?Item=A` : `${PAGE}?Item=${sku}`,
      );
      expect(run).toMatchObject({ bought: 6, leftOut: 0, ended: [] });
    });

    it("🔴 and one the gateway calls too large is paid for, never handed back", async () => {
      const { capturer } = await build({
        upload: () => Promise.resolve(refused(413)),
      });
      const left = capturer.remaining;
      await capturer.offer(found("A"));
      expect(capturer.remaining).toBe(left - 1);
    });

    it("CONTROL: nor for two long pages in a row, which the gateway never saw", async () => {
      const long = new Uint8Array(8 * 1024 * 1024 + 1);
      const { capturer } = await build({
        fetcher: {
          ...shooting(),
          fetchScreenshot: () => Promise.resolve({ bytes: long, attempts: 1 }),
        },
      });
      for (const sku of ["A", "B", "C"]) {
        await capturer.offer(found(sku, `${PAGE}?Item=${sku}`));
      }
      expect(capturer.records.map((r) => r.state)).toEqual([
        "failed",
        "failed",
        "failed",
      ]);
    });

    it("a picture on its way when they end is left out too, never posted", async () => {
      let arrive = (): void => undefined;
      const posted: string[] = [];
      const { capturer, told } = await build({
        fetcher: {
          ...shooting(),
          fetchScreenshot: (url) =>
            url === PAGE
              ? Promise.resolve({ bytes: PNG, attempts: 1 })
              : new Promise((resolve) => {
                  arrive = () => {
                    resolve({ bytes: PNG, attempts: 1 });
                  };
                }),
        },
        upload: ({ artifact }) => {
          posted.push(artifact.sourceUrl);
          return Promise.resolve(refused(401));
        },
      });
      const late = capturer.offer(found("B", `${PAGE}?Item=B`));
      await capturer.offer(found("A"));
      arrive();
      expect((await late).state).toBe("skipped_quota");
      expect(posted).toEqual([PAGE]);
      expect(told.map((f) => f.clientSku)).toEqual(["A"]);
      expect(capturer.leftOut).toBe(1);
    });
  });

  describe("🔴 pages the vendor gives no picture of end the run's pictures", () => {
    const at = (sku: string) => `${PAGE}?Item=${sku}`;
    /** Offers each page in turn; `down` are the ones no picture comes of. */
    const offering = async (
      pages: readonly string[],
      down: (page: string, ask: number) => boolean,
    ) => {
      const asked: string[] = [];
      const { capturer, told, log } = await build({
        fetcher: {
          ...shooting(),
          fetchScreenshot: (url) => {
            asked.push(url);
            return down(url.slice(at("").length), asked.length)
              ? Promise.reject(new FetchFailed(url, null, 502, 1))
              : Promise.resolve({ bytes: PNG, attempts: 1 });
          },
        },
      });
      for (const [i, page] of pages.entries()) {
        await capturer.offer(found(`SKU-${i}`, at(page)));
      }
      return {
        asked: asked.length,
        told: told.map((f) => f.reason),
        leftOut: capturer.leftOut,
        ended: log.filter((line) => line.startsWith("no more screenshots")),
      };
    };

    it("after three in a row, the rest counted as left out", async () => {
      const run = await offering(["A", "B", "C", "D", "E", "F"], () => true);
      expect(run).toMatchObject({
        asked: 3,
        told: ["page_not_opened", "page_not_opened", "page_not_opened"],
        leftOut: 3,
      });
      expect(run.ended).toHaveLength(1);
    });

    it("CONTROL: not where a picture came between them", async () => {
      const run = await offering(
        ["A", "B", "C", "D", "E", "F"],
        (page) => page !== "C",
      );
      // A and B, then C is kept, then D, E and F end them.
      expect(run).toMatchObject({ asked: 6, leftOut: 0 });
      const kept = await offering(
        ["G", "H", "I", "J", "K"],
        (page) => page !== "I",
      );
      expect(kept).toMatchObject({ asked: 5, leftOut: 0, ended: [] });
    });

    it("CONTROL: nor for one page three products chose", async () => {
      const run = await offering(["A", "A", "A", "B"], () => true);
      expect(run).toMatchObject({ asked: 4, leftOut: 0, ended: [] });
    });

    it("a picture already on its way is kept: it was paid for, and the gateway takes it", async () => {
      let arrive = (): void => undefined;
      const { capturer } = await build({
        fetcher: {
          ...shooting(),
          fetchScreenshot: (url) =>
            url === at("late")
              ? new Promise((resolve) => {
                  arrive = () => {
                    resolve({ bytes: PNG, attempts: 1 });
                  };
                })
              : Promise.reject(new FetchFailed(url, null, 502, 1)),
        },
      });
      const late = capturer.offer(found("late", at("late")));
      for (const sku of ["A", "B", "C"]) {
        await capturer.offer(found(sku, at(sku)));
      }
      arrive();
      expect((await late).state).toBe("captured");
      expect((await capturer.offer(found("D", at("D")))).state).toBe(
        "skipped_quota",
      );
    });

    it.each([
      ["180 seconds where the store sets no limit", null, 180_000],
      ["the store's own limit where it sets one", 150_000, 150_000],
    ])("each is asked for once, with %s", async (_, own, limit) => {
      const asked: unknown[] = [];
      const { capturer } = await build({
        fetchProfile: { country: "us", timeoutMs: own },
        fetcher: {
          ...shooting(),
          fetchScreenshot: (_url, profile, attempts) => {
            asked.push({ profile, attempts });
            return Promise.resolve({ bytes: PNG, attempts: 1 });
          },
        },
      });
      await capturer.offer(found("A"));
      expect(asked).toEqual([
        { profile: { country: "us", timeoutMs: limit }, attempts: 1 },
      ]);
    });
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
    readonly capture?: () => Response;
  }) => {
    const job = {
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
    };
    const gateway = gatewayDouble(job, undefined, args.capture);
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

  it.each([401, 503])(
    "🔴 and those left out because the gateway answered one with a %i",
    async (status) => {
      const gateway = await run({
        budget: 3,
        capture: () => new Response("no", { status }),
      });
      // A 503 is the same picture sent again, never another one.
      expect(new Set(gateway.captures.map((c) => c["client_sku"])).size).toBe(
        1,
      );
      expect(gateway.failures).toHaveLength(1);
      expect(ending(gateway, "completed")?.["captures_skipped"]).toBe(2);
    },
  );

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
