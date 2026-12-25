---
type: Capability
title: A client's item is resolved to a competitor's listing, and the pairing is proven
description: What the runtime does with one item on a client's watchlist — how it decides what the item is, what it asks the retailer, what it will and will not call a match, and what it costs.
---

# A client's item is resolved to a competitor's listing, and the pairing is proven

Given a barcode and a client SKU, the runtime works out what the product is,
asks the retailer for it by name, and then **proves** the pairing by comparing
the retailer's own published barcode. An unproven candidate is reported as
unproven, and a listing the retailer publishes no barcode for is reported as a
third thing again — not as a probable match.

**Seeded 2026-09-10** by `competitor-resolution-runtime`. Every scenario below
was executed. The 53-row measured run is replayed **offline against a committed
corpus of 534 real responses**, so the outcome-split scenario costs nothing and
is deterministic.

⚠️ **Nothing here resolves a price over time.** A run produces the listing and
its price at that instant; two observations of the same item, and the question
of what changed between them, are `insights-price-observations`. Nothing here
writes to a database either — findings return through `aeo-backend`.

Module map and the traps: [service.md](/service.md).

## Scenarios

#### Scenario: The measured 53-row run is reproduced without spending anything

- GIVEN the 53 barcodes the handover spike measured, and its recorded outcome for each
- WHEN the pipeline resolves them against a committed corpus of real responses
- THEN no request is made and no money is spent
- AND every row the corpus can serve reaches the same outcome the spike recorded
- AND no barcode the spike proved is left unproven
- AND a row the corpus cannot serve is reported as un-replayable rather than counted as a miss

**Checked by:** resolution-replays-53-rows-offline, resolution-loses-no-verification, resolution-corpus-gap-is-not-a-miss

#### Scenario: A pairing is proven by barcode, whatever width the retailer publishes

- GIVEN a retailer that publishes the same barcode at 12, 13 or 14 digits
- WHEN a candidate's published barcode is compared with the client's
- THEN the two agree whenever they name the same product
- AND a value carrying no digits never compares equal to anything
- AND the retailer's value is stored exactly as published, never normalised

**Checked by:** resolution-barcode-widths-agree, resolution-non-barcode-never-matches, resolution-retailer-barcode-verbatim

#### Scenario: A listing the retailer publishes no barcode for is unverifiable, not probable

- GIVEN a candidate with part-number-level evidence whose page publishes no barcode
- WHEN the item is resolved
- THEN the outcome is `unverifiable` and the evidence carries no retailer barcode
- AND it is distinct from `unconfirmed`, which is a barcode that disagreed
- AND `unverifiable` is preferred when both are available among the probed candidates

**Checked by:** resolution-empty-barcode-is-unverifiable, resolution-disagreeing-barcode-is-unconfirmed, resolution-unverifiable-beats-unconfirmed

#### Scenario: A candidate with no part-number evidence is reported as nothing

- GIVEN the best candidate matches only on brand, stock and who sells it
- WHEN the item is resolved
- THEN the outcome is `not-found` and no listing is offered
- AND that holds even when the score alone reaches the reporting floor

**Checked by:** resolution-no-evidence-is-not-found, resolution-floor-alone-is-insufficient

#### Scenario: An item nobody searched for is not reported as assortment information

- GIVEN an item for which no searchable identity can be derived and no other store's name is known, at a retailer that does not accept a barcode search
- WHEN the item is resolved
- THEN the resolution carries a `failure` saying no search was attempted, or that it was searched only by the part numbers other stores use where it was
- AND the gateway therefore records the item as `error` rather than `not_carried`

**Checked by:** resolution-never-searched-is-a-failure

#### Scenario: A source that could not be fetched is distinguished from an item with nothing to search for

- GIVEN identity cannot be established because the source could not be fetched at all
- WHEN the item is resolved
- THEN the `failure` says the source could not be fetched
- AND it does not read as an item whose list entry needs fixing

**Checked by:** resolution-unfetchable-identity-says-so

#### Scenario: An item that WAS searched and not found is still a clean miss

- GIVEN an item with a derivable identity, searched at the retailer, with nothing matching
- WHEN the item is resolved
- THEN the outcome is `not-found` with no `failure`
- AND the gateway records `not_carried`, which is real assortment information

**Checked by:** resolution-a-searched-miss-stays-a-miss

#### Scenario: A search the retailer never answered is a failure, not a miss

- GIVEN an item with an identity, whose searches turn up nothing that can be reported
- WHEN any search it attempted could not be fetched or came back as something other than a results page
- THEN the outcome carries a failure counting the searches of each kind
- AND the gateway records `error`, never `not_carried`
- AND an item is a clean miss only when every search it attempted was answered by a real results page
- AND a page cut short, or one whose result cells cannot be read, is not a results page
- AND every resolution carries both counts, and the run totals them in its summary

**Checked by:** resolution-unfetched-searches-are-a-failure, resolution-non-results-pages-are-a-failure, resolution-throttled-specific-search-is-a-failure, resolution-adapters-refuse-a-non-results-page, resolution-amazon-refuses-a-truncated-or-unreadable-page, resolution-real-no-results-page-is-a-miss, resolution-every-search-answered-is-a-clean-miss, resolution-unanswered-searches-are-counted, resolution-unanswered-item-retried-after-the-run

## An item nobody looked up is not a fact about the retailer

🔴 **This was wrong until 2026-09-11, and the repo already stated the rule it
broke.** When `establishIdentity` yields no brand, no part number and no phrase,
`planQueries` returns `[]` and the pipeline returned a clean `not-found` with
`failure: null`. The gateway maps that to item state `not_carried`, which its
own constants define as *"the competitor **genuinely** does not stock the item,
which is real assortment information"*.

A live queue run filed **3 of 10 items** that way, each noted *"0 candidate(s)
across 0 query attempt(s)"*. The run's own words admitted nobody looked while
the state it filed said the retailer does not carry the item.

🔑 **`runList` already refused exactly this on the throwing route**, with a
comment saying so in as many words: *"never as a clean miss, which would report
'this retailer does not carry it' for an item nobody managed to look up."* The
defect was that rule holding on one of two routes.

⚠️ **`tryFetch` swallowed `FetchFailed` into the same `null` as a page that
parsed to nothing**, so a proxy outage during identity was indistinguishable
from an item with nothing derivable — and reached the customer as assortment
information. It now reports which of the two nothings it got, because one is
ours to retry and one needs somebody to add a part number to the list.

⚠️ **This changes what the customer is TOLD, not what gets bought.** The gateway
re-attempts an item on `state <> 'approved'`, so `error` and `not_carried` are
retried identically.

🔴 **The same rule was broken one step later, and production showed it on
2026-10-22.** An expired proxy credential made a run over a 227-item list fetch
nothing. Identity was settled, the search plan was non-empty, and every search
fetch failed — but the search step dropped each failure without a trace, the
empty pool returned a clean `not-found`, and the gateway filed every item
`not_carried`. The run reported success. The rule above held for identity and
not for search.

🔑 **A page that is not a results page is no more an answer than a failed
fetch.** Each adapter now says which of two empty answers it got: a results
page with nothing on it, or a body that is not a results page at all — a robot
check, an error page, a truncated body. It recognises its own results page by
structure the retailer always emits for one, calibrated on a real no-results
page, never by the absence of results. For Amazon that is the results
container, and then either a readable result cell or Amazon's own no-results
message; a page with neither, or with cells none of which can be read, is not
an answer.

🔴 **A miss needs every attempted search answered.** The plan asks its most
specific query first — the exact part number — and its vaguest last. If the
specific search is throttled and a vague one comes back empty, nobody asked the
retailer the question that would have found the item, so the item is a failure,
not a miss. That holds whether the answered searches came back empty or held
only candidates too weak to report. The failure counts the searches that could
not be fetched and the ones that came back as something else, so a run's record
says whether to fix a credential or wait out a block. Every resolution carries
both counts, a retried item keeps both attempts', and the run prints their
totals beside its outcome split.

🔑 **The gateway half is the gateway's check.** That a resolution carrying a
failure is recorded as `error` and never `not_carried` is
[insights-run-failure-is-not-a-miss](aeo-backend:/qa/insights-run-orchestration.md),
in `aeo-backend`.

⚠️ **Newegg's measured split did not move.** Every one of the 211 search pages
in the committed 53-row corpus carries the retailer's embedded state, so none of
them changes answer; the replay reproduces every row exactly.

#### Scenario: What the item is comes from the most authoritative source available

- GIVEN a client whose own catalogue publishes a part number, and a barcode it can also be derived from
- WHEN identity is established
- THEN the client's published part number wins over the derived one
- AND the derived one is recorded as corroboration when the two agree
- AND every identity says which source produced it
- AND a catalogue page for a different product is refused rather than read

