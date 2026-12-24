# OKF Log

- **Update** — a second-hand listing is read by the condition its store states, not only by its title (2026-12-24, `a-second-hand-listing-is-read-by-its-condition`). Newegg types every copy, on the card and on the page: 2 refurbished, 3 and 4 open box, 5 to 8 used, each matched to the words Newegg shows for it. Of 1,484 distinct saved cards 137 are such copies and 3 titles say so, and an RX 9070 XT was filed at $503.52 from one it calls "Used - Good". Best Buy's own condition and B&H's `itemCondition` are read the same way; no saved page of either says more than its title. The pairing rule is unchanged: second-hand is the fallback, with no price and no stock, and now a runner-up shows neither too.
- **Update** — among listings that state a part number another store proved, the store's own offer is opened before a marketplace one (same change), as the client's own path does.
- **Learning** — ⚠️ **A condition on a page is not always the listing's.** Best Buy's page of a new product carries `UsedCondition` for its open-box offers, and an Amazon product sold only used is still the new product's listing. Read the field of the listing itself, and check what it says beside an offer.

- **Update** — an item is asked for by what another store proved (2026-12-24, `resolution-asks-by-what-another-store-proved`, runtime half; the gateway sends the fields in its own change): a job item may carry `knownPartNumbers`, at most two, and `knownName`, which other retailers' proven listings state. Each part number is searched bare right after the barcode, or Costco's list is looked up by the known name, and at most two pages are opened for them, beside the pages an item already had. They end an item only by a barcode the page publishes; otherwise the client's own path runs exactly as before. Of 18 items Newegg had filed as not carried, 11 were proven this way. Over the 300 sampled items Costco's list has a candidate for 98, from 46. An item's ceiling is 25 pages, from 21.
- **Update** — a listing proven on Amazon is filed with the model its page states (same change): its search results state none, so the next store had nothing to be asked by.
- **Update** — a part number of exactly 15 characters, the length the client's file cuts at, is asked last without its cut end, where the store answers no barcode, the part number found nothing and nothing else proved the item; and the asterisks before a client's product name are no longer asked (same change).
- **Update** — a Best Buy page that counts results and carries none is a page nobody read (same change). No saved page is one, out of 216, so this is a guard, not a fix for a measured miss.
- **Learning** — ⚠️ **A store's "model" is often not a part number.** Of 214 stated for the sample, 24 are a product line or a description ("MAG Coreliquid A13 360", "M90 - Black"). They are still asked, because some find the product, and are evidence for nothing.
- **Learning** — 🔴 **What only suggests an item must not share anything with the path that proves it.** The first version ranked the known part numbers' listings among the client's own: a family name's siblings (`SM-X520`) took the pages of the tablet itself, and items proven before became misses. Asked apart, with two pages of their own, they can only add: over 200,000 random items, none proven before was lost.

- **Update** — more of the ways a title says it is second-hand are read, and fewer new products are taken for one (2026-12-24, `bestbuy-refurbished-is-not-a-new-price`, after a second review): "- Used", "Used:", "(Used Very Good)", "Remanufactured" and "Re-Certified" count; "Case for Refurbished iPhone", "Open Box End Wrench Set" and "Not Previously Refurbished" do not. Over every title in the committed captures it flags the same ten as before, all Amazon "(Renewed)". Known: a new "Used Oil Filter Wrench" still loses its price.

- **Update** — an Amazon page cut short after its title, and a Newegg block page, are pages nobody read (2026-12-24, `a-retry-asks-again`, after a second review). Both were kept as listings publishing no barcode: Amazon's was filed as not carried, Newegg's was sent to a person. Each is asked for again now, and fails the item if it is never read.
- **Learning** — ⚠️ **A page holding `</html>` is not a page that ended.** Amazon's scripts carry whole documents, so 87 of 259 raw pages have one before their own title. The test is that one comes after it.

- **Update** — a product Amazon sells only as renewed is found (2026-12-24, `amazon-is-asked-the-barcode-first`, after a second review): the barcode stage's two pages went to the new listings, so a renewed one behind two unrelated ones was never opened and the item was filed as not carried. Where both prove nothing the stage opens one second-hand listing more, and proves it with no price. An item's ceiling is 21 pages, from 20.

- **Update** — a run remembers that a listing's page said it is refurbished (2026-12-24, `bestbuy-refurbished-is-not-a-new-price`, after a second review): it had remembered the page's barcodes only, so a listing whose search result looks new was proven by the item's own retry, or by a later item, with the refurbished price. One test now answers "is this second-hand" at every choice: the search result, the page this item read, or the page the run read before. A listing that fails once and then says it is refurbished is no longer held back as a new listing nobody read.
- **Learning** — 🔴 **What is remembered must hold everything the first reader decided on.** The memory kept the proof and dropped the condition, so the second reader decided on less than the first and got a different answer.

- **Update** — a title is second-hand by a retailer's mark, not by the word "used" (2026-12-24, `bestbuy-refurbished-is-not-a-new-price`, after review): "Used in Offices", "Most Used" and "Not Refurbished - Brand New" had lost their prices, and "Open-Box", "Recertified", "Reconditioned" and "Pre Owned" had kept theirs. Over the 1,623 distinct titles in the committed captures it flags 10, all "(Renewed)" at Amazon, the same 10 as before.

- **Update** — a refurbished listing is proven only once every new one was read (2026-12-24, `bestbuy-refurbished-is-not-a-new-price`, after review): opening the new listing first was not enough. Where its page failed, the refurbished one was opened next and proven; where an earlier item had read the refurbished page, the new listing was never opened at all. Now the refurbished one is the fallback, and an unread new listing makes the item a failure the retry asks for again.

- **Update** — an Amazon page with no product title is a page nobody read (2026-12-24, `a-retry-asks-again`, after review): its parser answered every body, so a robot check read as a listing without a barcode, was kept on the disk, and the item was filed as not carried with no failure. Every captured Amazon product page has the title, 56 of 56.

- **Update** — Amazon's unrelated barcode answers no longer spend an item's pages (2026-12-24, `amazon-is-asked-the-barcode-first`, after review): that Amazon can answer a barcode with unrelated listings is now a fact on its adapter, and where the barcode proves nothing they are dropped unless they name the part number. They had stood ahead of the part-number search's results and taken all eight probes, so a right listing with a plain title was filed as not carried. Best Buy and B&H are back to treating a barcode hit as evidence.
- **Learning** — 🔴 **A rule about one competitor's search belongs on its adapter.** Written for every competitor, the guard against Amazon's noise took real evidence away from Best Buy. And guarding what a noisy listing may become is not enough: it also spends the budget the right one needs.

