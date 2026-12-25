import { describe, expect, it } from "vitest";

import { artifactFrom, CAPTURE_DISABLED } from "../src/capture/types.js";
import {
  GATEWAY_PASSWORD_ENV,
  GATEWAY_URL_ENV,
  GATEWAY_USER_ENV,
  GatewayClient,
  MAX_RESOLUTIONS_PER_EVENT,
  RunGone,
  gatewayFromEnv,
  parseJob,
} from "../src/gateway/client.js";
import type { JobItem } from "../src/gateway/client.js";
import { MAX_UNVERIFIABLE_REASON_LENGTH } from "../src/adapters/types.js";
import type { Resolution } from "../src/resolve.js";

/**
 * The gateway seam.
 *
 * 🔴 **The status contract IS the retry policy, and getting it backwards is
 * silent in testing and expensive in production.** A container that retries a
 * 400 retries forever; one that gives up on a 5xx throws away findings it had
 * already paid for. Every case below is one of those two mistakes, refused.
 */

const IDENTITY = {
  runId: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
  organizationId: "33333333-3333-4333-8333-333333333333",
};

const CREDS = {
  baseUrl: "http://gateway.local",
  user: "ci",
  password: "secret",
};

const JOB = {
  runId: IDENTITY.runId,
  retailerSlug: "newegg",
  itemsTotal: 2,
  items: [
    { barcode: "649532609635", clientSku: "SKU-001" },
    { barcode: "884102021862", clientSku: "SKU-011" },
  ],
};

const resolution = (clientSku: string): Resolution =>
  ({
    barcode: "649532609635",
    clientSku,
    outcome: "verified",
    identity: null,
    queriesTried: ["CyberPower CP1350PFCLCD"],
    queryTrail: [{ query: "CyberPower CP1350PFCLCD", candidateCount: 1 }],
    candidatesSeen: 1,
    probes: 1,
    requests: 0,
    match: null,
    failure: null,
  }) as unknown as Resolution;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

/**
 * The JSON body of a recorded call.
 *
 * ⚠️ Narrowed rather than `String()`-ed: `init.body` is a `BodyInit`, and
 * stringifying a `ReadableStream` gives "[object Object]" — an assertion
 * against which would pass while checking nothing.
 */
function bodyOf(call: Call | undefined): Record<string, unknown> {
  const body = call?.init?.body;
  if (typeof body !== "string") {
    throw new Error(`the recorded call carries no string body`);
  }
  return JSON.parse(body) as Record<string, unknown>;
}

/** A fetch double that answers from a queue of responses and records calls. */
function stubFetch(answers: (() => Response)[]) {
  const calls: Call[] = [];
  let i = 0;
  const impl = ((url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const answer = answers[Math.min(i, answers.length - 1)];
    i++;
    if (answer === undefined) throw new Error("no answer configured");
    return Promise.resolve(answer());
  }) as unknown as typeof globalThis.fetch;
  return { impl, calls };
}

const ok =
  (body: unknown = { applied: 1 }) =>
  () =>
    new Response(JSON.stringify(body), { status: 200 });
const status =
  (code: number, body = "") =>
  () =>
    new Response(body, { status: code });
const boom = () => () => {
  throw new Error("ECONNRESET");
};

const client = (
  answers: (() => Response)[],
  log: (m: string) => void = () => {},
) => {
  const { impl, calls } = stubFetch(answers);
  return {
    // No real waiting: the backoff is about 3 min 50 s across six attempts,
    // and a suite that pays that per retry case is a suite nobody runs.
    client: new GatewayClient(CREDS, IDENTITY, {
      fetch: impl,
      log,
      sleep: async () => {},
    }),
    calls,
  };
};

describe("credentials", () => {
  it("reads all three at call time and refuses with the names of what is missing", () => {
    expect(() => gatewayFromEnv({})).toThrow(
      new RegExp(
        `${GATEWAY_URL_ENV}, ${GATEWAY_USER_ENV}, ${GATEWAY_PASSWORD_ENV}`,
      ),
    );
    expect(() =>
      gatewayFromEnv({
        [GATEWAY_URL_ENV]: "http://g",
        [GATEWAY_USER_ENV]: "ci",
      }),
    ).toThrow(new RegExp(GATEWAY_PASSWORD_ENV));
  });

  it("says why it refuses at start rather than after spending", () => {
    // 🔑 A run that cannot report is a run whose findings never reach the
    // client, and the money is spent either way — so the refusal belongs before
    // the first fetch, not after the last.
    expect(() => gatewayFromEnv({})).toThrow(/refuses at start rather/);
  });

  it("trims a trailing slash so a url never doubles up", () => {
    expect(
      gatewayFromEnv({
        [GATEWAY_URL_ENV]: "http://g/",
        [GATEWAY_USER_ENV]: "ci",
        [GATEWAY_PASSWORD_ENV]: "s",
      }).baseUrl,
    ).toBe("http://g");
  });
});