**Checked by:** resolution-authority-beats-free, resolution-agreement-is-corroboration, resolution-identity-carries-provenance, resolution-wrong-product-page-refused

#### Scenario: The retailer is never named above the adapter seam

- GIVEN a retailer whose search refuses queries of ten or more digits
- WHEN queries are planned
- THEN the refusal is read from configuration, not from a branch on the retailer's name
- AND a short numeric part number is still asked for
- AND where the retailer refuses barcode searches, no barcode form is ever asked for

**Checked by:** resolution-query-limits-are-configuration, resolution-short-numeric-still-asked, resolution-retailer-is-data-not-a-type, resolution-barcode-not-searched-where-unanswered

#### Scenario: A first-party listing is probed before a marketplace one

- GIVEN two candidates with equal evidence, one sold by the retailer and one by a third party
- WHEN probe order is decided
- THEN the retailer's own listing is probed first
- AND a listing with a named third-party seller is never treated as first-party, whatever its item id looks like

**Checked by:** resolution-first-party-probed-first, resolution-seller-decides-first-party

#### Scenario: A run survives being killed and re-buys nothing

- GIVEN a run interrupted part-way, with a journal on disk
- WHEN it is started again over the same list
- THEN the completed items are not fetched again and nothing is spent on them
- AND a journal whose last line was truncated mid-write is still usable
- AND an item the pipeline could not complete is recorded as a failure, never as a clean miss

**Checked by:** resolution-run-resumes-without-spending, resolution-truncated-journal-survives, resolution-failure-is-not-a-miss

#### Scenario: What a run will cost is stated before it starts, and never as a price

- GIVEN a list for one competitor
- WHEN the run is estimated
- THEN each product is priced at the requests measured for that competitor, never at another's
- AND an empty list estimates zero rather than dividing by zero
- AND it is said to be a mean of one look-up from saved pages: second tries and pictures are extra
- AND the money figure is labelled an estimate wherever it is reported

**Checked by:** resolution-estimate-per-store, resolution-estimate-zero-for-empty, resolution-money-rate-is-unvalidated

#### Scenario: The parsers work against the retailer's real markup

- GIVEN pages captured from the live retailer
- WHEN they are parsed
- THEN candidates, prices, sellers and barcodes are read from real markup rather than from a hand-written fixture
- AND a results page carrying no results returns nothing rather than failing
- AND a genuine EAN-13 published by the retailer is read as such

**Checked by:** resolution-parses-real-pages, resolution-empty-results-page-is-not-an-error, resolution-reads-genuine-ean13

## A silent throttle is waited out rather than given up on

🔴 **21% of a live 73-row run failed to establish an identity, so those rows were
never searched at all.** Reproduced on the host under the run's own shape, three
at a time: **33%, 6 of 18.**

🔑 **The signature is an HTTP 200 with a ZERO-BYTE body.** Not a 4xx, not a
timeout, not a block page — nothing at all. The 2,000-byte floor correctly
refuses it, and the old schedule then retried at 1 s and 2 s and gave up at 3.

🔑 **It is a throttle, not a dead url**, and that was measured: a barcode whose
lookup returned 0 bytes twice in a row returned **338,079 bytes after a
15-second wait**, and a second recovered on an immediate retry.

⚠️ **This was the largest single cause of a quality gap.** That run reached 28
verified against the handover spike's 35 on identical rows, and 15 of the 33
disagreements were items nobody looked up.

#### Scenario: An empty answer is waited out, not retried into
- GIVEN the vendor answers a fetch with a body too short to be a page
- WHEN the fetcher retries
- THEN it waits 5 seconds, then 10 — fifteen in total, which is what recovered the measured case

**Checked by:** resolution-throttle-backs-off-longer

#### Scenario: An ordinary failure keeps its short backoff
- GIVEN the vendor answers with a 5xx
- WHEN the fetcher retries
- THEN it waits one second, then two, as before

**Checked by:** resolution-ordinary-failure-keeps-short-backoff

#### Scenario: A throttle that yields is counted as every attempt it took
- GIVEN a fetch throttled once and answered on the next attempt
- WHEN it succeeds
- THEN both attempts are counted as requests sent, one page is counted as delivered, and no throttle is recorded

**Checked by:** resolution-recovered-throttle-counts-every-attempt

#### Scenario: A run says how many of its failures were throttles
- GIVEN a run whose failures were the vendor answering with nothing
- WHEN it reports
- THEN throttles are counted apart from other failures

**Checked by:** resolution-throttles-counted-apart

⚠️ **The trade is run time, and it is real.** A row throttled on every attempt now
costs 15 seconds of waiting instead of 3. On a list where a fifth of lookups are
throttled that is minutes, which is why the delay is a named constant rather
than a number in a loop.

⚠️ **Distinguishing the two failures is the load-bearing part**, not the bigger
number. A fix that simply made every retry slow would pass the first check and
make every transient error cost fifteen seconds — which the second check refuses.

## An item the run could not complete gets one more go, after the pressure stops

🔴 **Measured: the throttle is ours.** After the backoff landed, a live 73-row run
still left 6 items whose identity lookup the vendor answered with an empty body
even after 15 seconds of waiting — and **every one of those six returned
250–390 KB on the first attempt, with no wait at all, once the run was over**.
The vendor is not blocking those urls. It is rate-limiting us while three workers
press it.

🔑 **So the retry waits for the pressure to stop rather than for a timer.** A
second pass at the end, **one item at a time**, costs only the rows that failed —
8% of that run — and asks at the moment the evidence says the answer is
available.

#### Scenario: An item whose pipeline failed is tried once more
- GIVEN an item whose fetch failed during the run
- WHEN the list finishes
- THEN it is attempted again, and a success settles it as a finding

**Checked by:** resolution-failed-item-retried-after-the-run

#### Scenario: A page that could not be read is asked for again, never re-read from the disk
- GIVEN a retailer that answers a search or a product page with some other page, such as B&H's home page
- WHEN the item is retried after the run
- THEN the page is requested again, and a proper answer resolves the item
- AND the second request is counted like any other
- AND the same holds for an identity page that said nothing, and for a product list that was not one or was cut short
- AND an Amazon robot check, or a page cut short anywhere before its end, is a page nobody read, never a listing without a barcode
- AND so is a Newegg page without the barcode field every one of its product pages has; a page with the field empty was read, and publishes no barcode
- AND a page that was read is kept and never bought twice, one saying the listing is no longer sold included
- AND the item is still retried only once

**Checked by:** resolution-retry-asks-an-unread-page-again, resolution-amazon-robot-check-is-asked-again, resolution-newegg-block-page-is-asked-again, resolution-cache-keeps-only-read-pages, resolution-index-asked-again-when-unread

#### Scenario: The retry does not recreate the throttle
- GIVEN several items deferred from one run
- WHEN they are retried
- THEN no more than one fetch is in flight at a time

**Checked by:** resolution-retry-runs-one-at-a-time

#### Scenario: A retried item is charged for both attempts
- GIVEN an item that failed once and succeeded on the retry
- WHEN the run reports what it spent
- THEN the item carries the requests from both attempts

**Checked by:** resolution-retry-charges-both-attempts

#### Scenario: An item that fails twice is settled, not retried for ever
- GIVEN an item whose every attempt fails
- WHEN the retry pass ends
- THEN it is recorded as a failure and the queue does not grow

**Checked by:** resolution-retry-happens-once-only

⚠️ **Deferred BEFORE being reported, never retried after.** The reporter skips a
client SKU the gateway has already acknowledged, so a sweep that ran after
reporting would be silently dropped — and would appear to work on a short, fast
list, because nothing is flushed until a hundred findings have piled up or the
oldest has waited a minute.

## The second retailer: Amazon

**Added 2026-10-22**, recording what `insights-amazon-retailer` built on
2026-09-13 and never wrote down. The adapter sits behind the same seam as the
launch retailer and nothing above it names either. Amazon states less than
Newegg does at the search stage — no model, no seller — so what it does not
state stays unknown, and the barcode is the only thing that decides a pairing.

#### Scenario: Amazon's barcode is read under whichever label it publishes it

- GIVEN a real Amazon product page with a valid EAN-13 under "Global Trade Identification Number"
- WHEN it is parsed
- THEN that barcode is read
- AND the incidental "UPC" strings elsewhere on the page yield nothing
- AND a details table with no barcode row yields none, so the item is `unverifiable`, not mismatched
- AND the same table is read in both markups Amazon serves, labels in `<th>` or in `<td role="rowheader">`

