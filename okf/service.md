---
type: Service
title: aeo-competitor-resolution-runtime
description: Resolves each item on a client's watchlist to a listing at a competitor retailer and proves the pairing by barcode, reporting an unproven candidate as unconfirmed rather than as a match.
resource: git@github.com:conexusTech/aeo-competitor-resolution-runtime.git
owners:
  - joe@conexus-tech.com
tags:
  - competitor-insights
  - phase-ci-1
  - phase-ci-2
  - runtime
  - queue-dispatched
timestamp: 2026-09-10
---

# aeo-competitor-resolution-runtime

Answers one question, per item, for a whole client list: **does this product exist
at this retailer, and is the pairing proven?**

It is dispatched as a container image through
[conqrse-queue](/index.md) exactly as `configurable-prospect-scanner` is. One
resolution run over a real client list is tens of thousands of fetches and hours
of work — not request-scoped, and it must not share a process with the API.

Input is a watchlist owned by `aeo-backend`; findings go back through that repo's
runtime-callback controller. **This runtime owns no database schema.**

## How a run starts and reports — since 2026-09-10

⚠️ **This section describes real behaviour. Until `resolution-run-dispatch` it
was aspirational**: the container read its job from a file path on disk, reported
by writing to standard output, and contained no HTTP call at all outside the
proxy — so the sentence above about findings going back through the callback
controller described an intention rather than a code path.

Two ways in, one pipeline. Full behaviour:
[resolution-run-dispatch](/capabilities/resolution-run-dispatch.md).

| Mode | Selected by | Job from | Findings to |
|---|---|---|---|
| **Queue** | `TASK_RECORD_ID` present | the queue by reference, then the gateway | the gateway, in batches, as the run goes |
| **File** | its absence | `RESOLUTION_JOB_FILE` | standard output |

A queued container runs one of two jobs, picked by its payload: a
**resolution run** (`resolution_run_id`), described here, or a **listing read**
(`listing_read_run_id`), which fetches each page of listings the gateway
already knows once and reports what each says. Same image, same catalog entry.
Full behaviour: [listing-reads](/capabilities/listing-reads.md).

🔑 **The queue injects exactly one variable and keeps the job in the portal's
database.** So the container reads the task record for the run, tenant and
organization, then fetches the client's list from
`GET /runtime/insights/runs/:runId`. The list is deliberately **not** in the
dispatch payload: the real client export is 8,926 rows, and the queue persists
a payload in its own tables.

## Evidence — since 2026-09-11

After each finding the run offers the **page that finding was decided on** to
`POST /runtime/insights/runs/:runId/captures`, and the gateway answers with the
key it stored it under. Full behaviour:
[resolution-evidence-capture](/capabilities/resolution-evidence-capture.md).

🔴 **The artefact is the page's bytes, not a picture of it, and that is
structural rather than provisional.** This runtime has no browser and cannot
usefully have one: the proxy exists because the retailer refuses a plain
request, so a headless browser in a Kubernetes Job would fail on exactly the
sites this is for. `png` is in the format vocabulary and **no code path produces
one** — a job asking for it is refused by name rather than served HTML labelled
as an image.

🔑 **The bytes cost nothing**: the chosen page was fetched moments earlier, so
re-reading it is a cache hit. That is what makes evidence free rather than a
second paid request per item, and it is why captures are offered per
**resolution** rather than per fetch.

⚠️ **The budget travels with the job.** The organization's quota, the retailer's
registry capability and which items qualify are the gateway's to know; the
per-run ceiling is this container's to keep. A job carrying no capture policy
means captures are **off** — never on.

A chosen one that could not be taken is told to the gateway once
(`POST …/captures/failed`), and what the budget left out is counted on
`completed` and `yielded` as `captures_skipped`. A gateway before 2026-12-26 has
no such route and ignores the count.

🔑 **Two journals, and they answer different questions.**
`resolutions.jsonl` is what the run **found** — it stops a resume re-buying
pages. `reported.jsonl` is what the gateway **accepted** — it stops a resume
re-sending findings already filed. The acknowledgement is written only **after**
the gateway's 200: written before, a container dying in that window would lose
the finding permanently, since it is journalled (so never re-resolved) and
marked reported (so never re-sent). At-least-once delivery to an idempotent
receiver is the only pair that cannot lose data.

