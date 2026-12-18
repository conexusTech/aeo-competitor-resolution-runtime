import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDispatchedJob, type QueueRunDeps } from "../src/queue-run.js";
import {
  GatewayReporter,
  REPORTED_JOURNAL,
} from "../src/reporting/reporter.js";
import type { Resolution } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import {
  filed,
  gatewayDouble,
  record,
  typesOf,
  type Answer,
} from "./gateway-double.js";
import {
  ADAPTER,
  DISPATCH,
  ScriptedFetcher,
  barcodeOf,
} from "./run-doubles.js";

/**
 * `resolution-runtime-retries-a-refused-batch`: a run that still cannot file
 * after every resend never reports success.
 *
 * 🔑 **Why a resolution run sends nothing terminal.** `error` ends the whole
 * run at the gateway, and the items whose findings were not filed would never
 * be served again. Sending nothing and exiting 1 lets the queue mark the task
 * failed; the gateway's reconcile then ends only this leg, and the next leg
 * serves exactly the unfiled items. A read run has no next leg, so it says
 * `error` with the count — and exits 1 as well.
 */

// ── The reporter keeps a batch until it is acknowledged ──────────────

describe("the reporter, when the gateway will not take a batch", () => {
  let dir = "";
  let fresh = 0;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "unfiled-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** The real client over the double, answering resolutions as told. */
  function reporterOver(
    answer: (n: number) => "apply" | "throttle",
    options: { flushAt?: number; dropAnswerEvery?: number | null } = {},
  ) {
    let batches = 0;
    const gateway = gatewayDouble({}, (event) =>
      event["type"] === "resolutions" ? answer(++batches) : "apply",
    );
    const lines: string[] = [];
    // Its own journal each time: a reporter that read another's would skip
    // findings already acknowledged there.
    const runDir = path.join(dir, `reporter-${++fresh}`);
    const reporter = new GatewayReporter(gateway.client, {
      runDir,
      flushAt: options.flushAt ?? 2,
      log: (m) => lines.push(m),
      dropAnswerEvery: options.dropAnswerEvery ?? null,
    });
    return {
      gateway,
      reporter,
      lines,
      journal: path.join(runDir, REPORTED_JOURNAL),
    };
  }

  /** Findings made by the real pipeline, one per item. */
  async function findings(count: number) {
    const made: Resolution[] = [];
    await runList(
      Array.from({ length: count }, (_, i) => ({
        barcode: barcodeOf(i),
        clientSku: `SKU-${i}`,
        productName: null,
        partNumber: null,
        brand: null,
      })),
      ADAPTER,
      new ScriptedFetcher(),
      {
        ...RUN_DEFAULTS,
        runDir: path.join(dir, `made-${++fresh}`),
        onResolved: (resolution) => {
          made.push(resolution);
          return Promise.resolve();
        },
      },
    );
    return made;
  }

  it("🔴 keeps every finding of a batch it could not file, and counts them", async () => {
    // Six attempts at 429, then the client gives up: the batch was never
    // acknowledged, so it is still the reporter's — never spliced away first.
    const { gateway, reporter, journal } = reporterOver(() => "throttle");
    await reporter.load();
    for (const finding of await findings(3)) await reporter.offer(finding);

    expect(
      gateway.events.filter((e) => e["type"] === "resolutions"),
    ).toHaveLength(6);
    expect(reporter.filingFailed).toBe(true);
    expect(reporter.isReporting).toBe(false);
    // The batch of two, and the third finding offered after it.
    expect(reporter.unfiledCount).toBe(3);
    await expect(readFile(journal, "utf8")).rejects.toThrow();
  });

  it("files what was acknowledged and counts only the rest", async () => {
    const { gateway, reporter } = reporterOver((n) =>
      n === 1 ? "apply" : "throttle",
    );
    await reporter.load();
    for (const finding of await findings(5)) await reporter.offer(finding);
    await reporter.flush();

    expect(filed(gateway.answered)).toEqual(["SKU-0", "SKU-1"]);
    expect(reporter.unfiledCount).toBe(3);
  });

  it("a batch that clears inside the bound is filed and nothing is unfiled", async () => {
    const { gateway, reporter } = reporterOver((n) =>
      n <= 3 ? "throttle" : "apply",
    );
    await reporter.load();
    for (const finding of await findings(2)) await reporter.offer(finding);

    expect(filed(gateway.answered)).toEqual(["SKU-0", "SKU-1"]);
    expect(reporter.filingFailed).toBe(false);
    expect(reporter.unfiledCount).toBe(0);
  });

  it("🔴 sends no `completed`, `yielded` or `error` once filing has failed", async () => {
    for (const end of ["completed", "yielded", "error"] as const) {
      const { gateway, reporter } = reporterOver(() => "throttle");
      await reporter.load();
      for (const finding of await findings(1)) await reporter.offer(finding);
      if (end === "completed") await reporter.reportCompleted(4);
      if (end === "yielded") await reporter.reportYielded(4);
      if (end === "error") await reporter.reportError("a crash after it");
      expect(
        typesOf(gateway.events).filter((t) => t !== "resolutions"),
      ).toEqual([]);
      expect(reporter.unfiledCount).toBe(1);
    }
  });

  it("CONTROL: a refusal no resend fixes still lets an `error` through", async () => {
    // The 400 case is unchanged: it says the shapes disagree, which says
    // nothing about whether an error event can be delivered.
    const gateway = gatewayDouble({}, (event) =>
      event["type"] === "resolutions" ? "refuse" : "apply",
    );
    const reporter = new GatewayReporter(gateway.client, {
      runDir: dir,
      flushAt: 1,
      log: () => undefined,
    });
    await reporter.load();
    for (const finding of await findings(1)) await reporter.offer(finding);
    await reporter.reportError("boom");
    expect(typesOf(gateway.events)).toEqual(["resolutions", "error"]);
    expect(reporter.filingFailed).toBe(false);
    expect(reporter.unfiledCount).toBe(1);
  });
});

