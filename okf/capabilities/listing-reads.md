---
type: Capability
title: The runtime reads listings the platform already knows, once each
description: Read mode — a read job names a retailer and its listings; each page is fetched once, fresh, read by the adapter, and reported with which listing the page says it is, when it was read and what the container bought. A page the vendor throttles is read again at a measured pace, within a per-job cap, before it is reported as not read. A page nobody could read is a failed reading, never a finding. A read the cluster stops files its readings and ends its batch in error at once.
---

# The runtime reads listings, once each

Part of `shared-competitor-targets` (MC-1 C6), the runtime's half. A monitoring
tick no longer has to re-search an item whose pairing is settled: the gateway
already knows the listing, so it dispatches a **listing read run** — one
retailer, the listings to read on it — and files each reading into every list
that watches the listing. The filing, the slot times and the switch are the
gateway's, recorded in `aeo-backend`'s `insights-shared-listing-readings`
capability.

**Same image, same catalog entry.** The dispatch payload picks the mode.

## The contract

**In.** The queue payload carries `listing_read_run_id` and nothing that names an
organization. The container then reads its job from
`GET /runtime/insights/reads/:readRunId`:

```json
{ "retailerSlug": "newegg", "listings": [{ "itemId": "N82E16826197074", "url": "https://www.newegg.com/p/N82E16826197074" }] }
```

Each `url` must parse, be `https`, carry no credentials and no explicit port, and
be on one of the reader's own hosts — `newegg.com` / `www.newegg.com`,
`amazon.com` / `www.amazon.com`, `bestbuy.com` / `www.bestbuy.com`,
`www.bhphotovideo.com`, `www.costco.com`. 🔑 One that fails any of it is never
opened and costs nothing: that listing is a failed reading, `fetch-failed: not
opened: …`, which never repeats the address, and every other listing in the job is
read as usual. These are the gateway's own four conditions and its own host lists, so a listing the gateway sends to be read is
one this runtime will read.

🔴 And no backslash, space or control character: Node reads
`https://www.amazon.com\@evil.com/` as Amazon's page, and another reader may not. What
is asked for is the address as it was read (`new URL(url).href`), never the raw text.

A listing may carry `describeProduct: true`: a page a person named by its address, to
pair a product with. Its `itemId` is then the gateway's id for the ask, not the
store's number, and an address this runtime will not open fails that page alone, not
the job.

The job may also carry `pagesAtOnce`, the competitor's figure from the
gateway's retailer registry. Absent or `null`, the reader's own applies.
Either is held to at most 4.

It may carry `captures`, `[{ "url": "…" }]`: up to 200 pages to take one screenshot
of. A check's last batch has the whole check's, so a page may be none of the job's
`listings`, and a job fetched again names none. Unlike every other field, one that
cannot be read is left out rather than refused.

**Out.** `POST /runtime/insights/reads/:readRunId/events`, Basic auth, the same
status contract as a resolution run's callback. Three event types, each carrying
`runtime_version` and `requests_spent` (what this container has bought so far,
for the gateway to take as a `GREATEST`), and none carrying a tenant, an
organization or a list:

| `type` | Also carries |
|---|---|
| `readings` | `readings`: up to 250 |
| `completed` | nothing more |
| `error` | `message`, and `context: { "reason": "account_refused" }` when that is why |

Each page of `captures` gives one more post, `source_url` exactly as the job gave it:
`…/captures` with the picture (`format` `png`, `captured_at`, `byte_size`, `sha256`,
`content_base64`), or `…/captures/failed` with `reason` `page_not_opened` or
`not_saved`, and `detail`.

**A reading** is one of three shapes, and `pageFound` tells them apart:

| Field | A page was read | The vendor said gone | The page could not be read |
|---|---|---|---|
| `itemId` | the listing's id, as asked | as asked | as asked |
| `pageItemId` | the listing the page says it is, or `null` | `null` | `null` |
| `readAt` | ISO 8601, when the page arrived | when the attempt ended | when the attempt ended |
| `pageFound` | `true` | `false` | `null` |
| `barcode` | trimmed: `""` if published empty, `null` if no field | `null` | `null` |
| `additionalBarcodes` | further barcodes in the same field | `[]` | `[]` |
| `priceCents` | the offer's price, or `null` if none is offered; never 0 | `null` | `null` |
| `inStock` | `true` / `false`, or `null` if no availability is stated | `null` | `null` |
| `failure` | `null` | `not-found: …` | `fetch-failed: …`, `not-a-product-page: …` or `unreadable-offer: …` |

