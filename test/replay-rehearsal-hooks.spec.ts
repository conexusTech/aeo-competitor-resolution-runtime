import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  REPLAY_CORPUS_ENV,
  REPLAY_DROP_ANSWER_ENV,
  REPLAY_PAGE_DELAY_ENV,
  fetcherFromEnv,
  replayDropAnswerEvery,
} from "../src/fetcher/select.js";
import {
  GatewayReporter,
  REPORTED_JOURNAL,
} from "../src/reporting/reporter.js";
import type { Resolution } from "../src/resolve.js";
import { RUN_DEFAULTS, runList } from "../src/run.js";
import { filed, gatewayDouble, record } from "./gateway-double.js";
import { ADAPTER, ScriptedFetcher, barcodeOf } from "./run-doubles.js";

/**
 * Two replay-only hooks a rehearsal needs (`resolution-runtime-retries-a-refused-batch`):
 * a page delay, so a replayed run goes at a retailer's pace, and a discarded
 * answer, so a rehearsal can prove a resent batch is filed once.
 *
 * 🔴 **Neither may reach a paid run.** The delay is read only once a replay
 * is selected; the discarded answer is refused at start-up outside one.
 */

const URL = "https://www.newegg.com/p/N82E1";

function corpusPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "rehearsal-hooks-"));
  const file = path.join(dir, "c.json");
  writeFileSync(
    file,
    JSON.stringify({ entries: [{ url: URL, body: "<html/>" }] }),
  );
  return file;
}

/** An environment that records every name read from it. */
function watched(values: Record<string, string>) {
  const read = new Set<string>();
  const env: NodeJS.ProcessEnv = new Proxy(values, {
    get(target, name) {
      if (typeof name === "string") read.add(name);
      const value: unknown = Reflect.get(target, name);
      return value;
    },
  });
  return { env, read };
}

afterEach(() => {
  vi.useRealTimers();
});

describe(REPLAY_PAGE_DELAY_ENV, () => {
  it("🔴 is never read on the live path, however it is set", () => {
    const { env, read } = watched({ [REPLAY_PAGE_DELAY_ENV]: "250" });
    // No vendor credential here, so the live fetcher refuses to be built —
    // after the choice of path, which is what is under test.
    expect(() => fetcherFromEnv(env)).toThrow(/BRIGHTDATA_API_KEY/);
    expect(read.has(REPLAY_CORPUS_ENV)).toBe(true);
    expect(read.has(REPLAY_PAGE_DELAY_ENV)).toBe(false);
  });

  it("serves each replayed page after the delay, never before", async () => {
    vi.useFakeTimers();
    const fetcher = fetcherFromEnv({
      [REPLAY_CORPUS_ENV]: corpusPath(),
      [REPLAY_PAGE_DELAY_ENV]: "250",
    });
    let served = false;
    const page = fetcher.fetch(URL).then((result) => {
      served = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(served).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await page).body).toBe("<html/>");
  });

  it("serves at once when unset, as every replay did before", async () => {
    const fetcher = fetcherFromEnv({ [REPLAY_CORPUS_ENV]: corpusPath() });
    await expect(fetcher.fetch(URL)).resolves.toMatchObject({
      body: "<html/>",
    });
  });

  it("refuses a value that is not a whole number", () => {
    expect(() =>
      fetcherFromEnv({
        [REPLAY_CORPUS_ENV]: corpusPath(),
        [REPLAY_PAGE_DELAY_ENV]: "fast",
      }),
    ).toThrow(REPLAY_PAGE_DELAY_ENV);
  });
});

describe(REPLAY_DROP_ANSWER_ENV, () => {
  it("🔴 is refused at start-up when the run is live", () => {
    expect(() =>
      replayDropAnswerEvery({ [REPLAY_DROP_ANSWER_ENV]: "3" }),
    ).toThrow(/replay only/);
  });

  it("is nothing when unset, live or replayed", () => {
    expect(replayDropAnswerEvery({})).toBeNull();
    expect(replayDropAnswerEvery({ [REPLAY_DROP_ANSWER_ENV]: "" })).toBeNull();
    expect(
      replayDropAnswerEvery({ [REPLAY_CORPUS_ENV]: "/c.json" }),
    ).toBeNull();
  });

  it("is read in a replay, and every batch is never asked for", () => {
    const replay = { [REPLAY_CORPUS_ENV]: "/c.json" };
    expect(
      replayDropAnswerEvery({ ...replay, [REPLAY_DROP_ANSWER_ENV]: "3" }),
    ).toBe(3);
    // Discarding every answer would mean no batch is ever filed.
    expect(() =>
      replayDropAnswerEvery({ ...replay, [REPLAY_DROP_ANSWER_ENV]: "1" }),
    ).toThrow(/at least 2/);
  });
});

describe("a discarded answer sends the batch again, and it is recorded once", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "drop-answer-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("resends every second batch, and the journal holds each finding once", async () => {
    const gateway = gatewayDouble({});
    const reporter = new GatewayReporter(gateway.client, {
      runDir: path.join(dir, "run"),
      flushAt: 1,
      log: () => undefined,
      dropAnswerEvery: 2,
    });
    await reporter.load();
    const made: Resolution[] = [];
    await runList(
      [0, 1, 2].map((i) => ({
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
        runDir: path.join(dir, "made"),
        onResolved: (resolution) => {
          made.push(resolution);
          return Promise.resolve();
        },
      },
    );
    for (const finding of made) await reporter.offer(finding);

    expect(filed(gateway.events)).toEqual([
      "SKU-0",
      "SKU-1",
      "SKU-1",
      "SKU-2",
      "SKU-2",
    ]);
    const journal = await readFile(
      path.join(dir, "run", REPORTED_JOURNAL),
      "utf8",
    );
    expect(
      journal
        .trim()
        .split("\n")
        .map((line) => String(record(JSON.parse(line))["clientSku"])),
    ).toEqual(["SKU-0", "SKU-1", "SKU-2"]);
    expect(reporter.unfiledCount).toBe(0);
  });
});