**Checked by:** resolution-amazon-reads-the-gtin-label, resolution-amazon-reads-both-table-markups, resolution-amazon-ignores-incidental-upc, resolution-amazon-no-barcode-row-is-none, resolution-empty-barcode-is-unverifiable

#### Scenario: A field holding two barcodes verifies on either

- GIVEN one field publishing two barcodes, one equal to the client's
- WHEN compared
- THEN the pairing is verified
- AND the evidence names the barcode that agreed

**Checked by:** resolution-amazon-splits-a-two-barcode-field, resolution-verifies-on-a-second-barcode

#### Scenario: The offered price is reported, never the struck-through list price

- GIVEN an Amazon result carrying both an offered price and a struck-through list price
- WHEN it is parsed
- THEN the offered price is reported
- AND that holds whichever order Amazon emits the two in

**Checked by:** resolution-amazon-offered-price-on-a-real-page, resolution-amazon-price-by-markup-not-order

#### Scenario: What Amazon does not state is not invented

- GIVEN Amazon search results, which state no model and no seller
- WHEN they are parsed and ranked
- THEN model and first-party stay unknown
- AND a brand guessed from the title never decides a pairing

**Checked by:** resolution-amazon-claims-no-model-or-seller, resolution-floor-alone-is-insufficient

## Best Buy, B&H and Costco: what each build meets

**Added 2026-11-11** by `insights-bestbuy-competitor`, `insights-bh-competitor`
and `insights-costco-competitor`, which were planned and built together. Each
competitor was worked out first in the Meriwether data scraper, and its
investigation's code was the specification, not code copied in. Each adapter
sits behind the same seam as Newegg's and Amazon's.

The brief gives the three builds one set of scenarios: "each build meets every
scenario below for its own competitor". So each scenario appears here once, in
the brief's words, and is checked once per competitor. Their competitor-specific
rules follow in the sections below.

🔑 **Two of the brief's build scenarios are the gateway's, not this runtime's.**
*The estimate uses the competitor's measured cost* is the retailer registry's,
in [insights-retailer-registry](aeo-backend:/capabilities/insights-retailer-registry.md).
*The competitor's monitoring follows its measured numbers* is the shared listing
reads', in
[insights-shared-listing-readings](aeo-backend:/capabilities/insights-shared-listing-readings.md).
*A member-only price is not a missing price (Costco)* is a property of reading a
listing, so it is in [listing-reads](/capabilities/listing-reads.md).

#### Scenario: The platform reproduces the investigation
- GIVEN the investigation's 20-row result
- WHEN the same 20 rows run in Meriwether against the competitor
- THEN at least as many rows are verified, or the difference is explained row by row

**Checked by:** resolution-bestbuy-reproduces-the-investigation, resolution-bh-reproduces-the-investigation, resolution-costco-reproduces-the-investigation, resolution-bestbuy-reproduces-the-investigation-live, resolution-bh-reproduces-the-investigation-live, resolution-costco-reproduces-the-investigation-live

#### Scenario: A pairing is proven by the competitor's own barcode
- GIVEN a client product whose barcode the competitor publishes
- WHEN a run resolves it
- THEN the item is verified, and the evidence shows the barcode as the competitor published it

**Checked by:** resolution-bestbuy-proves-by-published-barcode, resolution-bh-proves-by-published-barcode, resolution-costco-proves-by-published-barcode

#### Scenario: A page publishing several barcodes still proves the pairing
- GIVEN a product page that lists two barcodes in one place, one of them the client's
- WHEN a run resolves the item
- THEN the item is verified, not reported as a barcode that disagrees

**Checked by:** resolution-bestbuy-several-barcodes-verify, resolution-bh-several-barcodes-verify, resolution-costco-several-barcodes-verify

#### Scenario: A refused search is a failure, not a miss
- GIVEN the competitor answers a search with a robot check, an error or an empty response
- WHEN a run resolves the item
- THEN the item is reported as a failed lookup with its reason
- AND it is never reported as not carried

**Checked by:** resolution-bestbuy-refusal-is-a-failure, resolution-bh-refusal-is-a-failure, resolution-costco-refusal-is-a-failure

#### Scenario: A search the competitor answers with nothing is a miss
- GIVEN the competitor answers a part-number search with its normal no-results answer
- WHEN a run resolves the item
- THEN the item is reported as not found, with the searches that were tried

**Checked by:** resolution-bestbuy-no-results-is-a-miss, resolution-bh-no-results-is-a-miss, resolution-costco-no-results-is-a-miss

#### Scenario: A candidate without a barcode match goes to a person
- GIVEN a listing whose part number and brand agree with the client's but which publishes no barcode
- WHEN a run resolves the item
- THEN the item goes to review, and is never shown as a match

**Checked by:** resolution-bestbuy-no-barcode-goes-to-a-person, resolution-bh-no-barcode-goes-to-a-person, resolution-costco-no-barcode-goes-to-a-person

⚠️ **Costco has no search, so its two search scenarios are met by its product
list.** Costco's search and category pages arrive empty through our Bright Data
setup, so an item is looked up in Costco's published product list instead. A
list that could not be read is Costco's refused search, and a brand the list
does not carry is its no-results answer. Costco's search page is still
recognised as an answer nobody gave, should anything ever ask it.

⚠️ **Costco reproduces a 20-row result of nothing.** The investigation found
none of the 20 shared Micro Center rows at Costco, and none of 78 in a random
sample of Micro Center's list; Costco was built anyway, so it is ready when a
customer's list overlaps it (the lead). Its proof of a pairing is a 21st row,
the AirPods the investigation verified by barcode.

## Rules every competitor follows

**Approved by the lead on 2026-11-10, from Jody Holmes's rules** in the brief.
Each holds for every competitor through the seam: a competitor states its
answer as data, and nothing above the seam names it.

#### Scenario: A competitor that answers a barcode search is asked the barcode first
- GIVEN a competitor whose search answers a barcode
- WHEN an item is resolved
- THEN the barcode is the first search asked, before anything is bought to identify the item
- AND a listing that search finds and proves costs no identification lookup at all
- AND a result the competitor marks as only partly matching the barcode is never opened
- AND a barcode search that finds nothing is carried into the part-number search, and the barcode is not asked twice

**Checked by:** resolution-barcode-searched-first-where-answered, resolution-barcode-hit-buys-no-identity, resolution-barcode-lookalike-is-never-opened, resolution-barcode-miss-carries-on

#### Scenario: Amazon is asked the barcode first, and its unrelated answers prove nothing
- GIVEN Amazon, whose search answers a 12-digit barcode, and an item of the client's list
- WHEN the item is resolved
- THEN the barcode is the first search, and a listing it returns is proven only by a barcode that listing's own page states
- AND where that search proves nothing, a listing only it returned is dropped, unless its card or its own page names the part number, or it looks like the product by its brand and name
- AND so 48 unrelated listings cost the item two of its three pages, end none of its searches early, and none is a match or a proposal
- AND one of them that a later search returns as well competes like any other
- AND at Best Buy and B&H, which mark or drop their look-alikes, the barcode's own listing still goes to a person when its page publishes no barcode

**Checked by:** resolution-amazon-asked-the-barcode-first, resolution-amazon-unrelated-barcode-answers-prove-nothing, resolution-barcode-hit-is-evidence-where-look-alikes-are-marked

#### Scenario: A competitor is never read more pages at once than its own limit, and never more than 4
- GIVEN a competitor whose limit comes with the job, or is the competitor's own where the job states none
- WHEN a resolution run works its list
- THEN no more pages are in flight at once than that limit
- AND the job's figure wins over the competitor's own
- AND a job asking for more than 4 is read 4 at a time

**Checked by:** resolution-pages-at-once-per-competitor, resolution-pages-at-once-job-wins, resolution-pages-at-once-never-above-four

