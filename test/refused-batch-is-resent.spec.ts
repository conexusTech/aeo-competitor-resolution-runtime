import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATTEMPTS,
  CAPTURE_QUOTA_EXHAUSTED,
  GatewayClient,
  MAX_WAIT_MS,
  ReadRunClient,
  nextWait,
  retryAfterMs,
} from "../src/gateway/client.js";
import type { CaptureArtifact } from "../src/capture/types.js";
import { RUN_IDENTITY } from "./gateway-double.js";

/**
 * `resolution-runtime-retries-a-refused-batch`: a batch the gateway refuses
 * with 429, or answers 5xx, is sent again after the wait the gateway names,
 * within a bound — and nothing else is.
 *
 * 🔑 **The real client over a `fetch` double**, so what is checked is the
 * requests the gateway would see and when it would see them. The timing
 * checks use the client's own `sleep` under fake timers: a resend that came a
 * millisecond early would be refused again by the gateway, so "no sooner
 * than" is the property, not "about".
 */

const CREDS = { baseUrl: "http://gateway.test", user: "u", password: "p" };
const READ_RUN_ID = "55555555-5555-4555-8555-555555555555";

/** A fetch that answers from a script, the last answer repeating. */
function scripted(answers: readonly (() => Response)[]) {
  const at: number[] = [];
  const fetch: typeof globalThis.fetch = () => {
    at.push(Date.now());
    const answer = answers[Math.min(at.length - 1, answers.length - 1)];
    if (answer === undefined) throw new Error("no answer scripted");
    return Promise.resolve(answer());
  };
  return { fetch, at };
}

const answer =
  (status: number, headers: Record<string, string> = {}, body = "") =>
  () =>
    new Response(status === 204 ? null : body, { status, headers });
const ok = () => () =>
  new Response(JSON.stringify({ applied: 1 }), { status: 200 });

/** A client that records each wait instead of waiting. */
function recording(answers: readonly (() => Response)[]) {
  const { fetch, at } = scripted(answers);
  const waits: number[] = [];
  const client = new GatewayClient(CREDS, RUN_IDENTITY, {
    fetch,
    log: () => undefined,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  return { client, at, waits };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a refused batch is sent again after the wait the gateway names", () => {
  it("🔴 waits out Retry-After: 7, never less, and is filed once", async () => {
    vi.useFakeTimers();
    const { fetch, at } = scripted([answer(429, { "Retry-After": "7" }), ok()]);
    // No `sleep` seam: the client's own wait, on the faked timers.
    const client = new GatewayClient(CREDS, RUN_IDENTITY, {
      fetch,
      log: () => undefined,
    });
    const sending = client.reportCompleted(3);

    await vi.advanceTimersByTimeAsync(6_999);
    expect(at).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(7_000);
    await expect(sending).resolves.toEqual({ kind: "applied" });
  });

  it("🔴 reads an HTTP-date Retry-After as the time to send again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T10:00:00Z"));
    const { fetch, at } = scripted([
      answer(503, { "Retry-After": "Fri, 18 Dec 2026 10:00:12 GMT" }),
      ok(),
    ]);
    const client = new GatewayClient(CREDS, RUN_IDENTITY, {
      fetch,
      log: () => undefined,
    });
    const sending = client.reportCompleted(3);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(at).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    await expect(sending).resolves.toEqual({ kind: "applied" });
  });

  it("backs off when the gateway names no wait", async () => {
    const { client, waits } = recording([answer(503), answer(503), ok()]);
    await expect(client.reportCompleted(1)).resolves.toEqual({
      kind: "applied",
    });
    expect(waits).toEqual([5_000, 15_000]);
  });

  it("resends a job fetch the gateway answered 429", async () => {
    const job = {
      retailerSlug: "newegg",
      items: [{ barcode: "812348010540", clientSku: "SKU-0" }],
    };
    const { client, waits, at } = recording([
      answer(429, { "Retry-After": "3" }),
      () => new Response(JSON.stringify(job), { status: 200 }),
    ]);
    const fetched = await client.fetchJob();
    expect(fetched.items).toHaveLength(1);
    expect(at).toHaveLength(2);
    expect(waits).toEqual([3_000]);
  });

  it("a read run's batch is resent the same way", async () => {
    const { fetch, at } = scripted([answer(429, { "Retry-After": "2" }), ok()]);
    const waits: number[] = [];
    const client = new ReadRunClient(CREDS, READ_RUN_ID, {
      fetch,
      log: () => undefined,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    await expect(client.reportCompleted(1)).resolves.toEqual({
      kind: "applied",
    });
    expect(at).toHaveLength(2);
    expect(waits).toEqual([2_000]);
  });
});