- **Update** — a daily read never reports a second-hand listing's price, at any competitor (2026-12-24, `second-hand-price-is-never-a-daily-price`): Amazon, Newegg, B&H and Costco now answer as Best Buy does, a page with no price and no stock, where the page's own title says refurbished, renewed, used or pre-owned. A category card that says so shows no price either, so a walk reads the listing's own page. Before it, a run filed no price for such a pairing and the next morning's read put the second-hand price back.

- **Update** — a refurbished listing keeps its pairing and has no price (2026-12-24, `bestbuy-refurbished-is-not-a-new-price`): a run reports no price or stock for a listing whose title says it is refurbished, renewed, used or pre-owned, at every competitor, and a daily read does the same at Best Buy. A barcode search returning a new listing and a refurbished one now proves the new one. On 2026-12-23 two "Refurbished Excellent" listings, 12506979 at $233.49 and 13419554 at $109.99, were filed as Best Buy's price.
- **Learning** — ⚠️ **A barcode proves which product, never its condition.** Best Buy and Amazon give a refurbished copy its own listing under the new product's UPC, so a pairing can be right and its price still not the one asked for.

- **Update** — the retry after a run asks again for a page nobody could read (2026-12-24, `a-retry-asks-again`): the disk cache keeps and serves only pages their caller could read. Searches, product pages, both identity pages and the product index had the same fault. On 2026-12-23 B&H answered 28 of 300 searches with its home page, and every retry read that page back off the disk.
- **Learning** — 🔴 **A cache of answers must know what an answer is.** The fetcher judged a page by its size and its status, and a retailer's home page passes both. Only the reader knows, so the reader is asked before a page is kept.

- **Update** — Amazon is asked the barcode first (2026-12-24, `amazon-is-asked-the-barcode-first`): its adapter said a barcode could not be searched there, and it can. Measured 2026-12-23: for 19 products proven on 2026-12-20 and lost since, the UPC search returned the right listing first for 17; of 30 filed not carried, its first two results proved 11. Newegg re-measured the same day (3 barcodes, 0 results each) and stays as it was.
- **Learning** — ⚠️ **Being returned for the barcode is not evidence.** Amazon answers some barcodes it does not know with 48 unrelated listings. Turning the search on alone made one of them the proposal in place of the listing that named the part number, and filled the runaway limit so the next part-number search was never asked. Both were found by test before release.

- **Update** — Amazon's details table is read in both markups it is served in (2026-12-23, `amazon-reads-both-details-table-markups`): labels in `<th>`, or in `<td role="rowheader">` with a class after `prodDetSectionEntry`. That morning 92 of 188 watched pages read as showing no barcode; of 20 pages read again, 13 came in the second markup, every one with its barcode and part number in it.
- **Learning** — 🔴 **"The page shows no barcode" was our reader's miss, not the retailer's.** Amazon changes the markup from one visit to the next, so the same listing read well one day and blank the next. When a field disappears from many pages at once, read one page before believing it; a screenshot cannot tell, because both markups look the same.

- **Update** — a run stops when the vendor refuses our account (2026-12-23, `run-stops-when-account-refused`): the first request still answered 401 or 402 on its last attempt, or an empty 200 whose headers carry such a refusal, ends all sending for that container. What was proven is filed, an item or page the refusal cut off is left untried rather than filed as failed, and the run ends in `error` with `context: { "reason": "account_refused" }`, never `yielded`. A 403 stays an ordinary refusal of one page.
- **Learning** — 🔴 **"This page failed" and "we may not ask" had one shape.** On 2026-12-23 the suspended account answered 401 to every request, and each run went through its whole list filing every item as a failure. A refusal of the account is a fact about the run, so it stops the run.
- **Learning** — ⚠️ **The vendor's outer status is not the whole answer.** A refusal recorded on 2026-11-09 came as 200 with 0 bytes and `x-brd-status-code: 401`, which reads as a throttle; the first version of this change looked at the outer status only and would have tried every item. The `client_` prefix of `x-brd-err-code` tells it from a retailer's own 401.

- **Update** — a brand is derived from search results only when they agree on it (2026-11-12, `insights-derived-identity-invents-a-brand`): for a row with no uploaded brand, the first result title's leading word is the brand only when another distinct title leads with it, never a generic or boilerplate word or a capacity, and a token with no Latin letters or digits is no word. Over the 68 committed search-engine pages 14 brands become none and none changes to another; 6 of the 14 were invented (Control, Le, Transceptor, On-ear, Powered, Quote) and 8 were real makers resting on one title (Avue ×5, PrimoChill, Tuniq, KWI). The `newegg-53` replay keeps every outcome but one row that now stops at a corpus gap. It matters for Micro Center's full export, which carries no brand.
- **Learning** — ⚠️ **Precision over recall, chosen.** A missing brand costs a search a prefix; an invented one sends every search after a maker that does not exist (`WIRELESS M310`). Promoting a more-agreed later word would recover Koss, Sabrent and others but changes the queries of rows that already agree, and lost three verified replay matches to corpus gaps, so it was left out.

- **Update** — every search a resolution made reports how many listings it returned (2026-11-12, `insights-query-trail-reports-no-candidates`, runtime half): each resolution sends `queryTrail` beside `queriesTried`, built from the same list by one function, with the listings each results page held (0 for an empty page, `null` for a page that failed or was not a results page; Costco's `index:<brand>` its entries). Until now the runtime sent no trail and the gateway stored a 0 for every search, so Match Review read "no results" beside the search that found the listing. 🔴 **Release after the gateway that accepts a null count**: the current one refuses it with a 400 and the run stops filing.
- **Learning** — ⚠️ **A count invented for a missing field reads as a measurement.** The gateway's fallback of 0 for a trail nobody sent was indistinguishable from a search that found nothing; the absence of a number has to travel as absence.

- **Update** — a row with no part number is searched by its name spelled out (2026-11-12, `search-spells-out-the-client-name`): when the client gave no part number and the name as written gets an empty results page, the runtime asks the name once more, brand first, with Micro Center's shorthand expanded on whole words (`WF`→`WIFI`, `GAM`→`GAMING`, `XHAIR`→`CROSSHAIR`, eleven entries, each seen beside its full form in Micro Center's own names). The fallback sits outside the six-query cap, so every row's planned queries are unchanged (1,440 inputs compared against `6c1368d`) and it costs a request only when asked. 25 of 227 Micro Center motherboards were not carried at Newegg because its search needs every word.
- **Learning** — ⚠️ **A conditional query inside a capped plan costs a slot even when it is never asked.** The first version pushed the fallback into the six and cut the last inferred query from rows that never needed it. Keep conditional queries outside the cap, as the barcode is.