The reading of a page asked for with `describeProduct` carries one field more where the
page was read, and no other reading has it: `product`, `{ url, title, brand, partNumber,
sellerName, isFirstParty, imageUrl, secondHand }`. Each is `null` where the page does not
state it, except `secondHand`, which is `false` where nothing on the page says so.

- `not-found` — the vendor relayed a **404 or 410** for the page, or the retailer's own page says it no longer sells the listing (B&H's discontinued-item page, since `bh-reads-discontinued-items`, 2026-12-21).
- `fetch-failed` — any other status, or no response at all. A 401 or a 402 on the last attempt, or a 200 carrying such a refusal, is our account refused: no reading at all, and the batch ends (last scenario).
- `not-a-product-page` — a body arrived and is not a product page: a robot check, an error page, a search page, a body cut short (at Amazon, one that does not end after its product title), another country's shop, or a page priced in another currency.
- `unreadable-offer` — a product page whose offer cannot be read: in stock with no readable price, or neither a price nor an availability with nothing saying there is no offer.

🔴 **Whether the proxy relays a retailer's own 404 as its 404 is unproven.** The
runtime maps a relayed 404 or 410 to `not-found`, and that mapping is tested. What
the vendor actually answers for a delisted page has not been measured, so until
it is, a delisted listing may still arrive as `fetch-failed` or
`not-a-product-page`.

## What the gateway must do with this

These are requirements on `shared-competitor-targets` T-7 (dispatch and ingest)
and T-9 (filing). The runtime is built against them.

- **T-9: refuse a reading whose `pageItemId` is not the listing's `itemId`**,
  `null` included. A product url can come to serve another product; filing that
  page's price against this listing is the error the field exists to stop.
- **T-7: `GET /reads/:id` serves only the listings that have no reading yet.** A
  container that dies and is restarted then re-buys at most the readings it had
  not sent, never the whole job. The runtime keeps no journal of its own.
- **T-7: a queue task that succeeds without a `completed` event is not a
  completed read run.** It is a run whose container ended without saying so.
- **T-7: the job is distinct on `url` and on `itemId`.** The runtime refuses a job
  that names either twice, rather than buy the same page twice.
- **T-7: accept at least 250 readings in one event**, the same cap as the
  resolutions callback.
- **T-7: a resolution payload omits `listing_read_run_id` rather than sending it
  as `null`.** The runtime picks the mode by which key is present, so a `null`
  key makes a resolution payload carry both and it is refused.
- **T-9: `inStock: null` is stored as `stock_status 'unknown'`**, and a reading
  carries no promo.
- **T-9: `pageFound: false` is the only shape that says the listing is gone.**
  `null` is a failure to read, and files as a missing observation.

## Scenarios

#### Scenario: A read job fetches each listing's page once
- GIVEN a read job naming several listings
- WHEN the container reads it, with any number of workers
- THEN each listing's page is requested exactly once
- AND nothing else is requested: no search, no probe, no capture, no retry of a failed page other than a throttled one, below
- AND a job naming one listing, or one page, twice is refused before anything is bought

**Checked by:** listing-read-fetches-each-once
**Checked by:** listing-read-more-workers-than-listings
**Checked by:** listing-read-refuses-a-listing-named-twice
**Checked by:** listing-read-replays-the-committed-pages

#### Scenario: A read fetches only the retailer's own pages
- GIVEN a read job whose listings name urls
- WHEN any url does not parse, is not https, carries credentials, a port, a backslash, a space or a control character, or is on a host that is not the retailer's
- THEN that listing is a failed reading, never opened and never paid for, whose reason does not repeat the address
- AND every other listing in the job is read as usual, and the read completes
- AND a page a daily check is to take a picture of at such an address is told as not opened, and the other pictures are taken
- AND a listing on the retailer's bare host is read like any other
- AND only a job that is malformed as a whole is refused: no listings, a listing with no id or no url, or one named twice