describe("fetching the job", () => {
  it("asks the run's own route with Basic auth", async () => {
    const { client: c, calls } = client([ok(JOB)]);
    const job = await c.fetchJob();
    expect(calls[0]?.url).toBe(
      `http://gateway.local/runtime/insights/runs/${IDENTITY.runId}`,
    );
    const auth = (calls[0]?.init?.headers as Record<string, string>)[
      "Authorization"
    ];
    expect(auth).toBe(`Basic ${Buffer.from("ci:secret").toString("base64")}`);
    expect(job.items).toHaveLength(2);
    expect(job.retailerSlug).toBe("newegg");
  });

  it("stops the container when the run has ended", async () => {
    // 🔑 This is the guard that stops a container restarted long after its run
    // was cancelled from buying pages again — the queue deleting a Job is not
    // instantaneous and its retry policy is not ours.
    const { client: c } = client([status(404)]);
    await expect(c.fetchJob()).rejects.toThrow(RunGone);
    await expect(c.fetchJob()).rejects.toThrow(/nothing to resolve/);
  });

  it("does not retry a 404 — an ended run does not un-end", async () => {
    const { client: c, calls } = client([status(404)]);
    await expect(c.fetchJob()).rejects.toThrow(RunGone);
    expect(calls).toHaveLength(1);
  });

  it("retries a 5xx and succeeds on a later attempt", async () => {
    const { client: c, calls } = client([status(503), status(503), ok(JOB)]);
    const job = await c.fetchJob();
    expect(job.itemsTotal).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it("gives up after its attempts, saying what it was doing", async () => {
    const { client: c } = client([boom()]);
    await expect(c.fetchJob()).rejects.toThrow(/could not fetch the job/);
  });
});

describe("the job's shape is checked, not assumed", () => {
  it("refuses a job with no retailer", () => {
    expect(() => parseJob({ items: JOB.items }, "run-1")).toThrow(
      /names no retailer/,
    );
  });

  it("refuses an item missing either identifier", () => {
    expect(() =>
      parseJob({ retailerSlug: "newegg", items: [{ barcode: "1" }] }, "run-1"),
    ).toThrow(/missing barcode or clientSku/);
  });

  it("refuses an empty list, because the gateway will not dispatch one", () => {
    // 🔑 An empty list here means this build and that one disagree — and a run
    // that resolves nothing is reported by the gateway as DEGRADED, which is a
    // confusing answer to a problem that is really this.
    expect(() =>
      parseJob({ retailerSlug: "newegg", items: [] }, "run-1"),
    ).toThrow(/refuses to dispatch an empty list/);
  });
});

/**
 * 🔴 The client's own description, which never crossed the wire.
 *
 * The gateway has always held it — `insights_watchlist_items.product_name`,
 * mapped from the customer's "description" column on upload — and the job
 * envelope did not carry it, so the plan had nothing to fall back on. On the
 * first real customer list that is most of the list: 454 of 494 items carry no
 * part number, and all 494 carry a name.
 *
 * ⚠️ **Absence and malformation are read differently on purpose.** A list with
 * no description column is ordinary and must resolve as it always did; a name
 * that arrives as a number is two builds disagreeing, and reading that as "no
 * name" would hide it behind a run that merely resolved slightly worse.
 */
describe("parseJob and the client's product name", () => {
  const withItems = (items: unknown[]): unknown => ({
    retailerSlug: "newegg",
    items,
  });

  /**
   * The one parsed item, or a failure saying so.
   *
   * ⚠️ A guard rather than `items[0]!`. `noUncheckedIndexedAccess` is on in
   * this repo, and the assertion operator would silence the one check capable
   * of reporting a parser that returned an empty list — which would otherwise
   * read as "the name is undefined", a different defect entirely.
   */
  const onlyItem = (body: unknown): JobItem => {
    const [item] = parseJob(body, "run-1").items;
    if (item === undefined) throw new Error("parseJob returned no items");
    return item;
  };

  it("carries the name through to the item", () => {
    const item = onlyItem(
      withItems([
        {
          barcode: "4711581492066",
          clientSku: "SKU-001",
          productName: "X870 TAICHI CREATOR",
        },
      ]),
    );

    expect(item.productName).toBe("X870 TAICHI CREATOR");
  });

  it("reads an ABSENT name as no name, so an older gateway still runs", () => {
    const item = onlyItem(
      withItems([{ barcode: "4711581492066", clientSku: "SKU-001" }]),
    );

    expect(item.productName).toBeNull();
  });

  it("reads an explicit null the same way", () => {
    const item = onlyItem(
      withItems([
        { barcode: "4711581492066", clientSku: "SKU-001", productName: null },
      ]),
    );

    expect(item.productName).toBeNull();
  });

  it("refuses a name that is not a string", () => {
    // The control on the tolerance above: absent is fine, wrong is not.
    expect(() =>
      parseJob(
        withItems([
          { barcode: "4711581492066", clientSku: "SKU-001", productName: 870 },
        ]),
        "run-1",
      ),
    ).toThrow(/non-string 'productName'/);
  });
});

describe("posting an event", () => {
  it("puts the identity on the envelope in snake_case", async () => {
    const { client: c, calls } = client([ok()]);
    await c.reportProgress({ itemsReported: 25, requestsSpent: 61 });
    const body = bodyOf(calls[0]);
    expect(body["tenant_id"]).toBe(IDENTITY.tenantId);
    expect(body["organization_id"]).toBe(IDENTITY.organizationId);
    expect(body["type"]).toBe("progress");
    expect(body["items_reported"]).toBe(25);
    expect(body["requests_spent"]).toBe(61);
    // No camelCase leaks into the envelope.
    expect(Object.keys(body).filter((k) => /[A-Z]/.test(k))).toEqual([]);
  });

  it("carries the running request counter on a findings batch", async () => {
    // 🔑 The gateway takes a `GREATEST` of this, which is what makes the
    // figure survive a resend. Summing the per-item numbers instead
    // under-reports by every suppressed finding — a live run stored 171 where
    // the container's own counter said 62.
    const { client: c, calls } = client([ok()]);
    await c.reportResolutions([resolution("SKU-001")], 62);
    const body = bodyOf(calls[0]);
    expect(body["requests_spent"]).toBe(62);
  });

  it("omits the counter entirely rather than sending zero", async () => {
    // ⚠️ The gateway reads an ABSENT counter as "this container predates the
    // field" and falls back to the per-item sum. A `0` would tell it the run
    // bought nothing, which is the one answer that is never true of a batch.
    const { client: c, calls } = client([ok()]);
    await c.reportResolutions([resolution("SKU-001")]);
    expect("requests_spent" in bodyOf(calls[0])).toBe(false);
  });

  it("carries what a failed run spent, on the error event", async () => {
    // 🔴 Progress ticks are throttled, so a run that dies early sends none
    // — and the gateway recorded zero spend for exactly that run.
    const { client: c, calls } = client([ok()]);
    await c.reportError("the proxy refused every attempt", undefined, 31);
    const body = bodyOf(calls[0]);
    expect(body["type"]).toBe("error");
    expect(body["requests_spent"]).toBe(31);
  });

  it("keeps the resolutions camelCase, byte for byte", async () => {
    // 🔑 Two contracts in one body, deliberately. A resolution is the object
    // journalled to disk, reposted verbatim — renaming its fields would put a
    // translation layer on the one payload whose value is that it is what the
    // pipeline actually produced.
    const { client: c, calls } = client([ok()]);
    const one = resolution("SKU-001");
    await c.reportResolutions([one]);
    const body = bodyOf(calls[0]) as { resolutions: unknown[] };
    expect(body.resolutions[0]).toEqual(JSON.parse(JSON.stringify(one)));
    expect(Object.keys(body.resolutions[0] as object)).toContain("clientSku");
  });

  it("posts to the events route", async () => {
    const { client: c, calls } = client([ok()]);
    await c.reportCompleted(4211);
    expect(calls[0]?.url).toBe(
      `http://gateway.local/runtime/insights/runs/${IDENTITY.runId}/events`,
    );
    expect(calls[0]?.init?.method).toBe("POST");
  });

  it("sends `yielded` with exactly completed's fields, to the same route", async () => {
    // 🔑 The wire contract: `{ type: "yielded", requests_spent,
    // pages_delivered? }`, this container's own totals, as `completed` carries
    // them. The gateway sums them across a run's containers, so a field
    // either side added or dropped would be summed as zero or not at all.
    const { client: c, calls } = client([ok(), ok(), ok()]);
    await c.reportCompleted(4211, 4000);
    await c.reportYielded(4211, 4000);
    await c.reportYielded(17);
    const completed = bodyOf(calls[0]);
    const yielded = bodyOf(calls[1]);
    expect(calls[1]?.url).toBe(calls[0]?.url);
    expect(yielded["type"]).toBe("yielded");
    expect(yielded["requests_spent"]).toBe(4211);
    expect(yielded["pages_delivered"]).toBe(4000);
    expect(Object.keys(yielded).sort()).toEqual(Object.keys(completed).sort());
    // No figure is never sent as a zero.
    expect("pages_delivered" in bodyOf(calls[2])).toBe(false);
    expect(bodyOf(calls[2])["requests_spent"]).toBe(17);
  });

  it("stamps the build version so a finding traces to an image", async () => {
    const { client: c, calls } = client([ok()]);
    await c.reportCompleted(1);
    const body = bodyOf(calls[0]);
    expect(body["runtime_version"]).toBeTypeOf("string");
  });

  it("truncates an error message rather than letting a stack through", async () => {
    const { client: c, calls } = client([ok()]);
    await c.reportError("x".repeat(5000));
    const body = bodyOf(calls[0]) as { message: string };
    expect(body.message).toHaveLength(2000);
  });
});

describe("the retry policy", () => {
  it("retries a 5xx", async () => {
    const { client: c, calls } = client([status(502), status(502), ok()]);
    expect((await c.reportCompleted(1)).kind).toBe("applied");
    expect(calls).toHaveLength(3);
  });

  it("retries a transport failure", async () => {
    const { client: c, calls } = client([boom(), ok()]);
    expect((await c.reportCompleted(1)).kind).toBe("applied");
    expect(calls).toHaveLength(2);
  });

  it("does NOT retry a 400 — a retry loop against a shape mismatch is forever", async () => {
    const { client: c, calls } = client([status(400, "malformed")]);
    const outcome = await c.reportCompleted(1);
    expect(outcome).toMatchObject({ kind: "refused", status: 400 });
    expect(calls).toHaveLength(1);
  });

  it("does NOT retry a 401 or a 403 — a wrong credential does not improve", async () => {
    for (const code of [401, 403]) {
      const { client: c, calls } = client([status(code)]);
      expect(await c.reportCompleted(1)).toMatchObject({
        kind: "refused",
        status: code,
      });
      expect(calls).toHaveLength(1);
    }
  });

  it("reports a 404 as the run being gone, not as a refusal", async () => {
    // The two need different handling: a refusal means keep running and keep
    // journalling; a gone run means stop spending.
    const { client: c } = client([status(404)]);
    expect(await c.reportCompleted(1)).toMatchObject({ kind: "run-gone" });
  });

  it("gives up as unreachable after every attempt, and says so once", async () => {
    const lines: string[] = [];
    const { client: c, calls } = client([status(500)], (m) => lines.push(m));
    const outcome = await c.reportCompleted(1);
    expect(outcome.kind).toBe("unreachable");
    expect(calls).toHaveLength(6);
    // ⚠️ Not acknowledged, and the message says what happens next — the
    // container will not report success.
    expect(lines).toHaveLength(1);
    expect(lines.join(" ")).toMatch(/will not report success/);
  });

  it("carries the gateway's own detail on a refusal, for diagnosis", async () => {
    const { client: c } = client([
      status(400, "resolutions.0.outcome invalid"),
    ]);
    const outcome = await c.reportCompleted(1);
    expect(outcome).toMatchObject({
      kind: "refused",
      detail: expect.stringContaining("resolutions.0.outcome") as unknown,
    });
  });
});

describe("the batch cap is a cross-repo contract", () => {
  it("matches the gateway's declared maximum", () => {
    // 🔑 The receiving DTO declares `@ArrayMaxSize(250)`, so a larger batch is a
    // 400 — non-retryable, and therefore a batch of paid findings lost to a
    // number. Matching rather than guessing lower follows the precedent the
    // prospect scanner set for the scan-event cap.
    expect(MAX_RESOLUTIONS_PER_EVENT).toBe(250);
  });

  /** A resolution that went to a person, with the reason its page gave. */
  const unverifiable = (reason: string | null): Resolution => ({
    barcode: "097855066466",
    clientSku: "SKU-Z623",
    outcome: "unverifiable",
    identity: null,
    queriesTried: ["980-000402"],
    queryTrail: [{ query: "980-000402", candidateCount: 1 }],
    candidatesSeen: 1,
    probes: 1,
    requests: 2,
    match: {
      itemId: "1234",
      url: "https://www.bhphotovideo.com/c/product/1234-REG/x.html",
      title: "Logitech Z623",
      brand: "Logitech",
      model: "980-000402",
      priceCents: null,
      priceSource: null,
      inStock: false,
      isFirstParty: true,
      sellerName: "B&H Photo",
      imageUrl: null,
      retailerBarcode: null,
      score: 26,
      unverifiableReason: reason,
    },
    alternatives: [],
    failure: null,
    searchesUnfetched: 0,
    searchesNotResultsPage: 0,
    probesUnanswered: 0,
  });

  it("sends the unverifiable reason camelCase, on the evidence", async () => {
    const { client: c, calls } = client([ok()]);
    await c.reportResolutions([
      unverifiable("discontinued at B&H, no UPC published"),
    ]);
    const body = bodyOf(calls[0]) as {
      resolutions: { match: Record<string, unknown> }[];
    };
    expect(body.resolutions[0]?.match["unverifiableReason"]).toBe(
      "discontinued at B&H, no UPC published",
    );
  });

  it("sends a reason exactly at the gateway's limit", async () => {
    expect(MAX_UNVERIFIABLE_REASON_LENGTH).toBe(200);
    const { client: c, calls } = client([ok()]);
    const at = "x".repeat(MAX_UNVERIFIABLE_REASON_LENGTH);
    expect((await c.reportResolutions([unverifiable(at)])).kind).toBe(
      "applied",
    );
    expect(calls).toHaveLength(1);
  });

  // 🔴 Review finding 8: refusing the batch here lost every finding in it,
  // exactly as the gateway's 400 would have. One field is dropped instead.
  it("🔴 sends the batch with a reason past the gateway's limit as null — never truncated, never the batch lost", async () => {
    const lines: string[] = [];
    const { client: c, calls } = client([ok()], (m) => lines.push(m));
    const over = "x".repeat(MAX_UNVERIFIABLE_REASON_LENGTH + 1);
    const outcome = await c.reportResolutions([
      resolution("SKU-001"),
      unverifiable(over),
    ]);
    expect(outcome.kind).toBe("applied");
    expect(calls).toHaveLength(1);
    const body = bodyOf(calls[0]) as {
      resolutions: {
        clientSku: string;
        outcome: string;
        match: Record<string, unknown> | null;
      }[];
    };
    expect(body.resolutions.map((r) => r.clientSku)).toEqual([
      "SKU-001",
      "SKU-Z623",
    ]);
    // The finding itself is intact; only the one field is gone.
    const z623 = body.resolutions[1];
    expect(z623?.outcome).toBe("unverifiable");
    expect(z623?.match?.["unverifiableReason"]).toBeNull();
    expect(z623?.match?.["itemId"]).toBe("1234");
    // Logged as an error naming the item and the length.
    expect(lines.join("\n")).toMatch(
      /error: item SKU-Z623's unverifiableReason is 201 characters, over the gateway's 200/,
    );
  });

  it("refuses an over-cap batch here rather than sending it to be 400'd", async () => {
    const { client: c, calls } = client([ok()]);
    const many = Array.from({ length: MAX_RESOLUTIONS_PER_EVENT + 1 }, (_, i) =>
      resolution(`SKU-${i}`),
    );
    await expect(c.reportResolutions(many)).rejects.toThrow(
      /at most 250 findings and this one carries 251/,
    );
    expect(calls).toHaveLength(0);
  });

  it("sends a batch exactly at the cap", async () => {
    const { client: c, calls } = client([ok()]);
    const exact = Array.from({ length: MAX_RESOLUTIONS_PER_EVENT }, (_, i) =>
      resolution(`SKU-${i}`),
    );
    expect((await c.reportResolutions(exact)).kind).toBe("applied");
    expect(calls).toHaveLength(1);
  });

  it("sends nothing for an empty batch", async () => {
    const { client: c, calls } = client([ok()]);
    expect((await c.reportResolutions([])).kind).toBe("applied");
    expect(calls).toHaveLength(0);
  });
});

describe("posting a capture", () => {
  const artifact = artifactFrom({
    sourceUrl: "https://www.newegg.com/p/N82E1",
    body: "<html>a page</html>",
  });
  const post = (answers: (() => Response)[]) => {
    const built = client(answers);
    return {
      ...built,
      send: () =>
        built.client.postCapture({
          clientSku: "SKU-001",
          barcode: "649532609635",
          artifact,
        }),
    };
  };

  it("posts to the run's own captures route, with the credential", async () => {
    const { send, calls } = post([ok({ storage_key: "org/run/abc" })]);
    await send();

    expect(calls[0]?.url).toBe(
      `${CREDS.baseUrl}/runtime/insights/runs/${IDENTITY.runId}/captures`,
    );
    expect(calls[0]?.init?.method).toBe("POST");
    expect(
      (calls[0]?.init?.headers as Record<string, string>)["Authorization"],
    ).toMatch(/^Basic /);
  });

  it("returns the storage key the gateway chose", async () => {
    const { send } = post([ok({ storage_key: "org/run/abc" })]);
    await expect(send()).resolves.toEqual({
      kind: "stored",
      storageKey: "org/run/abc",
    });
  });

  /**
   * 🔑 **A separate request, not a field on a finding.** The body carries the
   * page, and a resolutions batch of 250 findings would be tens of megabytes
   * against an endpoint whose cap is a JSON body — refused with a
   * non-retryable 400, losing every finding in it.
   */
  it("carries the bytes and the hash in its own body", async () => {
    const { send, calls } = post([ok({ storage_key: "k" })]);
    await send();

    // ⚠️ Narrowed rather than `String()`-ed. `init.body` is a `BodyInit`, so
    // stringifying it would yield "[object Object]" for a Blob or a stream and
    // the JSON.parse below would throw — or worse, a future change to a
    // non-string body would make this assert nothing while staying green. The
    // same finding row 5's review made four times over.
    const raw = calls[0]?.init?.body;
    expect(typeof raw).toBe("string");
    const body = JSON.parse(raw as string) as Record<string, unknown>;
    expect(body["client_sku"]).toBe("SKU-001");
    expect(body["sha256"]).toBe(artifact.sha256);
    expect(body["byte_size"]).toBe(artifact.byteSize);
    expect(body["format"]).toBe("page_html");
    expect(
      Buffer.from(String(body["content_base64"]), "base64").toString("utf8"),
    ).toBe("<html>a page</html>");
    // The envelope stays snake_case, like every other event on this route.
    expect(body["tenant_id"]).toBe(IDENTITY.tenantId);
  });

  /**
   * ⚠️ **A 409 is `stored`, not a failure.** The gateway keys an artefact on
   * its content hash, so a page two items resolved to — or one a resumed run
   * re-posts — is already there. Reading that as an error would make a correct
   * retry look like a fault.
   */
  it("treats a 409 as stored, because the receiver is idempotent", async () => {
    const { send, calls } = post([
      () =>
        new Response(JSON.stringify({ storage_key: "org/run/existing" }), {
          status: 409,
        }),
    ]);
    await expect(send()).resolves.toEqual({
      kind: "stored",
      storageKey: "org/run/existing",
    });
    expect(calls).toHaveLength(1);
  });

  /**
   * 🔑 A full quota does not improve by asking again, and a retry loop against
   * one would spend the run's wall clock on evidence it cannot store. The
   * quota's 429 names no wait; the run's ceiling, which does, is resent —
   * see `refused-batch-is-resent.spec.ts`.
   */
  it("refuses a 429 that names no wait rather than retrying it", async () => {
    const { send, calls } = post([status(429, "quota exhausted")]);
    const outcome = await send();

    expect(outcome.kind).toBe("refused");
    expect(calls).toHaveLength(1);
  });

  it("refuses a 400 rather than retrying it", async () => {
    const { send, calls } = post([status(400, "sha256 mismatch")]);
    const outcome = await send();

    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") {
      expect(outcome.detail).toContain("sha256 mismatch");
    }
    expect(calls).toHaveLength(1);
  });

  it("says which status it was refused with, for the run's own rule", async () => {
    for (const code of [400, 401, 403, 404, 413]) {
      expect(await post([status(code)]).send()).toMatchObject({
        kind: "refused",
        status: code,
      });
    }
    expect(await post([ok({ applied: 1 })]).send()).toMatchObject({
      kind: "refused",
      status: 200,
    });
  });

  it("retries a 5xx and succeeds when it clears", async () => {
    const { send, calls } = post([
      status(503),
      status(503),
      ok({ storage_key: "k" }),
    ]);
    await expect(send()).resolves.toEqual({ kind: "stored", storageKey: "k" });
    expect(calls).toHaveLength(3);
  });

  it("retries a transport failure and gives up as unreachable", async () => {
    const { send, calls } = post([boom()]);
    const outcome = await send();

    expect(outcome.kind).toBe("unreachable");
    expect(calls).toHaveLength(6);
  });

  /**
   * 🔴 A 2xx with no key is the gateway and this build disagreeing about the
   * response shape. Refused rather than invented — a fabricated key would put
   * an unopenable link on a reviewer's screen.
   */
  it("refuses a 2xx that carries no storage key", async () => {
    const { send } = post([ok({ applied: 1 })]);
    const outcome = await send();

    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") {
      expect(outcome.detail).toMatch(/no storage key/);
    }
  });

  it("refuses a 2xx whose body is not JSON at all", async () => {
    const { send } = post([() => new Response("<html>", { status: 200 })]);
    expect((await send()).kind).toBe("refused");
  });
});