- **Update** — an Amazon listing whose page states the client's model number goes to a person, not "not carried" (2026-11-12, `amazon-reads-the-model-number-on-its-page`): Amazon's search cards never state a model, and the resolver already read up to 8 pages per item but never read the model those pages state, so an item whose pages publish no barcode (every Apple listing) was filed not carried. The page model now counts, matched only exactly, by regional stem, or as a whole token; junk, family and multi-model strings, accessories and renewed listings are refused; no extra requests. Production had 34 items in this class (Amazon 29, Newegg 5).
- **Learning** — 🔴 **"Not carried" was claimed after reading the right page.** The note "No candidate with part-number evidence" read like a search that found nothing; the resolver had opened the listing and ignored what it said. A matcher that reuses card-level evidence on page-level text needs its own, stricter rule: the first version accepted a page model of "1" because the card rule allows a substring in either direction.

- **Update** — Costco monitoring reads each item's price, and a storage-only name reaches its product (2026-11-12, `costco-monitoring-reads-the-paired-item`, `costco-ranks-memory-and-storage-apart`): a daily read of a Costco page listing several items now reports every barcode with its own item's price (the gateway files each pairing from its own, since `reading-carries-a-price-per-barcode`), where it used to fail the read; and a memory Costco labels (`24gb-memory`, `32gb-ddr5-ram`) is no conflict for a client that named only its storage and shares the product's name, so "MacBook Pro 14\" M5 Pro 1TB SSD" reads its entry first. The ranking change was rewritten one tier up after two FIX reviews; across the reviewers' sweeps (3,066 self-queries in two modes, 331 cross-spellings, 146 named rows) no row is worse except short Vivobook names that tie honestly between models.
- **Learning** — 🔴 **Each new labelling rule for sizes moved a different product out of the three reads.** Splitting memory from storage by guessed kinds failed review twice (Costco writes RAM `16gb-ddr4`, GPU memory `12gb--wqxga`, and two-word labels like `ddr5-ram`); what passed was the smallest change: keep one capacity comparison and stop one specific conflict. Measure a ranking change by sweeping real names against the base, not by the row it was written for.

- **Update** — a Costco pairing carries the price of the item that matched (2026-11-12, `costco-prices-the-matched-item`, Phase CI-2): a page listing several items (colours, versions) now prices each barcode from its own item. The price comes from `priceInfo` for the item it names, or a JSON-LD offer naming its sku, and a verified pairing takes the price of the barcode that agreed. A sibling's price is never used, by structure, not by an adapter's promise. Monitoring reads are unchanged, because the read job does not say which barcode was paired (rows `read-job-carries-the-paired-barcode`, `costco-monitoring-reads-the-paired-item`). On the investigation's cached pages, every matched-item price now equals the investigation's, to the cent.
- **Learning** — 🔴 **"A price only when every item shows the same one" was safe and threw away provable prices.** Costco shows the price of one item per page, and on 13 of the 15 proven demo rows that item was the matched one. Refusing a price the barcode ties to exactly one item cost 12 of 15 prices in production. The rule that protects against a sibling's price is to price per barcode, not to price per page.