🔴 **Both journals are files on the container's own disk.** The next
container for a run — after this one was evicted, stopped or handed the run
back — starts with neither. So what protects
paid work across containers is what reached the gateway, and findings are
sent **at least every minute** as well as at every 100: the minute counts from
the oldest waiting finding, and a finished run cancels it. Measured
2026-11-11: an evicted 20-row run had reported 0 of 20, because a short list
never filled a batch. ⚠️ **Sends are serialised.** A timed send can be in
flight when the run ends, and the gateway drops a batch that lands after a
terminal event, so every flush waits for the one before it.

⚠️ **File mode is kept deliberately.** Every offline proof — including the 53-row
replay that is the previous change's exit criterion — runs through it, with no
queue, no gateway and no network.

## A long run is handed back, not lost — since 2026-11-11

A container ends before its run does in two ways, and both now end with
`yielded` rather than nothing (`insights-long-run-continues-past-the-job-timeout`).
Full behaviour: the last three scenarios of
[resolution-run-dispatch](/capabilities/resolution-run-dispatch.md). The other
two endings below never yield.

| Ending | What the runtime does |
|---|---|
| **The job's time limit** (`stopTakingItemsAfterSec`) is spent | takes no new item, finishes the one in flight, still retries the items it held back after a failed first attempt — for up to 30 minutes past the limit, filing any not reached with their first attempt — files every finding, sends `yielded` |
| **SIGTERM** — eviction, the queue's deadline, a cancel, a node drain | takes no new item; items in flight get 20 s; held-back items are not retried but filed with their first attempt, if the first pass ends inside those 20 s; every closing step ends 27 s after the signal; exit 0 if every finding was filed, else 1 — a batch still waiting out a resend at 27 s is unfiled |
| **A batch the gateway would not take** within 6 attempts and 5 minutes of waiting, about 8 minutes in all with each attempt's 30 s (its `Retry-After`, else 5, 15, 30, 60, 120 s), or refused with a 400/401/403 | takes no new item and uploads no more evidence, sends no `completed` or `yielded`, logs "N finding(s) could not be filed", exit 1 — the next leg serves the unfiled items (a read run sends `error` with the count, exit 1; a read run the gateway says is gone exits 0) |
| **Our vendor account is refused**: a request still answered 401 or 402 on its last attempt, or an empty 200 whose `x-brd-*` headers carry such a refusal (never a 403, nor a retailer's own relayed 401) | sends nothing more, takes no new item, retries nothing, files what is proven or was wholly answered and leaves the rest unfiled; then `error` with `context: { "reason": "account_refused" }`, exit 1; the counts are in the log. Never `yielded`, whatever else ended the run; `completed` if nothing is left. A read run ends the same way, with no reading for a page it was refused. The vendor's answer is logged once, without credentials |

🔴 **What `yielded` leaves unfinished is only what this container never took**
(the lead, 2026-11-11, from the architecture review). Held-back items used to
be left unfiled on a budget yield, so unfinished; the gateway serves
unfinished items first, so every later container bought every persistent
failure again before reaching new work, and around the fiftieth container of
a 9,000-item list with 2% persistent failures one could file nothing. Now a
held-back item is retried or filed with its first attempt — a failure with
its reason, never "not carried". The exceptions are SIGTERM with an item
stuck in flight and a refused account: the held-back items are then never
reached, stay unfinished, and the log says how many.

🔑 **`yielded` carries exactly `completed`'s fields and this container's own
totals**, and comes after every finding it filed: the gateway sums the spend
across a run's containers and gives the items with no finding to a fresh one.
A run that finished everything says `completed` instead, limit or signal
notwithstanding. No limit in the job means none, exactly as before.

🔑 **Every run event names the container that sent it.** A run can now span
several containers, so the job may carry `legId`, a uuid. When it does, every
run event this container posts — `progress`, `resolutions`, `completed`,
`yielded`, `error` — carries it back as `leg_id`, and the gateway matches each
callback to its container. With none named, every body is byte for byte what
it was. A `legId` that is not a uuid string is refused before anything is
bought. Evidence uploads and read runs carry no leg id.

🔴 **Nothing may outlast Kubernetes' 30-second grace.** Once the run is under
way, every wait after the signal is bounded from the signal itself: items in
flight at 20 s, the last findings and `yielded` at 27 s. A gateway that never
answers the hand-back is abandoned at 27 s and the process still **exits 0**
if every finding was filed (1 if any was not) — so exit 0 says the shutdown
ran its steps with nothing unfiled, never that `yielded` reached the gateway. The **backstop** (exit 1 at 28.5 s) catches only waits nothing else
bounds: the task record and the job fetch before the run starts, and the
journal loads. A second SIGTERM is ignored. The limits live in `SHUTDOWN`. The
real-process proof is `node scripts/sigterm-smoke.mjs`.

🔴 **Nothing is sent after the end is decided.** Once the run settles on
`completed`, `yielded` or `error`, the reporter is sealed: what was buffered is
sent, a progress tick still on its way is waited for, then the terminal event
goes, and afterwards no finding, flush or tick is sent. An item abandoned in
flight that finishes late is dropped whole — no finding, and no evidence
upload either, which would be an orphan charged to the organization's
allowance. The next container buys it again.
Found in review, 2026-11-11: without the seal such an item was filed after
`yielded`, reported twice, and its pages were missing from `yielded`'s spend.
A read run seals the same way after its in-flight wait.

⚠️ **A read run has no `yielded`.** Told to stop, it files its readings and
ends its batch in `error`, saying how many listings it read — the terminal the
gateway already records from the queue for a killed batch, now at once and
with the readings filed.

⚠️ **A container may yield having filed nothing.** On SIGTERM before its
first finding, and when one item outlasts the time limit — whose clock starts
before the job fetch — it still says `yielded`, with whatever it spent. The
gateway's continuation rule handles a hand-back with no progress.

⚠️ **The limit is a whole number of seconds from 1 to 86,400 (a day).**
Anything else is refused before anything is bought: no container lives a day,
so a larger figure is two builds disagreeing, most likely about the unit.

## Five competitors behind one seam — since 2026-11-11

Newegg and Amazon were joined on 2026-11-11 by Best Buy, B&H and Costco
(`insights-bestbuy-competitor`, `insights-bh-competitor`,
`insights-costco-competitor`). Each competitor is one adapter in
`src/adapters/`, registered by its own `slug` in `src/main.ts`; a job naming a
slug the image does not carry is refused before anything is bought. Behaviour:
[competitor-resolution](/capabilities/competitor-resolution.md) and
[listing-reads](/capabilities/listing-reads.md).

| Slug | Found by | Barcode search | Pages at once (fallback) | Country | One attempt | Searches and pages a look-up | Hosts |
|---|---|---|---|---|---|---|---|
| `newegg` | search | no | 3 | `us` | vendor's | 5 and 5 | `newegg.com`, `www.newegg.com` |
| `amazon` | search, barcode first | yes | 3 | `us` | vendor's | 3 and 3 | `amazon.com`, `www.amazon.com` |
| `bestbuy` | search, barcode first | yes | 4 | `us` | 150 s | 3 and 3 | `bestbuy.com`, `www.bestbuy.com` |
| `bh` | search, barcode first; a part number needs its brand | yes | 4 | `us` | 150 s | 3 and 3 | `www.bhphotovideo.com` |
| `costco` | its product index | no | 4 | `us` | 280 s | 3 and 3, its index apart | `www.costco.com` |

🔴 **One look-up of a product keeps to a limit of searches and of product pages**
(`src/look-up-limit.ts`, PRD CI-2.6): three and three, and what `pacing.perLookUp`
says at a store that states its own, which only Newegg does (`NEWEGG_PER_LOOK_UP`).
`LookUpLimit` holds the fetcher and nothing else in a look-up can reach it, so a step
added later cannot pass it. A search is any page that is not a product page of the
store: a search of it, the search-engine look-up, the client's catalogue page. What is
past the limit is "past the limit", never "failed": not asked, so not a failure, not on
the trail, and no reason for a second try. The finding says so in `stoppedAtLimit`.
Outside it are the vendor's repeats of one page (three attempts), the one second try of a
failed item, which is a look-up of its own, Costco's index, once a run, and the page kept
as evidence of a finding (`Capturer`), one request more where it is a picture. So an item
costs at most 12 pages, 20 at Newegg, and one for that picture, times those attempts.
The second try buys no page again that the first read: `ProbeMemory` holds every page read for an
item, and its listing counts as opened; one its page said is no longer sold stays ruled out.
Other items of the run use it where it showed another
barcode, if the item's own searches opened it or the listing is a used one.
⚠️ So a price the second try files can be as old as the container's work: up to about an hour
and a half at the gateway's default time limit (3,600 s, then 30 minutes for second tries). A
finding has no field for when its page was read, so the gateway dates that price by its arrival.
Evidence is never bought of a listing the limit left unopened. That one goes to a person
with no barcode, price or stock: a search result can show a used copy as new. A run is
announced at its store's own mean, `requestsPerProduct`: 5.01 at Newegg, 3.51 at Amazon,
3.28 at Best Buy, 2.72 at B&H and 0.67 at Costco for one look-up, measured on saved pages.

🔴 **What a run holds to its end is a copy, never cut from a page** (2026-12-25). Node does not
copy a string cut from a larger one, so a title taken out of a page keeps the whole page, 1 to
5 MB, in memory for as long as the title is held. `structuredClone` detaches it, in the four
places something is held to the end: a product page where it is bought (`readListing`, for
`ProbeMemory`), a finding (`runList`), a monitoring reading (`runReadJob`) and Costco's product
list (`readIndex`). Anything new a run holds needs the same.
One container working through all 8,941 products then holds 13 to 32 MB more at its end than at
its start, whichever the store, measured on saved pages, and Costco's list is 5 MB. Were every
look-up to spend its whole limit on both tries it would be 117 MB at Newegg. The extreme is
533 MB: five searches of 96 listings each, all read before for other products. The job has 2 GiB
in the queue's catalog (as saved 2026-12-22), where Node's own heap stops at 1,048 MB. To measure
it, add `external` to `heapUsed`: Node holds a string over 1 MB outside its heap.

🔑 **Every field of the seam is required** but five,
`barcodeAnswersMayBeUnrelated`, `partNumberAnswersMayBeUnrelated` (Newegg's only, below), `marketplaceCodesMayBeTheSellers` (Newegg's
only: a marketplace listing's model and barcode may be its seller's own),
`isLookAlikesOnly` (Best Buy's only, below) and `pacing.perLookUp` (Newegg's only),
each absent where it is not so. The next adapter must
state an answer rather than inherit one: `querySupport` (including
`barcodeIsSearchable`, `partNumberNeedsBrand` and
`partNumberPunctuationMatters`), `pacing`, `hosts`,
`fetchProfile`, `productIndex` and `categoryReader`, and on the
product page `sellerName`, `isFirstParty`, `unverifiableReason` and
`category`.
`parseProductPage` may return `null`, meaning the body is not a product page;
that is a probe nobody answered, never a listing without a barcode. At Amazon a
product page has a title and ends after it; at Newegg it has the `UPCCode` field,
empty or not.

**Barcode first.** Where `barcodeIsSearchable` is true, the barcode is asked
before anything is bought to identify the item: its core zero-padded to 12
digits, or 13 when longer. The barcode stage opens at most two of its results,
so that a page is left, and one second-hand listing more where both were new and
proved nothing; never one the competitor marks as only a partial match. A miss carries its candidates and its answered or unanswered tally into
the ordinary part-number path, and the barcode is not asked twice. Where false,
every plan is byte-identical to before.

⚠️ **At Amazon, being returned for the barcode is no evidence**: it sometimes
answers a barcode it does not know with 48 unrelated listings (2026-12-23), and
its adapter says so (`barcodeAnswersMayBeUnrelated`). There, once the stage has
proven nothing, a listing only that search returned is a candidate no longer,
unless its card or its page names the part number, or a later search returns it
too. Where a second-hand one of them agreed, the others come back after the
searches, behind what those found. Best Buy and B&H mark or drop their look-alikes, so there what the barcode
returned stays a candidate, as it always did.

**The disk cache keeps only what was read** (`a-retry-asks-again`). Each caller of
`Fetcher.fetch` says whether a body is a page it can read; one it cannot is
returned, but never cached nor served from the cache, so the retry after the
run, and the second read of an item's best listing, send a real request. It
holds for searches, product pages, both identity pages and the product index.
A page saying a listing is no longer sold was read, so it is kept.

**The product-index seam.** A competitor that cannot be searched states a
`ProductIndex`: the urls of its index (Costco's sitemap index), the least body
that list may be, the fewest products and the most files a whole index may
hold, and pure functions that parse the list, parse each product file, and pick
candidates for an item. The index is read through a run-scoped, single-flight
`IndexCache` (`src/product-index.ts`): one fetch of each file per run, awaited
by every worker and charged to one item. A failed or short read fails every
item with the reason, never a miss; the failure is dropped before the retry
after the run, which reads it once more. A lookup is recorded as
`index:<brand>`, and Costco's `parseSearchResults` is never called.

**The category-read seam** (`insights-reads-category-pages`, since
2026-11-12). Three seams now sit side by side, each pure: `RetailerAdapter`
(resolution), `ListingReader` (a page already known) and `CategoryReader` (a
category page, every product on it). Each adapter states `categoryReader`, or
`null`: B&H, Newegg and Amazon have one; Best Buy (only a category page's first
few cards carry a price) and Costco (a client-rendered shell) do not.

```ts
interface CategoryReader {
  pageUrl(categoryUrl: string, n: number): string | null; // null: off-host, not a category, n not a whole number >= 1
  readCategoryPage(html: string, n: number): CategoryPageResult;
}
type CategoryPageResult =
  | { kind: "page"; page: { products: { itemId: string; priceCents: number | null; inStock: boolean | null }[];
                            total: number | null; lastPage: number | null } }
  | { kind: "end"; detail: string }                    // the competitor says there is no such page
  | { kind: "not-a-category-page"; detail: string };   // a failure, never an empty category
```

A card's `itemId` is the id a search gives the same listing; a card with no
price is `null`, never 0. B&H answers a page past the last with a search, which
is `end` past page 1 and a failure on page 1. Product pages (`ParsedProduct`
and the read run's `ListingPageReading`) carry `category: { id, name, url } |
null`, the deepest level of their breadcrumb — B&H's primary category path,
Newegg's last `SubCategory`/`Category` crumb (its id `sub-<n>` or `cat-<n>`,
since Newegg numbers the two separately), Amazon's last browse node — and
`null` at Best Buy and Costco. A read run's reading carries it to the
gateway; the walk that uses the reader is the section below.
Behaviour: [category-reads](/capabilities/category-reads.md).

**Pages at once comes from the job.** The gateway sends the competitor's
`pagesAtOnce` from its retailer registry, on the resolution job and on the read
job, so it can be retuned without a rebuild and a re-pin. The adapter's
`pacing.pagesAtOnce` applies only when an older gateway sends none. Either is
clamped to `MAX_PAGES_AT_ONCE`, 4, and to at least 1, by one function used by
both run kinds. Pages within one item are fetched one after another, so pages
at once is the number of items (or listings) worked at once. Each worker still
waits 0.5–1.5 s after each page.

**The fetch profile.** `Fetcher.fetch(url, profile?)` takes the competitor's
`fetchProfile`: a `country` the live fetcher adds to the vendor's request body
(a request parameter, not a zone setting) and a client `timeoutMs` after which
an attempt is abandoned and retried as an ordinary failure. An optional
`minBodyBytes` lowers the shortest accepted body for one request, used only for
Costco's 1,547-byte sitemap index. Resolution passes the profile on the
competitor's own pages only (searches, probes, the index), never on the
client's catalogue or the search engine; a read run and a capture pass the
reader's. Newegg and Amazon state the country and leave the wait to the vendor.
🔴 A page that says it is another country's Newegg, or is priced at either in
another currency, is one nobody read, by every reader: asked for with no country,
Newegg Thailand answered one search, and its price in baht was filed as dollars.
Best Buy, B&H and Costco are held to the currency too, where a page states its own
(`notInDollars`); Best Buy's search pages state none.

**The client's part number and brand are on the job.** Each job item may carry
`partNumber` and `brand` from the client's own list. They are the item's
identity ahead of anything derived: the part number is asked right after the
barcode, and the brand is the brand, including the brand a B&H part number
needs and the brand Costco's index is asked by. Absent or `null` means not
supplied, so an older gateway's job runs exactly as before. A value that is not
a string, or is longer than the gateway's own 128 (part number) or 160 (brand)
characters, refuses the job.

**What another store proved is on the job too.** `knownPartNumbers` (at most two)
and `knownName` are what other retailers' listings proven for this barcode state.
Each known part number is searched bare right after the barcode, or Costco's index
is looked up by the known name, and at most two product pages are opened for them,
new listings first. 🔴 They end an item only as proven,
by the barcode this retailer's own page publishes; nothing else they find reaches the
client's own path, which then runs with what the look-up's limit has left, and buys none
of their pages again. Only where that path does not find the item do they count again: a second-hand
listing whose page publishes the barcode is the item, with no price, once no new
listing's page is left unread or, until the second try, unopened; a search or page that went unanswered makes a miss a
failure; and a listing of the item's brand stating a known part number, with no barcode
published, goes to a person.
Absent or `null` means nothing is known. A finding proven on Amazon carries the
model its page states, which is where the next store's known part number comes from.

**Newegg is asked each question at one address.** Its "0 items" can be wrong: 101 of
236 such pages held products when asked at another address (2026-12-25). Those re-asks
were over half of its requests, so they are gone (`resolution-keeps-to-the-request-limit`),
the empty answer is taken as one, and its five searches go to five different questions.
It also fills a page with other makers' products for any number, so only a listing of the
client's brand and part number ends its plan sooner, and the client's name is asked before
the number the barcode gives, both right after the best part number known
(`partNumberAnswersMayBeUnrelated`).

**Its part numbers are asked without their punctuation.** A Newegg seller can list
`SDCZ73-512G-A46` as `SDCZ73512GA46`, which the first does not find. So where nothing
proved an item, the client's part number and those other stores proved are asked by
their letters and digits alone, one word of six or more, after the plan and before
another store's name. Only a listing whose title or model states one is opened, two at
most.

**Best Buy's look-alikes for the client's own part number are asked again.** It can
answer one part number with the product line and, a moment later, with look-alikes only
(`dvsOnly`, read as nothing). So a query of the client's part number, bare or with the
brand, answered that way is asked at the same address once more, never from the
stored page, as another of the look-up's searches; look-alikes both times are its ordinary
"nothing", a clean miss. Barcodes (60 of 60 reliable), names and every other query are
asked once.

**Every attempt is a request.** The meter counts each attempt sent to the
vendor, retries, short bodies, timeouts and failures included, and reports
`requests_spent` as attempts with `pages_delivered` beside it. See
[resolution-request-attribution](/capabilities/resolution-request-attribution.md).

### The wire limits, in one place

🔴 **A value past one of the gateway's limits costs a whole batch.** The
gateway validates every finding in a resolutions event, and one string too long
answers the event with a 400 the runtime never retries. So every limit the
runtime posts against lives in `src/wire-limits.ts`, each the gateway's own
`@MaxLength`, rather than beside each use, where two spellings of one limit
drift:

| Limit | Characters | Held by |
|---|---|---|
| a resolution's `failure` | 512 | cut, ending "…" |
| the evidence's `title`, `sellerName`, `brand`, `model`, `itemId` | 512, 255, 160, 128, 128 | `withinEvidenceLimits`, on the chosen listing and every alternative |
| one query in a finding's trail | 500 | cut |
| the `detail` of a screenshot that failed | 500 | cut, ending "…" |
| `unverifiableReason` | 200 | every adapter's reasons are held to it in a test; a longer one is sent as `null` and logged |
| a category's `error` in a read run's `categories` event | 512 | cut, ending "…" — a requirement on the gateway's DTO |
| a card's price on a category reading | 1,000,000,000 cents, whole, from 1 | anything else reads as no price, and its listing is read from its own page |

Every failure posted, a run's ending message included, goes through
`withoutCredentials` first: an error can quote a key or a proxy login.

A job item's `partNumber` and `brand` are checked on the way in against the
gateway's own 128 and 160, and its `knownPartNumbers` and `knownName` against 2 of
128 and 512. Two ceilings guard the way in from the vendor: a
response larger than 12 MB is refused while it streams (Costco's product pages,
the largest, are 2.8–3.8 MB), and a product index naming more files than its
`maxFiles` is refused before any is fetched.

## A category is read whole where the gateway planned it — since 2026-11-12

`insights-monitor-by-category-where-cheaper`, the runtime half. A read job may
carry `categories` beside its `listings`: which categories to read, and which
of the competitor's watched listings each should price, is the gateway's plan;
reading them is this container's. Behaviour:
[category-reads](/capabilities/category-reads.md).

```ts
categories?: { categoryId: uuid; url: string; kind: "walk" | "size";
               lastPage: number | null;
               listings: { listingId: uuid; itemId: string; url: string }[] }[]
```

- **`walk`** reads pages 1 to the last page the category itself states (the
  job's `lastPage` where it states none, or until the reader says the end),
  never more than `MAX_WALK_PAGES`, 60. **`size`** reads page 1 only and is
  count-only: it reports the category's count and last page and prices
  nothing. 🔑 **Cards price listings only on a walk that is whole**: a card
  whose `itemId` equals a watched listing's, with a price the gateway takes
  (a whole number of cents from 1 to `MAX_PRICE_CENTS`, 1,000,000,000;
  anything else reads as no price).
- 🔴 **Everything else is read from its own page, in this container, today**:
  a card missing, unpriced or out of range; every listing of a size read;
  every listing of a walk whose page 1 lists nothing or is the end, with a
  page that is not a category page or could not be had after its re-reads,
  that saw fewer than 90% of the products the category states, or that is
  longer than 60 pages; every listing at a competitor whose `categoryReader`
  is `null`. Hence each category listing carries its own `url` — required,
  checked like a read listing's (contract point 8, 2026-11-12) — and a job
  missing one is refused. A worker with nothing to read is woken as soon as a
  walk leaves listings, not after the walk's readings are sent.
- 🔴 **An empty page 1 is never an empty category.** Every reader answers a
  page 1 that lists no products with `not-a-category-page`, whatever count it
  states, and the walk fails a page 1 any reader calls the end; past page 1
  an empty page is the end, and the count page 1 stated still judges the walk
  by the 90% rule.
- 🔑 **One listing, one read, per job.** A category's listings are never also
  in the job's `listings`; a listing named twice anywhere, or a category named
  twice, refuses the job, as does more than 200 categories
  (`MAX_CATEGORIES_PER_JOB`), a walk with no listings, or any malformed field.
  A category is one category however its address is spelled: the parse
  compares addresses with the host in lower case, no trailing slash, no
  fragment and the query sorted (`categoryKey`), and the run, before buying
  anything, compares the page 1 each reader builds — so B&H's `/pn/2` and its
  category are one. Absent or empty `categories` is the read exactly as
  before.
- 🔴 **At most 600 category pages a job** (`MAX_CATEGORY_PAGES_PER_JOB`),
  held twice: a job whose plan exceeds it — a size read plans 1, a walk its
  `lastPage`, or 60 where it has none — is refused before anything is bought;
  and a walk whose category grew past its plan stops when the 600th page is
  bought, `failed`, its listings read from their own pages.
- ⚠️ **An Amazon walk the job gives no `lastPage` can only fail.** Amazon's
  reader reports no count and no last page, and a page past the end is a
  failure unless it shows Amazon's no-results widget, which no captured page
  has. Amazon's category mode is off in the gateway's registry for this
  reason.
- **Pages at once is shared.** A walk is one worker, its pages read one after
  another, so walks and product reads together never hold more pages open
  than the job's `pagesAtOnce` (at most 4). Walks are taken first, since the
  listings a walk leaves can only be read after it. A walk page uses the same
  fetcher, profile and request count as a product read; a throttled one is
  read again after the same 20/40/80 s, from the same job-wide budget, which
  is now sized by every watched listing in the job.

**What the gateway hears.** Every reading carries `priceSource` —
`product_page` (failed and gone readings included) or `category_page` — and
`category`, the breadcrumb a product page names (`null` for a card or a
failure). A card's reading is `pageFound: true` with its price and stock, no
barcode and `pageItemId` the card's id. After the last readings, one
`categories` event carries each finished category in job order — `status`
(`valid` | `invalid` | `failed`), `pagesRead`, `productsSeen`,
`watchedFound`, `total`, `lastPage`, `error` — with the run's
`requests_spent`, and only then the terminal event. A categories event the
gateway refuses ends the batch in `error`; one answered as a run gone sends
nothing more. A job with no categories sends no such event.

🔴 **A walk told to stop, or cut off by a refused account, just stops.** It buys no further page, reports no
outcome and prices nothing; the gateway plans the category again next cycle.
Categories that finished are still reported before the batch's `error`, within
the shutdown's 27 s.

**Resolution findings say where their price came from too**:
`match.priceSource` is `product_page` where the probed page stated the price,
`search_results_page` where only the search card did, `null` with no price
(contract point 9: inside the match, none on alternatives). Newegg and Amazon
report `search_results_page` throughout, since their product pages state no
price.

## The strategy, and why it is not the obvious one

The obvious design is to walk the retailer's categories into a local corpus and
match the client list against it. **The handover recon kills that**: the launch
retailer caps unfiltered subcategory browsing at 20 pages ≈ 720 items, against
3,564 in one subcategory alone. A bulk walk reaches roughly a fifth of a
subcategory, so an item absent from the corpus is **indistinguishable from one the
retailer does not sell** — the product would report "not carried" and be wrong,
silently, across the long tail. That is worse than a review queue, because nobody
checks an answer.

It also kills the counter-proposal — walk once and harvest every barcode into an
index — because the walk is capped, so the index inherits the same ceiling.

So each item is resolved individually, and the pairing is proven by barcode. The
recon settles what that costs: **at the launch retailer a barcode verifies but
does not locate** (Best Buy, B&H and Amazon do answer one, and are asked it
first). Newegg routes long numeric queries to an error page (measured: the constraint is
**10 or more digits**, not "numeric") and embeds the barcode only on the product
page. Hence three steps: derive an identity, search on it, then verify by barcode.

The category walk keeps a job, and it is a different one: pricing listings
already paired, in monitoring, where reading a category whole is cheaper than
reading its watched products one by one — never finding an item, since a walk
that misses a listing proves nothing about it.

## Three outcomes, and the third is not a match

| outcome | means |
|---|---|
| `verified` | the retailer's page carries a barcode equal to the client's |
| `unconfirmed` | a candidate with model-level evidence, no barcode agreement — **a human adjudicates; never presented as a match** |
| `unverifiable` | a listing was found but the retailer publishes no comparable barcode for it |
| `not-found` | no candidate with model-level evidence |

🔴 **`unconfirmed` being distinct from `verified` is load-bearing.** Identity is
derived by scraping search-result titles, and **every observed mis-resolution
originated in that step** — a junk identity once matched a $3,727 server to a $13
accessory. A minimum evidence score exists for exactly that, and reporting nothing
beats reporting something wrong.

⚠️ **`unverifiable` is a first-class outcome from the first commit, not a later
refinement.** 12% of the launch client's list are genuine EAN-13s. **Whether the
launch retailer's barcode field carries EAN-13 for an import product was answered
on 2026-09-10: it does.** Across all 255 captured product pages it published 6
distinct genuine EAN-13s, all with non-US GS1 prefixes — check
`resolution-reads-genuine-ean13`. Amazon publishes them too, under labels other
than `UPC`. `unverifiable` stays for the listings that publish no barcode at all
(91 of those 255 pages); collapsing it into `not-found` would report "not carried"
for items the retailer sells.

🔴 **"Not carried" needs an answer to every search.** An item is `not-found`
without a failure only when every search it attempted came back as a real results
page. One search that could not be fetched, or that came back as a robot check, an
error page or a page cut short, makes the item a failure with its reason, which the
gateway records as `error`. Every resolution carries the two counts, and a run
prints their totals in its summary. Until 2026-10-22 the search step dropped those
searches silently, and a run whose every fetch failed filed every item as not
carried.

## Things that will bite you

- 🔴 **The retailer's barcode field is not fixed-width — it zero-pads.** Measured
  across the 22 verified rows of the 53-row run: 18 twelve-digit, 2 thirteen, 2
  fourteen, and **only 18 of 22 are byte-equal to the client's value.** A byte
  comparison reports **4 of 22 verified pairings as mismatches — 18%** — and a
  false mismatch is the worst output available here, because it reads exactly like
  a real one. **The comparison key is derived at compare time and never stored**:
  strip leading zeros from both sides. Storage stays faithful, which is why
  `aeo-backend` keeps an EAN-13 at 13 digits.
- **A marketplace listing carries the *seller's* barcode**, not the
  manufacturer's — observed on a network switch offer reporting an unrelated
  barcode. So a first-party listing outranks a marketplace one for probing: a
  first-party match is strong evidence while a marketplace mismatch is weak.
- ⚠️ **The cost rate has never been checked against an invoice.** The run meter
  prices requests at $1 per 1,000 — about $45 for a full 8,926-row list at
  Newegg, and $6 at Costco (`requestsPerProduct`). Treat it as an estimate, never
  as a price.
- **41.5% verified is a sample of 53 rows** — 0.6% of the one real client file.

## Layout

```
src/gtin.ts          the comparison key — pure
src/identity/        search results -> candidate identities — pure
src/ranking.ts       candidate scoring — pure
src/resolve.ts       the three-step pipeline, adapter-agnostic
src/adapters/        the seam; every retailer specific lives behind it (newegg, amazon, bestbuy, bh, costco)
src/query-plan.ts    which searches to ask, in what order, barcode first where answered
src/product-index.ts the run-scoped, single-flight read of a competitor's product index
src/own-hosts.ts     the gateway's rule for a competitor's own urls
src/wire-limits.ts   the gateway's limits on what a run posts, in one place
src/fetcher/         the live fetcher, and the offline replay behind one interface
src/run.ts           journal, resume, concurrency, cost meter
src/queue/           the task record — the queue's by-reference handover
src/gateway/         the gateway seam: the job in, the findings out
src/reporting/       batching, the one-minute send, remembering what was accepted
src/queue-run.ts     the sequence a dispatched run follows — testable
src/stop-signal.ts   SIGTERM, the shutdown's limits, and waits bounded by them
src/clock.ts         the clock every limit and wait is measured on — injectable
src/read-run.ts      a listing read: one fetch per listing, readings out
src/category-walk.ts a category walk or size read, and which listings it prices
src/job-file.ts      a job from a file, for a run with no services
src/main.ts          reads the environment, picks a mode. No logic.
```

🔑 **Everything above `fetcher/` is pure and offline**, which is what makes the
53-row outcome split a free, deterministic test rather than a paid manual run. The
sibling `aeo-howto-generation-runtime` has the same property for the same reason: a
runtime that can only be exercised against a live paid endpoint does not get
exercised.