#### Scenario: A product page that is not one is not a listing without a barcode
- GIVEN a probed page that is not a product page: an empty product shell, a replacement page, a page with no product data — never a page saying the retailer no longer sells the listing, which answers the probe (B&H's discontinued-item page, since `bh-reads-discontinued-items`, 2026-12-21; see the B&H scenarios)
- WHEN the item is resolved
- THEN the probe counts as one nobody answered
- AND the item is never unverifiable on the strength of it
- AND a real product page that publishes no barcode still makes the item unverifiable

**Checked by:** resolution-product-page-shell-is-not-no-barcode, resolution-real-page-without-barcode-is-unverifiable

#### Scenario: The price comes from the page that proved the pairing when the card shows none
- GIVEN a pairing proven on a product page that states a price and stock, found from a search result that shows neither
- WHEN the finding is reported
- THEN its price and stock are the page's
- AND where both state a price, the page's is reported
- AND where the page states neither, the search result's are kept
- AND a stock neither states is reported as unknown, never as in or out of stock

**Checked by:** resolution-price-from-probed-page, resolution-price-falls-back-to-the-card, resolution-unknown-stock-is-unknown

#### Scenario: Every price a finding reports says which page it came from
- GIVEN a pairing whose price was read from its product page, or only from the search result that found it
- WHEN the finding is reported
- THEN its price is labelled as the product page's or as the search results page's, beside the price itself
- AND a pairing with no price carries no source
- AND a pairing proven from the run's memory, whose page was not read, is labelled the search results page's

**Checked by:** resolution-price-source-says-the-page, resolution-price-source-on-the-wire

#### Scenario: The client's own part number and brand are searched before anything derived
- GIVEN a row of the client's list that states the product's part number and brand
- WHEN the item is resolved
- THEN the client's part number is searched right after the barcode, ahead of any part number derived from elsewhere
- AND the client's brand is the item's brand, even where a derived one disagrees
- AND at Costco the product list is looked up by the client's brand
- AND a row stating neither resolves exactly as it did before
- AND a part number or brand that is not text, or is longer than the gateway accepts, refuses the job

**Checked by:** resolution-client-part-number-asked-first, resolution-client-brand-wins, resolution-costco-looked-up-by-client-brand, resolution-client-fields-absent-run-as-before, resolution-client-fields-refused-when-malformed

#### Scenario: A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
- GIVEN an item whose candidate product pages could not all be read, because a fetch failed or the page was not a product page
- WHEN no page that was read settles the item
- THEN the item is a failure with its reason, which the gateway records as an error, never as not carried
- AND the best candidate is never proposed as a match while its page is unread
- AND on the run's first pass an unread best is a failure even when a lower listing was read and qualifies, so the retry after the run reads it again
- AND only on that retry is a lower listing, read and naming the part number, proposed in its place
- AND a best candidate the item had no page left for is said to have been never opened, not to have been unreadable

**Checked by:** resolution-unread-product-page-is-a-failure, resolution-costco-unread-pages-are-a-failure, resolution-unread-best-never-proposed, resolution-unread-best-retried-first, resolution-unread-best-sibling-on-retry, resolution-unopened-best-is-not-called-unread

#### Scenario: Every request the vendor was asked for is counted
- GIVEN a run whose fetches are sometimes retried, sometimes answered with a body too short to be a page, and sometimes refused on every attempt
- WHEN the run reports what it spent
- THEN every attempt sent to the vendor is counted, retries and failures included
- AND a page served from the run's own disk cache counts nothing

**Checked by:** resolution-counts-every-attempt, resolution-disk-cache-counts-nothing

🔴 **Until 2026-11-11 a run counted delivered pages only**, so Best Buy's 166
requests sent for 110 pages delivered read as 110, and a page that failed three
times counted nothing. Retries, short bodies and timeouts are all requests the
vendor was asked for. Which of them Bright Data bills is unconfirmed until an
invoice, and counting every attempt is the figure that is safe either way. How
each attempt is charged to its item, and the pages delivered reported beside
the spend, are in
[resolution-request-attribution](/capabilities/resolution-request-attribution.md).

⚠️ **Pages at once is the registry's, and the rest of how a competitor is
fetched is the adapter's.** Best Buy's page time measured 20 s one day and one
to three minutes the day before, so how many pages are read at once must change
without a rebuild: it arrives with the job, from the gateway's retailer
registry. The country a page is fetched from and how long one attempt may take
are facts about the competitor's website, so they stay with the adapter, and so
does how much one look-up may ask of it, where that is not the three searches and
three product pages every store has. Newegg and Amazon read 3 pages at once,
asked for from the US since 2026-12-24.

#### Scenario: A page of another country's shop is a page nobody read
- GIVEN a run at any competitor, which has every page asked for from the US
- WHEN a search or a product page says it is another country's Newegg, or is priced in another currency
- THEN it is an unanswered search or an unread page: never a price, never "no results", never a listing without a barcode
- AND the item it fails is asked for again after the run, and proven at its US price where a US page answers
- AND a page that names neither a country nor a currency is read as it always was
- AND at Best Buy, B&H and Costco the currency is the one the page states for its own offer or shop: Best Buy's search pages state none, and are read as before

**Checked by:** resolution-foreign-shop-is-not-read, resolution-foreign-shop-is-asked-again

## Best Buy

Best Buy answers a barcode search, so it is asked the barcode first: the
investigation proved 11 of its 20 rows that way, and its part-number searches
proved none of the other 9. Its
product page states every barcode it publishes, the price, the stock and who
sells the offer. It is read through its website, never its developer API, whose
terms forbid this use.

#### Scenario: A Best Buy marketplace listing is recorded as one, with its seller
- GIVEN a Best Buy listing whose page says it is sold by a marketplace seller
- WHEN a run pairs it
- THEN the pairing is recorded as a marketplace listing with the seller's name, and its price and stock from the page
- AND a listing Best Buy sells itself is recorded as first party, sold by Best Buy, even where its search card did not say
- AND at equal evidence Best Buy's own listing is opened first

**Checked by:** resolution-bestbuy-seller-class-recorded, resolution-bestbuy-page-decides-the-seller-class, resolution-bestbuy-first-party-probed-first

#### Scenario: A refurbished listing is proven, and its price is not the new product's
- GIVEN a listing whose title is marked refurbished, renewed, recertified, reconditioned, remanufactured, open-box, pre-owned or used, as Best Buy and Amazon list one under the new product's own barcode
- WHEN a run pairs it by that barcode
- THEN the pairing is proven, with no price and no stock figure
- AND neither its page's price nor its search result's is reported in their place
- AND "used" counts only as a mark, "(Used)", "- Used", "(Used Very Good)", "Used - Like New" or the title's first word, so a new product "used in offices", "most used" or "not refurbished" keeps its price
- AND a new product made for a refurbished one, "Case for Refurbished iPhone", keeps its price

**Checked by:** resolution-refurbished-has-no-new-price, resolution-used-for-is-not-second-hand

#### Scenario: A listing the store says is used is second-hand, whatever its title says
- GIVEN a listing whose title says nothing of its condition, which Newegg types refurbished, open-box or used, whose own condition at Best Buy is refurbished, or whose own page at B&H states a condition that is not new
- WHEN a run or a daily read meets it, on a search result, on its own page or as a listing an earlier item opened
- THEN it is second-hand in every choice and every price, exactly as one whose title says so
- AND a type Newegg does not state, or one never seen, leaves it to the title
- AND a new Best Buy product keeps its price, whatever open-box offers its page carries

**Checked by:** resolution-second-hand-by-its-stated-condition, resolution-open-box-offer-is-not-the-listing, resolution-used-listing-is-never-the-new-price

#### Scenario: A new listing is proven before a refurbished one under the same barcode
- GIVEN a barcode search that returns a new listing and a refurbished one, both publishing the barcode
- WHEN a run resolves the item
- THEN the new listing is opened first and proven, whatever their order, stock, price or seller
- AND a listing whose own page says it is refurbished counts as one, whatever its search result says

**Checked by:** resolution-new-before-refurbished

#### Scenario: A refurbished listing is proven only where every new one was read and did not agree
- GIVEN a refurbished listing whose page publishes the client's barcode, read for this item or for an earlier one in the run
- WHEN a new listing found for the item has not been read
- THEN the new listing is opened first, by a barcode search and by a part-number search alike
- AND where its page cannot be read, the client's other words are still asked, and a new listing they find that agrees is proven
- AND where they find none, the item is a failure that the run's retry asks for again, and stays one if it still cannot be read
- AND likewise where one of the client's own searches went unanswered: the refurbished listing is not proven, and the retry asks again
- AND where the look-up's limit left a new listing found by the item's own searches unopened, whichever search found the refurbished one, the item fails once, though another new listing could go to a person: the run's second try opens the one left, and opens again neither the refurbished one nor any the first try read another barcode on
- AND at Amazon a new listing its barcode search found and the limit left unopened holds nothing back: that search answers with up to 48 listings, most of them other products, so waiting for them would fail the item for pages no second try could open
- AND where every new listing the item had pages for was read and none agrees, the refurbished listing is proven, with no price
- AND where neither is proven, the listing sent to a person is chosen as before, whatever order the pages were opened in

**Checked by:** resolution-second-hand-waits-for-new

#### Scenario: A product sold only as refurbished is found behind new listings that are not it
- GIVEN a barcode search that returns two or more new listings and, after them, a refurbished one publishing the client's barcode
- WHEN the two new listings the barcode search has pages for do not agree
- THEN one refurbished listing is opened as well, and no second one
- AND with every new listing opened, it is proven with no price, never filed as not carried
- AND with new listings still unopened at Amazon, the item's other searches are asked first: a new listing they find is opened on the run's second try, ahead of those, and proven in its place

**Checked by:** resolution-sold-only-second-hand-is-found

#### Scenario: A product sold only used is found behind new listings that leave it a page
- GIVEN a part-number search that returns new listings of other products, and a used listing publishing the client's barcode
- WHEN none of the new listings agrees
- THEN the used one is opened after them, and is proven with no price and no stock figure
- AND where the new listings take every page the look-up has, no used one is opened, and the finding says it stopped at its limit

**Checked by:** resolution-used-listing-after-the-new-ones

#### Scenario: A listing only its own page calls refurbished stays refurbished for the whole run
- GIVEN a listing whose search result looks new and whose own page says it is refurbished
- WHEN the item is retried, or a later item of the run finds the listing, and its page is not read again
- THEN it is still proven only after the new listings, and never with a price or a stock figure
- AND where its page first fails and a later read says it is refurbished, it is proven by that read, never held back as a new listing nobody read
- AND it is never sent to a person because its page states the part number
- AND one whose page was opened for another store's part number is refurbished for a later item too: at most its fallback, with no price

**Checked by:** resolution-second-hand-page-is-remembered

#### Scenario: A Best Buy page of look-alikes is not a match
- GIVEN a Best Buy search that answers a part number only with products that resemble it
- WHEN a run resolves the item
- THEN the item is not found, and never unconfirmed on a look-alike

**Checked by:** resolution-bestbuy-lookalike-page-is-not-a-match

#### Scenario: Look-alikes for the client's own part number are asked again at Best Buy
- GIVEN a Best Buy search for the client's own part number, with the brand or without, answered with look-alikes only
- WHEN a run resolves the item
- THEN the same search is sent once more, never read from a stored page, and an answer that is anything else counts
- AND look-alikes both times are Best Buy's ordinary "nothing": the search found no listing, and the item is not failed for it
- AND where nobody answered the second ask, it is passed over, and is no failure either
- AND each ask is one of the look-up's three searches, and is counted as the item's request
- AND a barcode, one given as the part number in any width, a name, a derived number and another store's part number are asked once, as is everything at every other store

**Checked by:** resolution-bestbuy-look-alikes-asked-again

#### Scenario: A Best Buy page that counts results and shows none was not read
- GIVEN a Best Buy search page that says how many results it found, and carries none of them
- WHEN a run reads it
- THEN the search went unanswered, so the item fails and is asked again, and is never filed as not carried
- AND a page counting 0 results, stating no count, or offering only look-alikes still answers with nothing

**Checked by:** resolution-bestbuy-counted-but-empty-is-not-read

## B&H

B&H answers a barcode search and states every barcode on its product page. Its
catalogue spans photo, video, audio and computing, so a bare part number often
belongs to another brand's product there.

#### Scenario: A discontinued B&H listing goes to a person, with its reason
- GIVEN a B&H listing with the item's part number and brand, which B&H says is discontinued, with no barcode and no price
- WHEN a run resolves the item
- THEN the item goes to review as unverifiable, with the reason that it is discontinued at B&H and publishes no barcode
- AND it is never verified and never filed as not carried

**Checked by:** resolution-bh-discontinued-goes-to-review, resolution-bh-discontinued-after-a-lookalike-barcode-answer

#### Scenario: An item B&H no longer sells is not carried, never an error
- GIVEN an item B&H has stopped selling, so that an exact part-number search for it, or its own listing's page, answers with B&H's page saying it is No Longer Available beside a suggested replacement
- WHEN a run resolves the item
- THEN that search counts as answered, with nothing found, and the replacement is never a candidate
- AND that listing is ruled out: never a probe nobody answered, never a listing for a person, never proposed and never priced
- AND with no other listing for it the item is not carried, with no failure
- AND a page with only part of that page's markings, a refusal or an empty body is still a search or a probe nobody answered

**Checked by:** resolution-bh-no-longer-sold-is-not-carried, resolution-no-longer-sold-listing-is-ruled-out

#### Scenario: A B&H kit's component barcodes are never the kit's
- GIVEN a B&H kit whose page lists the barcodes of the products it contains
- WHEN a run resolves an item whose barcode is one of those components'
- THEN the kit is never verified as the item

**Checked by:** resolution-bh-component-upc-never-matches

#### Scenario: At B&H a part number names a product only with its brand
- GIVEN a B&H listing whose part number equals the item's but whose brand is another's
- WHEN a run resolves the item
- THEN that listing is never opened and never proposed, unless the part number is the client's own and long enough to be one product's alone (7 characters or more, letters and digits both)
- AND where neither the item's brand nor its name is known, such a listing goes to a person and is never verified

**Checked by:** resolution-bh-another-brands-part-number-is-not-a-candidate, resolution-bh-unknown-brand-goes-to-a-person

#### Scenario: A product B&H lists under its sub-brand goes to a person
- GIVEN Dell's monitor AW2723DF, which B&H lists as Alienware with that exact model and no barcode
- WHEN a run resolves the item
- THEN the listing goes to a person, with B&H's own reason or "matched by part number under another brand: the page publishes no barcode"
- AND it is proven where its page publishes the client's barcode, and not carried where it publishes another
- AND a part number that is short or all digits (`60090`, `29538`) names nothing without its brand, as before

**Checked by:** resolution-sub-brand-goes-to-a-person

## Costco

Costco is found through its published product list, about 18,000 products in
its sitemap, then proven by the barcode on its product page. Its product pages
are the slowest any competitor serves, about one to one and a half minutes, and
the largest, about 3 MB.

#### Scenario: Costco's product list is read once per run, not once per item
- GIVEN a run over many items at Costco, several worked at once
- WHEN each item is looked up in Costco's product list
- THEN each file of the list is fetched once for the whole run, and charged once
- AND the list's own index is read first, so a product file Costco adds is not missed
- AND the retry after the run reads a list that failed once more

**Checked by:** resolution-costco-index-read-once-per-run, resolution-costco-index-charged-once, resolution-costco-index-reread-on-retry

#### Scenario: A Costco product is found in its product list, never by search
- GIVEN an item at Costco
- WHEN a run resolves it
- THEN Costco's search is never asked
- AND its candidates are the products whose names lead with the item's brand, or with a product-line word of the client's name for it
- AND another brand's product sharing words, or the brand's product of another kind, is not a candidate

**Checked by:** resolution-costco-never-searched, resolution-costco-finds-by-product-line, resolution-costco-other-products-are-not-candidates

#### Scenario: A product Costco names by its line, not its brand, is found
- GIVEN a client row for an iPad or MacBook that Costco sells under a name leading with "ipad" or "macbook", a word hundreds of Costco's names share
- WHEN its candidates are taken from Costco's product list
- THEN the product's own page is among the three Costco reads, the size the client states putting it first
- AND a word that merely leads some names, such as "memory", does not make every such name a candidate

**Checked by:** resolution-costco-finds-popular-product-lines

#### Scenario: A Costco product is also looked up by the name another store uses
- GIVEN an item whose client name Costco's list does not know ("MBA E26 13/M5/16/1TB SV"), and the name another store's proven listing uses
- WHEN the item is looked up in Costco's list
- THEN the two products that name matches best are opened first, and end the item where one publishes its barcode
- AND otherwise it is looked up by the client's name as before, with the page the first two left
- AND the pairing is proven only by a barcode Costco's page publishes

**Checked by:** resolution-costco-looked-up-by-the-known-name

#### Scenario: A Costco pairing carries the price of the item that matched
- GIVEN a Costco page listing several items, priced only for the one it shows first
- WHEN a client row's barcode agrees with that item
- THEN the pairing carries that item's price, read from the product page
- AND a row whose barcode agrees with an item the page does not price carries no price

**Checked by:** resolution-costco-prices-the-matched-item, resolution-costco-never-a-siblings-price

#### Scenario: A client naming only its storage still reaches the Costco product that states its memory
- GIVEN a client row naming a laptop's storage but not its memory, and Costco's name for the product stating both
- WHEN its candidates are ranked
- THEN the memory Costco states is no conflict, and the product's page is among the three Costco reads
- AND a client that names its memory, or a size the entry lacks, is ranked exactly as before

**Checked by:** resolution-costco-memory-is-no-conflict-for-a-storage-only-name

#### Scenario: A listing whose page states the client's model number goes to a person, not "not carried"
- GIVEN an Amazon listing whose search result names no part number, and whose own page states the client's model number but publishes no barcode
- WHEN the item is resolved
- THEN the listing is proposed for a person to confirm, and the item is not filed as not carried
- AND a page whose barcode disagrees, whose model is another product's, lists several models, or whose listing is renewed or refurbished is never proposed

**Checked by:** resolution-amazon-page-model-goes-to-a-person

#### Scenario: A listing that looks like the product and publishes no barcode goes to a person
- GIVEN an item nothing proved and no listing names the part number of, and a listing whose page was read, publishes no barcode and states no other part number
- WHEN the listing's brand agrees and its title holds 75% of the telling words of the client's name, or of the name another store uses: two at least, or one with a digit, and every one with a digit ("RTX 5070" is not "RTX 5080")
- THEN it goes to a person instead of being filed as not carried, or instead of a listing whose page publishes another barcode, with the reason "matched by brand and name only: the page publishes no barcode", after the page's own reason where it gives one
- AND one whose page states the client's part number after all is filed as matched by part number, without that reason
- AND it is never a match, and one that is proven, that names the part number, or that states it as its model under another barcode, whatever its hyphens, keeps its place over it
- AND of two that look alike, one of another colour than the client's name or the other store's states comes second, and is still proposed where it is the only one
- AND an accessory ("Skates for Lamzu Maya", or a title with "accessory" or "accessories" right after the last telling word of a name, "U1 3D Printer Accessory", where no name of the item says it; not "Gaming Accessory" or "and Accessories", nor before "bundle", "kit", "pack" or "with", because "Digital Camera Accessories Bundle" may hold the camera), another capacity (a kit counts as its total: 2 x 32GB and 32GB x 2 are 64GB), a second-hand listing, a partial match or one publishing another barcode is never one
- AND an item with an unanswered search or an unread page is a failure and is asked again, as before, on the last try too

**Checked by:** resolution-look-alike-goes-to-a-person, resolution-look-alike-never-replaces-better

#### Scenario: A title that spells the client's own part number goes to a person
- GIVEN an item nothing proved, and a listing whose title spells the client's own part number once spaces and punctuation are ignored: "Blink 500 Pro X B2 Wireless Microphone" for `BLINK500PROXB2`
- WHEN that part number is 10 characters or more with letters and digits, and it is spelled in whole words before any "for", "fits" or "compatible"
- THEN it goes to a person at every store, whatever brand or model its seller states, and before any listing that only looks like the product
- AND the reason says it was matched by part number, "under another brand" where the brand is another's, and that the page publishes no barcode or shows only the seller's own code
- AND it is never a match, nor offered where its page publishes another product's barcode, where it is second-hand, or while a search or a page is unanswered
- AND never where its title says "replacement" or "accessory" and no name of the item does: a laptop's screen or a headset's ear pads state the number of what they are made for. The accessories it comes with, after "and", "with" or "&", rule nothing out

**Checked by:** resolution-title-spells-the-part-number

#### Scenario: A listing under no brand that holds the whole name another store proved goes to a person
- GIVEN an item nothing proved, whose name at another store that proved it is known, and a listing that names no brand, or "Generic", "Generic Brand" or "Unbranded"
- WHEN its title holds every telling word of that name, five or more with one that has a digit, before any "for", and it states no other part number, or only its seller's own ("Kraken Kitty V2 USB Wired Headset, Chroma RGB Kitty Ears, Pink")
- THEN it goes to a person at every store, with the reason "matched by another store's name only, under no brand", instead of being filed as not carried
- AND it comes after every listing of the item's own brand that looks like the product, which is opened first; and of two, the one in the colour the client's name or that name states comes first
- AND it never takes the place of an unconfirmed listing, one that has the client's part number and publishes another barcode, though its own page is opened and may prove the item
- AND it is never a match, nor offered where its page publishes another product's barcode, where it is second-hand, or while a search or a page is unanswered
- AND the client's own name is shorthand and never enough for one

**Checked by:** resolution-unbranded-listing-with-the-whole-name

#### Scenario: A seller's own model or barcode does not rule a Newegg listing out
- GIVEN an item nothing proved, and a Newegg listing sold by someone other than Newegg that looks like the product by its brand and name
- WHEN all that is against it is a model its own title does not state ("439558643784"), or a barcode no manufacturer issued: a 12-digit one starting 2 or 4, the range kept for a shop's own use, or one whose check digit is wrong
- THEN it goes to a person instead of being filed as not carried
- AND where its page shows such a barcode the reason is "matched by brand and name only: the page shows only the seller's own code", and that code is not sent as a barcode that was compared
- AND a model its title states, another product's real barcode, alone or beside another in the same field, or a listing Newegg itself sells still rules it out
- AND a barcode field holding only words ("Does not apply") publishes no barcode
- AND it comes after every listing nothing is said against, so the one page more is still opened for such a listing first, and what that page proves, or leaves unread, stands as before
- AND it is never a match, and where the page of a listing with the client's part number went unread the item is still asked again before such a listing is offered
- AND it never takes the place of a listing with the client's part number that goes to a person under a seller's own barcode, which is shown with that barcode
- AND at Best Buy, B&H, Amazon and Costco nothing changes

**Checked by:** resolution-sellers-own-codes-rule-nothing-out

#### Scenario: A listing that is plainly another product is not offered to a person
- GIVEN an item nothing proved, and a listing whose page publishes no barcode or another one
- WHEN, before any "for", "fits" or "compatible", its title holds no word of the item's name, nor the item's brand on a listing that names the part number; and it does not state the client's own part number, 7 characters or more with letters and digits
- THEN it is never offered, as the match or beside one that is not proven: not a mug for a mouse bungee both numbered 60090, nor "Laptop Screen Replacement for Lenovo 83UR0084US" for the laptop, nor another JOBY product numbered JB01714 for JB01752
- AND an unknown brand agrees with no listing, unless the item's name is unknown too
- AND a model of fewer than four letters and digits that the item's part number merely holds counts for nothing, unless the listing is of the item's own known brand: not a LIONWEI dock of model `1` for Elgato's `10GBN9901`
- AND any other is offered only on evidence of its own: of the part number; by its look; because a store that never answers a barcode with other products answered the client's with it; or by its brand and the model its name states ("DeathAdder V3"), where it states no other capacity or part number
- AND an accessory that puts the brand first ("Lenovo 83UR0084US Laptop Screen Replacement") reads as the product's own listing, and is still offered
- AND the digits of a model that are inside the client's barcode are such evidence from five digits on, not four: not a keyboard of 2023 for a mouse bungee's 813682023867
- AND the best-ranked listing left is offered instead; with none, the item is not carried, or a failure where a search or a page went unanswered
- AND what is proven and what is searched for do not change, and Costco's listings keep their own rule

**Checked by:** resolution-never-offers-another-product

#### Scenario: Another model of the item's family is not offered to a person
- GIVEN an item nothing proved, and a listing whose part number only starts as the item's does
- WHEN it states a different part number, and its title does not name the item's own
- THEN it is never offered, as the match or beside one that is not proven: not an RTX 5090 (`ZT-B50900J-10P`) for an RTX 5080 (`ZT-B50800J2-10P`), nor a 61-key Launchkey for the 49
- AND a listing naming the item's part number in its title, stating it for another region (`CP-9020231-WW` for `CP-9020231-NA`), holding it where the client's file cut it short, or stating one another store proved for the item, is still offered
- AND one whose title holds the model the item's name states, and every other number of that name, is still offered under another part number until its page shows another product's barcode: `OLED55C4PUA` for LG's C4, `OLED55C4AUA`
- AND once its page shows another product's barcode, a listing is offered only where it names one of the item's part numbers whole: as its model or within it, whatever its hyphens, for another region, or spelled in its title. SanDisk's `SDPS31H-004T-GBCND` is, for `SDPS31H004TGBC`; Moza's `RS07` for `RS072`, Ubiquiti's `UACC-AI-Theta-CMS` for `UACC-DOME-FM-B`, Intel's `BX80768265` for `BX80768265KF` and the Wyze Cam OG (`WYZECGS`) for the Floodlight v2 (`WYZECFL2`) are not
- AND such a barcode may be one the listing's seller bought for the right product, so it names the number whole too where its model is a whole piece of it, of five characters or more with a digit (`WD40EFZZ` for `WD40EFZZ-SPCPAN`, `GA2L24RB` for `G89.GA2L24RB.00`) or of four that a name of the item has too (`H200` for Adam's `AMS-H200`, never `RZ04` for a Razer headset), where its title goes on from the 15th character the client's file cuts a number at (`WDBTBU0060BBL-WESN` for `WDBTBU0060BBL-W`), or where its model is the item's own barcode
- AND a listing that looks like the product is offered in its place; with none, the item is not carried only where every search was answered and every page read, and is a failure otherwise
- AND such a listing publishing the client's barcode is still a match