**Checked by:** listing-read-refuses-a-malformed-url
**Checked by:** listing-read-odd-address-costs-one-page
**Checked by:** listing-read-refuses-another-host
**Checked by:** listing-read-accepts-the-bare-host

#### Scenario: A read is always a fresh page
- GIVEN a page already bought into the disk cache by an earlier run
- WHEN a read run reads that listing
- THEN the page is fetched again and billed, never served from the cache
- AND resolution still serves its cache
- AND a read writes no page to the cache, and a page whose cache write fails is still the page, bought once and reported read

**Checked by:** listing-read-never-serves-the-cache
**Checked by:** listing-read-writes-no-cache
**Checked by:** listing-read-cache-write-failure-is-not-a-refetch
**Checked by:** listing-read-cache-failure-still-read
**Checked by:** listing-read-resolution-keeps-its-cache
**Checked by:** listing-read-run-builds-its-fetcher-cacheless

#### Scenario: A page that was read is reported with what it says
- GIVEN a listing's real product page, on either retailer
- WHEN it is read
- THEN the reading carries the barcode as published, the offered price and whether it is in stock
- AND a barcode the page publishes empty stays the empty string
- AND a zero price is no price
- AND an out-of-stock page offering no price is still a page, with no price
- AND the resolution path's own parse of the same page is unchanged

**Checked by:** listing-read-newegg-pages
**Checked by:** listing-read-empty-barcode-stays-empty
**Checked by:** listing-read-amazon-featured-offer
**Checked by:** listing-read-zero-price-is-no-price
**Checked by:** listing-read-out-of-stock-is-a-page
**Checked by:** listing-read-resolution-parse-unchanged

#### Scenario: A reading says which listing the page is
- GIVEN a product page read for a listing
- WHEN the reading is reported
- THEN it carries the listing the page itself names, in the form a search names it
- AND never the id the job asked for, so a page now showing a different product is visible

**Checked by:** listing-read-page-names-itself
**Checked by:** listing-read-reports-the-page-identity

#### Scenario: Amazon's offer is read from one buying option
- GIVEN an Amazon page offering more than one buying option
- WHEN it is read
- THEN price and availability both come from the buy box's first option
- AND a gap in that option is never filled from another
- AND "In stock soon" or "In Stock on" a date is not in stock

**Checked by:** listing-read-amazon-one-buying-option
**Checked by:** listing-read-amazon-back-order-is-not-stock
**Checked by:** listing-read-amazon-out-of-stock-page

#### Scenario: An Amazon page offering only "See All Buying Options" is read as having no price
- GIVEN an Amazon product page whose buy box holds only a "See All Buying Options" button
- WHEN it is read
- THEN the reading is a page with no price and no stock figure, and its barcode and item id as on the page
- AND the same button anywhere outside the buy box does not make an unreadable offer a page
- AND the button beside a price, an Add to Cart button or a Buy Now button is still an unreadable offer, as is "Currently unavailable" beside any of them

**Checked by:** listing-read-amazon-see-all-buying-options

#### Scenario: An Amazon page whose buy box says "Currently unavailable" is read as out of stock
- GIVEN an Amazon product page whose buy box says "Currently unavailable" and carries no availability line
- WHEN it is read
- THEN the reading is a page, out of stock, with no price
- AND the phrase anywhere outside the buy box does not make an unreadable offer a page
- AND an in-stock offer with no readable price, and an offer with neither figure and nothing saying there is no offer, are still unreadable

**Checked by:** listing-read-amazon-currently-unavailable

#### Scenario: An Amazon page whose buy box offers only a used copy is read as having no new price or stock
- GIVEN an Amazon product page whose buy box is a used-only box ("Buy Used"), with no new offer's price in the featured offer
- WHEN it is read
- THEN the reading is a page with no price and no stock figure, and its barcode and item id as on the page
- AND the used copy's price is never reported as the price, nor its stock line as new stock
- AND a new offer's price beside the used box is still read as a price
- AND the same box anywhere outside the buy box does not make an unreadable offer a page
- AND the resolution parse never takes a price or stock from a product page, a used-only one included