// ── A resolution run ─────────────────────────────────────────────────

describe("a resolution run that cannot file its findings never reports success", () => {
  let root = "";
  let fresh = 0;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "unfiled-run-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(
    answer: (n: number) => Answer,
    options: { items?: number; crash?: boolean; capture?: boolean } = {},
  ) {
    const items = options.items ?? 4;
    // Its own directory each time: a second run over the first's journal
    // would resume rather than buy.
    const runDir = path.join(root, `run-${++fresh}`);
    let batches = 0;
    const { client, events, answered, captures } = gatewayDouble(
      {
        retailerSlug: "fake",
        items: Array.from({ length: items }, (_, i) => ({
          barcode: barcodeOf(i),
          clientSku: `SKU-${i}`,
          capture: options.capture === true,
        })),
        pagesAtOnce: 1,
        ...(options.capture === true
          ? { capture: { enabled: true, budget: 10, format: "page_html" } }
          : {}),
      },
      (event) =>
        event["type"] === "resolutions" ? answer(++batches) : "apply",
    );
    const fetcher = new ScriptedFetcher({
      distinctListings: options.capture === true,
    });
    const reporter = new GatewayReporter(client, {
      runDir,
      flushAt: 1,
      log: () => undefined,
    });
    const lines: string[] = [];
    const crashing: QueueRunDeps["runList"] = async (...args) => {
      await runList(...args);
      throw new Error("a crash after the findings");
    };
    const deps: QueueRunDeps = {
      dispatch: DISPATCH,
      client,
      reporter,
      adapterFor: () => ADAPTER,
      fetcher,
      runList: options.crash === true ? crashing : runList,
      baseOptions: { ...RUN_DEFAULTS, runDir },
      log: (m) => lines.push(m),
    };
    return { deps, events, answered, captures, fetcher, lines };
  }

  it("🔴 sends neither `completed`, `yielded` nor `error`, and says how many were not filed", async () => {
    const { deps, events, lines } = run(() => "throttle");
    const result = await runDispatchedJob(deps);

    expect(typesOf(events).filter((t) => t !== "resolutions")).toEqual([]);
    expect(result.unfiled).toBeGreaterThan(0);
    expect(result.unfiled).toBe(result.resolutions.length);
    expect(lines.join("\n")).toContain(
      `${result.unfiled} finding(s) could not be filed`,
    );
  });

  it("🔴 takes no new item once it cannot file, so nothing more is bought for nothing", async () => {
    const whole = run(() => "apply");
    await runDispatchedJob(whole.deps);
    const { deps, fetcher } = run(() => "throttle");
    const result = await runDispatchedJob(deps);

    expect(result.resolutions.length).toBeLessThan(4);
    expect(fetcher.fetches).toBeLessThan(whole.fetcher.fetches);
  });

  it("🔴 a refusal no resend fixes also stops the run taking items, so no page is bought that cannot be filed", async () => {
    const whole = run(() => "apply");
    await runDispatchedJob(whole.deps);
    const { deps, fetcher, events } = run(() => "refuse");
    const result = await runDispatchedJob(deps);

    expect(result.resolutions.length).toBeLessThan(4);
    expect(fetcher.fetches).toBeLessThan(whole.fetcher.fetches);
    expect(result.unfiled).toBe(result.resolutions.length);
    expect(typesOf(events)).toEqual(["resolutions"]);
  });

  it("🔴 uploads no evidence once filing has stopped", async () => {
    for (const answer of ["refuse", "throttle"] as const) {
      const { deps, captures } = run(() => answer, { capture: true });
      await runDispatchedJob(deps);
      expect(captures).toEqual([]);
    }
  });

  it("CONTROL: evidence is uploaded while filing works", async () => {
    const { deps, captures } = run(() => "apply", { capture: true });
    await runDispatchedJob(deps);
    expect(captures).toHaveLength(4);
  });

  it("files the findings it could, and counts only the rest", async () => {
    const { deps, answered } = run((n) => (n === 1 ? "apply" : "throttle"));
    const result = await runDispatchedJob(deps);

    expect(filed(answered)).toEqual(["SKU-0"]);
    expect(result.unfiled).toBe(result.resolutions.length - 1);
  });

  it("🔴 a crash after filing failed still sends no `error`, and the crash is not swallowed", async () => {
    const { deps, events } = run(() => "throttle", { crash: true });
    await expect(runDispatchedJob(deps)).rejects.toThrow(/a crash after/);
    expect(typesOf(events).filter((t) => t !== "resolutions")).toEqual([]);
  });

  it("CONTROL: a run whose batches clear inside the bound completes, with nothing unfiled", async () => {
    const { deps, events, answered } = run((n) =>
      n % 2 === 1 ? "throttle" : "apply",
    );
    const result = await runDispatchedJob(deps);

    expect(filed(answered)).toEqual(["SKU-0", "SKU-1", "SKU-2", "SKU-3"]);
    expect(typesOf(events).at(-1)).toBe("completed");
    expect(result.unfiled).toBe(0);
  });
});