**Checked by:** resolution-another-model-is-never-offered

#### Scenario: Another model of the item's family is opened after the rest of it
- GIVEN a listing whose part number only starts as the item's does, and is neither the item's for another region nor one another store proved
- WHEN its title also lacks a number of the item's name: LG's G6 and C6 for the C4
- THEN the listings of the family ranked beside it are opened before it, for no page more, and it is still opened where they leave a page
- AND no other listing ever passes it: one with nothing of the item's part number keeps its rank, so Corsair's `CMH32GX5M2B5600C36WK` for `CMH32GX5M2B56WK` is opened before any unrelated kit
- AND a listing whose title holds those numbers, or an item whose name has none, keeps its place: two listings proven under another part number do (a 32GB card, a mouse mat)
- AND whichever is opened, only the client's barcode proves it

**Checked by:** resolution-another-model-is-opened-last

#### Scenario: One page more is opened for a listing that looks like the product
- GIVEN an item nothing proved, none of whose opened listings looks like the product
- WHEN a listing nobody opened does, by its search result, and the look-up has a page left
- THEN that one page is opened after the item's own, never a second, never one the run already read another product's barcode on, and is counted in the item's requests
- AND it proves the item where it publishes the client's barcode, and makes the item a failure where nobody could read it
- AND with no page left, one that names the client's part number goes to a person unopened, its barcode unknown, instead of the item being filed as a miss; one that only looks like the product does not