**Checked by:** listing-read-amazon-used-only-buy-box

#### Scenario: A page nobody could read is a failed reading, never a finding
- GIVEN a listing whose page could not be fetched, came back as something other than a product page, or shows an offer that cannot be read
- WHEN it is read
- THEN the reading is a failure with its reason and the vendor's own detail
- AND it is never reported as out of stock or no price
- AND only a relayed 404 or 410 is reported as page not found, or a retailer's own page saying it no longer sells the listing (B&H's, since `bh-reads-discontinued-items`, 2026-12-21)
- AND the other listings in the job are read and the job completes

**Checked by:** listing-read-failed-fetch-is-a-failure
**Checked by:** listing-read-relayed-gone-is-not-found
**Checked by:** listing-read-other-statuses-stay-failures
**Checked by:** listing-read-not-found-against-the-live-vendor
**Checked by:** listing-read-not-a-product-page-is-a-failure, listing-read-reader-breaks-on-a-page
**Checked by:** listing-read-search-page-is-not-a-product-page
**Checked by:** listing-read-block-or-truncated-page-is-not-a-product-page
**Checked by:** listing-read-unreadable-offer-is-a-failure
**Checked by:** listing-read-both-missing-is-a-failure
**Checked by:** listing-read-failure-does-not-stop-the-job

#### Scenario: A throttled page is read again at a measured pace before it is reported as not read
- GIVEN a read job in which the vendor answers a page with a throttle — an empty answer, or "too many requests" — even after the fetcher's own waits
- WHEN the container reads the job
- THEN that page is set aside and the rest of the job carries on
- AND it is read again after a wait, each wait longer than the one before, at most three more times
- AND a page read on a later attempt is reported once, as the page it was, read when it arrived
- AND a page throttled every time is reported once, as not read with the reason a failed fetch always carries, only after its last attempt
- AND a job nobody throttles reads each page once and never waits
- AND before any wait, the readings already finished are sent

**Checked by:** listing-read-throttled-page-read-later
**Checked by:** listing-read-throttled-every-time-fails-last
**Checked by:** listing-read-rereads-wait-longer-each-time
**Checked by:** listing-read-429-is-a-throttle
**Checked by:** listing-read-no-throttle-no-wait
**Checked by:** listing-read-sends-before-waiting

#### Scenario: Only a throttle is read again
- GIVEN a page the retailer answered — gone, refused, an error, a body that is not a product page — or one that could not be reached at all
- WHEN it is read
- THEN it is read once and reported as before, never read again

**Checked by:** listing-read-answered-page-is-not-reread
**Checked by:** listing-read-throttle-is-the-vendors-answer

#### Scenario: A job's re-reads are capped
- GIVEN a job the vendor throttles throughout
- WHEN its re-reads reach a quarter of its listings — at least 3, at most 100
- THEN no further page is read again
- AND each further throttled page is reported as not read at once, saying the cap was reached
- AND every listing is still reported exactly once and the job completes

**Checked by:** listing-read-reread-cap-stops-rereads
**Checked by:** listing-read-reread-cap-is-sized-by-the-job

#### Scenario: Every reading carries when its page was read
- GIVEN a read job
- WHEN each page arrives
- THEN its reading's time is the moment that page arrived from the vendor
- AND not the moment it was cached, the job started or the reading was reported

**Checked by:** listing-read-time-is-when-the-page-arrived
**Checked by:** listing-read-fetcher-stamps-arrival
**Checked by:** listing-read-carries-every-field

#### Scenario: Every event carries what the container bought
- GIVEN a read job in which some pages are bought and some fail
- WHEN the container reports
- THEN every batch, the completion and any error carry the requests bought so far
- AND every attempt sent to the vendor is counted, a failed one included, with the pages delivered reported beside it
- AND a run whose readings the gateway did not accept ends in error, naming how many
- AND once one worker crashes, no worker buys another page

**Checked by:** listing-read-cost-on-every-event
**Checked by:** listing-reads-counts-every-attempt
**Checked by:** listing-read-undelivered-ends-in-error
**Checked by:** listing-read-crash-reports-what-was-spent
**Checked by:** listing-read-crash-stops-every-worker