describe("the job's capture policy", () => {
  const jobBody = (capture?: unknown) => ({
    runId: IDENTITY.runId,
    retailerSlug: "newegg",
    items: [{ barcode: "649532609635", clientSku: "SKU-001" }],
    ...(capture === undefined ? {} : { capture }),
  });

  /**
   * 🔑 **Absent means disabled, never enabled.** A gateway that predates
   * capture support carries no block, and defaulting to on would spend a
   * budget nobody set.
   */
  it("defaults to disabled when the gateway sends no policy", () => {
    expect(parseJob(jobBody(), IDENTITY.runId).capture).toEqual(
      CAPTURE_DISABLED,
    );
  });

  it("reads the policy the gateway sent", () => {
    expect(
      parseJob(jobBody({ enabled: true, budget: 40 }), IDENTITY.runId).capture,
    ).toEqual({ enabled: true, budget: 40, format: "page_html" });
  });

  /** A malformed budget is two builds disagreeing, not a reason to capture nothing. */
  it("refuses a malformed policy rather than defaulting it away", () => {
    expect(() =>
      parseJob(jobBody({ enabled: true, budget: "lots" }), IDENTITY.runId),
    ).toThrow(/non-negative integer/);
  });
});

describe("the job's per-item selection", () => {
  const jobWith = (items: unknown[]) => ({
    runId: IDENTITY.runId,
    retailerSlug: "newegg",
    items,
  });

  /** Absent means not selected — the same direction as the policy itself. */
  it("defaults an unmarked item to not selected", () => {
    const job = parseJob(
      jobWith([{ barcode: "649532609635", clientSku: "SKU-001" }]),
      IDENTITY.runId,
    );
    expect(job.items[0]?.capture).toBe(false);
  });

  it("reads the flag the gateway sent", () => {
    const job = parseJob(
      jobWith([
        { barcode: "649532609635", clientSku: "SKU-001", capture: true },
        { barcode: "884102021862", clientSku: "SKU-011", capture: false },
      ]),
      IDENTITY.runId,
    );
    expect(job.items.map((i) => i.capture)).toEqual([true, false]);
  });

  /** Strict about presence: a malformed flag is two builds disagreeing. */
  it("refuses a non-boolean flag rather than reading it as false", () => {
    expect(() =>
      parseJob(
        jobWith([
          { barcode: "649532609635", clientSku: "SKU-001", capture: "yes" },
        ]),
        IDENTITY.runId,
      ),
    ).toThrow(/non-boolean 'capture' flag/);
  });
});