**Checked by:** resolution-look-alike-one-page-more

#### Scenario: Costco's own item numbers never prove a pairing
- GIVEN a Costco page that states Costco's internal numbers beside the barcodes of the items it sells
- WHEN it is read for a pairing
- THEN only the items' barcodes are compared, and Costco's own numbers never verify anything
- AND a genuine barcode that happens to begin like one of Costco's numbers is still a barcode

**Checked by:** resolution-costco-own-numbers-never-verify, resolution-costco-real-barcode-still-read

#### Scenario: A row with no part number is searched by its name spelled out
- GIVEN a client row with a brand and a shorthand product name, such as MSI "MAG X870E TOMAHAWK MAX WF", and no part number
- WHEN its queries are planned for a retailer whose search needs every word
- THEN the name is also searched spelled out, brand first, with the shorthand expanded ("MSI MAG X870E TOMAHAWK MAX WIFI")
- AND a row with a part number keeps its part-number queries

**Checked by:** resolution-shorthand-name-spelled-out, resolution-spelled-out-only-after-an-empty-answer

#### Scenario: What another store proved decides what is asked, never what is proven
- GIVEN an item whose barcode another store's page proved, and the part numbers that store states for it, at most two
- WHEN the item is resolved at the next store, and its barcode proves nothing there
- THEN each of them is searched as it is written, before the client's own part number, and at most two product pages are opened for them: a listing of the item's brand stating one of them first, the store's own offer before a marketplace seller's, then the store's own order, and second-hand listings only after the new ones
- AND the item ends there only where a page publishes its barcode, on a listing that is new and still sold
- AND none is asked twice, whether as what the client's row says, as the other one, or as the barcode in another width, and none under 4 letters or digits is asked
- AND a job whose values are not a list of at most two part numbers, or whose name is not text of at most 512 characters, is refused naming the item