#### Scenario: A read run carries no organization
- GIVEN a read run
- WHEN it is dispatched and when it reports
- THEN a payload naming a tenant, an organization or a list is refused at start
- AND no event it sends carries a tenant, an organization, a list or a resolution run

**Checked by:** listing-read-payload-refuses-an-organization
**Checked by:** listing-read-events-carry-no-organization

#### Scenario: The payload picks the mode, and an ambiguous payload is refused
- GIVEN the one image and catalog entry
- WHEN a payload carries a listing read run id, it runs read mode
- AND when it carries a resolution run id, it runs resolution mode exactly as before
- AND a payload carrying both, or neither, is refused at start

**Checked by:** listing-read-mode-selects-read
**Checked by:** listing-read-mode-keeps-resolution
**Checked by:** listing-read-mode-refuses-both-or-neither

#### Scenario: A read stops when the gateway says the read run has ended
- GIVEN a read run the gateway has ended
- WHEN the container asks for its job, or reports a batch
- THEN it stops buying pages and sends no completion

**Checked by:** listing-read-job-404-is-gone
**Checked by:** listing-read-stops-when-gone
**Checked by:** listing-read-gone-abandons-rereads
**Checked by:** listing-read-status-contract
**Checked by:** listing-read-batch-cap

#### Scenario: A member-only price is not a missing price (Costco)
- GIVEN a Costco product page that shows its price only to signed-in members
- WHEN its listing is read
- THEN the reading says no price was shown, and is never zero and never a failure

**Checked by:** listing-reads-costco-member-only-price

#### Scenario: A price withheld until the cart is not a missing price (B&H)
- GIVEN a B&H product page that withholds its price until the item is in the cart
- WHEN its listing is read
- THEN the reading says no price was shown, and is never zero and never a failure
- AND a price B&H shows that this build cannot read is still an unreadable offer

**Checked by:** listing-reads-bh-map-price, listing-reads-bh-shown-price-unread-is-unreadable

#### Scenario: A watched B&H listing B&H has discontinued is a page that is gone (B&H)
- GIVEN a watched B&H listing whose page now says B&H no longer sells it: No Longer Available, beside a suggested replacement
- WHEN its listing is read
- THEN the reading says the page is gone, exactly as a relayed 404 says it
- AND it is never a failed reading, so the listing is not read and refused again on every later day
- AND a page with only part of that page's markings is still not a product page

**Checked by:** listing-reads-bh-discontinued-page-is-gone

#### Scenario: A Best Buy, B&H or Costco listing page is read for what it says
- GIVEN a real Best Buy, B&H or Costco product page
- WHEN its listing is read
- THEN the reading carries the listing the page names, its barcode as published, its price and whether it is in stock
- AND a page that is not a product page is refused as not one
- AND Costco's stock, which its page does not state, is reported unknown
- AND a Costco page selling several items is read as every barcode it publishes, each with its own item's price or none, never one item's price for the page (since `costco-monitoring-reads-the-paired-item`, 2026-11-12; until then it was an unreadable offer)

**Checked by:** listing-reads-bestbuy-reads-its-page, listing-reads-bh-reads-its-page, listing-reads-costco-reads-its-page, listing-reads-costco-several-items-read-per-barcode

#### Scenario: A refurbished listing is read as having no new price or stock, at every competitor
- GIVEN a watched listing at Amazon, Newegg, B&H, Best Buy or Costco whose page's title says it is refurbished, renewed, used or pre-owned, or whose page at Newegg, Best Buy or B&H states it beside a title that does not
- WHEN it is read
- THEN the reading is a page with no price and no stock figure, and its barcode and item id as on the page
- AND a Costco page selling several such items gives none of their barcodes a price
- AND a page stating no price for it is the same reading, never an unreadable offer
- AND a run that reads the same page also reports no price for it
- AND a page whose title cannot be read is read as it always was, its price reported

**Checked by:** listing-reads-bestbuy-refurbished-has-no-new-price, listing-reads-second-hand-has-no-new-price, listing-reads-stated-condition-has-no-new-price, listing-reads-unread-title-keeps-its-price