describe("the resend is bounded", () => {
  it(`🔴 makes at most ${ATTEMPTS} attempts, however short the wait`, async () => {
    const { client, at } = recording([answer(429, { "Retry-After": "0" })]);
    const outcome = await client.reportCompleted(1);
    expect(outcome.kind).toBe("unreachable");
    expect(at).toHaveLength(6);
  });

  it("makes six attempts at a gateway that keeps failing with no wait named", async () => {
    const { client, at, waits } = recording([answer(503)]);
    expect((await client.reportCompleted(1)).kind).toBe("unreachable");
    expect(at).toHaveLength(6);
    // 🔑 About 3 min 50 s in all: long enough to outlast a gateway restart,
    // inside the 5-minute bound.
    expect(waits).toEqual([5_000, 15_000, 30_000, 60_000, 120_000]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_WAIT_MS);
  });

  it("🔴 waits at most five minutes in all, then gives up", async () => {
    // Two waits of 120 s are 240 s; a third would be 360 s.
    const { client, at, waits } = recording([
      answer(429, { "Retry-After": "120" }),
    ]);
    expect((await client.reportCompleted(1)).kind).toBe("unreachable");
    expect(waits).toEqual([120_000, 120_000]);
    expect(at).toHaveLength(3);
    expect(MAX_WAIT_MS).toBe(300_000);
  });

  it("does not wait out a Retry-After longer than the bound at all", async () => {
    const { client, at, waits } = recording([
      answer(429, { "Retry-After": "301" }),
    ]);
    expect((await client.reportCompleted(1)).kind).toBe("unreachable");
    expect(waits).toEqual([]);
    expect(at).toHaveLength(1);
  });

  it("gives up on a job fetch the same way, saying what it was doing", async () => {
    const { client, at } = recording([answer(429, { "Retry-After": "0" })]);
    await expect(client.fetchJob()).rejects.toThrow(/could not fetch the job/);
    expect(at).toHaveLength(6);
  });

  it("🔴 never resends any other 4xx", async () => {
    for (const status of [400, 401, 403, 405, 409, 413, 422]) {
      const { client, at } = recording([
        answer(status, { "Retry-After": "1" }),
      ]);
      expect(await client.reportCompleted(1)).toMatchObject({
        kind: "refused",
        status,
      });
      expect(at).toHaveLength(1);
    }
  });

  it("reads a 404 as the run gone, never as something to resend", async () => {
    const { client, at } = recording([answer(404, { "Retry-After": "1" })]);
    expect((await client.reportCompleted(1)).kind).toBe("run-gone");
    expect(at).toHaveLength(1);
  });
});

describe("reading Retry-After", () => {
  const now = Date.parse("2026-12-18T10:00:00Z");

  it("reads delay-seconds and an HTTP-date", () => {
    expect(retryAfterMs("7", now)).toBe(7_000);
    expect(retryAfterMs(" 0 ", now)).toBe(0);
    expect(retryAfterMs("Fri, 18 Dec 2026 10:01:00 GMT", now)).toBe(60_000);
  });

  it("reads a date already past as no wait, and nonsense as none named", () => {
    expect(retryAfterMs("Fri, 18 Dec 2026 09:00:00 GMT", now)).toBe(0);
    expect(retryAfterMs("soon", now)).toBeNull();
    expect(retryAfterMs(null, now)).toBeNull();
    expect(retryAfterMs("9".repeat(65), now)).toBeNull();
    // Numeric but not whole seconds: the backoff, never read as a date.
    expect(retryAfterMs("1.5", now)).toBeNull();
    expect(retryAfterMs("-1", now)).toBeNull();
    expect(nextWait(1, 0, "1.5", now)).toBe(5_000);
    // A date before 1970 is no time the gateway could mean: the backoff.
    expect(retryAfterMs("Thu, 01 Jan 1960 00:00:00 GMT", now)).toBeNull();
  });

  it("gives up rather than wait past the bound", () => {
    expect(nextWait(1, 0, "300", now)).toBe(300_000);
    expect(nextWait(1, 1, "300", now)).toBeNull();
    expect(nextWait(ATTEMPTS, 0, "0", now)).toBeNull();
  });
});

describe("a capture is resent after the run's ceiling, never after a spent quota", () => {
  const artifact: CaptureArtifact = {
    format: "page_html",
    sourceUrl: "https://www.newegg.com/p/N82E1",
    capturedAt: "2026-12-18T10:00:00Z",
    byteSize: 19,
    sha256: "a".repeat(64),
    contentBase64: Buffer.from("<html>a page</html>").toString("base64"),
  };
  const post = (client: GatewayClient) =>
    client.postCapture({
      clientSku: "SKU-0",
      barcode: "812348010540",
      artifact,
    });
  const stored = () => () =>
    new Response(JSON.stringify({ storage_key: "k/1" }), { status: 201 });

  it("🔴 resends a 429 that names its wait and is not the quota", async () => {
    const { client, at, waits } = recording([
      answer(429, { "Retry-After": "2" }, '{"code":"THROTTLED"}'),
      stored(),
    ]);
    await expect(post(client)).resolves.toEqual({
      kind: "stored",
      storageKey: "k/1",
    });
    expect(at).toHaveLength(2);
    expect(waits).toEqual([2_000]);
  });

  it("🔴 never resends a spent quota, even one that names a wait", async () => {
    const { client, at } = recording([
      answer(
        429,
        { "Retry-After": "2" },
        JSON.stringify({ code: CAPTURE_QUOTA_EXHAUSTED, message: "spent" }),
      ),
    ]);
    expect((await post(client)).kind).toBe("refused");
    expect(at).toHaveLength(1);
  });

  it("🔴 never resends a 429 that names no wait — the quota as the gateway sends it", async () => {
    const { client, at } = recording([answer(429, {}, "quota exhausted")]);
    expect((await post(client)).kind).toBe("refused");
    expect(at).toHaveLength(1);
  });

  it("gives up on a ceiling that never clears, within the bound", async () => {
    const { client, at } = recording([answer(429, { "Retry-After": "0" })]);
    expect((await post(client)).kind).toBe("unreachable");
    expect(at).toHaveLength(6);
  });
});
