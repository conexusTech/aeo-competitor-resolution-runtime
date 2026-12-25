---
type: QA Checklist
title: QA — the runtime reads listings, once each
description: One check per requirement in the listing-reads capability, with what to do and what to expect.
---

# QA — listing reads

Checks for [listing-reads](/capabilities/listing-reads.md). Written with the
tests, before the read mode existed, and extended test-first after review.

🔑 **Every check but one is automated and offline**: real captured product
pages from `test/raw`, hand-built variants of them where a case has no capture,
and a stubbed vendor for the live fetcher. No credential, no network, no queue.

```bash
npx vitest run test/read-run.spec.ts test/queue-task-record.spec.ts test/exit-criterion-53-rows.spec.ts test/amazon-reads-unavailable-and-unfeatured-offers.spec.ts test/amazon-reads-used-only-offers.spec.ts
```

⚠️ **The one Manual check is the live half of "page not found"**: whether the
proxy relays a retailer's 404 at all. It costs real requests, and the lead
decides whether to run it.

🔴 **Forty-eight mutations across two rounds, each shown red, then reverted byte
for byte** — and twelve more for the throttle re-reads and their review fixes, on 2026-10-23, with a syntax-error control scoring "no tests" rather than red. The
checks below name the mutations that turned them red.

---

### Check: listing-read-fetches-each-once

**Requirement:** A read job fetches each listing's page once
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a four-listing Newegg job with three workers, one listing's page failing, through a fetcher that records every url it is asked for.

**Expect**

The recorded urls are exactly the four listing urls, once each, and each listing is reported once. 🔴 Mutations: a second fetch per listing, and a cursor read before it is advanced (a race between workers), each turn this red.

### Check: listing-read-more-workers-than-listings

**Requirement:** A read job fetches each listing's page once
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a two-listing job with eight workers.

**Expect**

Two fetches, two distinct urls. The control for idle workers taking an index that does not exist.

### Check: listing-read-refuses-a-listing-named-twice

**Requirement:** A read job fetches each listing's page once
**Surface:** `parseReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Parse a job naming one listing twice, and one naming two ids on the same url.

**Expect**

Both refused, naming the repeat, before any page is bought. 🔴 Mutation: dropping the duplicate check turns this red.

### Check: listing-read-replays-the-committed-pages

**Requirement:** A read job fetches each listing's page once
**Surface:** `runReadJob` over `ReplayFetcher`
**Automated:** test/read-run.spec.ts

**Do**

Build a replay corpus from the four committed Newegg product pages and run the job through it.

**Expect**

Every corpus entry is served, the four barcodes come back in order (the empty one as `""`), and the run completes with `requests_spent` 0.

### Check: listing-read-refuses-a-malformed-url

**Requirement:** A read fetches only the retailer's own pages
**Surface:** `parseReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Parse jobs whose one listing has no id, no url, or a url that is not text; then one job with a good listing beside `https://` alone, an `http` url, a url with `user:pw@` and one with port 8443, two of them asked by a person.

**Expect**

The first three are refused, naming the listing. The last job is taken whole, its addresses as they are.

### Check: listing-read-refuses-another-host

**Requirement:** A read fetches only the retailer's own pages
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a Newegg job with one extra listing, first in the list, at each of sixteen addresses: on `evil.example`, on `www.newegg.com.evil.example`, on `www.amazon.com`, `http:`, with a login, with a port, `javascript:`, `https://` alone, and with a backslash, a space, a line break or a control character.

**Expect**

Each is one failed reading, `fetch-failed: not opened: …`, which does not repeat the address; the other four are read; the fetches are exactly the other four; the read ends `completed` with 4 requests. 🔴 Mutations: removing the check, and a reason the gateway does not know, each turn this red.

### Check: listing-read-odd-address-costs-one-page

**Requirement:** A read fetches only the retailer's own pages
**Surface:** `ReadRunClient`, `parseReadJob`, `runReadJob`, `takeDailyScreenshots`
**Automated:** `test/daily-screenshots.spec.ts` — "at an address it will not open costs that page alone"

**Do**

Serve a job as the gateway does: two ordinary listings and one at `https://www.newegg.com\@evil.example/p/…`, that page and another chosen for a picture.

**Expect**

One reading failed and two read; one picture told as `page_not_opened` and the other posted; three requests in all, and `completed`.

### Check: listing-read-reader-breaks-on-a-page

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `runReadJob`
**Automated:** `test/read-run.spec.ts` — "fails the one page its reader breaks on, and reads the others as usual"

**Do**

Read four pages with a reader that throws on one of them.

**Expect**

That one is `not-a-product-page: …`, with the reader's own words; the other three are read, and the read ends `completed`. 🔴 Mutation: throwing it on turns this red.

### Check: listing-read-accepts-the-bare-host

**Requirement:** A read fetches only the retailer's own pages
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a one-listing job on `https://newegg.com/…`.

**Expect**

It is fetched. The control for a host check that only accepts `www.`.

### Check: listing-read-never-serves-the-cache

**Requirement:** A read is always a fresh page
**Surface:** `LiveFetcher` with `serveFromCache: false`
**Automated:** test/read-run.spec.ts

**Do**

With the vendor stubbed, fetch a url once with the default fetcher (it caches), then again with a read's fetcher.

**Expect**

The second fetch reaches the vendor, is `cached: false` and is billed. 🔴 Mutation: ignoring the option turns this red.

### Check: listing-read-resolution-keeps-its-cache

**Requirement:** A read is always a fresh page
**Surface:** `LiveFetcher` default
**Automated:** test/read-run.spec.ts

**Do**

Fetch the same url with two default fetchers over one cache directory.

**Expect**

The second is a cache hit and the vendor is called once. The control: resolution's resume depends on it.

### Check: listing-read-run-builds-its-fetcher-cacheless

**Requirement:** A read is always a fresh page
**Surface:** `readFetcherFromEnv`
**Automated:** test/read-run.spec.ts

**Do**

Build a read run's fetcher with proxy credentials set and no corpus; then with a corpus named.

**Expect**

A `LiveFetcher` whose `servesFromCache` is `false`; with a corpus, a `ReplayFetcher`. 🔴 Mutation: building the default live fetcher turns this red.

### Check: listing-read-writes-no-cache

**Requirement:** A read is always a fresh page
**Surface:** `LiveFetcher` with `serveFromCache: false`
**Automated:** test/read-run.spec.ts

**Do**

Fetch a page with a read's fetcher against a stubbed vendor.

**Expect**

The cache directory is still empty. 🔴 Mutation: writing the cache whatever the option turns this red.

### Check: listing-read-cache-write-failure-is-not-a-refetch

**Requirement:** A read is always a fresh page
**Surface:** `LiveFetcher` default
**Automated:** test/read-run.spec.ts

**Do**

With a file where the cache directory should be, so the write fails, fetch a page with three attempts allowed.

**Expect**

The page is returned, the vendor is called once, one request is counted and no failure. 🔴 Mutation: letting the write failure fail the attempt turns this red.

### Check: listing-read-cache-failure-still-read

**Requirement:** A read is always a fresh page
**Surface:** `runReadJob` over `LiveFetcher`
**Automated:** test/read-run.spec.ts

**Do**

Run a one-listing read job through a read's live fetcher whose cache directory cannot be written, the vendor serving `pdp-barcode-12`.

**Expect**

The listing is delivered as a page priced 7126, the vendor is called once and nothing waits. Red before the fix, when the failed write was retried, paid again, and then taken for a throttle.

### Check: listing-read-newegg-pages

**Requirement:** A page that was read is reported with what it says
**Surface:** `readListingPage` (Newegg)
**Automated:** test/read-run.spec.ts

**Do**

Read `pdp-barcode-12`, `-13` and `-14`.

**Expect**

Pages with barcodes `065030870382`, `5028551561707`, `00097855114693`; prices 7126, 1953 and 19999 (the offered price, not the struck-through 299.99); all in stock.

### Check: listing-read-empty-barcode-stays-empty

**Requirement:** A page that was read is reported with what it says
**Surface:** `readListingPage` (Newegg)
**Automated:** test/read-run.spec.ts