#### Scenario: A daily read of a Costco page listing several items reports each item's price
- GIVEN a Costco page listing several items, priced only for the one it shows first
- WHEN a monitoring read reads it
- THEN the reading carries every barcode the page publishes, each with its own item's price or none
- AND the read is not failed

**Checked by:** listing-reads-costco-several-items-read-per-barcode, listing-reads-costco-per-barcode-prices-on-the-wire

#### Scenario: A competitor's pages are fetched only on its own hosts
- GIVEN a listing url at Best Buy, B&H or Costco
- WHEN it is to be read, or opened during a resolution
- THEN it is fetched only when it is https, carries no credentials and no port, and its host is exactly one of the competitor's own
- AND a look-alike host that merely contains the competitor's name is refused
- AND during a resolution a listing off those hosts is never opened and never proposed
- AND the store's own listing whose address holds a backslash, a space or a control character is never opened either, and counts as a page nobody read: where nothing else proves the item, the miss is a failure, never "not carried"

**Checked by:** listing-reads-bestbuy-own-hosts, listing-reads-bh-own-hosts, listing-reads-costco-own-hosts, listing-reads-own-host-rule, listing-reads-resolution-keeps-to-own-hosts, listing-reads-odd-address-in-a-look-up

#### Scenario: A read run is never read more pages at once than its limit
- GIVEN a read job at a competitor, with or without a figure of its own for pages at once
- WHEN its listings are read
- THEN no more pages are in flight at once than the job's figure, or the competitor's own where the job states none
- AND a job asking for more than 4 is read 4 at a time

**Checked by:** listing-reads-pages-at-once-per-competitor, listing-reads-pages-at-once-never-above-four

#### Scenario: A competitor's listing pages are fetched the way its website must be fetched
- GIVEN a competitor whose pages must be asked from a country, with a longer wait than the vendor's own
- WHEN a read run reads its listings
- THEN every page is asked from that country, and an attempt past the wait is abandoned and retried as a failed attempt
- AND Newegg's and Amazon's requests name the US, and nothing else about them changed

**Checked by:** listing-reads-fetch-profile-on-every-read, listing-reads-timeout-is-a-failed-attempt, listing-reads-newegg-amazon-ask-from-the-us

#### Scenario: A page of another country's shop is a failed reading, never a price
- GIVEN a watched listing at any competitor
- WHEN its page says it is another country's Newegg, or is priced in another currency
- THEN the reading is a failure saying which, with no price, no stock figure and no barcode
- AND a page that names neither is read as it always was

**Checked by:** listing-reads-foreign-shop-is-a-failed-reading

#### Scenario: A daily check takes its chosen screenshots last, one request each
- GIVEN a read job that names pages to take a screenshot of, some of them read by an earlier batch
- WHEN every reading is filed
- THEN each page is asked for once, no more at once than the store's pages, and its picture or its failure is posted as it happens
- AND only a refusal of our account is asked again, as often as for a page, so that one such answer does not end the check
- AND the check then completes, and says what the pictures cost
- AND none is taken when a reading could not be filed, or on a replayed run

**Checked by:** listing-reads-screenshots-last-and-once, listing-reads-screenshots-job-is-tolerant

#### Scenario: A daily check's screenshots have an hour
- GIVEN a check whose store answers slowly
- WHEN an hour has passed since its first screenshot, or two since the check began
- THEN no other is begun, the check completes, and its prices are filed
- AND one page's screenshot is given up on after its store's own limit, or 180 seconds where the store has none
- AND the pages not asked for are told of by nobody, so the next check chooses them again

⚠️ The container is ended after three hours. The last screenshot begun ends within five
minutes, and what a gateway that does not answer is waited for adds under 25, so a check
ends with half an hour to spare.

**Checked by:** listing-reads-screenshots-have-an-hour