**Checked by:** resolution-known-part-number-asked-bare, resolution-known-part-number-proves-nothing, resolution-known-fields-refused-when-malformed

#### Scenario: An item found by the client's own words is found whatever another store proved
- GIVEN an item the client's own part number or name proves, or shows to a person
- WHEN another store's part numbers for it find other products, listings no longer sold, pages nobody could read, or nothing
- THEN the client's own words are searched as before, with the searches and pages the look-up has left, and a listing they reach is filed as it was
- AND nothing another store proved makes that result a failure
- AND a page opened for another store's words is not bought again, and a listing it says is used is never offered at a price

**Checked by:** resolution-known-part-number-loses-nothing, resolution-known-page-is-not-bought-twice

#### Scenario: A product another store's part number finds only second-hand is that listing
- GIVEN an item the client's own words do not find, and a second-hand listing found by another store's part number whose own page publishes the client's barcode
- WHEN every new listing asked for was read and none agrees
- THEN the item is proven on the second-hand listing, with no price and no stock figure
- AND where a new listing's page is still unread, or any search went unanswered, the item fails and is asked again, and no used listing is filed
- AND where the client's own words prove a listing, or show one to a person, that listing stands
- AND where what the item is could not be looked up, it is a failure and is asked for again, not proven on that listing

**Checked by:** resolution-known-part-number-finds-it-second-hand

#### Scenario: A miss counts what another store proved
- GIVEN an item the client's own words do not find
- WHEN a search or a page asked for another store's part number went unanswered
- THEN the item fails and is asked again, and is never filed as not carried
- AND where everything was answered, a listing of the item's brand that states that part number exactly and publishes no barcode goes to a person
- AND where the client gave no brand, only one stating the client's own part number exactly does, where that is 7 characters or more with letters and digits (Adam's `AMS-H200`)
- AND one whose barcode disagrees, or that is second-hand, does not, nor does one stating a name that is not shaped like a part number ("Doorbell PoE")

**Checked by:** resolution-miss-counts-what-another-store-proved

#### Scenario: A proven listing is filed with the model its own page states
- GIVEN a listing whose search result states no model, as every Amazon one, and whose page does
- WHEN its page's barcode proves the pairing, read for this item or for an earlier one of the run
- THEN the finding carries the page's model, so the next store can be asked by it
- AND a search result's own model stands, and a listing sent to a person carries what it was chosen on

**Checked by:** resolution-verified-model-comes-from-its-page

#### Scenario: A part number cut at 15 characters is also asked without its cut end
- GIVEN a client whose file cuts every part number at 15 characters, and an item whose part number is exactly that long ("WDBWLG0120HBK-N")
- WHEN a store that does not answer a barcode is asked it and answers with nothing
- THEN, where nothing else proved the item, it is asked last without the piece the cut went through ("WDBWLG0120HBK"), and at most two pages are opened for it
- AND never where the part number found a listing or went unanswered, where another store states a part number for the item, or where fewer than 7 characters, no digit, or words with a space between them would be left

**Checked by:** resolution-cut-part-number-asked-trimmed

#### Scenario: A part number is also asked without its punctuation
- GIVEN a part number written with dashes, slashes or other marks, the client's ("SDCZ73-512G-A46") or one another store proved, at a store where that is another question (Newegg)
- WHEN nothing else proved the item, whether it would end as not carried or go to a person
- THEN it is asked by its letters and digits alone ("SDCZ73512GA46"), after everything but another store's name
- AND only a listing whose title or model states it is opened, two pages at most, and only that page's barcode proves the item
- AND a listing of the item's brand that states it and publishes no barcode goes to a person
- AND where that search or one of those pages went unanswered, a miss is a failure and is asked again; on the second try a listing already found for a person is filed for one
- AND never where it has no mark in it, holds under six letters and digits, is words with a space between them, or was asked that way already
- AND no other store is asked it

**Checked by:** resolution-part-number-asked-without-punctuation

#### Scenario: A miss is asked by the name another store uses
- GIVEN an item another store has proven under its own name, at a store that does not answer a barcode and has no product list (Newegg)
- WHEN nothing the item was asked by proved it, whether it would end as not carried or go to a person
- THEN it is asked last by that name: its first seven words, without what is in round brackets ("Insta360 - Luna Ultra Creator Bundle -")
- AND at most three listings are opened: one that states the client's part number or a known one first, then those holding most of the name's words, never one holding under half of them, the store's own before a seller's where they are alike, and second-hand ones last
- AND a listing the run already read another product's barcode on uses up none of the three
- AND where those pages prove nothing, it is asked once more by the client's brand, or that name's first word where the client gives none, and the first four words of that name the client's own name holds too ("PreSonus ERIS 3.5BT"): two at least, or one with a digit, not counting a colour or words like "for" and "USB", and one counting where either name cuts it short
- AND that question may open three pages too, and opens no listing the first one opened
- AND both are the last of the look-up's searches, and are not asked, nor their pages opened, once its limit is reached
- AND it is proven only where the listing's own page publishes its barcode, and with no price where that listing is second-hand
- AND where one of those searches or pages went unanswered, a miss is a failure and is asked again, never filed as not carried
- AND where the second try goes unanswered too, a listing already found for a person is filed for one, as long as everything asked before was answered
- AND a listing opened this way goes to a person only where it looks like the product, or its page publishes no barcode and states exactly the client's part number or a known one
- AND an item with nothing else to be asked by is asked by that name alone, and is not carried where the search is answered with nothing
- AND nothing more is asked where no other store's name is known, and neither question where it was asked already

**Checked by:** resolution-miss-asked-by-the-known-name