**Do**

Read `pdp-barcode-empty`.

**Expect**

`barcode` is `""`, not `null`, and the price 42999 is still read.

### Check: listing-read-amazon-featured-offer

**Requirement:** A page that was read is reported with what it says
**Surface:** `readListingPage` (Amazon)
**Automated:** test/read-run.spec.ts

**Do**

Read `amazon-pdp-gtin-labelled`, and run a one-listing Amazon job over it.

**Expect**

Barcode `04713294232687`, price 47200 (the open buying option, not the second at $479.99), in stock, ASIN `B0BFGB2D2Z`. The job files the same price.

### Check: listing-read-zero-price-is-no-price

**Requirement:** A page that was read is reported with what it says
**Surface:** `readListingPage` (both)
**Automated:** test/read-run.spec.ts

**Do**

Read the Amazon page with its first option showing `$0.00` and currently unavailable; and `pdp-barcode-12` with `FinalPrice` 0 and out of stock.

**Expect**

`priceCents` is `null` on both. 🔴 Mutation: letting Amazon's 0 through turns this red.

### Check: listing-read-out-of-stock-is-a-page

**Requirement:** A page that was read is reported with what it says
**Surface:** `readListingPage` (Newegg)
**Automated:** test/read-run.spec.ts

**Do**

Read `pdp-barcode-12` with its price nulled and its stock set false.

**Expect**

A page, with `priceCents: null` and `inStock: false`. The control for the unreadable-offer refusal.

### Check: listing-read-resolution-parse-unchanged

**Requirement:** A page that was read is reported with what it says
**Surface:** `parseProductPage` (Newegg)
**Automated:** test/read-run.spec.ts

**Do**

Parse `pdp-barcode-empty` and `pdp-barcode-12` with the resolution parse.

**Expect**

The empty barcode is still `null` there, and price, stock and title are still `null`.

### Check: listing-read-page-names-itself

**Requirement:** A reading says which listing the page is
**Surface:** `readListingPage` (both)
**Automated:** test/read-run.spec.ts

**Do**

Read each Newegg page and the Amazon page.

**Expect**

`pdp-barcode-12` says `N82E16886949047` — its product `86-949-047` in public form, not the marketplace offer `9SIA6ZPK9U9854` it shows; `-14` says `N82E16826197074`; the Amazon page says `B0BFGB2D2Z`. 🔴 Mutations: Newegg taking `Item` instead of `ParentItem`, and Amazon missing the ASIN field, each turn this red.

### Check: listing-read-reports-the-page-identity

**Requirement:** A reading says which listing the page is
**Surface:** `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read `pdp-barcode-12` for a listing whose id is `N82E16899999999`.

**Expect**

`itemId` is the asked id and `pageItemId` is `N82E16886949047`. 🔴 Mutation: echoing the job's id as the page's turns this red.

### Check: listing-read-amazon-one-buying-option

**Requirement:** Amazon's offer is read from one buying option
**Surface:** `readListingPage` (Amazon)
**Automated:** test/read-run.spec.ts

**Do**

Remove the first option's price, leaving the second option's $479.99 on the page; separately, make the second option say currently unavailable.

**Expect**

The first is `unreadable-offer`, not $479.99; the second still reads in stock. 🔴 Mutations: reading the whole page instead of the buy box, and the whole buy box instead of its first option, each turn this red.

### Check: listing-read-amazon-back-order-is-not-stock

**Requirement:** Amazon's offer is read from one buying option
**Surface:** `readListingPage` (Amazon)
**Automated:** test/read-run.spec.ts

**Do**

Make the first option say "In stock soon. Order it now.", "In Stock on November 3, 2026.", and "Temporarily out of stock."

**Expect**

`inStock: false` for each, price still 47200. 🔴 Mutation: dropping the back-order wording turns this red.

### Check: listing-read-amazon-out-of-stock-page

**Requirement:** Amazon's offer is read from one buying option
**Surface:** `readListingPage` (Amazon)
**Automated:** test/read-run.spec.ts

**Do**

Remove the first option's price and make it say "Currently unavailable."

**Expect**

A page: `inStock: false`, `priceCents: null`.

### Check: listing-read-amazon-see-all-buying-options

**Requirement:** An Amazon page offering only "See All Buying Options" is read as having no price
**Surface:** `readListingPage` (Amazon)
**Automated:** test/amazon-reads-unavailable-and-unfeatured-offers.spec.ts

**Do**

Read the two captured pages whose buy box holds only the See All Buying Options button (B089FWWN62, B0GKR64NY8); then read hand-built pages with the button outside the buy box, and with the button beside moved price markup, an Add to Cart button and a Buy Now button.

**Expect**

A page with `priceCents: null`, `inStock: null`, the page's own barcode and item id; the hand-built page is `unreadable-offer`.

### Check: listing-read-amazon-currently-unavailable

**Requirement:** An Amazon page whose buy box says "Currently unavailable" is read as out of stock
**Surface:** `readListingPage` (Amazon)
**Automated:** test/amazon-reads-unavailable-and-unfeatured-offers.spec.ts

**Do**

Read the captured page whose buy box says Currently unavailable (B0D2V4VH2C); read a hand-built page with the phrase outside the buy box; read an in-stock offer with no price and an offer with neither figure.

**Expect**

A page with `inStock: false`, `priceCents: null` and the page's own barcode; the other three are `unreadable-offer`.

### Check: listing-read-amazon-used-only-buy-box

**Requirement:** An Amazon page whose buy box offers only a used copy is read as having no new price or stock
**Surface:** `readListingPage` and `parseProductPage` (Amazon)
**Automated:** test/amazon-reads-used-only-offers.spec.ts

**Do**

Read the two captured used-only pages (B0DFP2Q3TM, sold by the brand and fulfilled by Amazon; B0BHBT5BD3, a third-party seller with a stock count); read a hand-built used box holding a stock line, the same with a new offer's price added, and the used box outside the buy box; parse the captured pages as a product.

**Expect**

The captured pages and the hand-built used box read as a page with `priceCents: null`, `inStock: null` and the page's own barcode and item id; with a new price beside it, `priceCents` 13999 and `inStock: true`; outside the buy box, `unreadable-offer`; the product parse (which never takes a price from a product page) has `priceCents: null` and `inStock: null`. 🔴 Mutations: dropping the no-new-price condition, reporting the stock line, or not exempting the box from the neither-figure rule each turn it red.

### Check: listing-read-failed-fetch-is-a-failure

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read a listing whose fetch fails with `status=403`.

**Expect**

`failure` starts `fetch-failed:` and carries `status=403`; `pageFound`, `pageItemId`, `inStock`, `priceCents` and `barcode` are all `null`. 🔴 Mutation: `pageFound: false` on a failure turns this red.

### Check: listing-read-relayed-gone-is-not-found

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListing`, `LiveFetcher`
**Automated:** test/read-run.spec.ts

**Do**

Read a listing the vendor answers with 404, then 410; and fetch with the live fetcher against a stubbed 404, and against a 404 followed by a dropped connection.

**Expect**

`pageFound: false` and `not-found:` for both; the live fetcher's `FetchFailed` carries 404, and `null` when the last attempt got no response. 🔴 Mutations: dropping 410, the live fetcher not passing its status, and keeping an earlier attempt's status, each turn this red.

### Check: listing-read-other-statuses-stay-failures

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read a listing the vendor answers with 400, 403, 429, 500 and 503, and one failing with no status.

**Expect**

`fetch-failed:` every time. 🔴 Mutation: treating every status as gone turns this red.

### Check: listing-read-not-found-against-the-live-vendor

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `LiveFetcher` against the real proxy
**Automated:** Manual

**Do**

This spends real requests, so the lead decides whether to run it. Fetch a known-delisted product url at each retailer through the live proxy, once each, and record the status and body length the vendor answers with.

**Expect**

A 404 or 410 confirms the `not-found` mapping holds live. Anything else — a 200 block page, a 502 — means delisted pages arrive as `fetch-failed` or `not-a-product-page`, and the capability's 🔴 note stays.

### Check: listing-read-not-a-product-page-is-a-failure

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read a listing whose url answers with a Newegg search page.