#### Scenario: A screenshot never fails a read
- GIVEN a check taking its screenshots
- WHEN one could not be opened, or the gateway refuses it
- THEN that one is reported with its reason and the rest go on
- AND an answer every other picture would get too ends the pictures, with one log line that states it, and the check completes: a 401, a 403, a gateway still failing after the resends every report gets, or two pictures in a row, or two failure reports in a row, refused with the same status for two pages
- AND a 404 is such a status: one costs that picture alone, and nobody is told of a page the gateway does not know
- AND three pictures in a row that do not come, of three pages, end them too, as in a run: those three are told as not opened, and one already on its way is kept
- AND a page never opened, or one the vendor answers is gone (404 or 410), is none of those three: it says nothing of the vendor
- AND a stop from the cluster, or our account being refused, ends them too: the pages not asked for are told of by nobody, so the next check chooses them again

**Checked by:** listing-reads-screenshot-failure-is-told, listing-reads-screenshots-end-quietly

#### Scenario: A page is pictured only as a product's in the store's US store
- GIVEN a page to take a screenshot of
- WHEN its address is not a product page's on the store's own US host, or this job read it and it was another country's store, no product page, gone, or another product's
- THEN it is reported as not opened, and no picture is asked for
- AND a product page whose price could not be read is pictured

⚠️ The proxy does not say where a page landed after a redirect, and a picture cannot be
asked. So the address and this job's own reading are the guard: a page an earlier batch
read has its address checked and nothing more. A product page's address has no `..` and
no encoded slash, and at Amazon only a product's name before `/dp/`, never `/s/` or
`/redirect.html/`. 🔴 Nor a letter, digit, dot, hyphen or percent sign written in code
at any store: `/%73/dp/…` is `/s/dp/…` to the server. A name such as `/%C3%89cran/` can be
written no other way, and passes.

**Checked by:** listing-reads-screenshot-only-of-a-product-page, listing-reads-product-addresses

#### Scenario: A page a person named says what it sells
- GIVEN a listing the gateway asks to have described
- WHEN its page is read
- THEN the reading is the ordinary one, named by the id the gateway gave, with the page's own number in `pageItemId`
- AND it also says the page's address, title, brand, part number, seller and photo, whether the store itself sells it, and whether it is second-hand
- AND what the page does not state is `null`, never guessed
- AND the page is asked for once, with no other request
- AND no other listing's reading changes

⚠️ A brand, part number or seller longer than the gateway keeps is `null`, not cut: a cut
part number is another part number. A Costco page of several items states one item's
model, so there it is `null`.

**Checked by:** listing-reads-described-page, listing-reads-described-page-at-each-store, listing-reads-described-page-limits

#### Scenario: A page a person named is described only as a product's in the store's US store
- GIVEN a listing the gateway asks to have described
- WHEN its address is not a product page's on the store's own US host
- THEN it is reported as `not-a-product-page` and never opened, and the job's other listings are read
- WHEN the page that arrived gives an address elsewhere as its own or none at all, is another country's store, or is no product page
- THEN it is reported as `not-a-product-page`, with no title, photo, price or anything else from it

⚠️ The proxy does not say where a page landed after a redirect. What stands in for it is
the page's own word: its canonical link, which all 647 whole product pages saved of the
five stores carry on their own US host, and the checks every reading already has. The
one saved page of a product without a link is B&H's "No Longer Available" page of an item
it has discontinued: it carries nothing to pair with, and is reported as gone.

**Checked by:** listing-reads-described-page-address, listing-reads-described-page-landed-elsewhere

#### Scenario: Reading changes nothing about resolution
- GIVEN the 53-row replay of the launch retailer
- WHEN it runs on a build that can read
- THEN every resolution is identical to the build before

**Checked by:** listing-read-53-row-replay-unchanged

## What this does not cover yet

- **The vendor's answer for a delisted page.** See the 🔴 note above; the live
  half of `listing-read-not-found-against-the-live-vendor` is a paid probe the
  lead decides.
- **Amazon's offer is calibrated on one product page.** On it the buy box's first
  option is the open one, $472.00, beside a second at $479.99. A buy box laid out
  differently reads as an unreadable offer rather than a listing with no price.
  "No featured offers available" as visible text is Amazon's wording, not a
  capture: no page showing it is committed.