#### Scenario: A store that answers barcodes, or lists its products, is asked nothing more
- GIVEN the same item at Best Buy, B&H or Amazon, which answer a barcode, or at Costco, whose product list is looked up by that name already
- WHEN the item is resolved
- THEN its searches, its pages and its number of requests are what they were

**Checked by:** resolution-known-name-asked-only-without-barcode-search

#### Scenario: The asterisks before a client's product name are never asked
- GIVEN a client's product name written with leading asterisks ("**TUF GAMING B650M-PLUS W")
- WHEN the item is resolved
- THEN every search and lookup uses the name without them
- AND an asterisk anywhere else in a name stays, and every other name is asked exactly as written

**Checked by:** resolution-leading-asterisks-are-not-asked

#### Scenario: One look-up of a product keeps to its store's limit of requests
- GIVEN an item at any store, whose look-up has three searches and three product pages (PRD CI-2.6), and five and five at Newegg (the lead, 2026-12-25)
- WHEN it is resolved
- THEN it never makes a search or opens a product page past those, whatever is left to ask: a search of the store, the search-engine look-up and the client's own catalogue page are each a search
- AND what is past the limit was not asked: never a failure, and never among the searches reported
- AND a listing found and not proven goes to a person as before, and so does the best one where the limit left it unopened, with its barcode unknown and no price or stock figure, because a search result can show a used copy as new
- AND where one of its pages went unread, that one waits for the run's second try, as any unread page does
- AND the second try buys no page again that the item's first try read, whichever of its searches found the listing, a page saying the listing is no longer sold included; such a listing stays ruled out
- AND a price the second try files from such a page is the one the first try read, which can be over an hour old
- AND a listing read then is as good as one opened now: it can still go to a person, and the item is never "not carried" because its page was not opened twice
- AND the vendor's repeats of one page, the one second try of a failed item, which is a look-up of its own, Costco's product list, read once a run, and the page kept as evidence of a finding are outside the limit

**Checked by:** resolution-limit-holds, resolution-limit-keeps-proven, resolution-unopened-has-no-price

#### Scenario: A run keeps what its pages said, never the pages
- GIVEN a run, or a monitoring read, working through a long list in one container
- WHEN it holds something to its end: a finding, a reading, what a page it opened said, Costco's product list
- THEN nothing it holds keeps the page it came from in memory, so what it needs does not grow with the size of the pages it reads

**Checked by:** resolution-run-keeps-no-page

#### Scenario: A finding says that the limit ended its look-up
- GIVEN an item nothing proved
- WHEN its look-up reached the limit with a search not made or a listing not opened
- THEN the finding says it stopped at its limit, whether it is a miss, a failure or for a person
- AND a proven one never says so, nor one whose searches and pages ended by themselves
- AND where it did not, the finding carries nothing about it, never a "no"

**Checked by:** resolution-limit-says-so

#### Scenario: A finding for a person says that the brands were not compared
- GIVEN a listing offered to a person
- WHEN the client's list gives no brand for the item, or the listing states none ("Generic" is none) and its title does not begin with the client's
- THEN the finding says the two were not compared
- AND a proven one, a miss, and one where they were compared never say so

**Checked by:** resolution-says-brands-were-not-compared

#### Scenario: Newegg is asked each question once
- GIVEN a search Newegg answers with "0 items"
- WHEN an item is resolved
- THEN it is an answer that found nothing, whichever of Newegg's searches gave it, and the same words are not asked at another address
- AND its home page, given in place of an answer, is still no answer, and the run's second try asks again

**Checked by:** resolution-newegg-asks-once

#### Scenario: Every search planned at Newegg is asked until a listing is the item's brand and part number
- GIVEN an item whose first searches at Newegg came back as full pages of other products
- WHEN the item is resolved
- THEN the searches planned for it are still asked, as far as its five go: the client's part number, the client's name, then the number its barcode gives
- AND where the client gave no part number and the search-engine look-up gives several, the name and that number come right after the best of them, not after them all
- AND the product any one of them finds is proven
- AND only a listing of the client's brand whose model is exactly one of the item's part numbers ends the plan sooner: never another brand's with the same number, nor any where the client gave no brand, nor how many listings came back, nor a model holding some of the barcode's digits
- AND where other stores proved two part numbers, the client's name takes the fifth search, not the number its barcode gives
- AND at every other store the plan ends, and is ordered, as before

**Checked by:** resolution-newegg-asks-its-whole-plan

⚠️ Newegg's "0 items" can be wrong: 101 of 236 such pages held products when asked
at another address (2026-12-25). Asking again was over half of its requests, so the
five searches go to five different questions instead (the lead), and a miss there says
no more than that the look-up did not find the product.

#### Scenario: A part number is also searched without its region code, whatever its letter case
- GIVEN a part number that ends in a region code after a digit, written `K72337WW` or `k72337ww`
- WHEN its searches are planned
- THEN one more is planned for it without the code (`K72337`), and it is one of the look-up's searches like any other
- AND a code with a letter before it is the end of a model's name, and is kept: `ABC-12GWW`, `BLACKUS`

**Checked by:** resolution-stem-any-case

#### Scenario: Every search a resolution made reports how many listings it returned
- GIVEN an item whose resolution asked a retailer several searches
- WHEN its result reaches the gateway
- THEN each search is reported with the number of listings its results page held, 0 for an empty page
- AND a search whose page failed or was not a results page reports no count, never 0

**Checked by:** resolution-query-trail-counts-each-search, resolution-query-trail-unanswered-is-not-zero

#### Scenario: A brand is derived from search results only when they agree on it
- GIVEN a client row with no brand, whose barcode's search-engine page lists result titles
- WHEN its identity is derived from those titles
- THEN the first title's leading word becomes the brand only when another distinct title leads with the same word
- AND a generic or boilerplate word ("Wireless", "UPC", "New") or a capacity ("64GB") never becomes a brand
- AND with no agreement the item has no derived brand, and its searches carry none
- AND a brand the client uploaded is used as it was

**Checked by:** resolution-derived-brand-needs-agreement, resolution-derived-brand-replays-unchanged-but-named

#### Scenario: A listing's image is published only from the store
- GIVEN a listing or a page whose image address is https on the store's own host, or on the one image host every saved page of that store uses
- WHEN it is reported
- THEN the address goes with it, as it was read
- AND an image anywhere else, or in any other form, is reported as none

🔴 The portal's viewers' browsers call that address, so whoever writes a listing must not
choose the server. The image hosts are `m.media-amazon.com`, `c1.neweggimages.com`,
`pisces.bbystatic.com`, `static.bhphoto.com` and `gdx-assets.costco.com`: all 5,822 images
on the saved pages of the five stores are on them, so none is lost.

**Checked by:** resolution-image-only-from-the-store

## Filing when the gateway refuses

Since `resolution-runtime-retries-a-refused-batch` (2026-12-18). A batch the gateway refuses with 429,
or answers 5xx, is sent again after the gateway's `Retry-After` (delay-seconds or an HTTP-date), else
after 5, 15, 30, 60 and 120 s (about 3 min 50 s, long enough to outlast a gateway restart); at most 6
attempts and 5 minutes of waiting per batch (each attempt may also take up to 30 s to answer, so about 8 minutes in all), and no
other 4xx is ever resent. A batch leaves the buffer only once the gateway has accepted it.

🔴 **The release depends on the queue never re-running a failed Job.** A run that cannot file exits 1,
and the queue's catalog entry for this image carries `retry.attempts` 0 (read 2026-12-18), so Kubernetes
starts no second pod: the gateway ends the leg and its next leg serves the unfiled items. With retries on,
the same leg would be re-run over every item and buy them all again. Read the entry back before a release.

#### Scenario: A refused batch is sent again after the wait the gateway names
- GIVEN the gateway answers a findings batch 429 with Retry-After: 7
- WHEN the runtime files the batch
- THEN it sends it again no sooner than 7 seconds later and the batch is filed once

**Checked by:** runtime-honours-retry-after, runtime-resend-is-bounded, runtime-never-resends-another-4xx

#### Scenario: A resolution run that cannot file its findings never reports success
- GIVEN the gateway refuses a resolution run's findings batches until the runtime's attempts are used up
- WHEN the runtime gives up
- THEN it sends no completed, yielded or error event and exits non-zero
- AND the gateway ends only that leg, and the next leg serves exactly the items whose findings were not filed

**Checked by:** runtime-fails-loudly-resolution, runtime-failure-not-rerun-by-kubernetes

#### Scenario: A resent batch is filed once
- GIVEN a findings batch that reached the gateway but whose answer was lost
- WHEN the runtime sends it again
- THEN the gateway holds one match and one observation per item of it

**Checked by:** runtime-resend-files-once, runtime-rehearsal-hooks-stay-in-replay