**Expect**

`failure` starts `not-a-product-page:`; `pageFound`, `inStock` and `priceCents` are `null`.

### Check: listing-read-search-page-is-not-a-product-page

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListingPage` (both)
**Automated:** test/read-run.spec.ts

**Do**

Read a committed search page with each retailer's reader.

**Expect**

Both answer `not-a-product-page`.

### Check: listing-read-block-or-truncated-page-is-not-a-product-page

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListingPage` (both)
**Automated:** test/read-run.spec.ts

**Do**

Read a block-page body, an empty body, and `pdp-barcode-12` cut inside its embedded state.

**Expect**

All `not-a-product-page`.

### Check: listing-read-unreadable-offer-is-a-failure

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListingPage`, `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read `pdp-barcode-12` with its price made unreadable, and the Amazon page with its first option's price removed; then read the Amazon one through `readListing`.

**Expect**

Both `unreadable-offer`; the reading's failure starts `unreadable-offer:`.

### Check: listing-read-both-missing-is-a-failure

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `readListingPage` (both)
**Automated:** test/read-run.spec.ts

**Do**

Make both price and availability unreadable on `pdp-barcode-12` and in the Amazon page's first option; then add Amazon's "No featured offers available" text to the latter.

**Expect**

Both `unreadable-offer`; with the marker, a page with `priceCents` and `inStock` both `null`. 🔴 Mutations: dropping the both-missing refusal, and ignoring the marker, each turn this red.

### Check: listing-read-failure-does-not-stop-the-job

**Requirement:** A page nobody could read is a failed reading, never a finding
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job with the second page failing.

**Expect**

The second reading is a `fetch-failed` failure, the first still reads 7126, and the run ends `completed`. 🔴 Mutation: skipping failed readings turns this red.

### Check: listing-read-throttled-page-read-later

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing Newegg job on one worker, the vendor answering the first page with an empty 200 once and then serving it; waits go through a sleep that moves the test's clock.

**Expect**

Fetches in the order first, second, third, fourth, first: the throttled page waited while the rest were read. The second read of it came at least 20 s after the first. It is delivered once, as a page priced 7126, with `readAt` the time of the second read; four requests bought; the run ends `completed`. 🔴 Mutations: posting the throttled reading before setting it aside, nothing counting as a throttle, and re-reading at once with no wait, each turn this red.

### Check: listing-read-throttled-every-time-fails-last

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the same job with the first page throttled on every read, batches of one.

**Expect**

The page is fetched 4 times (one read and three re-reads). The batches arrive as second, third, fourth, then first: the failed reading is posted once, last. It starts `fetch-failed:`, says `throttled on all 4 reads`, and its `readAt` is no earlier than the last read. The run ends `completed`. 🔴 Mutations: posting before setting aside, nothing counting as a throttle, and no wait, each turn this red.

### Check: listing-read-rereads-wait-longer-each-time

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a one-listing job throttled on every read, recording each wait asked of the sleep and each read's time on the vendor.

**Expect**

The waits are exactly 20 000, 40 000 and 80 000 ms, each longer than the last, and each gap between reads at the vendor is at least its wait. No real time passes. 🔴 Mutations: every wait the first wait, and no wait at all, each turn this red.

### Check: listing-read-429-is-a-throttle

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a one-listing job whose page is answered with a 429 once, then served.

**Expect**

Two fetches, and the listing is delivered as a page priced 7126. 🔴 Mutation: dropping 429 from the throttle rule turns this red.

### Check: listing-read-no-throttle-no-wait

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job with nothing throttled.

**Expect**

Four fetches, no wait asked of the sleep, `rereads` 0. The control for a pacing that slows every job.

### Check: listing-read-sends-before-waiting

**Requirement:** A throttled page is read again at a measured pace before it is reported as not read
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job on one worker with batches of 100, the first page throttled on every read, and count what the gateway holds at each wait.

**Expect**

At the first wait the gateway already holds the other three readings, and all four are delivered. 🔴 Mutation: not flushing before a wait turns this red.

### Check: listing-read-answered-page-is-not-reread

**Requirement:** Only a throttle is read again
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job with the vendor answering 404, 403 and no response at all for three pages, and a search page for the fourth.

**Expect**

Four fetches, no wait. Readings: `pageFound: false` for the 404; `fetch-failed:` for the 403 and for no response; `not-a-product-page:` for the search page. 🔴 Mutation: treating every answered status as a throttle turns this red, and turns the existing once-each checks red too.

### Check: listing-read-throttle-is-the-vendors-answer

**Requirement:** Only a throttle is read again
**Surface:** `isThrottled`
**Automated:** test/read-run.spec.ts

**Do**

Classify a failed fetch carrying 200, 429, no status, 400, 403, 404, 410, 500 and 503.

**Expect**

A throttle for 200 (the fetcher fails a 2xx only for a body too short to be a page) and 429; not a throttle for all the rest. 🔴 Mutations: nothing a throttle, everything a throttle, and 429 not a throttle, each turn this red.

### Check: listing-read-reread-cap-stops-rereads

**Requirement:** A job's re-reads are capped
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job on two workers with every page throttled on every read.

**Expect**

Exactly 4 + 3 fetches, the 3 being this job's cap, which is fewer than the 12 the per-page limit alone would allow; `rereads` is 3. All four listings are delivered once, each `fetch-failed:`, at least one saying the re-read cap is spent, a log line says the cap was reached, and the run ends `completed`. 🔴 Mutation: ignoring the cap turns this red.

### Check: listing-read-reread-cap-is-sized-by-the-job

**Requirement:** A job's re-reads are capped
**Surface:** `rereadBudget`
**Automated:** test/read-run.spec.ts

**Do**

Size the cap for jobs of 1, 40 and 100 000 listings.

**Expect**

3 (the floor), 10 (a quarter), and 100 (the ceiling).

### Check: listing-read-time-is-when-the-page-arrived