- **Newegg's identity is calibrated on four product pages**, two showing a
  marketplace offer of a warehouse product. The page names the listing as a
  search does: `ParentItem` when there is one, else `Item`.
- **The re-read pacing is reasoned, not measured.** No page has yet been seen
  throttled in read mode: the only Amazon read-mode-shaped evidence is two
  resolution rehearsals on 2026-10-23 (166 and 176 requests, zero errors), and
  read mode itself has run only on Newegg (14 listings, all read). The waits —
  20 s, 40 s, 80 s — continue the fetcher's own measured 5 s / 10 s schedule,
  and the cap is sized from throttle rates measured elsewhere on the same
  vendor. The first read run that meets a throttle is the measurement to
  correct them from.
- **Worst-case time added is bounded by the cap, not by a clock.** At the cap
  of 100 re-reads, each no longer than a throttled first read (about 63 s at
  the rehearsal's measured ~16 s per request), three at a time, plus the last
  page's 140 s of waiting, a job grows by under 41 minutes. The fetcher sets
  no timeout on a single request, so a request that hangs is outside this
  bound — as it already was.
- **Best Buy's, B&H's and Costco's readers are calibrated on the pages their
  investigations captured**, and on spliced variants named SYNTHETIC in the
  tests where no capture shows a case. No Costco page selling several items was
  captured, so its unreadable-offer rule is reasoned from the page's structure,
  and B&H's MAP page is the M310's real page marked MAP.
- **A read run keeps no journal.** A restarted container's counter starts again
  from zero, so `requests_spent` under-reports that case; T-7 serving only the
  unread listings bounds what it re-buys.

#### Scenario: A read the cluster stops files its readings and ends its batch at once

- GIVEN a read job under way when the cluster tells its container to stop
- WHEN the signal arrives
- THEN no further listing is read, and a throttled page waiting to be read again is not waited for
- AND a page already being read gets up to 20 seconds, then is abandoned
- AND every reading made is filed, then the batch ends in error saying how many of its listings were read, and nothing is filed after that
- AND a gateway that does not answer cannot keep the container past the cluster's grace period, whichever event it was sent: the readings, the categories, the error or `completed`
- AND a job told to stop after its last listing was read completes as usual
- AND one whose `completed` is not answered in time has filed its readings already: the container ends cleanly, and the gateway ends the batch from the queue's record within about ten minutes and uses them

**Checked by:** listing-read-stop-takes-no-new-listing
**Checked by:** listing-read-stop-cuts-a-reread-wait-short
**Checked by:** listing-read-stop-abandons-a-stuck-page
**Checked by:** listing-read-stop-files-nothing-after-the-end
**Checked by:** listing-read-stop-never-outlasts-the-grace
**Checked by:** listing-read-stop-after-the-last-completes

#### Scenario: A read run that cannot file its readings never reports success
- GIVEN the gateway refuses a read run's batches until the runtime's attempts are used up
- WHEN the runtime gives up
- THEN it reads no further listing and sends no further batch, because a page bought now could not be filed either
- AND it sends an error naming how many listings were not filed and exits non-zero
- AND the read run is recorded failed, never completed
- AND a batch refused outright, for a reason no resend fixes, stops the run the same way

**Checked by:** runtime-fails-loudly-read

#### Scenario: A read whose account is refused files what it read and ends its batch saying so

- GIVEN a read job under way when the page-reading service refuses our account: a page still answered 401 or 402 on its last attempt, or an empty 200 whose headers carry such a refusal
- WHEN that answer arrives
- THEN no further page is asked for, and a throttled page waiting to be read again is not
- AND a page the refusal cut off gets no reading, not even a failed one
- AND a page already being read that still arrives is recorded
- AND a category walk it cuts off reports no outcome, and its listings are not read one by one
- AND the readings and the finished categories are filed, then the batch ends in an error that says our account was refused and gives the reason `account_refused`; how many were read is in the log
- AND a job that had read everything ends as it would have without the refusal, but one whose category size is missing never completes

**Checked by:** listing-read-refused-account-files-what-it-read, listing-read-refused-account-pages-in-flight, listing-read-refused-walk-reads-no-listing, listing-read-refused-size-is-not-complete, listing-read-refused-account-nothing-left