// ── Through the container's entry point ──────────────────────────────

/**
 * The container as the queue starts it: `main.ts`, imported with the
 * environment a Job carries, against a gateway and a queue on this machine's
 * loopback and a replayed (empty) corpus. Nothing leaves the machine and
 * nothing is bought.
 */
describe("the container's exit code", () => {
  const RESOLUTION_RUN_ID = DISPATCH.resolutionRunId;
  const READ_RUN_ID = "55555555-5555-4555-8555-555555555555";
  let server: Server;
  let base = "";
  let dir = "";
  let payload: Record<string, unknown> = {};
  /**
   * How a findings or readings batch is answered. `signal-then-*` sends this
   * process SIGTERM as the first batch arrives — the cluster stopping the
   * container mid-filing — and then holds it in a 60 s resend, or accepts it.
   */
  let filings:
    "refuse" | "accept" | "gone" | "signal-then-wait" | "signal-then-accept" =
    "refuse";
  let signalled = false;
  let signalSent: () => void = () => undefined;
  let signal = Promise.resolve();
  const posted: Record<string, unknown>[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "unfiled-main-"));
    posted.length = 0;
    signalled = false;
    signal = new Promise<void>((resolve) => {
      signalSent = resolve;
    });
    server = createServer((req, res) => {
      const url = req.url ?? "";
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const send = (status: number, json: unknown, headers = {}) => {
          res.writeHead(status, {
            "Content-Type": "application/json",
            ...headers,
          });
          res.end(JSON.stringify(json));
        };
        if (req.method === "GET" && url.startsWith("/api/tasks/")) {
          return send(200, { payload });
        }
        if (
          req.method === "GET" &&
          url.endsWith(`/runs/${RESOLUTION_RUN_ID}`)
        ) {
          return send(200, {
            retailerSlug: "newegg",
            items: [0, 1].map((i) => ({
              barcode: barcodeOf(i),
              clientSku: `SKU-${i}`,
            })),
            pagesAtOnce: 1,
          });
        }
        if (req.method === "GET" && url.endsWith(`/reads/${READ_RUN_ID}`)) {
          return send(200, {
            retailerSlug: "newegg",
            listings: [
              { itemId: "N82E1", url: "https://www.newegg.com/p/N82E1" },
            ],
          });
        }
        if (req.method === "POST" && url.endsWith("/events")) {
          const event = record(JSON.parse(body));
          posted.push(event);
          const filing =
            event["type"] === "resolutions" || event["type"] === "readings";
          if (!filing || filings === "accept") {
            return send(200, { applied: 1 });
          }
          if (filings === "refuse") {
            return send(
              429,
              { message: "Too Many Requests" },
              { "Retry-After": "0" },
            );
          }
          if (filings === "gone") return send(404, { message: "ended" });
          if (!signalled) {
            signalled = true;
            process.emit("SIGTERM", "SIGTERM");
            signalSent();
          }
          return filings === "signal-then-accept"
            ? send(200, { applied: 1 })
            : send(
                429,
                { message: "Too Many Requests" },
                { "Retry-After": "60" },
              );
        }
        return send(404, {});
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the loopback server has no port");
    }
    base = `http://127.0.0.1:${address.port}`;
    const corpus = path.join(dir, "empty.json");
    await writeFile(
      corpus,
      JSON.stringify({
        // The listing a read run reads; a resolution's searches are not in
        // it, so each of its items is a failed finding — still a finding.
        entries: [
          { url: "https://www.newegg.com/p/N82E1", body: "<html></html>" },
        ],
      }),
      "utf8",
    );
    vi.stubEnv("TASK_RECORD_ID", "task-1");
    vi.stubEnv("QUEUE_API_URL", base);
    vi.stubEnv("RESOLUTION_GATEWAY_URL", base);
    vi.stubEnv("RESOLUTION_GATEWAY_USER", "u");
    vi.stubEnv("RESOLUTION_GATEWAY_PASSWORD", "p");
    vi.stubEnv("RESOLUTION_REPLAY_CORPUS", corpus);
    vi.stubEnv("RESOLUTION_RUN_DIR", path.join(dir, "run"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    process.exitCode = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  /** Run the container once; its exit code, as the process would end with it. */
  async function container(): Promise<number> {
    vi.resetModules();
    await import("../src/main.js");
    const code = process.exitCode;
    process.exitCode = undefined;
    return typeof code === "number" ? code : Number(code ?? 0);
  }

  const types = (): unknown[] =>
    posted.map((e) => e["type"]).filter((t) => t !== "progress");

  /** `process.exit`, as the stopped container calls it. */
  class Exited extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }

  /**
   * Run the container until the cluster's SIGTERM ends it, moving time
   * `afterSignalMs` past the signal; the code it exits with.
   *
   * ⚠️ Fake timers that still advance with real time, so the loopback
   * requests go on while the shutdown's waits are measured on the fake clock
   * — and the 28.5 s backstop, never reached, is dropped with them.
   */
  async function stoppedContainer(afterSignalMs: number): Promise<number> {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout", "Date"],
    });
    try {
      vi.spyOn(process, "exit").mockImplementation((code) => {
        throw new Exited(Number(code ?? 0));
      });
      vi.resetModules();
      const running = import("../src/main.js").then(
        () => null,
        (error: unknown) => error,
      );
      await signal;
      await vi.advanceTimersByTimeAsync(afterSignalMs);
      const outcome = await running;
      if (!(outcome instanceof Exited)) {
        throw new Error(`the container did not exit: ${String(outcome)}`);
      }
      return outcome.code;
    } finally {
      vi.useRealTimers();
    }
  }

  const RESOLUTION_PAYLOAD = {
    resolution_run_id: RESOLUTION_RUN_ID,
    tenant_id: DISPATCH.tenantId,
    organization_id: DISPATCH.organizationId,
    watchlist_id: DISPATCH.watchlistId,
    retailer_slug: "newegg",
  };

  it("🔴 a resolution run stopped while a batch waits out a 60 s Retry-After exits 1, sending nothing terminal", async () => {
    payload = RESOLUTION_PAYLOAD;
    filings = "signal-then-wait";
    // The closing steps give up 27 s after the signal, the batch unfiled.
    expect(await stoppedContainer(27_100)).toBe(1);
    expect(types()).toEqual(["resolutions"]);
  });

  it("🔴 a read run stopped while a batch waits out a 60 s Retry-After sends `error` with the count and exits 1", async () => {
    payload = { listing_read_run_id: READ_RUN_ID };
    filings = "signal-then-wait";
    expect(await stoppedContainer(27_100)).toBe(1);
    expect(types()).toEqual(["readings", "error"]);
    expect(String(posted.at(-1)?.["message"])).toMatch(
      /1 of 1 reading\(s\) were not accepted/,
    );
  });

  it("CONTROL: a stopped container whose every batch was filed exits 0", async () => {
    payload = RESOLUTION_PAYLOAD;
    filings = "signal-then-accept";
    expect(await stoppedContainer(0)).toBe(0);
    expect(types()).toEqual(["resolutions", "completed"]);

    posted.length = 0;
    signalled = false;
    signal = new Promise<void>((resolve) => {
      signalSent = resolve;
    });
    payload = { listing_read_run_id: READ_RUN_ID };
    expect(await stoppedContainer(0)).toBe(0);
    expect(types()).toEqual(["readings", "completed"]);
  });

  it("🔴 a read run a person cancelled (the gateway says it is gone) exits 0", async () => {
    payload = { listing_read_run_id: READ_RUN_ID };
    filings = "gone";
    expect(await container()).toBe(0);
    expect(types()).toEqual(["readings"]);
  });

  it("🔴 a resolution run that cannot file exits 1 and sends nothing terminal", async () => {
    payload = {
      resolution_run_id: RESOLUTION_RUN_ID,
      tenant_id: DISPATCH.tenantId,
      organization_id: DISPATCH.organizationId,
      watchlist_id: DISPATCH.watchlistId,
      retailer_slug: "newegg",
    };
    filings = "refuse";
    expect(await container()).toBe(1);
    expect(types().filter((t) => t !== "resolutions")).toEqual([]);
    expect(
      types().filter((t) => t === "resolutions").length,
    ).toBeGreaterThanOrEqual(6);
  });

  it("🔴 a read run that cannot file sends `error` naming the count, and exits 1", async () => {
    payload = { listing_read_run_id: READ_RUN_ID };
    filings = "refuse";
    expect(await container()).toBe(1);
    expect(types()).toEqual([...Array<string>(6).fill("readings"), "error"]);
    expect(String(posted.at(-1)?.["message"])).toMatch(
      /1 of 1 reading\(s\) were not accepted/,
    );
  });

  it("CONTROL: both run kinds exit 0 and report success when every batch is filed", async () => {
    filings = "accept";
    payload = { listing_read_run_id: READ_RUN_ID };
    expect(await container()).toBe(0);
    expect(types()).toEqual(["readings", "completed"]);

    posted.length = 0;
    payload = {
      resolution_run_id: RESOLUTION_RUN_ID,
      tenant_id: DISPATCH.tenantId,
      organization_id: DISPATCH.organizationId,
      watchlist_id: DISPATCH.watchlistId,
      retailer_slug: "newegg",
    };
    expect(await container()).toBe(0);
    expect(types().at(-1)).toBe("completed");
  });
});