**Requirement:** Every reading carries when its page was read
**Surface:** `readListing`, `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Read through a fetcher that stamps each page's arrival, then lets the clock run five seconds (the cache write and jitter) before handing it back.

**Expect**

Each `readAt` equals its page's arrival, not the later time, nor the job's start; four pages, four distinct times. 🔴 Mutation: taking `now()` instead of the fetcher's stamp turns this red.

### Check: listing-read-fetcher-stamps-arrival

**Requirement:** Every reading carries when its page was read
**Surface:** `LiveFetcher`
**Automated:** test/read-run.spec.ts

**Do**

Fetch with 60 ms of politeness jitter against a stubbed vendor.

**Expect**

`fetchedAt` is at or after the call began, and at least 45 ms before the page was handed back. 🔴 Mutation: stamping after the jitter turns this red.

### Check: listing-read-carries-every-field

**Requirement:** Every reading carries when its page was read
**Surface:** `readListing`
**Automated:** test/read-run.spec.ts

**Do**

Read one Newegg listing.

**Expect**

The reading equals, field for field, `itemId`, `pageItemId`, `readAt`, `pageFound: true`, barcode, `additionalBarcodes`, price, stock, `failure: null`, `priceSource: "product_page"` and the `category` its breadcrumb names (Newegg's TV Mounts & Install Accessories, id `sub-696`) — the whole contract, nothing extra.

### Check: listing-read-cost-on-every-event

**Requirement:** Every event carries what the container bought
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run four listings on one worker, batches of two, the fourth page failing.

**Expect**

Events are `readings` (2, spent 2), `readings` (2, spent 3), `completed` (spent 3). 🔴 Mutations: 0 on a batch, 0 on completion each turn this red. ⚠️ The test's fetcher charges nothing for the page it fails; that a real failed fetch's attempts are counted is `listing-reads-counts-every-attempt`.

### Check: listing-read-undelivered-ends-in-error

**Requirement:** Every event carries what the container bought
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the job against a gateway refusing every batch with a 400.

**Expect**

Four readings undelivered; the last event is `error`, its message names 4 and it carries `requests_spent` 4.

### Check: listing-read-crash-reports-what-was-spent

**Requirement:** Every event carries what the container bought
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run a job for a retailer this image has no adapter for.

**Expect**

Exactly one event, `error`, naming the retailer, with `requests_spent`; then the error is rethrown.

### Check: listing-read-crash-stops-every-worker

**Requirement:** Every event carries what the container bought
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job on two workers, the first page throttled on every read and the fetcher throwing outright on the second.

**Expect**

The run rejects with the fetcher's error and sends one `error` event. No fetch happens after it rejects, and the throttled page is never read again. 🔴 Mutation: not stopping the other workers on a crash turns this red.

### Check: listing-read-payload-refuses-an-organization

**Requirement:** A read run carries no organization
**Surface:** `queueDispatchFromPayload`
**Automated:** test/read-run.spec.ts

**Do**

Dispatch a read payload carrying `tenant_id`, then `organization_id`, then `watchlist_id`.

**Expect**

Each refused at start, naming the key.

### Check: listing-read-events-carry-no-organization

**Requirement:** A read run carries no organization
**Surface:** `ReadRunClient`
**Automated:** test/read-run.spec.ts

**Do**

Send a readings batch, a completion and an error through a recording fetch.

**Expect**

Every body goes to `/runtime/insights/reads/:id/events` and has no `tenant_id`, `organization_id`, `watchlist_id` or `resolution_run_id`; each has `runtime_version`. 🔴 Mutation: adding `tenant_id` to the body turns this red.

### Check: listing-read-mode-selects-read

**Requirement:** The payload picks the mode, and an ambiguous payload is refused
**Surface:** `queueDispatchFromPayload`
**Automated:** test/read-run.spec.ts

**Do**

Dispatch `{ listing_read_run_id }`, and one with it empty.

**Expect**

Read mode with that id; the empty one refused.

### Check: listing-read-mode-keeps-resolution

**Requirement:** The payload picks the mode, and an ambiguous payload is refused
**Surface:** `queueDispatchFromPayload`, `bootstrapFromQueue`
**Automated:** test/read-run.spec.ts, test/queue-task-record.spec.ts

**Do**

Dispatch the resolution payload directly, and through the queue bootstrap.

**Expect**

Resolution mode, with every field exactly as `dispatchFromPayload` maps it.

### Check: listing-read-mode-refuses-both-or-neither

**Requirement:** The payload picks the mode, and an ambiguous payload is refused
**Surface:** `queueDispatchFromPayload`
**Automated:** test/read-run.spec.ts

**Do**

Dispatch a payload with both run ids, one with neither, and `null`.

**Expect**

All refused; the first says both, the second names both keys.

### Check: listing-read-job-404-is-gone

**Requirement:** A read stops when the gateway says the read run has ended
**Surface:** `ReadRunClient.fetchJob`
**Automated:** test/read-run.spec.ts

**Do**

Fetch the job against a gateway answering 404, and against one answering a job.

**Expect**

A `ReadRunGone` for the 404; for the job, a GET to `/runtime/insights/reads/:id` with Basic auth, parsed.

### Check: listing-read-stops-when-gone

**Requirement:** A read stops when the gateway says the read run has ended
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run ten listings, batches of two, against a gateway answering every batch with 404.

**Expect**

Fewer than ten fetches, `stoppedEarly`, and no completion or error sent.

### Check: listing-read-gone-abandons-rereads

**Requirement:** A read stops when the gateway says the read run has ended
**Surface:** `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Run the four-listing job, batches of one, the first page throttled on every read, against a gateway answering every batch with 404.

**Expect**

`stoppedEarly`, and the set-aside page is fetched only once: nothing is bought again for a run that has ended. `rereads` is 0, because a re-read is counted when it is fetched, not when it is promised. 🔴 Mutation: counting at set-aside turns this red. 🔴 Mutation: re-reading at once with no wait turns this red.

### Check: listing-read-status-contract

**Requirement:** A read stops when the gateway says the read run has ended
**Surface:** `ReadRunClient`
**Automated:** test/read-run.spec.ts

**Do**

Post a completion against two 503s then a 200, a 400, and a 404.

**Expect**

Applied after three calls; refused after one; run-gone. The same contract as a resolution run, from the same code.

### Check: listing-read-batch-cap

**Requirement:** A read stops when the gateway says the read run has ended
**Surface:** `ReadRunClient`, `runReadJob`
**Automated:** test/read-run.spec.ts

**Do**

Send 251 readings in one call; run 257 listings with a flush threshold above the cap.

**Expect**

The call is refused locally with nothing sent; the run sends no batch over 250 and delivers all 257.

### Check: listing-read-53-row-replay-unchanged

**Requirement:** Reading changes nothing about resolution
**Surface:** `resolveItem` over the committed corpus
**Automated:** test/exit-criterion-53-rows.spec.ts

**Do**

Run the 53-row replay before and after this change, and dump every resolution to JSON.

**Expect**

The 12 checks pass and the two dumps are byte-identical (sha256 `99818116…cdeb0` on 2026-10-23: 19 verified, 4 unverifiable, 1 unconfirmed, 16 not found, 13 not in the corpus).

## Best Buy, B&H and Costco

Added 2026-11-11 by `insights-bestbuy-competitor`, `insights-bh-competitor` and
`insights-costco-competitor`. Every check below is automated and offline,
against the committed pages in `test/raw/` or a stubbed vendor.

### Check: listing-reads-counts-every-attempt

**Requirement:** Every event carries what the container bought
**Surface:** `runReadJob`, `ReadRunClient`
**Automated:** `test/counts-every-request.spec.ts` — "on every read-run event"; `test/counts-every-request.spec.ts` — "a fetch that fails 3 times counts 3"

**Do**

```bash
npx vitest run test/counts-every-request.spec.ts -t "on every read-run event|fails 3 times counts 3"
```

**Expect**