- **Update** — Costco finds products it names by line, not brand (2026-11-12, `costco-finds-popular-product-lines`, Phase CI-2): a lead word is a product line when it is rare (in at most 1 name in 1,000, as before) or popular and leading (in at most 1 in 100, leading at least a quarter of them, and among the first two words of the client's name after its brand). Sizes are read as clients write them (`34"`, `11in`, `13.6"`, `65" Class`, `NGB`/`NTB`) and scored only within a kind the client stated. Each url is listed once. On the 18,180-entry sitemap fixture, the ten demo rows the investigation proved now rank first, against two that reached the three reads before; nothing ranks worse than before across 26 hand-written rows and a sweep of 1,800 names.
- **Learning** — 🔴 **A frequency limit meant to keep generic words out also kept out the most popular product lines.** "ipad" leads 43 of the 77 names it is in and "macbook" 29 of 35, so a rule that a line word is rare dropped every iPad and MacBook, and the production demo filed 11 rows "not carried" without reading a page. How often a word LEADS names separates a line from a word like "memory" (in 171, leading 1). Only "true" (39, leading 20) needed the position rule. The defect was found only by running a real list against the platform: the investigation had gone from Costco's products to the client's rows, never the other way.
- **Learning** — ⚠️ **A size the client writes as `34"` vanished in tokenising**, so a score that penalised a stated size the client lacked buried the exact product (an LG 34" monitor from 1st to 24th). A kind the client did not state must be neutral, never a demotion.

- **Update** — category pages are read (2026-11-12, `insights-reads-category-pages`, `insights-monitor-by-category-where-cheaper`; local `master`, not pushed): B&H, Newegg and Amazon have a category reader, Best Buy and Costco none; a read job walks the categories the gateway planned, sizes others from page 1, and prices a watched listing from its card only when the walk is valid, reading every other listing from its own page in the same container. Every reading carries `priceSource`. Newegg category ids carry their kind (`cat-<n>` / `sub-<n>`).
- **Learning** — 🔴 **B&H pages a category only from its canonical address.** `/pn/N` of the slug a product page links to comes back as page 1, which reads as the end; the first local walk was invalid on it (28 of 411). Pages 2 and on now come from page 1's `rel=canonical`, accepted only when it is exactly `/c/buy/<slug>/ci/<id>` on B&H's host, with no query and the same id (`a38b272`). An empty page 1 is a failure, never an empty category.

## 2026-11-11

- **Update** — the runtime's half of `insights-long-run-continues-past-the-job-timeout` (2026-11-11, Phase CI-2, local `master`, not pushed): the job's `stopTakingItemsAfterSec` budget, `yielded`, a SIGTERM hand-back inside the 30 s grace, findings flushed at least every minute, a seal so nothing is sent after the run's end is decided, `leg_id` on every event, and a budget yield that retries its held-back items before handing back. Checked end to end locally against the gateway: a pod stopped mid-run kept its 8 findings and the run finished in a second leg.
- **Learning** — 🔴 **Skipping the retry pass on a hand-back would have stalled long runs.** Items whose first attempt failed were held back and never reported, so every later leg served them first and re-bought them; at about 2% persistent failures a 9,000-item list would stop making progress around leg 50. A budget yield now retries them (up to budget + 30 min) and files the rest with their first-attempt failure. Found by the architecture review.

- **Update** — `insights-bestbuy-competitor`, `insights-bh-competitor` and `insights-costco-competitor` (Phase CI-2), the runtime's half, built together: three adapters behind the seam, each proving a pairing by every barcode its product page states and reading its listing pages, and the rules every competitor now follows (the lead, 2026-11-10, from Jody Holmes's rules). A competitor that answers a barcode search is asked the barcode first (Best Buy, B&H); pages at once arrive with the job from the gateway's registry, falling back to the adapter's and clamped to 4; each competitor states its fetch profile (country, a client timeout) and its probe ceiling; a product page that is not one is a probe nobody answered; price and stock come from the page that proved the pairing, and an unknown stock is `null` on the wire; a page that could not be read is a failure and the best candidate is never proposed unread; the client's part number and brand reach the runtime and outrank anything derived; every attempt sent to the vendor counts (`resolution-runtime-counts-a-bought-request`), with pages delivered beside it. Costco has no usable search, so a product-index seam reads its sitemap once per run. B&H's discontinued listings go to a person with their reason; a B&H part number counts only with its brand. Offline, the investigations' 20 rows reproduce exactly: Best Buy 11 of 11 verified, B&H 8 of 8 plus its 3 discontinued, Costco 20 not found with 0 failures plus the AirPods verified at $99.97. Locally end to end, Best Buy verified 10 of 20 and Kensington in a 1-row run once its part number reached the runtime; B&H 8 verified, 3 to review, 8 not carried, 1 failure. `competitor-resolution` gains 21 scenarios and 63 checks (three Manual, the live half of each reproduction), `listing-reads` 6 scenarios and 18 checks, `resolution-request-attribution` 1 scenario and 4 checks. Three existing scenarios were corrected to the new rules: barcode forms are refused only where a retailer refuses barcode searches; a throttle that yields counts both its attempts (its check, `resolution-recovered-throttle-costs-one-request`, is now `resolution-recovered-throttle-counts-every-attempt`); and a read run counts a failed fetch's attempts.

- **Learning** — 🔴 **A product page nobody could read was being filed as a clean miss.** When every candidate page failed, or came back as Costco's empty product shell, the item had answered searches and no listing, so it read as not carried. The rule that a miss needs an answer now covers product pages as well as searches, and the 53-row Newegg replay is unchanged for every row whose pages all answered.

- **Learning** — ⚠️ **Counting delivered pages hid a third of Best Buy's cost.** 166 requests were sent for 110 pages delivered. A run now reports attempts, and the registry's rates are measured on that.

- **Learning** — 🔴 **Every `unconfirmed` match reached the gateway with no barcode.** The evidence for the proposed listing hard-coded the retailer's barcode to `null`, so a page that was read and disagreed looked, in the review note, like a page nobody could read, and the portal's "theirs" column was blank. It now carries the primary barcode the read page published; `unverifiable` still carries none. In the pinned replays one row changed, Newegg 53's `619659113551`, now carrying `619659113568`.

## 2026-10-23

- **Update** — `read-mode-paces-throttled-pages` (MC-1): a page the vendor throttles in read mode — an empty 200 after the fetcher's own 5 s and 10 s waits, or a 429 — is set aside while the rest of the job is read, then read again after 20 s, 40 s and 80 s, and reported as not read (`fetch-failed:`, as before) only after its last attempt. A page the retailer answered, or one that could not be reached, is still read once. Re-reads are capped per job at a quarter of its listings, at least 3 and at most 100; past the cap a throttled page is reported not read at once and says so. Each reading is still posted exactly once, and the gateway contract is unchanged. Three scenarios and ten checks added to `listing-reads`; seven mutations each shown red.

- **Update** — the same change, after review: a page whose cache write fails is no longer fetched and paid for again, and a read writes no cache at all, so a disk error can never pass for a throttle. Before any wait, the readings already finished are sent. A re-read is counted when it is fetched. The first worker to crash stops the others, so nothing is bought after the error is reported. Five checks added; five more mutations each shown red.

- **Learning** — ⚠️ **The pacing numbers are reasoned, not measured.** No throttle has been seen in read mode yet: the waits continue the fetcher's measured doubling, and the cap is sized from throttle rates measured on the same vendor in resolution mode. The first read run that meets a throttle is the measurement to correct them from.

- **Update** — `shared-competitor-targets` (MC-1 C6), the runtime's half (T-5): **read mode**. A queue payload carrying `listing_read_run_id` runs a listing read on the same image and catalog entry; one carrying `resolution_run_id` runs resolution exactly as before, and both or neither is refused at start, as is a read payload naming a tenant, an organization or a list. The job comes from `GET /runtime/insights/reads/:id`, each listing's page is fetched once and read by a new pure adapter seam, `ListingReader.readListingPage`, and readings go to `POST /runtime/insights/reads/:id/events` in batches of up to 250 with the container's counter, then `completed` or `error`. A page that could not be fetched, or is not a product page, is a failed reading (`pageFound: null`, a `fetch-failed:` or `not-a-product-page:` reason), never "out of stock", "no price" or "page not found". New concepts: `capabilities/listing-reads` (13 scenarios), `qa/listing-reads` (47 checks, one Manual). 59 new tests; 48 mutations each shown red. The 53-row replay is byte-identical before and after.

- **Update** — the same day, after an independent review, test-first: a vendor 404 or 410 is now `pageFound: false` with `not-found:`, and every other failure stays `fetch-failed:` (`FetchFailed` carries the last attempt's status); each reading carries `pageItemId`, the listing the page itself names; Amazon's price and availability come from the buy box's first buying option only, back-order wording is not stock, and a page showing neither is `unreadable-offer:` unless Amazon says there is no featured offer; a zero price is no price on both retailers; a read run's live fetcher never serves the disk cache; `readAt` is when the page arrived, before the cache write and jitter; and a listing url must be https, credential-free, port-free and on the reader's own hosts, or the whole job is refused before anything is bought. The capability now states what T-7 and T-9 must do with a reading.

- **Learning** — 🔴 **The plan said the adapters' product parse returns price and stock, and neither adapter has ever read either.** Both return `null` for price, stock and title, because resolution takes those from the search cell it already holds. A read has no search cell, so a reading built on that parse would carry no price for every listing. Read mode therefore has its own parse beside the resolution one, which is left untouched so the 53-row replay cannot move.

- **Learning** — 🔑 **An in-stock offer with no readable price is our parse failing, not the retailer's answer.** Filing it as "no price" would be tonight's not-carried defect again, on a different field. So each reader refuses that combination, and an out-of-stock page offering no price is the control that keeps the refusal from swallowing a real answer.

- **Learning** — ⚠️ **Amazon's product page carries two buying options and repeats both.** The committed page shows $472.00 (the open option) and $479.99, and each appears more than once. Reading each figure from wherever it first appears would let a gap in one option be filled from the other, so the reader takes price and availability from the buy box's first option only, found by balancing its `div`s. That is a calibration on one page, and the capability says so.

- **Learning** — 🔴 **A Newegg product page names the offer it shows, not the listing a search names.** `pdp-barcode-12` shows a marketplace offer `9SIA6ZPK9U9854` of product `86-949-047`, and a search names that listing `N82E16886949047`. A page identity read straight from `ItemDetail.Item` would make the gateway refuse every reading of a page showing a seller's offer, so the reader derives it exactly as the search does.

- **Learning** — ⚠️ **"Whether the proxy relays a 404" is a claim about a vendor, and no test here can settle it.** The mapping from a relayed 404 to `not-found` is tested; whether a delisted page ever produces one is not, and the checklist says so with a Manual check rather than letting the automated half stand for both.

## 2026-10-22

- **Update** — `insights-amazon-retailer` (MC-1), the runtime's part: the landing record the Amazon adapter never got, and no miss without an answer. `competitor-resolution` gains four Amazon scenarios (barcode labels, two barcodes in one field, the offered price, nothing invented) and **A search the retailer never answered is a failure, not a miss**, with 17 new checks. The seam's `parseSearchResults` now answers `null` for a page that is not a results page and `[]` for a results page with nothing on it; Amazon's results page needs its container and then either a readable cell or Amazon's own no-results message. `resolveItem` files a miss as a failure whenever any search it attempted went unanswered, and every resolution carries the unanswered counts into the journal, the callback and the run's summary line. A real Amazon no-results page, captured through the live proxy, is committed as `test/raw/amazon-search-no-results.html.gz`; it and the older Amazon search fixture carry no session values. Newegg's 53-row split is unchanged row for row.

- **Learning** — 🔴 **The rule that a miss needs an answer held for identity and not for search, and production found the gap.** On 2026-10-22 an expired proxy credential made a 227-item run fetch nothing; the search loop dropped each failed fetch with a bare `continue`, the empty pool returned a clean `not-found`, and the gateway filed every item `not_carried`. The identity step had been fixed on 2026-09-11 for exactly this, with a comment saying so. 🔑 **When fixing a rule on one route, grep for every other route that can produce the same empty answer.**

- **Learning** — 🔑 **An adapter has two empty answers, and only the retailer's own structure tells them apart.** Amazon's real no-results page carries the same results container as a page of sixteen results, no result cells, and Amazon's own no-results widget. The container alone is not enough, because it arrives early and a truncated page carries it too; the widget is what makes an empty page an answer. A recogniser keyed on result cells would have turned every genuine miss into an error; the committed no-results capture is what proves it does not.

- **Learning** — 🔴 **A miss needs every attempted search answered, not any.** The plan asks the exact part number first and a vague phrase last, so "one answered" lets an empty answer to the vaguest query outvote a throttled search for the part number. The same rule covers the below-the-floor return, where the answered searches held only weak candidates.

- **Learning** — ⚠️ **A captured page carries the proxy's anonymous Amazon session, and it has to come out before the page is committed.** The session id in every encoding it appears in, the anti-CSRF and validation tokens, a hashed session id, the encrypted slate token and the ad pixel's visitor id were all in both Amazon search fixtures. None is a credential of ours, and both fixtures are now redacted with the parse proven identical before and after. The older fixture's earlier contents remain in git history.

## 2026-09-11 — the alternatives

- **Update** — `resolution-runtime-reports-alternatives` landed: a resolution now reports the runners-up it rejected, so the reviewed *use this listing instead* control has something to offer. New `src/alternatives.ts` (the floor filter, the cap, the barcode state and the derived reason), `ranking.ts` gained `scoreBreakdown` with `scoreCandidate` delegating to it, and `Resolution` gained `alternatives`. New concepts: `capabilities/resolution-alternatives` (7 scenarios), `qa/resolution-alternatives` (17 checks). **331 tests, up from 300**, and **12 mutations each shown to turn exactly the right check red**. Gate green: lint 0, typecheck 0, build 0, 21 files / 331 tests, `okf:check` 0.

- **Learning** — 🔴 **"Report the runners-up" reads as *all of them*, and that would have been wrong.** Every alternative gets a **swap button** on the reviewed screen, so a candidate below `MIN_EVIDENCE_TO_REPORT` is not a runner-up — it is the $3,727-server-for-a-$13-accessory mistake with a control on it, and a wrong pairing is indistinguishable from a real one downstream. Both gates apply, the same two the chosen candidate had to pass: the numeric floor **and** `hasPartNumberEvidence`, because brand + first-party + in-stock totals exactly the floor on its own. 🔑 **The row's most important decision is a refusal**, and it came from reading the floor's own docblock rather than from the criterion.

- **Learning** — 🔴 **The 53-row replay does NOT pin the score, and my own checklist claimed it did.** A mutation adding `score += 1` to the `brandMatch` credit left the row-by-row check **green**: the replay compares *outcomes*, and a uniform nudge moves no candidate past another, so it changes which listing wins for none of those rows. 🔑 **A checklist entry naming the wrong check as a guard is worse than no entry**, because the next reader stops looking. Corrected in place, and the arithmetic is now pinned by `ranking-breakdown.spec.ts` — asserting against `WEIGHTS` **by name**, so a deliberate reweighting stays correct through it while an unnamed addition does not.

- **Learning** — 🔴 **A second mutation found a check asserting a tautology.** Deleting the line that records what each probe published left the corpus check green, because it asserted only that `barcodeState` was one of three values — and `unprobed` is one of three. 🔑 **Fixed by measuring first, then asserting**: the corpus carries **71 alternatives across 18 rows — 12 `disagreed`, 6 `absent`, 53 `unprobed`**, so all three states genuinely occur and all three can be required. ⚠️ Asserted as *at least one of each* rather than the exact counts, because the counts are a property of this corpus and would make a legitimate ranking change look like a regression.

- **Learning** — 🔑 **An alternative has to say whether anybody LOOKED, and that is three states rather than a nullable barcode.** Probes are the expensive part — 2.70 per row against a ceiling of eight — so most ranked candidates are scored from search-result text and never opened. `null` would collapse "we opened it and it published none" into "nobody opened it", and those are different risks: a reviewer swapping is choosing which to take on. The same distinction the outcomes already draw between `unconfirmed` and `unverifiable`, where 91 of 255 captured pages publish no barcode at all.

- **Learning** — ⚠️ **The reason a candidate ranked lower is derived from the signals, never from the score.** The weights are ordinal and unfitted — `ranking.ts` says so itself — so "scored eight lower" is noise dressed as information. `reasonRankedLower` names the strongest signal the chosen candidate had that this one lacks, and every one of those is something a reviewer can check against the page in front of them. 🔑 **And a tie says it was a tie**: when no signal differs, discovery order decided it, and claiming a difference the scorer never made is worse than admitting there is none.

- **Learning** — 🔑 **`scoreCandidate` delegates to `scoreBreakdown` rather than the breakdown re-deriving what the scorer did.** Two implementations of that arithmetic is how a signal list comes to disagree with the number it explains. ⚠️ **And the two facts that look contradictory are now checked together**: `queryToken` fires once per hit and the score counts every one, while the signal list is a set and names it once — the count ranks a candidate, the name explains it.

- **Learning** — ⚠️ **`noUncheckedIndexedAccess` turned three spec assertions into type errors, and the fix was an assertion rather than a cast.** `out[0]!` would have silenced the compiler while turning an empty list — the exact defect several of those checks are about — into a confusing runtime error instead of a clear failure. A `first(list, what)` helper that throws names what was missing.

## 2026-09-11

- **Update** — `resolution-evidence-capture` corrected the same day: each job item now carries a `capture` flag, and an unmarked one is **not selected**. New `skipped_unselected` state, `CapturerDeps.isSelected` required with **no default**, and four checks. 307 tests, up from 300.

- **Learning** — 🔴 **A budget says HOW MANY; only a per-item answer says WHICH — and the row closed without one.** The criterion asks that *"which items get captured is a stated rule rather than whatever the run happened to do"*, and a run holding a budget of fifty with no per-item flag captures the first fifty findings it happens to make. That **is** whatever the run happened to do. 🔑 **The seam was in the wrong place**: the split said the runtime owns the mechanism and the gateway owns selection, but selection has to *reach* the mechanism, so the runtime owed a flag it was never given. Recorded as a correction rather than folded in quietly.

- **Learning** — 🔑 **`isSelected` is required with no default, and the type checker then named all five call sites.** A default would have been a fail-open direction hidden in a constructor; making it required turned the contract change into five compile errors, each at a place that had to say what it meant. ⚠️ **The same forcing function found a fixture that was silently wrong**: the budget check's second SKU was not in the job at all, so it tripped the new selection branch instead of the budget — a check that had been exercising the right thing for the wrong reason.

- **Learning** — 🔴 **An unselected item is a different answer from an exhausted budget, and must not consume one.** Reporting it as `skipped_quota` would send an operator to raise a budget that was never the reason. So the selection check sits **before** the budget is touched: a rule is not a quota.

- **Learning** — ⚠️ **A lint rule caught a type assertion that was weakening nothing — yet.** `as unknown as Resolution` on a literal that already satisfies `Resolution` hides no mismatch today and would hide the next one. Removed rather than suppressed, which is the same call as the `no-base-to-string` finding earlier in this row.


- **Update** — `resolution-evidence-capture` landed: a run keeps the competitor page each finding was decided on, within a budget handed over with the job, and records where the gateway put it. New `src/capture/` (`types`, a pure `budget` ledger, and `Capturer` with its own `captures.jsonl` journal), `GatewayClient.postCapture`, a `capture` block on the job, and the wiring in `queue-run`. New concepts: `capabilities/resolution-evidence-capture` (9 scenarios), `qa/resolution-evidence-capture` (30 checks). **300 tests, up from 250**, and **13 mutations each shown to turn exactly the right check red**.

- **Learning** — 🔴 **This runtime cannot take a screenshot, and the reason is structural rather than a missing dependency.** The row is named for one; what is deliverable is the page's **bytes**. The proxy exists because the retailer refuses a plain request, so a headless browser inside a Kubernetes Job would make exactly the request the proxy avoids and fail on precisely the sites this runtime is for. Routing a browser through a proxy is a different vendor product with its own credential — and `BRIGHTDATA_API_KEY`, the credential this runtime's own fetch path needs, **is set in no workspace repo 🔴 (this entry said “not set anywhere on this machine” and that was false — it measured the workspace and called the result the machine; the PO's own spike repo carried the key and its zone all along, and a live run on 2026-09-11 used them)**, so the alternative could not even be probed. 🔑 **The bytes are the better artefact for one job and useless for the other**: they prove byte-for-byte what the parse read and can be re-parsed to settle a matcher dispute, and they show a person nothing. So `png` is in the vocabulary, no code path emits it, a job asking for it is **refused by name**, and the portal's `thumbnailUrl` will be null for every capture — priced as its own row rather than hidden.

- **Learning** — 🔴 **Three of thirteen mutations reported GREEN on the first attempt and not one was a weak check.** Two were aimed at a branch the named check never reaches: one mutated `parseJob` for a check whose client double bypasses it entirely, and one mutated the capture journal's **read** filter when a failed capture is never **written**, so there was no row for a looser filter to match. The third **did not compile** — it left a variable possibly unassigned, so the suite reported "no tests", which scores identically to "the check cannot fail". 🔑 **The harness now reports three verdicts rather than two**, because a broken mutation recorded as a weak check is a finding about the wrong thing.

- **Learning** — ⚠️ **The break-proof harness's own verdict line was broken twice by shell escaping, in two different ways.** Once it came out as `/d+ (failed|passed)/` — a double-escaped `\d` that matches nothing — and once as a **literal backspace byte** where `\b` was meant, invisible in the source. Every mutation was then reported as broken. 🔑 **Both failed loudly rather than passing silently, which is the only reason they were cheap to find** — the same property that makes a deferred check recoverable and a defeated one not. The rule that survives: **never type an escape through a shell; build it, and prove no control byte survives with a control that fires.**

- **Learning** — 🔴 **A test double typed as `unknown` turned a contract change into a runtime failure nine tests deep.** Adding a required field to `ResolutionJob` should have been one compile error naming the fixture; instead `const JOB = {…}` plus `fakeClient(job: unknown)` plus `as never` at every call site produced `Cannot read properties of undefined` pointing at the **new code** rather than at the stale fake. Now typed as the thing it fakes. ⚠️ **The `as never` at the call sites is still there and still hides the rest** — a double is only as honest as its narrowest type.

- **Learning** — 🔑 **A budget asked after the spend is a report, not a budget** — and the same distinction decides the refund. The ledger is taken **before** the page is read and before anything is posted; and when the upload fails it is **handed back**, because nothing was stored so nothing should be charged. Without the refund a bad half-hour of gateway errors would silently eat a whole organization's quota and skip evidence for every item after it. ⚠️ A refund is not amnesia: the attempt is still recorded as `failed`.

- **Learning** — ⚠️ **A check about a budget needs two DIFFERENT pages, and the first version of it did not have them.** Offering the same url twice is served from the already-accepted set and never reaches the budget at all — correct behaviour, and it made the over-budget check pass on a `captured` record. Same family as the four absence-checks that could not fail on `insights-derived-reads`: **the positive case has to be constructed deliberately.**

- **Learning** — 🔑 **A 409 from the capture endpoint means "already stored", not a failure.** The gateway keys an artefact on its content hash, so a page two items resolved to — or one a resumed run re-posts — is already there; reading that as an error would make a correct idempotent retry look like a fault. ⚠️ **And a 429 is refused rather than retried**: a full quota does not improve by asking again, and a retry loop against one would spend the run's wall clock on evidence it cannot store. 🔴 **A 2xx carrying no storage key is refused rather than invented** — a fabricated key would put an unopenable link on a reviewer's screen.


## 2026-09-10

- **Update** — The adapter seam and the identity layer. `src/adapters/types.ts` is the seam every retailer-varying behaviour sits behind, plus `canQuery`; `src/identity/` holds the provenanced identity model, a barcode derivation and a `schema.org/Product` reader. Gate green: 6 suites, 79 tests.

- **Learning** — 🔑 **The client's own catalogue publishes the part number the pipeline was inferring from a search engine, and it publishes it as a STANDARD.** Measured on the 7 client pages the handover spike captured: **7 of 7** carry a `schema.org/Product` JSON-LD node with `sku`, `mpn` and `brand`. So the primary identity source is a **standards reader**, not a scraper for one client — a client publishing structured data needs no code here at all, only a URL template in configuration. That is what makes it satisfy "no customer named in a code path" rather than merely avoid the phrase. Verified by running the committed reader against the untouched captures: **7 of 7 correct**.

- **Learning** — 🔴 **The free barcode derivation is right 3 times out of 4 on numeric part numbers and wrong in a way nothing about the answer reveals.** A UPC-A's manufacturer item reference reproduces the published part number exactly for `30184`, `10174` and `29648` — and yields `01043` where the real one is `63005`. Both are 5-digit numerics. **So "it is free, try it first and stop" is the wrong design**: it would take a wrong identity while an authoritative one was one request away. It is a **corroborator** — sources are tried in order of *authority, not cost*, and agreement between two independent derivations is recorded as evidence rather than discarded. The handover had no notion of provenance at all, so nothing downstream could tell an inferred pairing from a stated one.

- **Learning** — ⚠️ **A blacklist redaction leaked the customer's domain 7 times and its name 9 times, and reading it did not reveal that.** Building the committed fixture from real client pages, the first pass redacted `@id`, `url` and `image` — and missed `offers["@id"]` and the `review` nodes. The fix is not a longer blacklist: it is **sanitise every string recursively, then assert nothing survived and refuse to write the file if anything did**. The committed spec re-asserts it, so a hand-edit cannot quietly reintroduce it. **A redaction you can only verify by reading is not a redaction.**

- **Learning** — **My own first `gtinCore` mined a digit out of a part number, and its own control test caught it.** `SQR-WKIT-R2` is a real value from a real client's barcode column; stripping non-digits yields `2`, so two unrelated part numbers would have compared **equal**. That is the mine-digits-from-a-non-barcode failure `aeo-backend`'s upload explicitly refuses, arriving through the back door of a comparison helper. Fixed with a GTIN-width guard and proven load-bearing by removing it. 🔑 **The lesson is where the test came from**: the assertion that caught it exists only because the control was written before the implementation was trusted.

- **Learning** — ⚠️ **The 7 "second retailer" captures are the CLIENT's own catalogue, and I said otherwise first.** They sit under a `mc` prefix beside the competitor's captures and I read them as a second retailer's — evidence, I said, that the adapter seam was not imaginary. Checking rather than asserting: **7 of 7 match a client row on both SKU and barcode.** They are the client's own pages. The correction is what produced the identity finding above, so the cost of being wrong out loud was zero and the cost of not checking would have been a fabricated claim about the seam.

- **Update** — Repo created and scaffolded for `competitor-resolution-runtime` (Phase CI-1, row 3). TypeScript + npm, one `gate` entry point running lint · typecheck · build · test · `okf:check`, CI running that same entry point, and an OKF bundle with `index.md` and `service.md`. Deliberately **TypeScript rather than Python**, unlike the two AgentCore runtimes: the handover spike that measured this whole strategy is 615 lines of TypeScript with its reasoning written down, so this row is a port behind an adapter seam rather than a rewrite.

- **Learning** — 🔑 **611 cached HTTP responses from the handover's 53-row run survive on disk, which turns this row's exit criterion from a paid manual run into a free deterministic test.** 71 search-engine pages, 271 retailer searches, 255 product pages, 160.6 MB. Everything above the fetcher is pure, so the whole pipeline can be replayed offline — the same property `aeo-howto-generation-runtime` has, and the reason it has 127 tests. ⚠️ **160 MB cannot be committed, and the cache is in one Downloads folder on one machine** — which is precisely the shape of the `commit-eap-parity-fixtures` finding: a fixture that lives on one machine makes a test that only runs there. The corpus has to be distilled to something committable, with the distillation script committed beside it.

- **Learning** — 🔴 **The retailer's barcode field is not fixed-width; it zero-pads, and a byte comparison would report 18% of proven pairings as mismatches.** Measured on the 22 verified rows: 18 twelve-digit, 2 thirteen, 2 fourteen, and only **18 of 22 byte-equal** to the client's value. All four differences are zero-padded forms of the same UPC-A. **A false mismatch is the worst output this product has, because it reads exactly like a real one.** The handover already gets this right and the way it does is the design decision worth keeping: the comparison key is **derived at compare time and never stored** — strip leading zeros from both sides. That is also why `aeo-backend` storing an EAN-13 at 13 digits was right; storage is the record, the comparison key is a function of it.

- **Learning** — ⚠️ **The EAN-13 question that gates this row's outcome states is still open, and the 53-row sample cannot close it.** Exactly one row carries a 13-digit client value and it came back `not-found` — no product page, so no barcode to compare. **A 0-for-1 record is not evidence either way.** It matters because 1,081 of the client's 8,926 items are genuine EAN-13s: if the retailer's field never carries EAN-13 for an import, those are **unverifiable rather than mismatched**. So `unverifiable` is a first-class outcome from the first commit, and the question gets answered by a deliberate probe that costs real requests — not by inference from this sample.

- **Learning** — **This repo pins `eol=lf` in `.gitattributes` from its first commit, and that is not housekeeping.** Two repos in this workspace carry a red lint baseline made *entirely* of `Delete ␍` — 9,216 in `aeo-howto-web`, most of `aeo-backend`'s 33,818 — because `core.autocrlf` is true globally and neither repo pinned line endings. Both cost real time to diagnose, and neither is fixable now without rewriting every file in the repo. It also lints the whole tree at `--max-warnings 0` rather than only changed files, which `aeo-backend` cannot do: a new repo has no debt to scope around.

## 2026-09-10

### Update — `resolution-runtime-gateway-dispatch`

**Concepts added:** `capabilities/resolution-run-dispatch`,
`qa/resolution-run-dispatch`. **Concepts updated:** `service.md`.

The container now takes its job from `conqrse-queue` **by reference**, fetches
the client's list from the gateway, and streams findings back as it makes them.
New modules: `src/queue/task-record.ts`, `src/gateway/client.ts`,
`src/reporting/reporter.ts`, `src/queue-run.ts`, `src/job-file.ts`.
**250 tests, up from 160.**

### Learning — `service.md` had been describing an intention as behaviour

It said findings *"go back through that repo's runtime-callback controller"*.
They did not: `main.ts` read its job from `RESOLUTION_JOB_FILE` — a path on
disk — reported by `console.log`, and the repo contained **no HTTP call at all**
outside the proxy fetcher. The sentence was true of the design and false of the
code, which is the failure mode a bundle exists to prevent. Corrected, and the
correction is marked as one rather than quietly rewritten.

### Learning — the acknowledgement journal's write order is the whole argument

Two journals, because they answer different questions and fail at different
moments. `resolutions.jsonl` is what the run **found** and stops a resume
re-buying; `reported.jsonl` is what the gateway **accepted** and stops a resume
re-sending.

🔴 The acknowledgement is written **after** the 200, never before:

- **Before**, and a container dying in that window loses the finding
  permanently — journalled so never re-resolved, marked reported so never
  re-sent, and the client's item stays unresolved with nothing anywhere
  explaining why.
- **After**, and a death in that window re-sends on resume, which the gateway's
  `(run_id, watchlist_item_id)` unique index turns into a no-op.

**At-least-once delivery to an idempotent receiver is the only pair that cannot
lose data**, and the gateway was built to be that receiver. Reversing the order
in source turns four checks red, including the one that asserts an unreachable
gateway records nothing.

### Learning — dropping the already-accepted is what the criterion asked for

Relying on the receiver's idempotency is *safe* — the gateway answers
`applied: 0` — but it still re-sends. A resumed run over 8,926 items would
re-post every finding it had already filed. So the reporter drops them locally
**and** the gateway dedupes; the two are belt and braces rather than one
mechanism written twice.

⚠️ The opposite check is what makes that safe: a finding journalled but **never
accepted** must be re-sent. Dropping those too would mean a gateway outage
silently lost every finding made during it.

### Learning — a real backoff makes the retry policy the untested part

Four attempts at 500ms doubling is **seven seconds** of genuine waiting per
retry case. The first version of the client had no sleep seam, and two tests
timed out at five seconds — the honest reading of which is not "raise the
timeout" but "a suite that pays that is a suite nobody runs, so the retry policy
would end up the one untested part of the file". Injected, and the spec now runs
in 207ms instead of 17s.

### Learning — a line count asserted the concurrency, not the ordering

The `onResolved` check first asserted the journal held **1 then 2** lines when
the hook fired. It read `[2, 2]`, because the default concurrency is 3 and both
items journalled before either hook ran — which says nothing about whether the
ordering is right. Rewritten to assert that **this** finding is already in the
journal, which is the invariant and is concurrency-independent.

### Learning — the orchestration moved out of `main.ts` to be testable

`main.ts` claims to hold "no logic worth testing through a container", and that
was becoming false: the order of the job fetch, the acknowledgement load, the
terminal report and the final flush each encode a decision whose failure appears
only when a run dies part-way. Inside an entry point with a top-level `await`,
those are provable only by running a container against a live gateway — the kind
of check nobody runs. Now `queue-run.ts`, with every dependency injected.

### Learning — the job fetch is a spend guard, so nothing may precede it

A terminal run answers **404** at `GET /runtime/insights/runs/:runId`, and that
is what stops a container restarted long after its run was cancelled from buying
pages again — the queue deleting a Job is not instantaneous and its retry policy
is not ours. So the fetch happens before the acknowledgement load and before the
first request, and a check asserts that order rather than trusting it.

### Learning — the batch cap is a cross-repo contract, matched not guessed

The gateway's DTO declares `@ArrayMaxSize(250)`, and a larger batch is answered
with a non-retryable **400** — a batch of paid findings lost to a number. The
runtime matches 250 exactly and cites the gateway's constant, following the
precedent `configurable-prospect-scanner` set for the scan-event cap. An
over-cap batch is refused locally rather than sent to be refused remotely.

### Learning — thirteen invariants, each shown to fail

The acknowledge-before-accept inversion, re-sending the accepted, dropping the
unaccepted, reporting before journalling, ignoring the early stop, both
terminal-before-flush orderings, the missing crash report, retrying a 4xx, not
retrying a 5xx, an over-cap batch, accepting `org_id`, and starting on an empty
job. Each turned exactly the check that names it red; all five source files were
then confirmed **byte-identical** to their pre-break state.

⚠️ A **control** sits beside the early-stop check: without `shouldContinue`,
every item must still be worked. A stop that fired unconditionally would pass
the positive check while truncating every run.