Two pass. A read run's events carry `requests_spent` as every attempt sent and
`pages_delivered` beside it (5 sent and 4 delivered in the test's run), and the
live fetcher counts a fetch that fails three times as three. 🔴 This replaced
the rule that a failed fetch is not counted as bought, on 2026-11-11.

### Check: listing-reads-costco-member-only-price

**Requirement:** A member-only price is not a missing price (Costco)
**Surface:** the Costco adapter's `readListingPage`
**Automated:** `test/adapter-costco.spec.ts` — "a member-only price is the page's answer: a page with no price, not a failure", "a member-only item has no price, though its source holds one"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "member-only"
```

**Expect**

Two pass. The real member-only gold bar page is read as `kind: "page"` with
`priceCents` `null`, never `0` and never `unreadable-offer`. 🔴 The page's
source holds `4089.99`, and it is never used: the brief rules that nothing
signs in to a competitor, so a hidden price is not a price.

### Check: listing-reads-bh-map-price

**Requirement:** A price withheld until the cart is not a missing price (B&H)
**Surface:** the B&H adapter's `readListingPage` and `parseSearchResults`
**Automated:** `test/adapter-bh.spec.ts` — "a MAP price is a page with no price, not an unreadable offer", "a MAP card's withheld price is null — never 0", "a MAP item's price is null (SYNTHETIC: the M310's page, MAP)"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "MAP"
```

**Expect**

Three pass. A page B&H marks as a MAP item with its price hidden reads as
`kind: "page"` with `priceCents` `null` and its stock still stated, never `0`
and never a failure; a MAP search card's price is `null` too. ⚠️ No MAP product
page was captured; the page is the M310's real one with B&H's MAP flags set,
and the test name says so.

### Check: listing-reads-bh-shown-price-unread-is-unreadable

**Requirement:** A price withheld until the cart is not a missing price (B&H)
**Surface:** the B&H adapter's `readListingPage`
**Automated:** `test/adapter-bh.spec.ts` — "CONTROL: a price B&H shows and this build cannot read is unreadable"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "a price B&H shows and this build cannot read"
```

**Expect**

`kind: "unreadable-offer"` for the M310's page with its price moved to a field
this build does not read. 🔑 The control for the MAP rule: reading every page
without a readable price as MAP would pass the check above and file a parse
failure as "no price".

### Check: listing-reads-bestbuy-reads-its-page

**Requirement:** A Best Buy, B&H or Costco listing page is read for what it says
**Surface:** the Best Buy adapter's `readListingPage`
**Automated:** `test/adapter-bestbuy.spec.ts` — "readListingPage"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "readListingPage"
```

**Expect**

Six pass. The M310's real page reads as its SKU, its UPC, its price and in
stock; a sold-out listing still shows its price; an empty UPC field stays `""`.
In stock with no readable price is `unreadable-offer`, not a free item. A
search page, an empty body and a refusal are `not-a-product-page`.

### Check: listing-reads-bestbuy-refurbished-has-no-new-price

**Requirement:** A refurbished listing is read as having no new price or stock, at every competitor
**Surface:** the Best Buy adapter's `readListingPage`
**Automated:** `test/bestbuy-refurbished-is-not-a-new-price.spec.ts` — "a daily read is a page with no price and no stock figure", "a refurbished page showing no price at all is still a page"

**Do**

```bash
npx vitest run test/bestbuy-refurbished-is-not-a-new-price.spec.ts -t "a daily read is a page|a refurbished page showing no price"
```

**Expect**

Two pass. The real M310 page, retitled "Refurbished Excellent", reads as its SKU
and UPC with `priceCents: null` and `inStock: null`, priced or not. 🔴
Mutation: reading the page's price as stated turns both red.

### Check: listing-reads-second-hand-has-no-new-price

**Requirement:** A refurbished listing is read as having no new price or stock, at every competitor
**Surface:** `readListingPage` at all five competitors; `parseProductPage`'s title at Amazon and Newegg
**Automated:** `test/second-hand-price-is-never-a-daily-price.spec.ts` — "a daily read at", "the retailers' other answers"

**Do**

```bash
npx vitest run test/second-hand-price-is-never-a-daily-price.spec.ts -t "a daily read at|other answers"
```

**Expect**

All pass. Each competitor's committed page of a new listing keeps its price and stock;
the same page with "Refurbished" in its title is the same reading with
`priceCents` and `inStock` null, and Costco's page of four items has no
`barcodePrices`. With no readable offer it is still a page at Amazon and Newegg.
Where only Amazon's page says "(Renewed)", the run and the read both have no
price. 🔴 Mutations: dropping the test at any one competitor turns that
competitor's check red.

### Check: listing-reads-stated-condition-has-no-new-price

**Requirement:** A refurbished listing is read as having no new price or stock, at every competitor
**Surface:** `readListingPage` at Newegg, Best Buy and B&H
**Automated:** `test/second-hand-is-read-by-its-condition.spec.ts` — "marks the page Newegg calls Used - Good", "marks the card and the page, were the title silent", "a daily read of a page stating"

**Do**

```bash
npx vitest run test/second-hand-is-read-by-its-condition.spec.ts -t "Newegg calls Used|were the title silent|a daily read of a page stating"
```

**Expect**

All pass. Newegg's real page of 9UC14-932-823, which shows "Used - Good" and $503.52,
is a page with its item id, barcode and category and with `priceCents` and `inStock`
null. So are Best Buy's refurbished page with the title's words taken out, and a B&H
page stating `UsedCondition`, `RefurbishedCondition` or `DamagedCondition`. 🔴 Mutation: judging any one of
them by the title alone turns its test red.

### Check: listing-reads-unread-title-keeps-its-price

**Requirement:** A refurbished listing is read as having no new price or stock, at every competitor
**Surface:** `readListingPage` at all five competitors
**Automated:** `test/second-hand-price-is-never-a-daily-price.spec.ts` — "a page whose title cannot be read keeps its price, whatever its words"

**Do**

```bash
npx vitest run test/second-hand-price-is-never-a-daily-price.spec.ts -t "title cannot be read"
```

**Expect**

Five pass. With the title's markup moved, the page reads exactly as the new
listing's, price included, though "Refurbished" is still on it.

### Check: listing-reads-bh-discontinued-page-is-gone

**Requirement:** A watched B&H listing B&H has discontinued is a page that is gone (B&H)
**Surface:** the B&H adapter's `readListingPage`, and `readListing`
**Automated:** `test/bh-reads-discontinued-items.spec.ts` — "a watched listing whose page is now it is gone", "is the page gone, never a failed reading", "CONTROL: a body with only one of the two markers is read as today"

**Do**

```bash
npx vitest run test/bh-reads-discontinued-items.spec.ts -t "watched listing whose page is now it is gone|is the page gone, never a failed reading|only one of the two markers"
```

**Expect**

Three pass. The T705's real page (`1810944`, 2026-12-21, distilled) reads as
`gone` with the detail "B&H's discontinued-item page: No Longer Available",
and the reading the gateway receives has `pageFound` `false`, a failure
starting `not-found: `, and no listing id, barcode, price or stock. The same
page with either marking removed is still `not-a-product-page`.

---

### Check: listing-reads-bh-reads-its-page

**Requirement:** A Best Buy, B&H or Costco listing page is read for what it says
**Surface:** the B&H adapter's `readListingPage`
**Automated:** `test/adapter-bh.spec.ts` — "reads its page: the listing, its UPC, price and stock", "a discontinued listing is a page: no price, not in stock, an empty UPC field", "refuses what is not a product page"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "reads its page: the listing|discontinued listing is a page|refuses what is not a product page"
```

**Expect**

Three pass. The M310's real page reads as its listing, UPC, price and stock. The
discontinued Z623 is a page with no price, not in stock and an empty UPC field.
A replacement page, a refusal and a search page are `not-a-product-page`.

### Check: listing-reads-costco-reads-its-page

**Requirement:** A Best Buy, B&H or Costco listing page is read for what it says
**Surface:** the Costco adapter's `readListingPage` and `parseProductPage`
**Automated:** `test/adapter-costco.spec.ts` — "reads the page's product id, barcode and price", "refuses a shell and a search as not a product page", "states no stock, whatever its JSON-LD availability says"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "product id, barcode and price|refuses a shell and a search|states no stock"
```

**Expect**

Three pass. A real Costco page reads as its product id, barcode and price. Its
stock is `null` whatever its JSON-LD availability claims, because the page does
not state it for the item read. The empty product shell and a search page are
`not-a-product-page`.

### Check: listing-reads-costco-several-items-read-per-barcode

**Requirement:** A daily read of a Costco page listing several items reports each item's price
**Surface:** the Costco adapter's `readListingPage`
**Automated:** `test/costco-monitoring-reads-the-paired-item.spec.ts` — "the iPad Air page reads as a page: four barcodes, $649.99 for the colour it prices only", "the MacBook Neo page reads with no price for either barcode: its priced sibling lends none", "states the same per-barcode prices resolution does, for every Costco page", the three CONTROLs, "several items with no barcode to price stay an unreadable offer, never a page with no price"

**Do**

```bash
npx vitest run test/costco-monitoring-reads-the-paired-item.spec.ts -t "is read, not failed"
```

**Expect**

All pass. The real iPad Air page (four colours, one priced) reads as a page with four barcodes, 64999 for Space Gray's only, and no page price; the MacBook Neo page prices neither barcode (its priced sibling lends none); member-only, one-price and withheld-price pages keep their answers; several items with no barcode to price stay `unreadable-offer`.

### Check: listing-reads-costco-per-barcode-prices-on-the-wire

**Requirement:** A daily read of a Costco page listing several items reports each item's price
**Surface:** `runReadJob` / `readBody` (`src/read-run.ts`), `priceWithinLimits` (`src/wire-limits.ts`)
**Automated:** `test/costco-monitoring-reads-the-paired-item.spec.ts` — "a read of the iPad page posts every barcode with its own price, and no page price", "a reading with per-barcode prices sends no page price, whatever the reader said", "a per-barcode price the gateway would refuse is sent as no price, never as a refused reading", "an empty list of per-barcode prices is never sent: the key is absent", "CONTROL: the largest price the gateway takes is sent as it is"

**Do**

```bash
npx vitest run test/costco-monitoring-reads-the-paired-item.spec.ts -t "carries the per-barcode prices"
```

**Expect**

All pass. The posted reading carries `barcodePrices` with `priceCents: null` beside it; an out-of-range entry is sent as no price; an empty list is never sent; a reading without per-barcode prices is posted exactly as before.

### Check: listing-reads-bestbuy-own-hosts

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** the Best Buy adapter's `hosts`
**Automated:** `test/adapter-bestbuy.spec.ts` — "is sent only to Best Buy's own hosts"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "own hosts"
```

**Expect**

Best Buy's hosts are exactly `bestbuy.com` and `www.bestbuy.com`, the gateway's
list for it.

### Check: listing-reads-bh-own-hosts

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** the B&H adapter's `hosts`
**Automated:** `test/adapter-bh.spec.ts` — "searches the website, and reads only its own host"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "reads only its own host"
```

**Expect**

B&H's hosts are exactly `www.bhphotovideo.com`, the gateway's list for it.

### Check: listing-reads-costco-own-hosts

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** the Costco adapter's `hosts`
**Automated:** `test/adapter-costco.spec.ts` — "is read four pages at once, from the us, with a 280 s timeout"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "is read four pages at once"
```

**Expect**

Costco's hosts are exactly `www.costco.com`, the gateway's list for it.

### Check: listing-reads-own-host-rule

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** `isOwnHostUrl`, used by `runReadJob`, `resolveItem` and the capturer; `LiveFetcher`
**Automated:** `test/own-hosts.spec.ts` — "isOwnHostUrl"; `test/read-run.spec.ts` — "never opens a listing at an address it will not open, and reads the others as usual"; `test/fetch-profile.spec.ts` — "asks for the address as it was read, not as it was written"

**Do**

```bash
npx vitest run test/own-hosts.spec.ts test/read-run.spec.ts test/fetch-profile.spec.ts -t "isOwnHostUrl|address it will not open|as it was read"
```

**Expect**

All pass. A url is accepted only when it is `https:`, has no userinfo and no
port, and its host is exactly one of the competitor's; `http:`, `user@`, a
port, a look-alike host, and a backslash, a space or a control character
anywhere in it are each refused. A page and a picture are both asked for as
`new URL(url).href`; one nobody can read is a page not fetched, with nothing
asked for. 🔴 Mutations: each of the three characters let through, the raw text
asked for, and an address nobody can read ending the run, each redden a named
test. A read job naming one such url
fails that listing alone, unopened.

### Check: listing-reads-odd-address-in-a-look-up

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** `resolveItem`
**Automated:** `test/own-hosts.spec.ts` — "the store's own listing at an address it will not open is a page nobody read, never a miss"; `test/known-at-another-store.spec.ts` — "at an address never opened"; `test/a-failed-screenshot-is-told.spec.ts` — "when its address is written with"

**Do**

Answer a search with the store's own listings whose addresses hold a space or a backslash: alone; beside one written plainly; one of another brand where a part number needs its brand; the same listing at both addresses; and one found by another store's part number.

**Expect**

None is asked for and none is proposed. Alone, the miss is a failure counting each as a page nobody read; beside one that proves the item, it is verified; another brand's, and one also written plainly, count nothing. A picture of such a page is told as not opened and the next is taken. 🔴 Mutations: dropping them unsaid, counting any listing, and counting one on another host, each turn this red.

### Check: listing-reads-resolution-keeps-to-own-hosts

**Requirement:** A competitor's pages are fetched only on its own hosts
**Surface:** `resolveItem`'s probe loop
**Automated:** `test/own-hosts.spec.ts` — "resolution never probes, or proposes, a listing off the competitor's hosts"

**Do**

```bash
npx vitest run test/own-hosts.spec.ts -t "resolution never probes"
```

**Expect**

Two pass. Candidates whose urls are off the competitor's hosts are never
fetched and never become the match. The CONTROL, an own-host listing beside
them, is probed and verifies.

### Check: listing-reads-pages-at-once-per-competitor

**Requirement:** A read run is never read more pages at once than its limit
**Surface:** `runReadJob`, `pagesAtOnce`
**Automated:** `test/pages-at-once.spec.ts` — "a read run is never read more pages at once than its limit"

**Do**

```bash
npx vitest run test/pages-at-once.spec.ts -t "holds the reader's own limit|figure wins over the reader's"
```

**Expect**

Two pass. Over 12 listings a gated fetcher records the most pages in flight:
the reader's own limit, 3 or 4, when the job states none, and the job's figure
over the reader's when it does.

### Check: listing-reads-pages-at-once-never-above-four

**Requirement:** A read run is never read more pages at once than its limit
**Surface:** `runReadJob`, `pagesAtOnce`
**Automated:** `test/pages-at-once.spec.ts` — "a job asking for 12 reads at 4"

**Do**

```bash
npx vitest run test/pages-at-once.spec.ts -t "asking for 12 reads at 4"
```

**Expect**

A read job asking for 12 holds 4 pages in flight.

### Check: listing-reads-fetch-profile-on-every-read

**Requirement:** A competitor's listing pages are fetched the way its website must be fetched
**Surface:** `runReadJob`, `LiveFetcher`
**Automated:** `test/fetch-profile.spec.ts` — "on every listing it reads", "adds the country when the profile sets one"

**Do**

```bash
npx vitest run test/fetch-profile.spec.ts -t "on every listing it reads|adds the country"
```

**Expect**

Three pass. A read run hands the reader's fetch profile to every page it
fetches, and the live fetcher adds the profile's `country` to the vendor's
request body, for a page and for a screenshot alike.

### Check: listing-reads-timeout-is-a-failed-attempt

**Requirement:** A competitor's listing pages are fetched the way its website must be fetched
**Surface:** `LiveFetcher`
**Automated:** `test/fetch-profile.spec.ts` — "abandons an attempt after the profile's timeout, as a failed attempt", "retries a timed-out attempt like any other failure"

**Do**

```bash
npx vitest run test/fetch-profile.spec.ts -t "abandons an attempt after the profile's timeout|retries a timed-out attempt"
```

**Expect**

Two pass. An attempt still unanswered at the profile's timeout is abandoned as
a failed attempt, counted as sent, and retried like any other failure.

### Check: listing-reads-newegg-amazon-ask-from-the-us

**Requirement:** A competitor's listing pages are fetched the way its website must be fetched
**Surface:** `LiveFetcher`
**Automated:** `test/fetch-profile.spec.ts` — "asks for newegg's page from the US, and changes nothing else", "asks for amazon's …", "newegg's screenshot is asked for from the US", "states the US and the vendor's own wait for Newegg and Amazon"

**Do**

```bash
npx vitest run test/fetch-profile.spec.ts -t "from the US|states the US"
```

**Expect**

Five pass. The request bodies for Newegg and Amazon, fetched and as screenshots, end
in `"country":"us"` and are otherwise byte for byte what they were before fetch
profiles, with no client timeout. A fetch with no profile still names no country.

### Check: listing-reads-foreign-shop-is-a-failed-reading

**Requirement:** A page of another country's shop is a failed reading, never a price
**Surface:** `readListing`, over `readListingPage` at every competitor
**Automated:** `test/another-countrys-shop-is-not-read.spec.ts` — "a daily read of one is a failed reading, with no price and no barcode", "a page priced in another currency is read as nothing at all", "a product page priced in another currency is one nobody read"

**Do**

```bash
npx vitest run test/another-countrys-shop-is-not-read.spec.ts -t "a daily read of one|priced in another currency"
```

**Expect**

Eight pass. At Best Buy, B&H and Costco a page priced in `CAD` is
`not-a-product-page: priced in CAD, not in dollars`. Newegg New Zealand's real page of `0VN-00G9-00004` is a reading that failed,
`not-a-product-page: … NZL, NZD`, with no price and no barcode: read as a page it was
$99,999.00, out of stock. ⚠️ Such a page is not asked for again in the same read run,
as no page that is not a product page is; the next day's read asks for it.


### Check: listing-read-stop-takes-no-new-listing

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob` with a `StopSwitch`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Ask for the stop as the third of five pages is fetched.

**Expect**

Three fetches in all; readings for the first three filed; then `error` naming "told to stop" and "3 of 5"; never `completed`. 🔑 `error` is what the gateway records from the queue for a killed batch anyway — now at once, after the readings, so the retailer's next batch is handed over without waiting for the five-minute poll. 🔴 Mutations: a read loop ignoring the stop, or a stopped batch reported `completed`, turn this red.

### Check: listing-read-stop-cuts-a-reread-wait-short

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Throttle a one-listing job's only page, so its worker waits out a 20 s re-read delay, then ask for the stop.

**Expect**

The run ends without the clock moving: `error` naming "0 of 1". A re-read delay is up to 80 s, far past the grace period. 🔴 Mutation: waiting the delay out hangs this check.

### Check: listing-read-stop-abandons-a-stuck-page

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob`, `SHUTDOWN.inFlightMs`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Ask for the stop as the third page is fetched, and never answer it.

**Expect**

Not done at 19.999 s; at 20 s the first two readings are filed and the batch ends in `error`. 🔴 Mutation: an unbounded wait for pages in flight hangs this check.

### Check: listing-read-stop-never-outlasts-the-grace

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob`, `SHUTDOWN.finishByMs`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Ask for the stop, and have the gateway never answer the readings batch; with every listing read, never `completed`; and never the categories nor the error that follows. Never ask for it, and have `completed` not answered.

**Expect**

The readings are given up on at 27 s, and the event that ends the batch, sent only then, at 28 s, inside the 30 s grace. With every listing read, not done at 27.999 s and done at 28 s, its readings filed. Categories not answered are not called filed. Not told to stop, it still waits at 28.5 s. 🔴 Mutations: each closing step unbounded, unanswered categories called filed, and the ending event held to 27 s, each redden a named test.

### Check: listing-read-stop-after-the-last-completes

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Ask for the stop as the last of three pages is fetched; separately, never ask.

**Expect**

Both read every listing and report `completed`, with `stopped` false.

### Check: listing-read-stop-files-nothing-after-the-end

**Requirement:** A read the cluster stops files its readings and ends its batch at once
**Surface:** `runReadJob` (sealed after the in-flight wait)
**Automated:** test/read-run-sigterm.spec.ts

**Do**

With batches of one, ask for the stop as the third page is fetched and hold that page 22 s; let the wait give up at 20 s, then let the page arrive.

**Expect**

`readings`, `readings`, `error`, and nothing after: the late page is not recorded, so it cannot be sent after the event that ended the batch. 🔴 Mutation: recording after the seal turns this red.

### Check: runtime-fails-loudly-read

**Requirement:** A read run that cannot file its readings never reports success
**Surface:** `runReadJob`, `ReadRunClient`, the container's exit code
**Automated:** test/unfiled-run-fails-loudly.spec.ts, test/read-run.spec.ts

**Do**

Start the container as the queue does, for a one-listing read run, against a gateway on the loopback that answers every readings batch 429 `Retry-After: 0`, with a replayed corpus. Separately, run a ten-listing read in batches of two, one page at a time, whose first batch is refused with a 400, and again with it given up on as unreachable.

**Expect**

Six `readings` requests, then `error` whose message names "1 of 1 reading(s) were not accepted"; no `completed`; exit code 1. Sent SIGTERM as its batch arrives and answered 429 `Retry-After: 60` (fake timers, 27.1 s past the signal): `readings`, then `error` naming "1 of 1", exit 1. A control whose gateway accepts sends `readings`, `completed` and exits 0, stopped or not; a read run the gateway says is gone (a person cancelled it) exits 0. Refused or given up on, the ten-listing run buys fewer than ten pages, sends exactly one `readings` batch, counts every reading it made as not filed, and ends in `error`, never `completed`. 🔴 Mutations: a read run that keeps reading after a batch was not filed, exit 0 for a read run, not counting a batch still in flight when the shutdown gives up, and exit 1 for a gone read run each redden a named test.

### Check: listing-read-refused-account-files-what-it-read

**Requirement:** A read whose account is refused files what it read and ends its batch saying so
**Surface:** `runReadJob`, `ReadRunClient.reportError`
**Automated:** test/refused-account-stops-the-run.spec.ts

**Do**

Read five listings; answer two, then every request 401.

**Expect**

Two readings, then `error`: "Our page-reading service refused our account, so this run stopped. What it had not reached was not tried." — no vendor name and no counts; `context` `{ reason: "account_refused" }`, `requests_spent` 5 and `pages_delivered` 2. The log says "2 of 5 listing(s)". No reading for the third listing, and nothing sent for the fourth or fifth. When the gateway refuses the readings too, the message adds how many it did not take. The run throws, so the container exits 1. 🔴 Mutation: recording a failed reading for the cut-off page turns this red.

### Check: listing-read-refused-account-pages-in-flight

**Requirement:** A read whose account is refused files what it read and ends its batch saying so
**Surface:** `runReadJob`
**Automated:** test/refused-account-stops-the-run.spec.ts

**Do**

Read four listings two at a time: throttle the first so it waits to be read again, and refuse the third while the second is in flight, then let the second arrive.

**Expect**

One reading, the second's, then `error`. The first has no reading and is not read again; the fourth is never asked for.

### Check: listing-read-refused-walk-reads-no-listing

**Requirement:** A read whose account is refused files what it read and ends its batch saying so
**Surface:** `walkCategory`, `runReadJob`
**Automated:** test/refused-account-stops-the-run.spec.ts

**Do**

Walk three categories, with one listing to read besides; answer the first whole, and refuse the second's page 2.

**Expect**

The first category's prices and its outcome are filed, then `error`. The second reports nothing, though its page 1 showed a watched listing. No product page and no page of the third category is asked for. 🔴 Mutation: treating the refused page as a failed one reports the second category failed, and turns this red.

### Check: listing-read-refused-size-is-not-complete

**Requirement:** A read whose account is refused files what it read and ends its batch saying so
**Surface:** `runReadJob`
**Automated:** test/refused-account-stops-the-run.spec.ts

**Do**

Ask for two categories' sizes and no listing; answer the first and refuse the second.

**Expect**

The first category's outcome, then `error` with the reason, and "1 of 2 categories" in the log; never `completed`. 🔴 Mutation: counting only listings turns this red.

### Check: listing-read-refused-account-nothing-left

**Requirement:** A read whose account is refused files what it read and ends its batch saying so
**Surface:** `runReadJob`
**Automated:** test/read-run-sigterm.spec.ts

**Do**

Read a one-listing job with no categories whose readings batch the gateway never answers; ask for the stop as the page is fetched, mark the account refused once it is read, and let the wait run out.

**Expect**

The batch ends as any stopped read does, "told to stop … 1 of 1", and the run does not throw. 🔴 Mutation: ending in the account's refusal with nothing left turns this red.

### Check: listing-reads-screenshots-last-and-once

**Requirement:** A daily check takes its chosen screenshots last, one request each
**Surface:** `runReadJob`, `takeDailyScreenshots`, `ReadRunClient.postCapture`, `LiveFetcher.fetchScreenshot`
**Automated:** test/daily-screenshots.spec.ts

**Do**

Read two listings and take a picture of one of them and of a page the job does not list. Take nine at one and at three pages at once. Have the gateway refuse the readings. Run it on a replay. Have the live fetcher fail a picture asked for once with a 502, and with an empty 200; answer it one 401 or 402 and then the picture, or a 502; and three of them.

**Expect**

Readings, then picture and post, picture and post, then `completed`, whose requests count the pictures. Each post holds exactly the route's fields, `source_url` as given and the bytes' own hash. Never more at once than the figure. None after refused readings, none on a replay. One request for the first two, through the meter too, and three where it was given no number. After one refusal two requests, the account not refused; after three, refused. 🔴 Mutations: asking again whatever failed, never asking again, the first refusal noted, more at once, an undeclared field, and the meter or the live fetcher forgetting the number each redden a named test.

### Check: listing-reads-screenshots-job-is-tolerant

**Requirement:** A daily check takes its chosen screenshots last, one request each
**Surface:** `parseReadJob`
**Automated:** test/daily-screenshots.spec.ts

**Do**

Parse a job with no `captures`, with one that is not a list, with entries that have no address, with a page twice, and with 205.

**Expect**

None, none, only the readable ones, the page once, and the first 200. The job is never refused for it. 🔴 Mutations: no ceiling, and a page kept twice, each redden a named test.

### Check: listing-reads-screenshot-failure-is-told

**Requirement:** A screenshot never fails a read
**Surface:** `takeDailyScreenshots`, `ReadRunClient.postCaptureFailed`
**Automated:** test/daily-screenshots.spec.ts

**Do**

Fail one picture of two; have the gateway answer 400 to one of two.

**Expect**

`page_not_opened` and `not_saved`, one post each with exactly the route's fields; the other picture is taken and the check completes. 🔴 Mutation: a refused picture not told reddens a named test.

### Check: listing-reads-screenshots-have-an-hour

**Requirement:** A daily check's screenshots have an hour
**Surface:** `takeDailyScreenshots`, `runReadJob`
**Automated:** test/daily-screenshots.spec.ts

**Do**

On a clock moved by hand, take five screenshots of 25 minutes each; the same after two pages of 40 minutes each; and two of 25 minutes. Read the limit each is asked with at Newegg and at Best Buy.

**Expect**

Three taken, begun at 0, 25 and 50 minutes, and two not tried, "out of time"; two taken; both taken, with nothing said of the time. `completed` each time, no failure told. 180 seconds at Newegg, 150 at Best Buy. 🔴 Mutations: no limit on one, a store's own limit replaced, no hour, the check's own time not counted, and the time blamed always, each redden a named test.

### Check: listing-reads-screenshots-end-quietly

**Requirement:** A screenshot never fails a read
**Surface:** `takeDailyScreenshots`
**Automated:** test/daily-screenshots.spec.ts

**Do**

Answer the picture routes 401, 403 and 503, at one page and at three at once. Refuse every picture with a 400; refuse the first and the third of four; refuse every failure report with a 400. Of four pages, answer 404 to the picture of one, of two with a kept one between them, of all, and of all with one the store does not give between them; the same to the failure reports. Let no picture come of six pages, a 502 each; as controls, let the third of six and the third of five come, answer all six 404 and 410, and name three pages never opened before one that is. End them with two under way, of which one then comes and one does not. Refuse our account at a picture. Stop the container during a picture that arrives at once, late, or never.

**Expect**

No picture asked for after the answer, one log line with its status, `completed`. After two 400s, two 413s or two 422s in a row none either, and both are told `not_saved`; a 400 and then a 413 end nothing; with a kept one between them all four are asked for. After two failure reports refused with a 400, none. One 404 costs that picture alone, told of to nobody and counted as one that could not be; two in a row end them, on either route, whatever the other route took between them. Of six pages no picture comes of, three asked for and told, nothing said of the rest, one log line, `completed`; in the controls all are asked for. Of the two under way, the one that comes is posted and the other told. One under way when the gateway answers 401 is not posted. Nothing told of a page our account's refusal cut off. After a stop: the one under way is posted if it arrives in 20 seconds, no other is asked for, and nothing is posted after `completed`. 🔴 Mutations: going on after the answer, a 401 taken as that page's, the first 400 ending them, two apart ending them, a refused failure report passed over or ending them at once, one 404 ending them, two not, one count for both routes, a 404 told of or not counted, a fourth page asked for, a picture not starting the count again, a gone page counted, the picture under way dropped, a line for each, the refusal told as the page's, the stop ignored and a late picture posted each redden a named test.

### Check: listing-reads-screenshot-only-of-a-product-page

**Requirement:** A page is pictured only as a product's in the store's US store
**Surface:** `runReadJob`, `isProductAddress`
**Automated:** test/daily-screenshots.spec.ts

**Do**

Name the store's own redirecting address, another country's store, a look-alike host, a port, a user name, http, a search and no address. Name a page this job read as Newegg New Zealand's saved page, a saved search page, another product's saved page, one that is gone, and a product page with no readable price.

**Expect**

Each of the first eight told `page_not_opened`, never opened. The next four told so too, with "did not open as a product page in the store's US store" and why, and no picture asked for. The last is pictured. 🔴 Mutations: the host alone as the rule, the job's own reading not used, another product's page pictured, and the priceless page refused each redden a named test.

### Check: listing-reads-product-addresses

**Requirement:** A page is pictured only as a product's in the store's US store
**Surface:** `productPath` of every adapter
**Automated:** test/daily-screenshots.spec.ts

**Do**

Check a product page's address in each form the five stores use; a search, a category and a redirect; Amazon's `/s/dp/…` and `/redirect.html/dp/…`; one with a backslash, `%2F`, `%5c`, `..`, `%2e%2e` and `.` in its path; a letter, a digit, a dot, a hyphen, a percent sign and a slash in code twice at each of the five stores, beside names written with `%C3%89`, `%E2%84%A2`, `%28` and `%20`; and the address of every listing on four stores' saved search pages and of every product in Costco's saved sitemap.

**Expect**

The first, the names that can be written no other way and the last are product pages' addresses, the others none. 🔴 Mutations: each kind of plain character in code let through, every code refused, the query judged too, any path, a dot, or only a hyphenated name before Amazon's `/dp/`, and each of the encoded and dot forms let through, each redden a named test.

### Check: listing-reads-described-page

**Requirement:** A page a person named says what it sells
**Surface:** `parseReadJob`, `runReadJob`
**Automated:** test/a-page-by-its-address.spec.ts

**Do**

Read one page asked for with `describeProduct: true`; the same page with the field absent, `false`, `"true"` and `1`.

**Expect**

One request each. The first reading is named by the id it was given and carries `product`; the others have exactly the fields an ordinary reading has. 🔴 Mutations: `product` on every reading, and any truthy value taken as the ask, each redden a named test.

### Check: listing-reads-described-page-at-each-store

**Requirement:** A page a person named says what it sells
**Surface:** `describeProduct` of every adapter
**Automated:** test/a-page-by-its-address.spec.ts

**Do**

Describe a saved product page of each of the five stores; one with nothing stated; used, renewed and refurbished ones; a Costco page of several items; an Amazon page sold by Amazon and one by a seller.

**Expect**

What each page states, `null` for what it does not, `secondHand` true for the three, no part number for the several items. 🔴 Mutations: one item's model as a Costco page's, any attribute as the model, a used-only buy box as new, every Amazon seller as Amazon, and Newegg's own offer guessed each redden a named test.

### Check: listing-reads-described-page-limits

**Requirement:** A page a person named says what it sells
**Surface:** `runReadJob`
**Automated:** test/a-page-by-its-address.spec.ts

**Do**

Read a page whose brand is 161 characters, part number 129, seller 256, title 600, and whose own address is not a product page's.

**Expect**

The title cut to 512, the rest `null`, the price still read. 🔴 Mutations: a name past its limit sent, the title sent whole, and the address taken whatever it is each redden a named test.

### Check: listing-reads-described-page-address

**Requirement:** A page a person named is described only as a product's in the store's US store
**Surface:** `runReadJob`, `isProductAddress`
**Automated:** test/a-page-by-its-address.spec.ts

**Do**

Name the store's own redirecting address (`/gp/redirect.html/dp/…`), another country's store, another country's page on the store's own host, another site and a search; then one of them beside an ordinary listing.

**Expect**

`not-a-product-page`, "did not open as a product page in the store's US store" and why; no request for it; the ordinary listing read. 🔴 Mutations: no address check, the host alone as the rule, and the job refused for it each redden a named test.

### Check: listing-reads-described-page-landed-elsewhere

**Requirement:** A page a person named is described only as a product's in the store's US store
**Surface:** `runReadJob`, `statedAddress`
**Automated:** test/a-page-by-its-address.spec.ts

**Do**

Answer with a product page whose canonical link is on another site, on another country's store, and an address nobody can read; with one that has no such link; with B&H's saved page of a discontinued item, which has none; with another country's page on the store's own host; with a 404 and a 500. Look for the link in 40,000 unclosed tags.

**Expect**

`not-a-product-page` for the first four and for another country's page, each with its own words, no `product` and no price; `not-found` for B&H's; no `product` for a page that is gone or did not open; the last answers in under a second. An ordinary listing's reading does not turn on the canonical link. 🔴 Mutations: the link not looked at, a missing one trusted, either looked at for every reading, B&H's page called unread, and a search that runs on past a broken tag each redden a named test.
