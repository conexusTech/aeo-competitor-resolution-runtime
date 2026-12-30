---
type: QA Checklist
title: Checks for resolving a client's item to a competitor's listing
description: One check per requirement in the competitor-resolution capability, with the command that runs it and the condition that makes it fail.
---

# Checks for resolving a client's item to a competitor's listing

Proves [competitor-resolution](/capabilities/competitor-resolution.md).

**Preconditions.** Node 22+, `npm ci`. **Nothing else.** No credentials, no
network, no database — everything above the fetcher is pure and the 53-row
replay reads a committed corpus. That is the point: a runtime that can only be
exercised against a live paid endpoint does not get exercised.

```bash
npm ci && npm run gate
```

**On the `Automated` split.** Every check below is automated. That is a property
of the design rather than of diligence: the corpus and the raw page fixtures were
committed precisely so that no check here needs a person, a key or a card.

⚠️ **One thing is deliberately NOT checked here.** Registering the image in the
production queue catalog is a write to a live system and belongs to a runbook,
not to a test suite.

---

### Check: resolution-replays-53-rows-offline

**Requirement:** The measured 53-row run is reproduced without spending anything
**Surface:** `resolveItem` over `ReplayFetcher`
**Automated:** `test/exit-criterion-53-rows.spec.ts` — "reproduces or beats the measured verified count on the rows it can replay", "agrees with the measured run row by row, not just in total"

**Do**

```bash
npx vitest run test/exit-criterion-53-rows.spec.ts --reporter=verbose
```

**Expect**

**40 of 53 rows replayed, verified 19 against the spike's 19**, and every
disagreement one of two *named* kinds — this pipeline being stricter, or one of
the spike's 5 network errors a cached response cannot reproduce. 🔴 **An
unexplained disagreement fails.** A total alone is satisfiable by getting
different rows right and wrong in equal measure, so agreement is asserted row by
row. The 13 unreplayed rows are corpus coverage: this pipeline plans different
queries, so the spike never fetched those pages.

---

### Check: resolution-loses-no-verification

**Requirement:** The measured 53-row run is reproduced without spending anything
**Surface:** the replay's `lostVerifications` assertion
**Automated:** `test/exit-criterion-53-rows.spec.ts` — "agrees with the measured run row by row, not just in total"

**Do**

```bash
npx vitest run test/exit-criterion-53-rows.spec.ts -t "row by row"
```

**Expect**

Zero. Every barcode the spike proved is proven here. This is the one assertion
held at exactly zero rather than reported, because a pairing the spike could
prove and this pipeline cannot is a regression however the totals look.

---

### Check: resolution-corpus-gap-is-not-a-miss

**Requirement:** The measured 53-row run is reproduced without spending anything
**Surface:** `NotInCorpus`
**Automated:** `test/replay-fetcher.spec.ts` — "rejects with NotInCorpus, not with a generic fetch failure"

**Do**

```bash
npx vitest run test/replay-fetcher.spec.ts
```

**Expect**

A distinct error type, not a `FetchFailed`. 🔴 During a replay a missing url
means the **corpus** is incomplete — a defect in the test data. Reported as a
network failure it would land on the spike's own 5 `error` rows and a wrong
answer would look like a faithful reproduction.

---

### Check: resolution-barcode-widths-agree

**Requirement:** A pairing is proven by barcode, whatever width the retailer publishes
**Surface:** `gtinMatches`
**Automated:** `test/gtin.spec.ts` — "gtinMatches — the retailer's own field, measured"

**Do**

```bash
npx vitest run test/gtin.spec.ts -t "the retailer's own field"
```

**Expect**

Four **measured** pairs agree — `097855114693` against `00097855114693`,
`619659075538` against `0619659075538`, and two more — plus the ordinary equal
case. 🔴 **A byte comparison is wrong for 4 of 22 proven pairings: 18%.** A false
mismatch is the worst output this product has, because it reads exactly like a
real one.

---

### Check: resolution-non-barcode-never-matches

**Requirement:** A pairing is proven by barcode, whatever width the retailer publishes
**Surface:** `gtinCore`'s width guard
**Automated:** `test/gtin.spec.ts` — "never matches when either side carries no digits"

**Do**

```bash
npx vitest run test/gtin.spec.ts -t "never matches when either side"
```

**Expect**

`SQR-WKIT-R2` and `1PZ1ML00050X` do not match each other. 🔴 **Found by this
check against my own first implementation**, which stripped non-digits
unconditionally and mined `2` out of a real part number from a real client's
barcode column — so two unrelated part numbers compared **equal**. Removing the
width guard reds 2 of 21 checks in that file.

---

### Check: resolution-retailer-barcode-verbatim

**Requirement:** A pairing is proven by barcode, whatever width the retailer publishes
**Surface:** `parseProductPage`
**Automated:** `test/adapter-newegg.spec.ts` — "reads a zero-padded 14-digit barcode verbatim, without normalising it"

**Do**

```bash
npx vitest run test/adapter-newegg.spec.ts -t "verbatim"
```

**Expect**

`00097855114693`, not `097855114693`. Normalising at the parser would discard
the evidence of what the retailer actually published; comparison is a separate
job done at compare time.

---

### Check: resolution-empty-barcode-is-unverifiable

**Requirement:** A listing the retailer publishes no barcode for is unverifiable, not probable
**Surface:** `resolveItem` → `unverifiable`
**Automated:** `test/resolve-outcomes.spec.ts` — "unverifiable — a listing found, no barcode published"; `test/adapter-newegg.spec.ts` — "reports an EMPTY barcode as null, not as an empty string"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "unverifiable"
```

**Expect**

Outcome `unverifiable`, with evidence whose `retailerBarcode` is `null`. 🔴
**Measured: 91 of 255 captured product pages publish the barcode key EMPTY —
35.7% of everything the spike probed.** The spike compared the empty string,
got "no match", and reported those as `probable` — claiming "we think this is
it" for a third of everything probed when the truthful answer is "this cannot be
proven either way here".

---

### Check: resolution-disagreeing-barcode-is-unconfirmed

**Requirement:** A listing the retailer publishes no barcode for is unverifiable, not probable
**Surface:** `resolveItem` → `unconfirmed`
**Automated:** `test/resolve-outcomes.spec.ts` — "unconfirmed — a barcode published, and it disagrees"; `test/unread-best-candidate.spec.ts` — "an unconfirmed best carries the barcode its page published", "the primary value, where the page published several", "a lower listing proposed on the last attempt carries ITS barcode", "CONTROL: an unverifiable carries none, because its page published none"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "unconfirmed"
npx vitest run test/unread-best-candidate.spec.ts -t "the evidence's retailer barcode"
```

**Expect**

Outcome `unconfirmed`, with evidence whose `retailerBarcode` is the barcode the
read page published — `099999999999`, the value that disagreed. The negative
half of the check above: without it, `unverifiable` could be returned for every
non-match and the distinction would be meaningless. The second command's four
pass: an unconfirmed best carries its page's value, the primary one where the
page published several; a lower listing proposed on the last attempt carries
its own page's value, not the unread best's; and the CONTROL, an
`unverifiable`, carries `null`. 🔴 **Until 2026-11-11 every `unconfirmed`
carried `null`**, which the gateway's review note reads as a page that could
not be read — so every real mismatch was described as an unread page, and the
portal's "theirs" column was blank. Seen on three Best Buy rows in a local run.

---

### Check: resolution-unverifiable-beats-unconfirmed

**Requirement:** A listing the retailer publishes no barcode for is unverifiable, not probable
**Surface:** the probe loop's `noBarcodeFound` memory
**Automated:** `test/resolve-outcomes.spec.ts` — "unverifiable beats unconfirmed when both are available"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "unverifiable beats"
```

**Expect**

`unverifiable`. An item the retailer cannot prove either way must not be
downgraded to "probably this" because some later candidate disagreed.

---

### Check: resolution-never-searched-is-a-failure

**Requirement:** An item nobody searched for is not reported as assortment information
**Surface:** `resolveItem`
**Automated:** test/resolve-outcomes.spec.ts

**Do**

Resolve an item at a retailer that does not accept a barcode search, where the
search-engine lookup answers with a page yielding no part number, brand or
phrase.

**Expect**

`queriesTried` is empty and `failure` is set, naming that no search was
attempted and that no searchable identity could be derived.

🔑 **`failure` is the whole difference** between the gateway writing `error`
and writing `not_carried`. The mutation that restores `failure: null` — exactly
what shipped — turns this red.

### Check: resolution-unfetchable-identity-says-so

**Requirement:** A source that could not be fetched is distinguished from an item with nothing to search for
**Surface:** `tryFetch`, `establishIdentity`
**Automated:** test/resolve-outcomes.spec.ts

**Do**

Resolve the same item against a fetcher that fails every url.

**Expect**

`failure` names that a source could not be fetched, and does **not** say no
searchable identity could be derived.

⚠️ **A retryable outage must not read as a list the customer has to go and
fix.** Two mutations turn this red: collapsing both cases into one reason, and
`tryFetch` no longer reporting that it failed.

### Check: resolution-a-searched-miss-stays-a-miss

**Requirement:** An item that WAS searched and not found is still a clean miss
**Surface:** `resolveItem`
**Automated:** test/resolve-outcomes.spec.ts

**Do**

Resolve an item whose identity yields a part number, against a retailer whose
searches all come back empty.

**Expect**

The outcome is `not-found`, `queriesTried` is non-empty, and `failure` is
`null`.

⚠️ **This is the control, and it is the point.** `not_carried` is real
assortment information and the product sells it. A fix that turned every miss
into an error would destroy that signal; the mutation widening the guard to
every item turns six checks red.

### Check: resolution-unfetched-searches-are-a-failure

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `resolveItem`'s search loop
**Automated:** `test/resolve-outcomes.spec.ts` — "is a failure, not a miss, when no search could be fetched"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "no search could be fetched"
```

Identity answers; every search url the plan asks for is a fetch failure.

**Expect**

`queriesTried` holds more than one search, the outcome is `not-found`, and
`failure` says all of them went unanswered, every one counted as could not be
fetched and none as a non-results page. `searchesUnfetched` equals the number
attempted. The gateway half — a resolution with a failure is recorded as
`error`, never `not_carried` — is [insights-run-failure-is-not-a-miss](aeo-backend:/qa/insights-run-orchestration.md) in `aeo-backend`.

🔴 **This is 2026-10-22's production defect.** An expired proxy credential made a
227-item run fetch nothing, and every item was filed `not_carried`. Two
mutations turn this red: returning `failure: null` from the empty pool (as
shipped) and the silent `continue` that counts nothing.

### Check: resolution-non-results-pages-are-a-failure

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `resolveItem`'s search loop
**Automated:** `test/resolve-outcomes.spec.ts` — "is a failure when every search came back as something other than a results page", "counts both kinds when the two happen together"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "a search the retailer never answered"
```

**Expect**

When the adapter answers `null` for every search body, `failure` counts every
search as not a results page. When the first is blocked and the rest fail to
fetch, both counts appear, in the failure and in `searchesUnfetched` /
`searchesNotResultsPage`. Not counting a non-results page turns both red. The
gateway half is [insights-run-failure-is-not-a-miss](aeo-backend:/qa/insights-run-orchestration.md).

### Check: resolution-throttled-specific-search-is-a-failure

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `resolveItem`'s empty-pool and below-the-floor returns
**Automated:** `test/resolve-outcomes.spec.ts` — "is a failure when a throttled specific search sits beside a vaguer sibling that answered empty", "is a failure when the answered siblings held only candidates below the evidence floor"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "throttled specific search|below the evidence floor"
```

The first, most specific search fails to fetch; every later one answers, first
with an empty results page and then with only a candidate below the evidence
floor.

**Expect**

Both are `not-found` with a failure saying one search went unanswered, never a
clean miss. 🔴 **This is the rule: every attempted search answered, not any.**
Restoring "one answered is enough" turns both red, and dropping the failure
from the below-the-floor return turns the second red. The gateway half is
[insights-run-failure-is-not-a-miss](aeo-backend:/qa/insights-run-orchestration.md).

### Check: resolution-adapters-refuse-a-non-results-page

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** each adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "returns null for a page that is not a results page", "returns null for a robot check, however Amazon-shaped it looks"; `test/adapter-newegg.spec.ts` — "returns null for markup carrying no state at all — not a results page"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts test/adapter-newegg.spec.ts -t "null"
```

**Expect**

`null`, never `[]`, for a body that is not a results page: Amazon for anything
without its results container (including a robot check in full Amazon chrome),
Newegg for anything without its embedded state. ⚠️ The robot check is
hand-built: none has been captured, because the proxy unblocks before it
answers. Removing either adapter's recognition turns its checks red.

### Check: resolution-amazon-refuses-a-truncated-or-unreadable-page

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** the Amazon adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "returns null for the real results page cut short after its container", "returns null when there are result cells and none of them parses", "returns null for a lone valid result cell with no results container"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "cut short|none of them parses|lone valid result cell"
```

**Expect**

`null` for the real results page cut 2,000 bytes after its container, which
carries the container and neither a readable cell nor Amazon's no-results
message; `null` for a page of result cells none of which can be read; and
`null` for one valid cell with no container, while the same cell inside the
container is read. Each of three mutations turns exactly one red: not requiring
the no-results message, returning the empty list when no cell parsed, and
dropping the container marker's closing quote.

### Check: resolution-real-no-results-page-is-a-miss

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** each adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "returns [] for Amazon's real no-results page", "returns candidates for Amazon's real results page — the CONTROL"; `test/adapter-newegg.spec.ts` — "keeps [] and null apart on the same real page — the CONTROL"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "real no-results page"
npx vitest run test/adapter-newegg.spec.ts -t "keeps \[\] and null apart"
```

**Expect**

`[]` for Amazon's real no-results page — captured 2026-10-22 through the live
proxy, `test/raw/amazon-search-no-results.html.gz`, carrying the results
container and Amazon's no-results widget — and for Newegg's committed
no-results page; 16 and 44 candidates on the real results pages. 🔑 **This is
the calibration.** A recogniser keyed on anything the no-results page lacks
returns `null` here and turns every genuine miss into an error; changing
Amazon's marker to the result-cell attribute turns this check red.

### Check: resolution-every-search-answered-is-a-clean-miss

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `resolveItem`
**Automated:** `test/resolve-outcomes.spec.ts` — "still reports a searched-and-found-nothing item as a clean miss", "is a clean miss below the floor when every search answered — the CONTROL"; `test/exit-criterion-53-rows.spec.ts`

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "searched-and-found-nothing|every search answered"
npx vitest run test/exit-criterion-53-rows.spec.ts
```

**Expect**

Every planned search answered with an empty results page gives `not-found`
with `failure` null and both counts 0; every search answered with only a
candidate below the floor gives the same. The 53-row replay keeps Newegg's
measured split row for row. ⚠️ **This is the control and stays green under
every mutation above.** `not_carried` is the signal the product sells, and a
fix that turned an answered miss into an error would destroy it.

### Check: resolution-unanswered-searches-are-counted

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `Resolution`, `runList`'s journal, `tallySearches` and the run's summary line
**Automated:** `test/resolve-outcomes.spec.ts` — "carries the counts on a finding too, so a run can report them"; `test/run.spec.ts` — "retries after the run an item whose every search went unanswered", "totals the run's unanswered searches for its summary line"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "carries the counts"
npx vitest run test/run.spec.ts -t "unanswered"
```

**Expect**

A finding whose first search was blocked carries `searchesNotResultsPage` 1.
A retried item keeps its first attempt's `searchesUnfetched`, and the journal
line carries both fields. The run's tally equals the searches the fetcher
refused, and the summary line reads `searches unanswered: N could not be
fetched, M came back as not a results page, across K item(s)`. 🔑 **M is the
figure the production verification reports**: searches answered by a page that
was not a results page. Not counting either kind turns these red.

### Check: resolution-unanswered-item-retried-after-the-run

**Requirement:** A search the retailer never answered is a failure, not a miss
**Surface:** `runList`
**Automated:** `test/run.spec.ts` — "retries after the run an item whose every search went unanswered"

**Do**

```bash
npx vitest run test/run.spec.ts -t "every search went unanswered"
```

Every search url fails on its first fetch and answers on its second.

**Expect**

The item settles `verified` with no failure: it was held back as a failure and
asked again after the run. Returning `failure: null` from the empty pool turns
this red, because the item then settles `not-found` on the first pass and is
never retried.

### Check: resolution-no-evidence-is-not-found

**Requirement:** A candidate with no part-number evidence is reported as nothing
**Surface:** `MIN_EVIDENCE_TO_REPORT` and `hasPartNumberEvidence`
**Automated:** `test/resolve-outcomes.spec.ts` — "not-found — a candidate with no part-number evidence is reported as nothing"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "no part-number evidence"
```

**Expect**

`not-found`, with no listing offered. 🔴 This is the guard that stopped the
handover reporting a **$3,727 server** as the match for a **$13 accessory** from
a junk inferred identity. Reporting nothing beats reporting something wrong,
because a wrong pairing is indistinguishable from a real one downstream.

---

### Check: resolution-floor-alone-is-insufficient

**Requirement:** A candidate with no part-number evidence is reported as nothing
**Surface:** `hasPartNumberEvidence` as a second condition
**Automated:** `test/resolve-outcomes.spec.ts` — "keeps the reporting floor above what a brand match alone can earn"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "reporting floor"
```

**Expect**

The arithmetic asserted: `brandMatch 6 + firstParty 3 + inStock 1` equals
`MIN_EVIDENCE_TO_REPORT` **exactly**. 🔴 **So the numeric floor was reachable
with no part-number evidence at all**, and the guard whose stated purpose is
"no model-level evidence, report nothing" reported same-brand in-stock listings.
Inherited from the handover, found by a check written about the *invariant*
rather than the behaviour. Raising the floor to 11 would fix this instance and
let the next weight change break it silently; requiring the evidence explicitly
cannot drift. Closing it moved 4 rows of the 53 from `probable` to `not-found`.

---

### Check: resolution-authority-beats-free

**Requirement:** What the item is comes from the most authoritative source available
**Surface:** `mergeIdentities`
**Automated:** `test/identity-merge.spec.ts` — "prefers the authoritative source over the free one"

**Do**

```bash
npx vitest run test/identity-merge.spec.ts
```

**Expect**

`63005` wins over `01043`. 🔴 **Both are 5-digit numerics, so nothing about the
answer's shape reveals which is right** — only its provenance does. The free
barcode derivation reproduces the client's published part number for 3 of the 4
numeric ones and gets the fourth wrong, so "it is free, try it first and stop"
would take a wrong identity while an authoritative one was one request away.

---

### Check: resolution-agreement-is-corroboration

**Requirement:** What the item is comes from the most authoritative source available
**Surface:** `ProductIdentity.corroboratedBy`
**Automated:** `test/identity-merge.spec.ts` — "records agreement between independent sources as corroboration"; `test/identity-real-pages.spec.ts` — "the free derivation agrees with only 3 of the 7"

**Do**

```bash
npx vitest run test/identity-real-pages.spec.ts
```

**Expect**

Agreement recorded, and the **3 of 7** count asserted against real published
part numbers. The count is asserted so that a change improving the derivation
forces the authority ordering to be reconsidered rather than drifting.

---

### Check: resolution-identity-carries-provenance

**Requirement:** What the item is comes from the most authoritative source available
**Surface:** `IdentityProvenance`
**Automated:** `test/exit-criterion-53-rows.spec.ts` — "records identity provenance on every resolution that has an identity"

**Do**

```bash
npx vitest run test/exit-criterion-53-rows.spec.ts -t "provenance"
```

**Expect**

Every identity names its source. 🔑 Not bookkeeping: an item paired through a
search-engine inference deserves different handling from one paired through the
client's own published part number, and the handover had no notion of provenance
at all, so nothing downstream could tell them apart.

---

### Check: resolution-wrong-product-page-refused

**Requirement:** What the item is comes from the most authoritative source available
**Surface:** the SKU check in `identityFromStructuredData`
**Automated:** `test/identity-from-structured-data.spec.ts` — "refuses a page whose Product is a DIFFERENT product"

**Do**

```bash
npx vitest run test/identity-from-structured-data.spec.ts -t "DIFFERENT product"
```

**Expect**

`null`. 🔴 A templated catalogue URL can land on a search page, a "similar
items" block, a redirect to a replacement, or a soft 404 returning 200 with some
other product's structured data. Reading that page's part number attaches a
confidently wrong identity, which becomes a wrong **match** — indistinguishable
from a real one. Returning `null` costs a fallback; guessing costs a false
pairing.

---

### Check: resolution-query-limits-are-configuration

**Requirement:** The retailer is never named above the adapter seam
**Surface:** `canQuery`, `QuerySupport`
**Automated:** `test/adapters-can-query.spec.ts`; `test/query-plan.spec.ts` — "never plans a query the retailer is known to refuse"

**Do**

```bash
npx vitest run test/adapters-can-query.spec.ts test/query-plan.spec.ts
```

**Expect**

Every barcode form refused locally, at 11, 12, 13 and 14 digits, without
spending a request to rediscover a known refusal. ⚠️ **A `null` limit means
unmeasured, never unlimited-and-verified** — a retailer nobody has probed must
not have a cap invented for it, because that would silently refuse queries it
can answer.

---

### Check: resolution-short-numeric-still-asked

**Requirement:** The retailer is never named above the adapter seam
**Surface:** `canQuery`
**Automated:** `test/adapters-can-query.spec.ts` — "allows a numeric part number at the measured boundary"

**Do**

```bash
npx vitest run test/adapters-can-query.spec.ts -t "measured boundary"
```

**Expect**

`2960703` is asked for. 🔑 The half of the rule easiest to lose: the naive
reading is "refuse numeric queries", which would refuse a real 7-digit model
number that **resolved one of the 22 verified rows**. The measured constraint is
a digit count — ten or more — not "numeric".

---

### Check: resolution-retailer-is-data-not-a-type

**Requirement:** The retailer is never named above the adapter seam
**Surface:** `RetailerAdapter.slug`
**Automated:** `test/adapter-newegg.spec.ts` — "names the retailer as data, not as a type"; `test/pages-at-once.spec.ts` — "names no retailer outside its own adapter and the slug map"

**Do**

```bash
grep -rnE "[\"'\`](newegg|amazon|bestbuy|bh|costco)[\"'\`]" src --include="*.ts" | grep -v "^src/adapters/"
npx vitest run test/adapter-newegg.spec.ts test/pages-at-once.spec.ts -t "names the retailer as data|names no retailer outside its own adapter"
```

**Expect**

The grep prints nothing: none of the five slugs appears as a string anywhere
outside `src/adapters/`, where each adapter states its own, once, as its `slug`.
`src/main.ts` maps the slugs to adapters by each adapter's own `slug` field, so
it names none. The spec does the same over every source file outside
`src/adapters/`, and also refuses any comparison against a slug, either way
round. A line comparing `slug === "costco"` added to `src/resolve.ts` turns it red. ⚠️
**Still the weakest check here** — it proves no other file names a retailer,
not that no other file behaves differently per retailer. A prose mention in a
comment (Costco's page sizes beside the response ceiling, say) is not a string
literal and passes, which is intended. The handover's seam typed the retailer as
`"autozone" | "newegg"`; a union is a code path per retailer, and the compiler
pointing at every `switch` that narrows on it feels like safety while being the
coupling the seam exists to remove.

---

### Check: resolution-first-party-probed-first

**Requirement:** A first-party listing is probed before a marketplace one
**Surface:** `probeOrder`
**Automated:** `test/resolve-outcomes.spec.ts` — "ranks a first-party listing above a marketplace one at equal evidence"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "first-party listing above"
```

**Expect**

The retailer's own listing first. A marketplace listing publishes the
**seller's** barcode — observed on a network-switch offer reporting an unrelated
one — so a first-party match is strong evidence and a marketplace mismatch is
weak.

---

### Check: resolution-seller-decides-first-party

**Requirement:** A first-party listing is probed before a marketplace one
**Surface:** `parseSearchResults` → `isFirstParty`
**Automated:** `test/adapter-newegg.spec.ts` — "calls a warehouse-shaped id with a named seller NOT first-party", "finds both kinds on one real page"

**Do**

```bash
npx vitest run test/adapter-newegg.spec.ts -t "named seller"
```

**Expect**

`isFirstParty: false` for a warehouse-shaped id carrying a named seller. 🔴
**Measured across 1,992 listings the two signals disagree on 358 (18%):** 288
warehouse-id-and-no-seller, **260 warehouse-id-with-a-seller**, 1,346
other-id-with-a-seller, 98 other-id-and-no-seller. The spike ranked on the id
shape alone and so labelled those 260 first-party. Whose barcode the page
carries follows the **seller**, not where the stock sits. A companion check
requires both kinds to appear on one real page, so a hardcoded value could not
pass.

---

### Check: resolution-run-resumes-without-spending

**Requirement:** A run survives being killed and re-buys nothing
**Surface:** `readJournal`, `runList`
**Automated:** `test/run.spec.ts` — "resumes from the journal and re-buys nothing"

**Do**

```bash
npx vitest run test/run.spec.ts -t "re-buys nothing"
```

**Expect**

The fetcher is asked for **nothing at all** — asserted as an empty request list,
not as a low count. A run killed at hour three must not restart at hour zero on
a list that costs money by the request.

---

### Check: resolution-truncated-journal-survives

**Requirement:** A run survives being killed and re-buys nothing
**Surface:** `readJournal`
**Automated:** `test/run.spec.ts` — "survives a truncated final journal line"

**Do**

```bash
npx vitest run test/run.spec.ts -t "truncated"
```

**Expect**

The complete lines are read and the partial one skipped. 🔴 A half-written final
line is **exactly** what a killed process leaves behind. Refusing to start costs
the whole run; skipping the line costs one re-resolution.

---

### Check: resolution-failure-is-not-a-miss

**Requirement:** A run survives being killed and re-buys nothing
**Surface:** `runList`'s catch, `Resolution.failure`
**Automated:** `test/run.spec.ts` — "records a pipeline failure as a failure, never as a clean miss"

**Do**

```bash
npx vitest run test/run.spec.ts -t "never as a clean miss"
```

**Expect**

A recorded failure with its reason. 🔴 Reporting "this retailer does not carry
it" for an item nobody managed to look up is the difference between a coverage
figure and a lie — and coverage is the number this whole product reports.

---

### Check: resolution-estimate-per-store

**Requirement:** What a run will cost is stated before it starts, and never as a price
**Surface:** `estimateRun`, and `requestsPerProduct` of each adapter
**Automated:** `test/cost-estimate.spec.ts`; `test/run.spec.ts` — "prices a list at its own store's figure"

**Do**

```bash
npx vitest run test/cost-estimate.spec.ts test/run.spec.ts -t "what a product costs|its own store"
```

**Expect**

All pass. Each store's figure is recomputed, to two decimals, from what one look-up asks for each
of 300 Micro Center products there (`test/fixtures/requests-per-product.json`: how many products
asked how many searches and pages, replayed from pages saved on 2026-12-25; 291 at Best Buy and
297 at B&H, whose other pages were not saved). None of those counts is past the store's limit
today, so a lowered limit reddens it. A raised one does not: replay the saved pages again.

⚠️ A mean of one look-up, not a ceiling: the second try of a failed item and a picture kept as
evidence come on top. One figure for every store, Newegg's, had Costco at seven times its cost.

---

### Check: resolution-estimate-zero-for-empty

**Requirement:** What a run will cost is stated before it starts, and never as a price
**Surface:** `estimateRun`
**Automated:** `test/run.spec.ts` — "estimates zero for an empty list rather than dividing by zero"

**Do**

```bash
npx vitest run test/run.spec.ts -t "empty list"
```

**Expect**

`{ requests: 0, usd: 0 }`. A `NaN` reaching a response renders as an empty cost
rather than as an error.

---

### Check: resolution-money-rate-is-unvalidated

**Requirement:** What a run will cost is stated before it starts, and never as a price
**Surface:** `COST.usdPer1000Requests`
**Automated:** `test/run.spec.ts` — "the money rate is the vendor's standard rate, as the gateway holds it"

**Do**

```bash
npx vitest run test/run.spec.ts -t "vendor's standard rate"
```

**Expect**

The rate is 1.5, the vendor's standard $1.50 per 1,000 requests, the same as
the gateway's `COST_CENTS_PER_1000_REQUESTS` of 150. ⚠️ **Not a behaviour check —
a tripwire.** The request *counts* are measured; the money is a list price, not
an invoice. If either side changes the rate this fails, and both change in the
same motion. The runtime's own startup log labels the figure `ESTIMATED` for
the same reason.

---

### Check: resolution-parses-real-pages

**Requirement:** The parsers work against the retailer's real markup
**Surface:** `parseSearchResults`, `parseProductPage`
**Automated:** `test/adapter-newegg.spec.ts` — the whole file, over 7 committed gzipped captures

**Do**

```bash
npx vitest run test/adapter-newegg.spec.ts
```

**Expect**

44 candidates off the most populated captured page, every one with an id, a
fetchable url and a title, and no duplicate ids. 🔑 **Real markup is the one
thing a hand-written fixture cannot honestly stand in for**, and 2.1 MB of it
compresses to 369 KB — small enough that there is no excuse for not committing
it. The raw 160 MB cache is not in git, and briefly disappearing from the machine
it lived on is exactly why these seven are.

---

### Check: resolution-empty-results-page-is-not-an-error

**Requirement:** The parsers work against the retailer's real markup
**Surface:** `parseSearchResults`
**Automated:** `test/adapter-newegg.spec.ts` — "returns [] for a page with state and no results, rather than throwing"

**Do**

```bash
npx vitest run test/adapter-newegg.spec.ts -t "no results"
```

**Expect**

`[]`, from a real captured page that carries the embedded state and no products.
🔴 **That is the majority case — 156 of 271 captured search pages.** Treating it
as a parse failure would turn the retailer's ordinary "nothing matched" into an
error on 58% of searches, and an error is a different outcome from a miss.

---

### Check: resolution-reads-genuine-ean13

**Requirement:** The parsers work against the retailer's real markup
**Surface:** `parseProductPage`
**Automated:** `test/adapter-newegg.spec.ts` — "reads a GENUINE EAN-13 — the retailer does publish them"

**Do**

```bash
npx vitest run test/adapter-newegg.spec.ts -t "GENUINE EAN-13"
```

**Expect**

`5028551561707` — 13 digits, no leading zero, so not a padded UPC-A. 🔑 **This
closed Phase CI-1's one open cross-row dependency.** The board recorded that
nobody had checked whether the retailer's barcode field carries EAN-13 for an
import product, and that if it did not, **1,081 of the client's 8,926 items
(12%) would be unverifiable by construction**. Measured across all 255 captured
product pages: **6 distinct genuine EAN-13s**, GS1 prefixes 502, 471, 426, 509
and 695 — all non-US, which is exactly the import case in question.

### Check: resolution-throttle-backs-off-longer

**Requirement:** An empty answer is waited out, not retried into
**Surface:** `LiveFetcher.fetch`
**Automated:** test/throttle-backoff.spec.ts

**Do**

Answer every attempt with a 200 and an empty body; record the durations the
fetcher sleeps for.

**Expect**

`[5000, 10000]` — fifteen seconds in total, which is what recovered the measured
case. The old schedule was `[1000, 2000]`.

⚠️ **The check measures the WAITS, not that a retry happened.** A check asserting
only "it retried" passes against the code that shipped.

### Check: resolution-ordinary-failure-keeps-short-backoff

**Requirement:** An ordinary failure keeps its short backoff
**Surface:** `LiveFetcher.fetch`
**Automated:** test/throttle-backoff.spec.ts

**Do**

Answer every attempt with a 5xx and record the sleeps.

**Expect**

`[1000, 2000]`, under five seconds in total.

🔑 **The control, and it is as load-bearing as the check above.** A fix that made
every retry slow would satisfy the throttle check and make every transient error
cost fifteen seconds.

### Check: resolution-recovered-throttle-counts-every-attempt

**Requirement:** A throttle that yields is counted as every attempt it took
**Surface:** `LiveFetcher.fetch`
**Automated:** `test/throttle-backoff.spec.ts` — "recovers when a later attempt answers, and is charged for both attempts"

**Do**

```bash
npx vitest run test/throttle-backoff.spec.ts -t "charged for both attempts"
```

**Expect**

The page is returned, `liveRequestCount` is 2, the result's `attempts` is 2,
`pagesDelivered` is 1, `throttleCount` is 0, and exactly one throttle backoff
was waited. ⚠️ This check was `resolution-recovered-throttle-costs-one-request`
and asserted a count of 1 until 2026-11-11, when every attempt sent began to
count (`resolution-counts-every-attempt`). The empty 200 was a request the
vendor was asked for.

### Check: resolution-throttles-counted-apart

**Requirement:** A run says how many of its failures were throttles
**Surface:** `LiveFetcher`
**Automated:** test/throttle-backoff.spec.ts

**Do**

Exhaust the attempts once against an empty 200 and once against a 503.

**Expect**

Both raise `FetchFailed` and both increment `failureCount`; only the empty one
increments `throttleCount`.

🔑 A run reporting `failures: 16` says something went wrong. One reporting
`16 throttled` says what to change.

### Check: resolution-failed-item-retried-after-the-run

**Requirement:** An item whose pipeline failed is tried once more
**Surface:** `runList`
**Automated:** test/request-attribution.spec.ts

**Do**

Resolve items against a fetcher that refuses each product probe its first
attempt and answers thereafter.

**Expect**

Every item settles with no failure, and each is reported exactly once.

### Check: resolution-retry-asks-an-unread-page-again

**Requirement:** A page that could not be read is asked for again, never re-read from the disk
**Surface:** `runList`, `resolveItem` and `LiveFetcher` with a real disk cache
**Automated:** `test/a-retry-asks-again.spec.ts` — "a search first answered with B&H's home page is sent again, and resolves", "a product page first answered with the home page is sent again, the good search is not", "an identity page that said nothing is sent again, one that did is not", "still retries once only: a page never read is asked twice, and the item fails", "a page saying the item is no longer sold is an answer: kept, not bought again"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts -t "asked again by the retry"
```

**Expect**

Five pass. B&H's real home page answers the first request and its real results
page the second: the run sends both, charges both to the item, and verifies it.
Pages that were read are requested once. 🔴 Mutation: caching every body sends
one request and files the item as an error.

---

### Check: resolution-amazon-robot-check-is-asked-again

**Requirement:** A page that could not be read is asked for again, never re-read from the disk
**Surface:** the Amazon adapter's `parseProductPage`, `runList` with a real `LiveFetcher`
**Automated:** `test/a-retry-asks-again.spec.ts` — "an Amazon page that is not a product page"; `test/amazon-reads-the-model-number-on-its-page.spec.ts` — "is not read out of %s, which is no product page"; `test/adapter-amazon.spec.ts` — "reads a page cut short after its title as no page, for a run and a daily read"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts test/amazon-reads-the-model-number-on-its-page.spec.ts test/adapter-amazon.spec.ts -t "an Amazon page that is not a product page|no product page|cut short after its title"
```

**Expect**

Nine pass. A robot check over 2,000 bytes, and a page cut short before its title or
after it, are each asked for again, and the real page that follows proves the item.
A product page is bought once. A daily read of a page cut short answers
`not-a-product-page`. 🔴 Mutations: without the title test, or without the test that
the page ends after its title, checks turn red; taking any `</html>` on the page for
its end is caught by a real page, whose scripts hold two before the title.

---

### Check: resolution-newegg-block-page-is-asked-again

**Requirement:** A page that could not be read is asked for again, never re-read from the disk
**Surface:** the Newegg adapter's `parseProductPage`, `runList` with a real `LiveFetcher`
**Automated:** `test/a-retry-asks-again.spec.ts` — "a Newegg page that is not a product page"; `test/adapter-newegg.spec.ts` — "reads a page with no barcode field at all as no product page", "reports an EMPTY barcode as null, not as an empty string", "a field holding no text is a page with no barcode"; `test/evidence-from-the-page.spec.ts` — "Newegg's page parse states no price and no stock on any committed product page"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts test/adapter-newegg.spec.ts test/evidence-from-the-page.spec.ts -t "a Newegg page that is not a product page|no barcode field at all|EMPTY barcode|holding no text|any committed product page"
```

**Expect**

Seven pass. A block page over 2,000 bytes is asked for again and the real page
proves the item; blocked on both tries, the item is a failure. All 259 committed
product pages are read as product pages, the 91 with an empty barcode among them,
and one of those is bought once. 🔴 Mutation: without the field test the block page
is kept, and the item is sent to a person as publishing no barcode.

---

### Check: resolution-cache-keeps-only-read-pages

**Requirement:** A page that could not be read is asked for again, never re-read from the disk
**Surface:** `LiveFetcher.fetch`, `RequestMeter.fetch`
**Automated:** `test/a-retry-asks-again.spec.ts` — "serves a good page without buying it twice, through a meter too", "returns an unreadable page and asks again next time, each ask metered", "never serves an unreadable page an earlier container left on the disk", "two items asking at once: the unreadable answer never replaces the good one", "a reader that throws costs the cache entry, never a second request"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts -t "keeps only a page its caller could read"
```

**Expect**

Five pass. A good page is bought once; an unreadable one is returned, metered and
asked for again, even where it was already on the disk; of two answers to one url
arriving together, the readable one is what the cache holds. 🔴 Mutations:
writing without the test, serving without it, and a meter that drops the
argument each redden a named test.

---

### Check: resolution-index-asked-again-when-unread

**Requirement:** A page that could not be read is asked for again, never re-read from the disk
**Surface:** `createIndexCache` over `LiveFetcher`
**Automated:** `test/a-retry-asks-again.spec.ts` — "the list came back as another page", "a product file came back as another page", "a product file came back cut short"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts -t "product index read badly"
```

**Expect**

Three pass. After the failure is forgotten, the bad file is requested again and the
index is read; a file that was good is not bought twice. A file cut short still
parses, so it is told by the index holding too few products.

---

### Check: resolution-retry-runs-one-at-a-time

**Requirement:** The retry does not recreate the throttle
**Surface:** `runList`
**Automated:** test/request-attribution.spec.ts

**Do**

Defer six items from a run at concurrency 3 and record the number of fetches in
flight whenever a search-engine url is fetched for the second time.

**Expect**

Never more than one.

🔴 **This check exists because a mutation reported GREEN, twice.** Running the
retry at full concurrency passed every other check. And the first version of this
one was itself vacuous: the fake failed the product probe **by url**, and every
item here derives the same identity and so shares one product url — so only the
first item failed, one item was deferred, and a serial retry was guaranteed
whatever the code did. It fails the product probe by count now, and asserts that
more than one item really was deferred.

### Check: resolution-retry-charges-both-attempts

**Requirement:** A retried item is charged for both attempts
**Surface:** `runList`
**Automated:** test/request-attribution.spec.ts

**Do**

Resolve one item that fails once and succeeds on the retry; compare its
`requests` against the fetcher's own count.

**Expect**

They agree. 🔴 A retry's meter starts at zero, so settling on it alone drops the
first attempt's spend — the vanishing-spend defect the per-item meter exists to
remove, reintroduced by the retry. An existing check caught exactly that.

### Check: resolution-retry-happens-once-only

**Requirement:** An item that fails twice is settled, not retried for ever
**Surface:** `runList`
**Automated:** test/request-attribution.spec.ts

**Do**

Resolve items against a fetcher that never answers the product probe.

**Expect**

Each settles with a failure, and the total charged equals what the fetcher sold.

## Amazon

Added 2026-10-22. Every check below runs against the committed Amazon pages in
`test/raw/` or a fake retailer, so none needs a key, a network or a card.

### Check: resolution-amazon-reads-the-gtin-label

**Requirement:** Amazon's barcode is read under whichever label it publishes it
**Surface:** the Amazon adapter's `parseProductPage`
**Automated:** `test/adapter-amazon.spec.ts` — "extracts the barcode published under a spelled-out GTIN label"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "spelled-out GTIN label"
```

**Expect**

`04713294232687`, read from the real product page's "Global Trade
Identification Number" row. Dropping that label from the accepted set turns it
red.

### Check: resolution-amazon-reads-both-table-markups

**Requirement:** Amazon's barcode is read under whichever label it publishes it
**Surface:** the Amazon adapter's `parseProductPage`
**Automated:** `test/adapter-amazon.spec.ts` — "reads the details table whose labels are td row headers", "never gives a barcode row the value of the row after it"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "td row headers|row after it"
```

**Expect**

The UPC and the part number, from rows copied from a page served on 2026-12-23.
Reading only `<th>` labels turns it red. A barcode row with no readable value
gives no barcode, never the next row's; letting a label reach past its row turns
that red.

### Check: resolution-amazon-ignores-incidental-upc

**Requirement:** Amazon's barcode is read under whichever label it publishes it
**Surface:** the Amazon adapter's `parseProductPage`
**Automated:** `test/adapter-amazon.spec.ts` — "returns nothing from the sixteen incidental UPC strings on that page"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "incidental UPC"
```

**Expect**

The page carries at least sixteen `upc` strings, and the barcode read is not one
of them. A mutation taking the first `upc`-bearing string on the page turns it
red. ⚠️ It also turns red when the GTIN label is dropped, because it then reads
no barcode at all, so it is not isolated from the check above.

### Check: resolution-amazon-no-barcode-row-is-none

**Requirement:** Amazon's barcode is read under whichever label it publishes it
**Surface:** the Amazon adapter's `parseProductPage`
**Automated:** `test/adapter-amazon.spec.ts` — "reports no barcode for a details table that publishes none"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "publishes none"
```

**Expect**

`barcode` is `null` and `additionalBarcodes` is empty, which is what makes the
item `unverifiable` rather than mismatched (`resolution-empty-barcode-is-unverifiable`).
Reporting an empty string instead turns it red.

### Check: resolution-amazon-splits-a-two-barcode-field

**Requirement:** A field holding two barcodes verifies on either
**Surface:** the Amazon adapter's `parseProductPage`
**Automated:** `test/adapter-amazon.spec.ts` — "splits a field holding more than one barcode"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "more than one barcode"
```

**Expect**

`812348010548` as the barcode and `["191120055664"]` as the additional ones. Not
splitting on whitespace turns it red.

### Check: resolution-verifies-on-a-second-barcode

**Requirement:** A field holding two barcodes verifies on either
**Surface:** `resolveItem`'s probe loop
**Automated:** `test/resolve-outcomes.spec.ts` — "verified — the agreeing barcode is the SECOND value in the field"

**Do**

```bash
npx vitest run test/resolve-outcomes.spec.ts -t "SECOND value"
```

**Expect**

`verified`, with the evidence naming `812348010548`, the value that agreed, not
the field's first token. Two mutations turn it red: comparing only the primary
barcode, and naming the first token as the evidence.

### Check: resolution-amazon-offered-price-on-a-real-page

**Requirement:** The offered price is reported, never the struck-through list price
**Surface:** the Amazon adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "takes the offered price, not the struck-through list price", "prices every listing on this page — the CONTROL for the price checks"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "price"
```

**Expect**

`11999` for the discounted real listing, never `12999`, and every listing on the
page priced. Reading the struck-through span turns both red.

### Check: resolution-amazon-price-by-markup-not-order

**Requirement:** The offered price is reported, never the struck-through list price
**Surface:** the Amazon adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "chooses by markup, not by order — list price first still yields the offered one"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "by markup, not by order"
```

**Expect**

`11999` when the struck-through `$129.99` comes first in the cell. 🔑 **This is
the check that earns the tight pattern.** On the real page the offered price
happens to come first, so loosening the pattern to any `a-price` span leaves the
real-page check green and turns only this one red.

### Check: resolution-amazon-claims-no-model-or-seller

**Requirement:** What Amazon does not state is not invented
**Surface:** the Amazon adapter's `parseSearchResults`
**Automated:** `test/adapter-amazon.spec.ts` — "claims no model and no first-party status, because Amazon states neither"

**Do**

```bash
npx vitest run test/adapter-amazon.spec.ts -t "claims no model"
```

**Expect**

`model`, `isFirstParty` and `sellerName` are `null` for all 16 real results.
Assuming first-party turns it red. That a guessed brand never decides a pairing
is `resolution-floor-alone-is-insufficient`: brand, first-party and stock
together reach the reporting floor and are still refused without part-number
evidence.

## Best Buy, B&H and Costco

Added 2026-11-11. Every automated check below runs against the committed
Best Buy, B&H and Costco pages in `test/raw/` and the 20-row corpora in
`test/corpus/`, or a fake retailer, so none needs a key, a network or a card.
Pages marked SYNTHETIC in a test name are real pages with one value spliced in,
for a case no capture shows; the test says so.

🔑 **The three Manual checks are the live half of the investigation's
reproduction**: the same 20 rows through the real gateway, queue and runtime
container on the local stack, against Bright Data. They cost real requests, and
each run is capped. The offline checks prove the pipeline reproduces the
investigation on the pages it captured; only the live run proves the
competitor still answers the way those pages say.

---

### Check: resolution-bestbuy-reproduces-the-investigation

**Requirement:** The platform reproduces the investigation
**Surface:** `resolveItem` with the Best Buy adapter over `ReplayFetcher`
**Automated:** `test/exit-criterion-bestbuy-20-rows.spec.ts`

**Do**

```bash
npx vitest run test/exit-criterion-bestbuy-20-rows.spec.ts
```

**Expect**

25 tests pass, and the summary line reads `verified 11 vs the investigation's
11`. Each of the 11 rows the investigation verified is verified on the same
Best Buy SKU, row by row. Each of the other 9 is replayed as far as its barcode
search, which Best Buy answered with nothing, and must then ask for the
identity lookup and nothing else, for the named reason that no identity page
for those barcodes was captured. No row is verified without a barcode that
agrees, every page of the corpus is used, and nothing is spent. 🔴 Any other
disagreement fails the row's own test.

---

### Check: resolution-bh-reproduces-the-investigation

**Requirement:** The platform reproduces the investigation
**Surface:** `resolveItem` with the B&H adapter over `ReplayFetcher`
**Automated:** `test/exit-criterion-bh-20-rows.spec.ts`

**Do**

```bash
npx vitest run test/exit-criterion-bh-20-rows.spec.ts
```

**Expect**

28 tests pass, and the summary line reads `verified 8 vs the investigation's
8`. Each row reaches the outcome the investigation recorded: 8 verified by UPC,
3 discontinued listings to a person, 9 not found. 🔴 The CONTROL replays the
same rows with barcode search switched off and reproduces none of them, so the
pass is the barcode-first rule's, not the corpus's.

---

### Check: resolution-costco-reproduces-the-investigation

**Requirement:** The platform reproduces the investigation
**Surface:** `runList` and `resolveItem` with the Costco adapter over `ReplayFetcher`
**Automated:** `test/exit-criterion-costco-20-rows.spec.ts`

**Do**

```bash
npx vitest run test/exit-criterion-costco-20-rows.spec.ts
```

**Expect**

30 tests pass. Each of the 20 rows is not found, looked up in the product list
by its brand, with 0 failures, as the investigation found. The 21st row, the
AirPods, is verified on `195949689604` at `$99.97`, stock unknown, sold by
Costco. Costco's search is never asked. Run as one list at four pages at once,
the product index is read once and every row gets its outcome. 🔴 The CONTROL,
which takes candidates only from names that lead with the brand, never finds
the AirPods, so the product-line rule is what finds them.

---

### Check: resolution-bestbuy-reproduces-the-investigation-live

**Requirement:** The platform reproduces the investigation
**Surface:** the gateway, the local queue and the runtime container, against Best Buy through Bright Data
**Automated:** Manual

**Do**

Follow [the local end-to-end playbook](aeo-backend:/playbooks/competitor-insights-end-to-end-locally.md),
tier 4, on the `docker-desktop` context. Upload the 20 shared Micro Center rows
as a list against Best Buy, start a run, and delete its Job if it passes 200
requests. Then run a 1-row list holding Kensington `K72337US`
(`085896723370`), with its part number and brand.

**Expect**

On the 20-row list, 10 rows are verified, and every other row is in review,
not found, or failed with a reason. The investigation's 11th, Kensington
`K72337US`, is verified in the 1-row run once the client's part number reaches
the runtime. Without it the runtime derives `KMW72337` from elsewhere and does
not find the listing. That is the row
`resolution-client-part-number-asked-first` pins offline. Logs show at most 4
pages in flight.

---

### Check: resolution-bh-reproduces-the-investigation-live

**Requirement:** The platform reproduces the investigation
**Surface:** the gateway, the local queue and the runtime container, against B&H through Bright Data
**Automated:** Manual

**Do**

Follow [the local end-to-end playbook](aeo-backend:/playbooks/competitor-insights-end-to-end-locally.md),
tier 4, on the `docker-desktop` context. Upload the 20 shared Micro Center rows
as a list against B&H, start a run, and delete its Job if it passes 150
requests.

**Expect**

8 verified, 3 discontinued listings in review with the reason "discontinued at
B&H, no UPC published", 8 not carried, and 1 failure on a search B&H did not
answer. The failure is filed as an error, never as not carried. That matches
the investigation's 8 verified and 3 discontinued, and the one failure is a
search nobody answered, not a row the pipeline lost.

---

### Check: resolution-costco-reproduces-the-investigation-live

**Requirement:** The platform reproduces the investigation
**Surface:** the gateway, the local queue and the runtime container, against Costco through Bright Data
**Automated:** Manual

**Do**

Follow [the local end-to-end playbook](aeo-backend:/playbooks/competitor-insights-end-to-end-locally.md),
tier 4, on the `docker-desktop` context. Upload the 20 shared Micro Center rows
plus the AirPods row (UPC `195949689604`, Micro Center SKU `757427`) as a list
against Costco, start a run, and delete its Job if it passes 120 requests.

**Expect**

The 20 shared rows are not carried, with 0 failures, and the AirPods row is
verified on `195949689604` at `$99.97`, stock unknown. Costco's product list is
read once for the run: its sitemap index, then each product file it names, one
request each. No search page is requested. Logs show at most 4 pages in flight.

Measured 2026-11-11 on runtime `237f240` through the local portal: 21 items,
1 verified (AirPods, Costco item 4000308504, $99.97 against Micro Center's
$129.99, stock unknown, sold by Costco), 20 not carried, 0 failures, 6 requests
sent and 4 delivered, "pages at once: 4".

---

### Check: resolution-bestbuy-proves-by-published-barcode

**Requirement:** A pairing is proven by the competitor's own barcode
**Surface:** `resolveItem` with the Best Buy adapter
**Automated:** `test/adapter-bestbuy.spec.ts` — "verifies on the UPC the page publishes — M310, 097855066237 — in two requests"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "verifies on the UPC the page publishes"
```

**Expect**

`verified` on SKU `1297054`, with `retailerBarcode` `097855066237` as Best Buy
published it, first party, sold by Best Buy, at `1699` cents. Exactly two pages
are asked, the barcode search and the product page, and no identity is
established, because the barcode search found the listing.

---

### Check: resolution-bh-proves-by-published-barcode

**Requirement:** A pairing is proven by the competitor's own barcode
**Surface:** `resolveItem` with the B&H adapter
**Automated:** `test/adapter-bh.spec.ts` — "verifies the M310 on 097855066237: one search, one page, no identity bought"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "verifies the M310 on 097855066237"
```

**Expect**

`verified`, with the barcode as B&H published it, after one search and one
product page, and no identity lookup bought.

---

### Check: resolution-costco-proves-by-published-barcode

**Requirement:** A pairing is proven by the competitor's own barcode
**Surface:** `resolveItem` with the Costco adapter over the AirPods row
**Automated:** `test/exit-criterion-costco-20-rows.spec.ts` — "verifies the AirPods at $99.97 by its UPC, stock unknown, sold by Costco"

**Do**

```bash
npx vitest run test/exit-criterion-costco-20-rows.spec.ts -t "verifies the AirPods at"
```

**Expect**

`verified`, with `retailerBarcode` `195949689604` as Costco's page states it,
price `9997`, `inStock` `null`, sold by Costco.

---

### Check: resolution-bestbuy-several-barcodes-verify

**Requirement:** A page publishing several barcodes still proves the pairing
**Surface:** the Best Buy adapter's `parseProductPage`, and `resolveItem`
**Automated:** `test/adapter-bestbuy.spec.ts` — "several barcodes: every value of a field, the first as barcode (spliced, not seen live)", "several barcodes verify on the value that agrees (spliced, not seen live)"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "several barcodes"
```

**Expect**

Both pass: the parse publishes every value of the field, the first as
`barcode` and the rest as `additionalBarcodes`, and the item verifies on the
value that agrees, not the first. ⚠️ **Best Buy has no multi-barcode page in
the captures**; the page is a real one with a second value spliced in, and the
test names say so.

---

### Check: resolution-bh-several-barcodes-verify

**Requirement:** A page publishing several barcodes still proves the pairing
**Surface:** the B&H adapter's `parseProductPage`, and `resolveItem`
**Automated:** `test/adapter-bh.spec.ts` — "publishes every UPC it states for its own item (SYNTHETIC: a second value)", "verifies on any of several UPCs the page states (SYNTHETIC: a second value)"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "a second value"
```

**Expect**

Both pass: every UPC the page states for its own item is published, once each,
and the item verifies on whichever one agrees. A kit's component UPCs are not
among them (`resolution-bh-component-upc-never-matches`).

---

### Check: resolution-costco-several-barcodes-verify

**Requirement:** A page publishing several barcodes still proves the pairing
**Surface:** the Costco adapter's `parseProductPage`, and `resolveItem`'s probe loop
**Automated:** `test/adapter-costco.spec.ts` — "SYNTHETIC: every item's UPC, items first, the parent's last"; `test/resolve-outcomes.spec.ts` — "verified — the agreeing barcode is the SECOND value in the field"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts test/resolve-outcomes.spec.ts -t "every item's UPC, items first|SECOND value"
```

**Expect**

Both pass: a Costco page selling several items publishes every item's UPC,
the items' first and the parent's last, and the probe loop verifies on a value
that is not the first. 🔴 The parent's UPC is last because it can be one of
Costco's own numbers, which never verify (`resolution-costco-own-numbers-never-verify`).

---

### Check: resolution-bestbuy-refusal-is-a-failure

**Requirement:** A refused search is a failure, not a miss
**Surface:** the Best Buy adapter's `parseSearchResults`, and `resolveItem`
**Automated:** `test/adapter-bestbuy.spec.ts` — "a vendor refusal is a failure, not a miss", "an empty body is a failure, not a miss", "an empty body, a vendor refusal or a product page is not a results page"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "is a failure, not a miss|is not a results page"
```

**Expect**

Three pass. A vendor refusal, an empty body and a product page each parse to
`null`, never `[]`. Resolved, a refused or empty search leaves the item
`not-found` with a non-null `failure` and the unanswered search counted, which
the gateway records as an error, never as not carried.

---

### Check: resolution-bh-refusal-is-a-failure

**Requirement:** A refused search is a failure, not a miss
**Surface:** the B&H adapter's `parseSearchResults`, and `resolveItem`
**Automated:** `test/adapter-bh.spec.ts` — "a refused search is a failure, never a miss", "a body that is not a results page is null, never []", "a card whose fields moved is null, not an empty answer"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "refused search is a failure|not a results page is null|fields moved is null"
```

**Expect**

Three pass. A body that is not a results page, and a results page whose cards
can no longer be read, both parse to `null`. Resolved, a refused search leaves
a non-null `failure`, never a clean miss.

---

### Check: resolution-costco-refusal-is-a-failure

**Requirement:** A refused search is a failure, not a miss
**Surface:** `IndexCache` and `resolveItem` with a product index; the Costco adapter's `parseSearchResults`
**Automated:** `test/product-index.spec.ts` — "a failed fetch of the list fails every item, with the reason", "a failed product file fails every item too"; `test/adapter-costco.spec.ts` — "a search page is a shell: nobody answered, never 'not carried'"

**Do**

```bash
npx vitest run test/product-index.spec.ts test/adapter-costco.spec.ts -t "fails every item|search page is a shell"
```

**Expect**

Three pass. A product list that could not be fetched, at the list or at any of
its product files, makes every item a failure with the reason, never a miss.
Costco's search page, an empty shell, parses to `null`, an answer nobody gave.

---

### Check: resolution-bestbuy-no-results-is-a-miss

**Requirement:** A search the competitor answers with nothing is a miss
**Surface:** the Best Buy adapter's `parseSearchResults`, and `resolveItem`
**Automated:** `test/adapter-bestbuy.spec.ts` — "search-empty-63005 is a miss: an answered page with nothing on it", "search-empty-63005 is a miss: every search answered with nothing"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "search-empty-63005"
```

**Expect**

Two pass. Best Buy's real no-results page parses to `[]`, and an item every
search of which was answered that way is `not-found` with no `failure`, its
searches listed.

---

### Check: resolution-bh-no-results-is-a-miss

**Requirement:** A search the competitor answers with nothing is a miss
**Surface:** the B&H adapter's `parseSearchResults`, and `resolveItem`
**Automated:** `test/adapter-bh.spec.ts` — "an explicit no-results page is [] — answered, with nothing on it", "search-no-results-cf-08lb is a miss: every search answered, nothing carried"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "explicit no-results page|search-no-results-cf-08lb"
```

**Expect**

Two pass. B&H's real no-results page parses to `[]`, and an item whose every
search was answered that way is `not-found` with no `failure`.

---

### Check: resolution-costco-no-results-is-a-miss

**Requirement:** A search the competitor answers with nothing is a miss
**Surface:** `resolveItem` with a product index
**Automated:** `test/product-index.spec.ts` — "an item whose brand the index does not carry is a clean miss"; `test/exit-criterion-costco-20-rows.spec.ts` — "0 failures: every miss is a lookup the index answered"

**Do**

```bash
npx vitest run test/product-index.spec.ts test/exit-criterion-costco-20-rows.spec.ts -t "does not carry is a clean miss|every miss is a lookup the index answered"
```

**Expect**

Two pass. An item whose brand the product list does not carry is `not-found`
with no `failure`, its lookup recorded as `index:<brand>`; and on the 20 real
rows every miss is such a lookup, with 0 failures.

---

### Check: resolution-bestbuy-no-barcode-goes-to-a-person

**Requirement:** A candidate without a barcode match goes to a person
**Surface:** `resolveItem` with the Best Buy adapter
**Automated:** `test/adapter-bestbuy.spec.ts` — "removing the UPC makes it unverifiable, never verified or a mismatch"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "removing the UPC makes it unverifiable"
```

**Expect**

The M310's real page with its UPC removed from all three places makes the item
`unverifiable` on SKU `1297054`, with no retailer barcode: in review, never
verified and never a mismatch.

---

### Check: resolution-bh-no-barcode-goes-to-a-person

**Requirement:** A candidate without a barcode match goes to a person
**Surface:** `resolveItem` with the B&H adapter over the 20-row corpus
**Automated:** `test/exit-criterion-bh-20-rows.spec.ts` — "the 3 discontinued listings go to a person, with the reason"

**Do**

```bash
npx vitest run test/exit-criterion-bh-20-rows.spec.ts -t "3 discontinued listings go to a person"
```

**Expect**

The three real rows whose B&H listing has the right MFR # and brand and
publishes no UPC (Sabrent `CRW-UINB`, Kensington `K72337US`, Logitech
`980-000402`) are each `unverifiable` with the discontinued reason, and none is
verified or not found.

---

### Check: resolution-costco-no-barcode-goes-to-a-person

**Requirement:** A candidate without a barcode match goes to a person
**Surface:** `resolveItem` with a product index
**Automated:** `test/index-candidate-goes-to-a-person.spec.ts`

**Do**

```bash
npx vitest run test/index-candidate-goes-to-a-person.spec.ts
```

**Expect**

Four pass. A Costco candidate matched by its name whose page publishes no UPC
goes to a person as `unverifiable`, never `not-found`. 🔴 A candidate whose page
states a UPC that disagrees is never `unconfirmed`: an index match carries no
model, so a disagreeing barcode means another product, not a lead. The CONTROL
verifies the same candidate once its UPC is on the page.

---

### Check: resolution-barcode-searched-first-where-answered

**Requirement:** A competitor that answers a barcode search is asked the barcode first
**Surface:** `planQueries`, `barcodeQuery`, and each adapter's `querySupport`
**Automated:** `test/barcode-first.spec.ts` — "true puts the barcode first, then the plan it always had", "pads the core to 12 digits", "pads to 13 when the core is longer than 12"; `test/adapter-bestbuy.spec.ts`, `test/adapter-bh.spec.ts` — "asks the barcode first, and …"

**Do**

```bash
npx vitest run test/barcode-first.spec.ts test/adapter-bestbuy.spec.ts test/adapter-bh.spec.ts -t "puts the barcode first|asks the barcode first, and|pads"
```

**Expect**

Five pass. With `barcodeIsSearchable` true the plan's first query is the
barcode, its core zero-padded to 12 digits, or to 13 when the core is longer,
followed by the plan it always had. Best Buy and B&H both state true, and no
digit cap refuses the barcode at either.

---

### Check: resolution-barcode-hit-buys-no-identity

**Requirement:** A competitor that answers a barcode search is asked the barcode first
**Surface:** `resolveItem`'s barcode stage
**Automated:** `test/barcode-first.spec.ts` — "a hit fetches no identity page"; `test/barcode-stage-allowance.spec.ts` — "CONTROL: a barcode hit still verifies in the barcode stage, before identity"

**Do**

```bash
npx vitest run test/barcode-first.spec.ts test/barcode-stage-allowance.spec.ts -t "a hit fetches no identity page|barcode hit still verifies"
```

**Expect**

Two pass. A barcode search whose result verifies settles the item with no
client-catalogue page and no search-engine lookup asked, and `identity` is
`null`.

---

### Check: resolution-barcode-lookalike-is-never-opened

**Requirement:** A competitor that answers a barcode search is asked the barcode first
**Surface:** `resolveItem`'s barcode stage
**Automated:** `test/barcode-stage-allowance.spec.ts` — "never opens a result the retailer marked as a look-alike of the barcode", "opens at most two of the barcode's results, and leaves the item's own best a page", "is one page fewer than the look-up has"

**Do**

```bash
npx vitest run test/barcode-stage-allowance.spec.ts -t "look-alike of the barcode|opens at most two|is one page fewer"
```

**Expect**

Three pass. A barcode result the competitor marks as only partly matching is
never opened, and the barcode stage opens at most two results, leaving the item a
page of the look-up's three. Measured at B&H: a barcode
it matches nothing of comes back as 28 screen kits marked partial.

---

### Check: resolution-barcode-miss-carries-on

**Requirement:** A competitor that answers a barcode search is asked the barcode first
**Surface:** `resolveItem`, `planQueries`
**Automated:** `test/barcode-first.spec.ts` — "a miss carries its pool and probes into the normal path, buying nothing twice", "the barcode takes none of the plan's six slots (review finding 11)", "the barcode stage spends two of the look-up's three pages at most"

**Do**

```bash
npx vitest run test/barcode-first.spec.ts -t "carries its pool and probes|takes none of the plan's six slots|spends two of the look-up"
```

**Expect**

Three pass. After a barcode search that verifies nothing, its candidates and
its answered or unanswered tally carry into the part-number path, the barcode
is not asked again, no page it already read is bought twice, and the part-number
plan keeps all six of its queries.

---

### Check: resolution-amazon-asked-the-barcode-first

**Requirement:** Amazon is asked the barcode first, and its unrelated answers prove nothing
**Surface:** the Amazon adapter's `querySupport`, `resolveItem`'s barcode stage
**Automated:** `test/amazon-is-asked-the-barcode-first.spec.ts` — "proves the 265KF with one search and one page, and identifies nothing", "goes on to the part number when Amazon has no result for the barcode"

**Do**

```bash
npx vitest run test/amazon-is-asked-the-barcode-first.spec.ts -t "Amazon is asked the barcode first"
```

**Expect**

Two pass. Over Amazon's real answer to `735858550444` and the real page of the
listing it returns (`B0DFK2WHF8`), exactly two pages are asked for and the item
is `verified` on the barcode that page states. With no result for the barcode,
the part number is asked next. 🔴 Mutation: `barcodeIsSearchable: false` turns
both red.

---

### Check: resolution-amazon-unrelated-barcode-answers-prove-nothing

**Requirement:** Amazon is asked the barcode first, and its unrelated answers prove nothing
**Surface:** `QuerySupport.barcodeAnswersMayBeUnrelated`, `setAside` in `resolveItem`
**Automated:** `test/amazon-is-asked-the-barcode-first.spec.ts` — "a barcode Amazon answers with 48 unrelated listings"

**Do**

```bash
npx vitest run test/amazon-is-asked-the-barcode-first.spec.ts -t "48 unrelated listings"
```

**Expect**

Eight pass. With 48 unrelated listings for the barcode, exactly two of their pages
are opened, and the item is a clean miss with no match and no alternatives,
whether those pages publish another barcode or none. A listing the part-number
search finds, its title naming neither brand nor part number, is opened and
proven. One that names the part and disagrees is the proposal. The bare part
number is still asked after a brand-scoped search that returned 16 others. One
of the 48 that a later search returns too can be proven, and one whose card or
page names the part number goes to a person. 🔴 Mutation: without the adapter's
flag six turn red.

---

### Check: resolution-barcode-hit-is-evidence-where-look-alikes-are-marked

**Requirement:** Amazon is asked the barcode first, and its unrelated answers prove nothing
**Surface:** `resolveItem` with the Best Buy adapter's `querySupport`
**Automated:** `test/amazon-is-asked-the-barcode-first.spec.ts` — "sends the barcode's own listing to a person, never a sibling whose barcode disagrees"

**Do**

```bash
npx vitest run test/amazon-is-asked-the-barcode-first.spec.ts -t "never a sibling whose barcode disagrees"
```

**Expect**

One passes. The barcode's listing states no model and its page no barcode; a
sibling naming a near part number publishes another barcode. The item is
`unverifiable` on the barcode's listing. 🔴 Mutation: setting barcode answers
aside at every competitor makes it `unconfirmed` on the sibling.

---

### Check: resolution-barcode-not-searched-where-unanswered

**Requirement:** The retailer is never named above the adapter seam
**Surface:** `planQueries`, `barcodeQuery`, `resolveItem`
**Automated:** `test/barcode-first.spec.ts` — "false never asks the barcode", "is null where the retailer cannot search a barcode", "CONTROL: with the switch off, the barcode is never asked and identity is bought"

**Do**

```bash
npx vitest run test/barcode-first.spec.ts -t "false never asks the barcode|cannot search a barcode|with the switch off"
```

**Expect**

Three pass. Where `barcodeIsSearchable` is false, as at Newegg and
Costco, no plan contains a barcode form and resolution buys an identity first,
exactly as before. The 53-row Newegg replay staying row-for-row identical is
the end-to-end form of this (`resolution-replays-53-rows-offline`).

---

### Check: resolution-pages-at-once-per-competitor

**Requirement:** A competitor is never read more pages at once than its own limit, and never more than 4
**Surface:** `runList`, `pagesAtOnce`
**Automated:** `test/pages-at-once.spec.ts` — "holds 3 pages in flight for an adapter whose limit is 3", "holds 4 …", "is 3 for Newegg and Amazon, as before the registry carried it"

**Do**

```bash
npx vitest run test/pages-at-once.spec.ts -t "pages in flight for an adapter|is 3 for Newegg and Amazon"
```

**Expect**

Three pass. A gated fetcher over 12 items records the most pages ever in
flight at once, and it equals the competitor's limit exactly, at 3 and at 4:
not less, which a run that worked one item at a time would show, and not more.
Newegg and Amazon state 3, as they ran before.

---

### Check: resolution-pages-at-once-job-wins

**Requirement:** A competitor is never read more pages at once than its own limit, and never more than 4
**Surface:** `runDispatchedJob`, `parseJob`
**Automated:** `test/pages-at-once.spec.ts` — "the job's figure wins over the adapter's", "CONTROL: with no figure from the job, the adapter's applies", "is null when an older gateway sends none", "refuses a figure that is two builds disagreeing"

**Do**

```bash
npx vitest run test/pages-at-once.spec.ts -t "figure wins over the adapter's|with no figure from the job|older gateway sends none|two builds disagreeing"
```

**Expect**

Four pass. A dispatched run
whose job says 4 for an adapter stating 3 holds 4 in flight, and one whose job
says 3 for an adapter stating 4 holds 3. A job with no figure holds the
adapter's. A job carrying a figure that is not a whole number of at least 1 is refused,
since it means the gateway and this build disagree.

---

### Check: resolution-pages-at-once-never-above-four

**Requirement:** A competitor is never read more pages at once than its own limit, and never more than 4
**Surface:** `pagesAtOnce`, `MAX_PAGES_AT_ONCE`
**Automated:** `test/pages-at-once.spec.ts` — "a job asking for 12 runs at 4", "never exceeds the ceiling, whoever asks", "never falls below one"

**Do**

```bash
npx vitest run test/pages-at-once.spec.ts -t "asking for 12 runs at 4|never exceeds the ceiling|never falls below one"
```

**Expect**

Three pass. A dispatched job asking for 12 holds 4 in flight, and no figure
from the job or the adapter yields more than 4 or fewer than 1. 🔴 The ceiling
is Jody's politeness rule, which the lead kept for slow competitors too: a
mistyped registry row cannot turn a run into a burst.

---

### Check: resolution-product-page-shell-is-not-no-barcode

**Requirement:** A product page that is not one is not a listing without a barcode
**Surface:** `resolveItem`'s probe loop, each adapter's `parseProductPage`
**Automated:** `test/product-page-not-a-product.spec.ts` — "is not a listing that publishes no barcode", "is recorded as nothing learned, never as an absent barcode", "teaches the run's memory nothing", "still spends the page it cost"; `test/adapter-bh.spec.ts` — "a replacement page is a probe nobody answered, not a listing without a barcode"

**Do**

```bash
npx vitest run test/product-page-not-a-product.spec.ts test/adapter-bh.spec.ts -t "is not a listing that publishes no barcode|nothing learned|teaches the run's memory nothing|still spends the page|replacement page is a probe nobody answered"
```

**Expect**

Five pass. A probed page that parses to `null` never makes the item
`unverifiable`, is recorded as nothing learned, leaves the run's memory of
listings untouched, and still counts as the probe it cost. B&H's real
replacement page as distilled on 2026-11-10, which kept no discontinued-item
block, is such a page; with its block, it rules its listing out instead (see
`resolution-bh-no-longer-sold-is-not-carried`).

---

### Check: resolution-real-page-without-barcode-is-unverifiable

**Requirement:** A product page that is not one is not a listing without a barcode
**Surface:** `resolveItem`'s probe loop
**Automated:** `test/product-page-not-a-product.spec.ts` — "CONTROL: a real page publishing no barcode IS unverifiable"

**Do**

```bash
npx vitest run test/product-page-not-a-product.spec.ts -t "a real page publishing no barcode IS unverifiable"
```

**Expect**

`unverifiable`. 🔑 The control that keeps the rule above from swallowing a real
answer: treating every page without a barcode as unanswered would pass the
check above and lose every genuine `unverifiable`.

---

### Check: resolution-price-from-probed-page

**Requirement:** The price comes from the page that proved the pairing when the card shows none
**Surface:** `resolveItem`'s evidence
**Automated:** `test/evidence-from-the-page.spec.ts` — "takes the page's price and stock over the search result's", "an unverifiable listing's price comes from its page too"

**Do**

```bash
npx vitest run test/evidence-from-the-page.spec.ts -t "takes the page's price and stock|unverifiable listing's price comes from its page"
```

**Expect**

Two pass. The pairing's price and stock are the page's, where the search
result shows another price or none, and that holds for an `unverifiable`
pairing too.

---

### Check: resolution-price-falls-back-to-the-card

**Requirement:** The price comes from the page that proved the pairing when the card shows none
**Surface:** `resolveItem`'s evidence
**Automated:** `test/evidence-from-the-page.spec.ts` — "falls back to the search result where the page states neither", "CONTROL: a pairing proven from the run's memory, with no page read, keeps the search result's", "Newegg's page parse states no price and no stock on any committed product page", "Amazon's page parse states no price and no stock on its committed product page"

**Do**

```bash
npx vitest run test/evidence-from-the-page.spec.ts -t "falls back to the search result|run's memory, with no page read|page parse states no price and no stock"
```

**Expect**

Four pass. Where the page states no price or stock, the search result's are
kept. Newegg's and Amazon's page parses state neither on any committed product
page, so their pairings keep the search result's price exactly as before.

---

### Check: resolution-unknown-stock-is-unknown

**Requirement:** The price comes from the page that proved the pairing when the card shows none
**Surface:** `resolveItem`'s evidence, `GatewayClient.reportResolutions`
**Automated:** `test/evidence-from-the-page.spec.ts` — "is unknown, not guessed, where neither states the stock", "is sent as null, not dropped and not false"

**Do**

```bash
npx vitest run test/evidence-from-the-page.spec.ts -t "is unknown, not guessed|is sent as null"
```

**Expect**

Two pass. Where neither the page nor the card states the stock, `inStock` is
`null`, and the posted body carries `"inStock":null`, never `false` and never
omitted. The gateway stores it as `unknown`; that half is
`insights-observation-stock-unknown` in `aeo-backend`.

---

### Check: resolution-price-source-says-the-page

**Requirement:** Every price a finding reports says which page it came from
**Surface:** `resolveItem`'s evidence
**Automated:** `test/evidence-from-the-page.spec.ts` — "the product page, where the page that proved the pairing states the price", "the search results page, where only the card that found it does", "none, where there is no price to say it of", "the search results page for a pairing proven from the run's memory, whose page was not read"; `test/replays-unchanged.spec.ts`

**Do**

```bash
npx vitest run test/evidence-from-the-page.spec.ts -t "says which page it came from"
npx vitest run test/replays-unchanged.spec.ts
```

**Expect**

Four pass. `match.priceSource` is `product_page` where the page stated the
price, `search_results_page` where only the card did (and where the pairing was
proven from memory, with no page read), and `null` exactly where `priceCents`
is `null`. The four committed replays still reproduce every row: their records
differ from before only by this one field — 24 Newegg prices from the search
card, 11 Best Buy, 8 B&H and 1 Costco from the product page, 3 B&H matches with
none. Mutating either label turns a check red.

---

### Check: resolution-price-source-on-the-wire

**Requirement:** Every price a finding reports says which page it came from
**Surface:** `GatewayClient.reportResolutions`
**Automated:** `test/evidence-from-the-page.spec.ts` — "is sent inside the match, beside the price it describes"

**Do**

```bash
npx vitest run test/evidence-from-the-page.spec.ts -t "is sent inside the match"
```

**Expect**

One pass. The posted body carries `"priceCents":1299,"priceSource":"product_page"`
inside the finding's `match` (contract point 9: in the match evidence, none on
alternatives, none without a match).

---

### Check: resolution-client-part-number-asked-first

**Requirement:** The client's own part number and brand are searched before anything derived
**Surface:** `planQueries`, `establishIdentity`
**Automated:** `test/client-part-number-and-brand.spec.ts` — "Kensington K72337US: the client's part number is asked first"

**Do**

```bash
npx vitest run test/client-part-number-and-brand.spec.ts -t "Kensington K72337US"
```

**Expect**

Four pass. `K72337US` is queried right after the barcode, before any derived
form, with provenance `client`, outranking the barcode's derived `72337`. The
derived forms are still asked after it. 🔴 The CONTROL, without the client's
part number, guesses `KMW72337` exactly as the live run did.

---

### Check: resolution-client-brand-wins

**Requirement:** The client's own part number and brand are searched before anything derived
**Surface:** `establishIdentity`, `planQueries`
**Automated:** `test/client-part-number-and-brand.spec.ts` — "772269: the client's brand overrides a derived 'WIRELESS'", "B&H: the client's brand is the brand a part number needs"

**Do**

```bash
npx vitest run test/client-part-number-and-brand.spec.ts -t "WIRELESS|brand is the brand a part number needs"
```

**Expect**

Five pass. With the client's brand, the item's brand is the client's and no
query is scoped to `WIRELESS`, and a catalogue brand that disagrees does not
replace it. At B&H the client's brand finds the wrist rest and no cable is
probed. The CONTROLs, without the client's brand, derive `WIRELESS` and probe
cables.

---

### Check: resolution-costco-looked-up-by-client-brand

**Requirement:** The client's own part number and brand are searched before anything derived
**Surface:** `resolveItem` with a product index
**Automated:** `test/client-part-number-and-brand.spec.ts` — "Costco: the product index is looked up by the client's brand"

**Do**

```bash
npx vitest run test/client-part-number-and-brand.spec.ts -t "product index is looked up by the client's brand"
```

**Expect**

Two pass. With the client's brand and part number the product list is asked by
them and the AirPods verify. Without them the identity cannot be fetched and
no brand reaches the list.

---

### Check: resolution-client-fields-absent-run-as-before

**Requirement:** The client's own part number and brand are searched before anything derived
**Surface:** `parseJob`
**Automated:** `test/client-part-number-and-brand.spec.ts` — "reads them ABSENT or null as not supplied, so an older gateway still runs", "reads both from the gateway's job, trimmed of nothing and typed", "hands both to the run: the queue's mapping is where productName was once lost"

**Do**

```bash
npx vitest run test/client-part-number-and-brand.spec.ts -t "ABSENT or null as not supplied|reads both from the gateway's job|hands both to the run"
```

**Expect**

Three pass. A job item with neither field, or with either `null`, reads as not
supplied and runs as before. A job carrying both hands both to the run, which
is where `productName` was once lost.

---

### Check: resolution-client-fields-refused-when-malformed

**Requirement:** The client's own part number and brand are searched before anything derived
**Surface:** `parseJob`, `readJobEnvelope`
**Automated:** `test/client-part-number-and-brand.spec.ts` — "refuses one that is not a string: two builds disagreeing", "refuses one past the gateway's own limit: 128 for a part number, 160 for a brand", "reads both from a job file, and refuses a wrong type there too"

**Do**

```bash
npx vitest run test/client-part-number-and-brand.spec.ts -t "not a string|past the gateway's own limit|wrong type there too"
```

**Expect**

Three pass. A part number or brand that is not a string, or longer than the
gateway's own limits of 128 and 160 characters, refuses the job before anything
is bought, from the gateway and from a job file alike.

---

### Check: resolution-unread-product-page-is-a-failure

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** `resolveItem`
**Automated:** `test/unanswered-probes.spec.ts` — "a searched retailer: a miss with an unread product page is a failure", "Newegg's real adapter, every product page failing", "the 53-row Newegg replay"

**Do**

```bash
npx vitest run test/unanswered-probes.spec.ts -t "a searched retailer|Newegg's real adapter|53-row Newegg replay"
```

**Expect**

Seven pass. An item whose answered searches leave a candidate page unread,
because it failed to fetch or was not a product page, is `not-found` with a
`failure` counting the unread pages, never a clean miss; every product page
read, a weak miss stays clean. On Newegg's real adapter no row that probed
anything ends a clean miss when every page fails. 🔴 Replayed, every one of the
53 rows whose probes all answered has exactly the outcome, failure and listing
it had before the rule.

---

### Check: resolution-costco-unread-pages-are-a-failure

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** `resolveItem` with the Costco adapter
**Automated:** `test/unanswered-probes.spec.ts` — "Costco: the AirPods row with no product page read"

**Do**

```bash
npx vitest run test/unanswered-probes.spec.ts -t "Costco: the AirPods row"
```

**Expect**

Three pass. The AirPods row with every product page failing to fetch, or every
one coming back as Costco's empty product shell, is a failure, never a clean
miss. The CONTROL, with its pages read, verifies with no failure.

---

### Check: resolution-unread-best-never-proposed

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** `resolveItem`'s choice of finding
**Automated:** `test/unread-best-candidate.spec.ts` — "is a failure — never proposed — when no read listing clears the floor", "is a failure for a page that parsed to nothing, as for one that failed", "CONTROL: on the last attempt the same sibling, UNREAD, is not proposed", "CONTROL: its barcode disagrees → unconfirmed on it, as before"

**Do**

```bash
npx vitest run test/unread-best-candidate.spec.ts -t "never proposed|parsed to nothing|UNREAD, is not proposed|its barcode disagrees"
```

**Expect**

Four pass. A best candidate whose page was never read is never the proposed
match: the item is a failure, whether the page failed or parsed to nothing, and
an unread sibling is not proposed either. The CONTROL, with the best's page
read and its barcode disagreeing, is `unconfirmed` on it as before.

---

### Check: resolution-unopened-best-is-not-called-unread

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** what `resolveItem` sends to a person as `unconfirmed`
**Automated:** `test/unread-best-candidate.spec.ts` — "is no failure where the limit left it unopened: it goes to a person"

**Do**

```bash
npx vitest run test/unread-best-candidate.spec.ts -t "the limit left it unopened"
```

**Expect**

Two pass, on the first try and on the last. Three listings no longer sold take the
look-up's three pages, and the fourth is the best left. It goes to a person as
unconfirmed, its barcode `null`, with no failure and `probesUnanswered` 0: a page nobody
asked for is not a page nobody could read. 🔴 Mutation: treating it as unread reddens it.

---

### Check: resolution-unread-best-retried-first

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** `resolveItem`, `runList`'s retry after the run
**Automated:** `test/unread-best-candidate.spec.ts` — "on a first attempt is a failure, even with a read lower listing that qualifies", "the unread best goes to the after-run retry, and the retry can verify it", "the live Kensington shape: unread at the barcode stage, read on the second try"

**Do**

```bash
npx vitest run test/unread-best-candidate.spec.ts -t "on a first attempt is a failure|goes to the after-run retry|live Kensington shape"
```

**Expect**

Three pass. On the first pass an unread best is a failure even when a lower
listing was read and qualifies, so the item goes to the retry after the run,
where the best can be read and verify. That is the live Kensington row's shape.

---

### Check: resolution-unread-best-sibling-on-retry

**Requirement:** A product page that could not be read is a failure, never "not carried", and the best candidate is never proposed unread
**Surface:** `resolveItem` on its last attempt
**Automated:** `test/unread-best-candidate.spec.ts` — "on the last attempt, a lower listing read and naming the part number is proposed", "the best never answering: the retry proposes the read sibling", "the best answering in the retry: the retry settles on it"

**Do**

```bash
npx vitest run test/unread-best-candidate.spec.ts -t "lower listing read and naming the part number|proposes the read sibling|best answering in the retry"
```

**Expect**

Three pass. Only on the last attempt is a lower listing that was read and names
the part number proposed in the unread best's place; where the best answers
in the retry, the retry settles on it instead.

---

### Check: resolution-counts-every-attempt

**Requirement:** Every request the vendor was asked for is counted
**Surface:** `LiveFetcher`
**Automated:** `test/counts-every-request.spec.ts` — "a fetch that fails 3 times counts 3", "a short 200 counts 1", "a dropped connection counts, because the request was sent", "a page that arrives on its second attempt is 2 sent and 1 delivered", "a screenshot counts every attempt too"

**Do**

```bash
npx vitest run test/counts-every-request.spec.ts -t "fails 3 times counts 3|a short 200 counts 1|dropped connection counts|2 sent and 1 delivered|screenshot counts every attempt"
```

**Expect**

Five pass. `liveRequestCount` is 3 for a fetch that fails three times, 1 for a
200 too short to be a page, and counts a dropped connection. A page arriving on
its second attempt is 2 sent and 1 delivered, and a screenshot counts each of
its attempts the same way.

---

### Check: resolution-disk-cache-counts-nothing

**Requirement:** Every request the vendor was asked for is counted
**Surface:** `LiveFetcher`
**Automated:** `test/counts-every-request.spec.ts` — "CONTROL: a page served from the disk cache counts nothing"

**Do**

```bash
npx vitest run test/counts-every-request.spec.ts -t "served from the disk cache counts nothing"
```

**Expect**

`liveRequestCount` and `pagesDelivered` are both 0 for a page served from the
disk cache. 🔑 The control: counting every call instead of every attempt sent
would pass the check above and charge a resumed run for pages it never bought.

---

### Check: resolution-bestbuy-seller-class-recorded

**Requirement:** A Best Buy marketplace listing is recorded as one, with its seller
**Surface:** the Best Buy adapter's `parseSearchResults` and `parseProductPage`, and `resolveItem`
**Automated:** `test/adapter-bestbuy.spec.ts` — "3P is a marketplace match with the seller's name, its price and its stock from the page", "1P is first party, sold by Best Buy", "3P is a marketplace listing, and the card does not name its seller", "names a marketplace listing's seller from the page"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "3P is a marketplace|1P is first party|names a marketplace listing's seller"
```

**Expect**

Four pass. A `3P` listing is verified as a marketplace match, `isFirstParty`
`false`, seller `IPC-STORE`, at `12310` cents and out of stock, all from its
page, because the card names no marketplace seller. A `1P` card is first party,
sold by Best Buy.

---

### Check: resolution-bestbuy-page-decides-the-seller-class

**Requirement:** A Best Buy marketplace listing is recorded as one, with its seller
**Surface:** `resolveItem`'s evidence
**Automated:** `test/first-party-from-the-page.spec.ts` — "an unhydrated card whose page says 1P is first party, sold by Best Buy", "an unhydrated card whose page says 3P is a marketplace listing, with its seller", "Best Buy reads its page's seller classification"

**Do**

```bash
npx vitest run test/first-party-from-the-page.spec.ts -t "unhydrated card|Best Buy reads its page's seller classification"
```

**Expect**

Three pass. Best Buy hydrates only its first few search cards, so a card with
a SKU and no seller is unknown; its page's classification decides, `1P` first
party sold by Best Buy and `3P` a marketplace listing with the seller's name.
🔴 Kept unknown, the gateway would store a first-party listing as a marketplace
one and weaken a barcode agreement that is in fact authoritative.

---

### Check: resolution-bestbuy-first-party-probed-first

**Requirement:** A Best Buy marketplace listing is recorded as one, with its seller
**Surface:** `probeOrder` with Best Buy candidates
**Automated:** `test/adapter-bestbuy.spec.ts` — "at equal score the 1P listing is probed first"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "1P listing is probed first"
```

**Expect**

The probe order is `1297054` (first party) before `11521676` (marketplace).

---

### Check: resolution-refurbished-has-no-new-price

**Requirement:** A refurbished listing is proven, and its price is not the new product's
**Surface:** `evidence` in `resolveItem`, for every competitor
**Automated:** `test/bestbuy-refurbished-is-not-a-new-price.spec.ts` — "a run keeps the pairing, and takes neither the page's price nor the card's", "a run believes the page's title where the card's does not say", "CONTROL: the new listing keeps its price and stock, both ways"

**Do**

```bash
npx vitest run test/bestbuy-refurbished-is-not-a-new-price.spec.ts -t "is proven, with no price"
```

**Expect**

All pass. Best Buy's real M310 search and page, retitled "Refurbished
Excellent" as production's two listings are, both state $16.99; the item is
`verified` with `priceCents`, `priceSource` and `inStock` null, its seller kept.
Untitled, the same pages give $16.99 and in stock. 🔴 Mutations: keeping the
card's price, or the page's, turns the first red.

---

### Check: resolution-used-for-is-not-second-hand

**Requirement:** A refurbished listing is proven, and its price is not the new product's
**Surface:** `isPreOwned`
**Automated:** `test/bestbuy-refurbished-is-not-a-new-price.spec.ts` — "which titles say a product is not new"

**Do**

```bash
npx vitest run test/bestbuy-refurbished-is-not-a-new-price.spec.ts -t "which titles say"
```

**Expect**

All pass. The marks count: refurbished, renewed, recertified and "Re-Certified",
reconditioned, remanufactured, "Open-Box" and "Open Box", "Pre-Owned" and "Pre
Owned", "(Used)", "- Used", ", Used", "(Used Very Good)", "Used - Like New" and a
title starting "Used". "Used in Offices" however it is spaced, "Used on CPUs",
"Most Used", "Widely Used", "Never Used", "Not Refurbished - Brand New", "Not
Previously Refurbished", "Case for Refurbished iPhone" and "Open Box End Wrench
Set" do not. ⚠️ "Used Oil Filter Wrench" counts, and is a new product: nothing
tells it from "Used Canon EOS R6". 🔴 Mutation: dropping any one part of the rule
turns at least one of these.

---

### Check: resolution-second-hand-by-its-stated-condition

**Requirement:** A listing the store says is used is second-hand, whatever its title says
**Surface:** `parseSearchResults` and `parseProductPage` at Newegg, Best Buy and B&H; `isNotNew`
**Automated:** `test/second-hand-is-read-by-its-condition.spec.ts` — "Newegg's type of copy", "Best Buy's condition of the listing", "B&H's condition of the listing"

**Do**

```bash
npx vitest run test/second-hand-is-read-by-its-condition.spec.ts -t "'s type of copy|'s condition of the listing"
```

**Expect**

All pass. Newegg's real answer for one part number is a new card, a used one (type 7)
and a refurbished one (type 2), and no title says which. Types 2 to 8 are second-hand
on the card and on the page; 1, 0, 9 and none are not, unless the title says so. Best
Buy's "refurbished excellent" counts with the title's words taken out. ⚠️ B&H's
non-new values are schema.org's: every page captured states `NewCondition`. Each is
read as an address or the bare word, alone or in a list, and so are the offers; a
used offer beside a new one leaves the listing new. 🔴
Mutations: a range ending at 7 or starting at 3, and dropping any one store's
condition, each redden a named test.

---

### Check: resolution-open-box-offer-is-not-the-listing

**Requirement:** A listing the store says is used is second-hand, whatever its title says
**Surface:** the Best Buy adapter
**Automated:** `test/second-hand-is-read-by-its-condition.spec.ts` — "a new product keeps its price, whatever its open-box offers"

**Do**

```bash
npx vitest run test/second-hand-is-read-by-its-condition.spec.ts -t "whatever its open-box offers"
```

**Expect**

One passes. The page's JSON-LD says `UsedCondition` and three of its buying options
are open-box, and it reads as new, $189.99 and in stock.

---

### Check: resolution-used-listing-is-never-the-new-price

**Requirement:** A listing the store says is used is second-hand, whatever its title says
**Surface:** `resolveItem`, by another store's part number and by the client's own
**Automated:** `test/second-hand-is-read-by-its-condition.spec.ts` — "a run at Newegg, over its real answer for the RX 9070 XT"

**Do**

```bash
npx vitest run test/second-hand-is-read-by-its-condition.spec.ts -t "over its real answer"
```

**Expect**

All pass. The new listing is proven at $1,339.98 and neither other page is opened. With
its page unread the item fails and is asked again, never filed at $503.52 or $649.99.
Where it is another product, the used one is the match, with no price and no stock.
Where only the used listing's page states it, no price is filed from it either, and a
later item of the run remembers it. 🔴 Mutations: ignoring the condition in
the first pick, in the known stage or in the run's memory each redden a named test.

---

### Check: resolution-new-before-refurbished

**Requirement:** A new listing is proven before a refurbished one under the same barcode
**Surface:** `resolveItem`'s barcode stage
**Automated:** `test/bestbuy-refurbished-is-not-a-new-price.spec.ts` — "at Best Buy, listed after it, out of stock, and sold by a third party", "at Amazon, over its real answer: a new listing with no card price, a (Renewed) one with", "a run keeps the pairing, and takes neither the page's price nor the card's"

**Do**

```bash
npx vitest run test/bestbuy-refurbished-is-not-a-new-price.spec.ts -t "the new listing is proven before|a run keeps the pairing"
```

**Expect**

Three pass. Each time the new listing is the match and the refurbished one is never
opened, Amazon's two real results in either order. Where the refurbished one is
the only result, it is the match. 🔴 Mutation: the order by score alone proves
the refurbished one.

---

### Check: resolution-second-hand-waits-for-new

**Requirement:** A refurbished listing is proven only where every new one was read and did not agree
**Surface:** `newFirst`, `secondHandFailure` and `rememberedAgreement` in `src/resolve.ts`; `runList`
**Automated:** `test/a-new-listing-is-read-before-a-second-hand-one-is-proven.spec.ts`; `test/known-at-another-store.spec.ts` — "a used listing settles nothing while a search went unanswered"; `test/keeps-to-the-request-limit.spec.ts` — "a used copy settles nothing while a new listing is unopened", "nor is one of the item's own part number, showing …, put to a person first"

**Do**

```bash
npx vitest run test/a-new-listing-is-read-before-a-second-hand-one-is-proven.spec.ts
npx vitest run test/known-at-another-store.spec.ts -t "while a search went unanswered"
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "while a new listing is unopened|put to a person first"
```

**Expect**

All pass, by barcode search and by part-number search. With the new listing's page
failing, the item is not found with a failure, on the first attempt and on the
last, and the run's retry proves the new listing once its page answers. Where the
barcode's own new listing cannot be read, one the part number finds is proven
instead. A refurbished page remembered from an earlier item still has the new listing
opened. Once the new one disagrees, the refurbished one is proven with no price.
🔴 Mutations: proving on the remembered page, or ignoring an unread new listing,
files the refurbished one; ending the item at the barcode search loses the new one.

A search dropped on its first ask only, the client's part number or the barcode, ends
on the new listing with its price, by the run's retry. With the account refused at
the third request no used listing is filed. With every search answered, a used
listing alone is still the item, with no price. Another store's words count the same:
unanswered, they hold back a used listing the client's words prove, and on the retry
the used one is not lost to new listings of other products. A used copy found by their part number
is held back once too while the limit leaves a new listing of the client's own searches unopened:
the second try opens that one and no page again, and proves it. So is a listing for a person:
two listings that state the client's exact part number, their pages showing another barcode or
none, are not put to one while a third is unopened, and the second try proves the third.
🔴 Mutations: ignoring unanswered searches, unread pages or a failed identity lookup in
`newMayBeUnseen`, remembering a used page without its barcodes, or a listing going to a person
over one left unopened, each redden a named test.

---

### Check: resolution-sold-only-second-hand-is-found

**Requirement:** A product sold only as refurbished is found behind new listings that are not it
**Surface:** `resolveItem`'s barcode stage, `setAside` and `secondHandFailure`
**Automated:** `test/amazon-is-asked-the-barcode-first.spec.ts` — "a product Amazon's barcode search finds only as renewed"; `test/a-new-listing-is-read-before-a-second-hand-one-is-proven.spec.ts` — "a second-hand listing behind two new ones that disagree is opened, and proven with no price"

**Do**

```bash
npx vitest run test/amazon-is-asked-the-barcode-first.spec.ts test/a-new-listing-is-read-before-a-second-hand-one-is-proven.spec.ts -t "finds only as renewed|behind two new ones"
```

**Expect**

All pass. Behind two unrelated new listings the renewed one is proven with no
price for one search and three pages, and nothing else is asked. Behind 48, two of
them and one renewed listing take the three pages, then the searches run. Where they
find a new listing the item fails, saying its page was not opened, and the second try
opens it: it is proven at $339.99, and where it is another product, or none is found,
the renewed one is proven with no price. 🔴 Mutations: no page after the two files it as
not carried; keeping the 48 as candidates once the renewed one agreed, or proving it on
the first try, loses the $339.99.

---

### Check: resolution-used-listing-after-the-new-ones

**Requirement:** A product sold only used is found behind new listings that leave it a page
**Surface:** `resolveItem`'s probe loop
**Automated:** `test/second-hand-is-read-by-its-condition.spec.ts` — "behind other new listings"

**Do**

```bash
npx vitest run test/second-hand-is-read-by-its-condition.spec.ts -t "behind other new listings"
```

**Expect**

Two pass. `GV-R907XGAMINGOCICE-16GD` is answered at Newegg with one used card and new ones of
other products. Behind four, the used one is the fifth page and the item is proven on it with
no price and no stock. Behind nine, five new pages are opened and no used one: the item is not
proven, and the finding carries `stoppedAtLimit`. Of three used ones that do not agree, those
the pages reach are opened. 🔴 Mutation: opening the used ones first reddens it.

---

### Check: resolution-second-hand-page-is-remembered

**Requirement:** A listing only its own page calls refurbished stays refurbished for the whole run
**Surface:** `ProbeMemory`, `askApart` and `isSecondHand` in `src/resolve.ts`; `runList` with its real retry, over Best Buy's and Amazon's page parsers
**Automated:** `test/a-run-remembers-a-second-hand-page.spec.ts`; `test/amazon-reads-the-model-number-on-its-page.spec.ts` — "a listing only its own page calls renewed"; `test/known-at-another-store.spec.ts` — "stays used for a later item"

**Do**

```bash
npx vitest run test/a-run-remembers-a-second-hand-page.spec.ts
npx vitest run test/amazon-reads-the-model-number-on-its-page.spec.ts -t "only its own page calls renewed"
npx vitest run test/known-at-another-store.spec.ts -t "stays used for a later item"
```

**Expect**

All pass, at both competitors. The unmarked listing's card says $233.49 and its page
"Renewed"; beside it a new listing at $339.99 fails once. The run's retry asks for
the new one again and files $339.99. Where that one disagrees, or an earlier item
of the run read the page, the unmarked one is proven with no price, its page read
once. 🔴 Mutations: remembering only the barcodes, or judging by the search
result alone at any one place, files $233.49, spends a page more, or proposes it.

A page opened for another store's words and saying used leaves a later item's
alternative with no price and no stock. It remembers no barcode, so it proves that
item nothing, and a later read of the page is remembered as before. 🔴 Mutations:
not remembering it, remembering its barcodes, or keeping the empty mark over a later
read, each redden that test.

---

### Check: resolution-bestbuy-lookalike-page-is-not-a-match

**Requirement:** A Best Buy page of look-alikes is not a match
**Surface:** the Best Buy adapter's `parseSearchResults`, and `resolveItem`
**Automated:** `test/adapter-bestbuy.spec.ts` — "the 18 air-filter look-alike page is not a match: dvsOnly answers []", "CONTROL: the same look-alike page read as a hybrid page would offer the filters", "the air-filter look-alike page is not-found, never unconfirmed", "drops what Best Buy marks isTermMatch false, keeps the exact part number first"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "air-filter look-alike|same look-alike page|isTermMatch false"
```

**Expect**

Four pass. Best Buy's real page answering a part number with 18 air filters it
marks as look-alikes parses to `[]`, and the item is `not-found` with no match
and no failure, never `unconfirmed`. The CONTROL reads the same page as a
hybrid page would and offers the filters, so the pass is the look-alike rule's.

---

### Check: resolution-bestbuy-look-alikes-asked-again

**Requirement:** Look-alikes for the client's own part number are asked again at Best Buy
**Surface:** `isLookAlikesOnly` in the Best Buy adapter, and `ask` in `resolveItem`
**Automated:** `test/a-best-buy-look-alike-answer-is-asked-again.spec.ts`

**Do**

```bash
npx vitest run test/a-best-buy-look-alike-answer-is-asked-again.spec.ts
```

**Expect**

All pass, over Best Buy's captured pages, the real fetcher and its disk cache. Look-alikes
and then results prove the M310, asked twice. Look-alikes both times are reported as 0
listings and end as a miss with no failure, and with the barcode those are the look-up's
three searches: the part number without its brand is not asked, and the finding says so.
The barcode, a part number that is the barcode in another width, the name, the derived
number and another store's part number are asked once,
and so is a part number answered with an empty page. 🔴 Mutations: reading the stored page
again, filing the last look-alikes as a failure, asking every query again, or counting the
barcode in another width as a part number, each redden a
named test.

---

### Check: resolution-bestbuy-counted-but-empty-is-not-read

**Requirement:** A Best Buy page that counts results and shows none was not read
**Surface:** the Best Buy adapter's `parseSearchResults`
**Automated:** `test/adapter-bestbuy.spec.ts` — "a page that counts results and offers none was not read: null, never []"

**Do**

```bash
npx vitest run test/adapter-bestbuy.spec.ts -t "counts results and offers none"
```

**Expect**

Passes. Three results counted and none carried parses to `null`; a count of 0, no
count, and look-alikes only parse to `[]`. Every one of the 216 saved Best Buy
search pages parses as it did before. 🔴 Mutation: ignoring the count reads the page
as an answer of nothing.

---

### Check: resolution-bh-discontinued-goes-to-review

**Requirement:** A discontinued B&H listing goes to a person, with its reason
**Surface:** the B&H adapter's `parseProductPage`, and `resolveItem`
**Automated:** `test/adapter-bh.spec.ts` — "the discontinued Z623 is unverifiable, for a person, with its reason", "says why a discontinued listing publishes no barcode", "a discontinued item has no current price and, here, no UPC"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "discontinued Z623|says why a discontinued listing|discontinued item has no current price"
```

**Expect**

Three pass. The real discontinued Z623 page parses with no barcode, no price,
and the reason "discontinued at B&H, no UPC published". Resolved, the item is
`unverifiable` on `736288` with model `980-000402` and brand Logitech, with no
`failure`, so it is never filed as not carried. One probe is spent: the Z313,
Z625 and Z533 share Logitech's `980-00` prefix and are not opened.

---

### Check: resolution-bh-discontinued-after-a-lookalike-barcode-answer

**Requirement:** A discontinued B&H listing goes to a person, with its reason
**Surface:** `resolveItem`'s barcode stage and part-number path
**Automated:** `test/barcode-stage-allowance.spec.ts` — "B&H: a barcode answered with look-alikes, then the MFR # finding a discontinued item"

**Do**

```bash
npx vitest run test/barcode-stage-allowance.spec.ts -t "barcode answered with look-alikes"
```

**Expect**

Two pass. A barcode B&H answers only with look-alikes, followed by an MFR #
search that finds the discontinued item, still ends `unverifiable` with the
discontinued reason; the look-alikes never take its place.

---

### Check: resolution-bh-no-longer-sold-is-not-carried

**Requirement:** An item B&H no longer sells is not carried, never an error
**Surface:** the B&H adapter's `parseSearchResults` and `isNoLongerSoldPage`, and `resolveItem`
**Automated:** `test/bh-reads-discontinued-items.spec.ts` — "the fixtures are what they claim: the block and its status, no product", "a search answered with it is answered, with no candidates", "a product url answered with it says its listing is no longer sold", "CONTROL: a body with only one of the two markers is read as today", "the block's status further than 2,000 characters away is not its own", "a page still carrying its item wins over the marking (SYNTHETIC)", "CONTROL: refusals, empty bodies and the old replacement page stay unanswered", "CONTROL: ordinary results, no-results and product pages are read as today", "a part-number search landing on the discontinued page is answered: not carried, no error", "the item's own listing serving the discontinued page rules it out: not carried, no error, no proposal"

**Do**

```bash
npx vitest run test/bh-reads-discontinued-items.spec.ts -t "fixtures are what they claim|search answered with it|product url answered with it|only one of the two markers|further than 2,000 characters|still carrying its item wins|refusals, empty bodies|ordinary results, no-results|part-number search landing|own listing serving the discontinued page"
```

**Expect**

Ten pass, on B&H's real pages (2026-12-21 captures, distilled). Both
discontinued fixtures carry the block and its "No Longer Available" status and
no product. The search for `SDSQUAB-128G-AN` that B&H answered with its
discontinued-item page parses as `[]`, and resolving that item ends
`not-found` with `failure` `null` and no search counted as unanswered.
Resolving the Crucial T705 (`CT2000T705SSD5`), whose own listing `1810944` now
serves that page, ends `not-found` with `failure` `null`, `probesUnanswered`
0, no match and no alternatives, the page bought once. The same page with
either its block marker or its "No Longer Available" status removed, or with
the status more than 2,000 characters past the block, is still `null` and
still not a product page. The M310's product page and the T705 results page
given the whole marking are read exactly as without it: a page at $22.99, and
the same 7 cards. A refusal, an empty body and the old replacement page are
unchanged; the ordinary results page still lists its 7 cards, the
discontinued T705 first with no price; the Z623, a discontinued item whose
page still carries its product, still goes to a person with its reason.

---

### Check: resolution-no-longer-sold-listing-is-ruled-out

**Requirement:** An item B&H no longer sells is not carried, never an error
**Surface:** `resolveItem`'s probes, through the seam's `isNoLongerSoldPage`
**Automated:** `test/bh-reads-discontinued-items.spec.ts` — "rules out the only candidate: not carried, no failure, never unverifiable", "is never offered as an alternative to the listing that verifies", "found by the barcode search, it is never bought again by the searches after", "CONTROL: a real page publishing no barcode beside it still goes to a person"

**Do**

```bash
npx vitest run test/bh-reads-discontinued-items.spec.ts -t "a probe answered by a page saying the listing is no longer sold"
```

**Expect**

Four pass, with a retailer double. A lone candidate whose page says it is no
longer sold ends `not-found` with `failure` `null` and `probesUnanswered` 0,
its page bought once. Beside a listing that verifies, it is not among the
alternatives. Found by the barcode search and found again by the searches
after, it is never bought a second time. Beside a real page publishing no
barcode, the item is still `unverifiable` on that page.

---

### Check: resolution-bh-component-upc-never-matches

**Requirement:** A B&H kit's component barcodes are never the kit's
**Surface:** the B&H adapter's `parseProductPage`, and `resolveItem`
**Automated:** `test/adapter-bh.spec.ts` — "a kit's components' UPCs are never the kit's", "a UPC equal only to a kit component's is never verified (SYNTHETIC search)"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts -t "components' UPCs are never the kit's|equal only to a kit component's"
```

**Expect**

Two pass. A real kit page's component UPCs are never among its published
barcodes, and an item whose barcode equals only a component's is never
verified on the kit.

---

### Check: resolution-bh-another-brands-part-number-is-not-a-candidate

**Requirement:** At B&H a part number names a product only with its brand
**Surface:** `resolveItem` with `partNumberNeedsBrand`
**Automated:** `test/adapter-bh.spec.ts` — "another brand's item under the same bare part number is not a candidate"; `test/part-number-needs-brand.spec.ts` — "never probes or proposes another brand's item with the same part number", "CONTROL: with the switch off, the same cable is probed, and still never proposed", "still finds the item's own listing among other brands'"

**Do**

```bash
npx vitest run test/adapter-bh.spec.ts test/part-number-needs-brand.spec.ts -t "under the same bare part number|another brand's item with the same part number|the same cable is probed|own listing among other brands'"
```

**Expect**

Four pass. Where the item's brand is known, a listing with the item's part
number under another brand is never probed or proposed, and the item's own
listing among them is still found. The CONTROL, with the rule switched off,
probes the same cable and never proposes it. Measured at B&H: four of the
investigation's not-carried rows had their MFR # on another brand's item there.

---

### Check: resolution-bh-unknown-brand-goes-to-a-person

**Requirement:** At B&H a part number names a product only with its brand
**Surface:** `resolveItem` with `partNumberNeedsBrand`
**Automated:** `test/part-number-needs-brand.spec.ts` — "another brand's listing under the same part number goes to a person — never verified"

**Do**

```bash
npx vitest run test/part-number-needs-brand.spec.ts -t "goes to a person"
```

**Expect**

Where neither the item's brand nor its name is known, a listing under the same part
number is not refused, since nothing refutes it, but it goes to a person and is
never verified.

---

### Check: resolution-sub-brand-goes-to-a-person

**Requirement:** A product B&H lists under its sub-brand goes to a person
**Surface:** `isUniquePartNumber` (`src/ranking.ts`), `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "a sub-brand, where a part number must come with its brand"

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "a sub-brand"
```

**Expect**

All pass. Alienware's AW2723DF goes to a person for Dell's row for one page, and is proven
where its page publishes the barcode. Another barcode, a second-hand or partial match,
`AW2723DF-B`, and the part numbers `60090`, `29538`, `29538291`, `AS012` and `MONITOR`
are not carried, and those five open no page. 🔴 Mutations: dropping the length, letter or
digit test each redden their own case.

---

### Check: resolution-costco-index-read-once-per-run

**Requirement:** Costco's product list is read once per run, not once per item
**Surface:** `IndexCache`, `runList`
**Automated:** `test/product-index.spec.ts` — "20 items at 4 workers make exactly 1 fetch of each of its files", "reads the list first, with its own minimum size, and the competitor's profile"; `test/exit-criterion-costco-20-rows.spec.ts` — "reads the product index once, and gives every row its outcome"

**Do**

```bash
npx vitest run test/product-index.spec.ts test/exit-criterion-costco-20-rows.spec.ts -t "exactly 1 fetch of each of its files|reads the list first|reads the product index once"
```

**Expect**

Three pass. 20 items at 4 workers fetch the list and each of its two product
files exactly once, and every item verifies. The list is fetched first, with
its own minimum body size and the competitor's fetch profile. Over the real
Costco corpus, one run of 21 rows reads the index once.

---

### Check: resolution-costco-index-charged-once

**Requirement:** Costco's product list is read once per run, not once per item
**Surface:** `IndexCache`, `RequestMeter`
**Automated:** `test/product-index.spec.ts` — "charges the read to one item only, so the run's spend is counted once"

**Do**

```bash
npx vitest run test/product-index.spec.ts -t "charges the read to one item only"
```

**Expect**

The index's requests are charged to one item, and the per-item figures sum to
the fetcher's total, so a run's spend counts the list once.

---

### Check: resolution-costco-index-reread-on-retry

**Requirement:** Costco's product list is read once per run, not once per item
**Surface:** `IndexCache`, `runList`'s retry after the run
**Automated:** `test/product-index.spec.ts` — "a failure is dropped before the second pass, which refetches once and resolves", "a cache keeps a failure until told to forget it", "a failed index read buys nothing else: no identity page, on either pass"

**Do**

```bash
npx vitest run test/product-index.spec.ts -t "dropped before the second pass|keeps a failure until told|buys nothing else"
```

**Expect**

Three pass. A list read that failed is dropped before the retry after the run,
which fetches it once more and resolves; within one pass the failure is kept,
so it is not fetched again per item. A failed index read buys nothing else for
the item on either pass.

---

### Check: resolution-costco-never-searched

**Requirement:** A Costco product is found in its product list, never by search
**Surface:** the Costco adapter's configuration, `resolveItem` with a product index
**Automated:** `test/adapter-costco.spec.ts` — "never searches: a product index, and neither barcode nor part number searchable", "never reaches Costco's internal catalogue API, only its website"; `test/exit-criterion-costco-20-rows.spec.ts` — "never searches Costco"; `test/product-index.spec.ts` — "records the lookup as `index:<brand>` and never searches"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts test/exit-criterion-costco-20-rows.spec.ts test/product-index.spec.ts -t "never searches|catalogue API|records the lookup as"
```

**Expect**

Four pass. Costco states a product index and neither barcode nor part number searchable;
over the real corpus no search url is ever asked; each lookup is recorded as
`index:<brand>`; and the adapter never names Costco's internal catalogue
service, only its website.

---

### Check: resolution-costco-finds-by-product-line

**Requirement:** A Costco product is found in its product list, never by search
**Surface:** the Costco adapter's `productIndex.candidates`
**Automated:** `test/adapter-costco.spec.ts` — "finds AirPods, whose name has no 'apple', first — and sets no brand on it", "leads with the brand, and shares a word of what the product is", "puts a name that spells the part number first"; `test/exit-criterion-costco-20-rows.spec.ts` — "the AirPods row is never found, so the product-line rule is what finds it"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts test/exit-criterion-costco-20-rows.spec.ts -t "finds AirPods|leads with the brand, and shares|spells the part number first|product-line rule is what finds it"
```

**Expect**

Four pass. The AirPods, whose name in the list has no "apple", are found first
by the product-line word of the client's name, with no brand invented for them.
A name leading with the brand and sharing a word of what the product is, and a
name spelling the part number, are candidates, the latter first. The CONTROL
shows the AirPods are never found by brand alone.

---

### Check: resolution-costco-finds-popular-product-lines

**Requirement:** A product Costco names by its line, not its brand, is found
**Surface:** the Costco adapter's `productIndex.candidates`
**Automated:** `test/adapter-costco.spec.ts` — "demo row $sku: its proven page is within the first three candidates", "every proven row ranks FIRST: the size the client states puts the exact product ahead", "lists each url once", "'true' is not a product line", "'memory' is not a product line"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "a product Costco names by its line"
```

**Expect**

All pass, on the 18,180-entry sitemap fixture. Each of the ten Micro Center rows
the investigation proved at Costco, and that the fixture holds, has its proven
page first among its candidates: the six iPads, two MacBook Airs, AirPods Max 2
and Galaxy Buds4 Pro. Before the change, eight of the ten were not candidates
at all. Each url is listed once. Neither "true" nor "memory" admits names that
merely lead with it.

---

### Check: resolution-costco-looked-up-by-the-known-name

**Requirement:** A Costco product is also looked up by the name another store uses
**Surface:** the product-index path of `resolveItem`, on Costco's real list
**Automated:** `test/known-at-another-store.spec.ts` — "Costco: its index is looked up by the known name, before the client's"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "Costco"
```

**Expect**

All pass, over a captured file of Costco's product list. `MBA E26 13/M5/16/1TB SV` finds
nothing, and the MacBook Air is proven by the known name. `AIRPODS PRO 3` opens two
pages for the known name and then the first of the three its own name opens alone. One
name for both is looked up once.
🔴 Mutations: not looking the known name up, and using it as the client's, each
redden a named test.

---

### Check: resolution-costco-prices-the-matched-item

**Requirement:** A Costco pairing carries the price of the item that matched
**Surface:** the Costco adapter's `parseProductPage` (`barcodePrices`), `resolve`'s evidence
**Automated:** `test/costco-prices-the-matched-item.spec.ts` — "the client's Space Gray iPad agrees with the item the page prices: verified at $649.99, from the product page", "matches the per-barcode price whatever encoding the client wrote"; `test/adapter-costco.spec.ts` — "the iPad Air page: four colours, priceInfo pricing item 2042802 at $649.99", "prices the barcode of the item priceInfo prices, and no sibling's"

**Do**

```bash
npx vitest run test/costco-prices-the-matched-item.spec.ts test/adapter-costco.spec.ts -t "Space Gray iPad|whatever encoding|four colours|no sibling's"
```

**Expect**

Four pass, on a real Costco iPad Air page that lists four colours and prices
only Space Gray (item 2042802, $649.99). A client row whose barcode is Space
Gray's, in any encoding, is verified at 64999 with the price read from the
product page.

---

### Check: resolution-costco-never-a-siblings-price

**Requirement:** A Costco pairing carries the price of the item that matched
**Surface:** the Costco adapter's `parseProductPage` (`barcodePrices`), `resolve`'s evidence
**Automated:** `test/costco-prices-the-matched-item.spec.ts` — "the client's Starlight iPad agrees with a sibling the page does not price: verified, with no price", "the MacBook Neo: the matched item is unpriced, and its priced sibling's $689.99 is never used", "where a page prices per barcode, an unpriced barcode never takes the page's one price"; `test/adapter-costco.spec.ts` — "a barcode two items carry is unpriced unless both show one price", "a JSON-LD price is never credited to priceInfo's item when the JSON-LD names another sku", "member-only or in-cart-only, no barcode is priced"

**Do**

```bash
npx vitest run test/costco-prices-the-matched-item.spec.ts test/adapter-costco.spec.ts -t "Starlight|MacBook Neo|never takes the page's one price|two items carry|never credited|member-only or in-cart-only"
```

**Expect**

All pass. A row matching an unpriced colour (Starlight), and the MacBook Neo
whose page prices only a sibling ($689.99), are verified with no price. A
barcode two items carry, a JSON-LD price naming another item, and member-only
or in-cart-only pages price nothing.

---

### Check: resolution-costco-memory-is-no-conflict-for-a-storage-only-name

**Requirement:** A client naming only its storage still reaches the Costco product that states its memory
**Surface:** the Costco adapter's `productIndex.candidates` (`sizeScore`)
**Automated:** `test/adapter-costco.spec.ts` — the block "a memory Costco labels is no conflict for a client that named only its storage" (MacBook Pro 14" by its SSD ranks first; the review's regression rows and the short Apple rows no worse than before; a labelled memory still matches and still conflicts where the client named one; 1TB equals 1000GB; 2-in-1 is no display size)

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "a memory Costco labels is no conflict"
```

**Expect**

All pass on the 18,180-entry sitemap fixture. "Apple MacBook Pro 14\" M5 Pro 1TB SSD Space Black" ranks its entry first (it was 4th, outside the three reads); Acer Nitro V, MSI Crosshair 16 Max, CyberPowerPC Gamer Supreme, iBUYPOWER Y40, Surface Laptop 13", and "Apple iPad 128GB" / "Apple TV 4K 128GB" rank no worse than before the change.

---

### Check: resolution-amazon-page-model-goes-to-a-person

**Requirement:** A listing whose page states the client's model number goes to a person, not "not carried"
**Surface:** the Amazon adapter's `parseProductPage` (`model`), `pageModelNames` (`src/ranking.ts`), the resolver's page-stated path (`src/resolve.ts`)
**Automated:** `test/amazon-reads-the-model-number-on-its-page.spec.ts`

**Do**

```bash
npx vitest run test/amazon-reads-the-model-number-on-its-page.spec.ts
```

**Expect**

All pass. Replayed through Amazon's real search page for `Apple MH304LL/A` and the real iPad Air page (`B0GQVPX1PJ`, `Item model number` MH304LL/A, no barcode), the client row ends `unverifiable` proposing `B0GQVPX1PJ` with model `MH304LL/A` (it was `not-found`). An agreeing barcode still verifies; a disagreeing barcode, another model (`MH334LL/A`, `MH304LL/B`), a junk or family model (`1`, `A`, `SM-X520`), an accessory (`MH304LL/A-CASE`), a list of models, and the renewed `B0H7LNKQ37` are never proposed; no extra page is fetched.

---

### Check: resolution-costco-other-products-are-not-candidates

**Requirement:** A Costco product is found in its product list, never by search
**Surface:** the Costco adapter's `productIndex.candidates`
**Automated:** `test/adapter-costco.spec.ts` — "a brand's product of another kind is not a candidate", "another brand's product sharing words is not a candidate", "with neither a brand nor a name, finds nothing"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "of another kind is not a candidate|another brand's product sharing words|finds nothing"
```

**Expect**

Three pass. The brand's product of another kind, and another brand's product
sharing words with the item, are not candidates, and an item with neither a
brand nor a name finds nothing.

---

### Check: resolution-look-alike-goes-to-a-person

**Requirement:** A listing that looks like the product and publishes no barcode goes to a person
**Surface:** `lookAlikeWords` (`src/ranking.ts`), `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "the words of a look-alike", "a listing that looks like the product and publishes no barcode"

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "the words of a look-alike|publishes no barcode"
```

**Expect**

All pass. Twelve measured listings go to a person with the reason (Scosche, Cooler
Master, Shelly, Keychron K10 HE, Epomaker, Redragon, Snapmaker, Kiwi Ears, Dell,
SmallRig, Moza, ASUS), and seven stay not carried (the AOC screen protector, the Lamzu
skates, the Lenovo screen, a water filter, the 64GB SanDisk, and the Phanteks and the
renewed iPhone, whose pages publish another barcode). 🔴 Mutations: dropping the brand
test, the 75% test, the no-barcode test, the second-hand test, the "for" cut, the
capacity test or the other-part-number test each redden a named test.

Every word with a digit has to be in the title: an X870-PLUS for a B650M-PLUS, an RTX 5080
for a 5070, a 265F or 265KF for a 265K, a 27" for a 32" and a 64GB kit for 32GB count no
words, whether it reads "2 x 32GB", "32GB x 2" or "2 pcs 32GB"; a decimal is one word, so
"USB 3.0" is found and "USB 3.2" holds no 32; "990 PRO 2 TB" counts for `990 PRO 2TB` and "SN850X 8TB" is 8TB, not 850 of
them. A title and a name are read to 512 characters. The page's own reason is kept before
ours, within 200 characters, and the client's colour comes first of two alike. 🔴 Mutations:
dropping the digit-word rule, the decimal rule, the 512 cut or the colour order each redden a named test.

Snapmaker's "Filament Feeder Extension Module … 3D Printer Accessory" is not alike for the U1 3D
Printer, and is where a name of the item says accessory too. "Gaming Accessory", "Desk
Accessories", "and Accessories" and "Printer, Accessory Bundle" rule nothing out: SteelSeries's
own mouse bungee still goes to a person. So does "Ricoh GR IV Digital Camera Accessories Bundle
with 64GB Card", and the same before "kit", "pack" or "with", which may hold the camera; "Digital
Camera Accessory", "Accessories, Kit" and "Accessories Packing Case" are not carried. 🔴 Mutations:
dropping that test, reading the word anywhere, after any telling word or past a comma, asking it
where a name says it, or dropping any of those four words, their word end or what they excuse,
each redden a named test.

⚠️ **Known limits:** the word counts only right after the name's own last word, so "Ubiquiti Dome
Camera Mounting Accessory" is still alike for a dome camera's flush mount. A kit of accessories
alone ("… 3D Printer Accessory Kit") goes to a person too: its title does not say the product is
not in it. The product itself is refused where its title ends "Mouse Bungee Accessory".

---

### Check: resolution-look-alike-never-replaces-better

**Requirement:** A listing that looks like the product and publishes no barcode goes to a person
**Surface:** `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "a look-alike never takes the place of a better answer", "an unconfirmed listing stating the client's part number", "where something went unread, today's rule stands"

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "better answer|unconfirmed listing stating|today's rule stands"
```

**Expect**

All pass. A verified listing wins though the look-alike was read first; a listing with
the part number and no barcode keeps its place, and one publishing another barcode does
not, unless it states the client's part number as its model, hyphens or not (B&H's `TUFB650MPLUSWF`). With a search unanswered or a page unread the item is a failure on the first try
and the last. 🔴 Mutations: dropping the unread test
reddens both unread cases; dropping the model test reddens "keeps its place over a look-alike".

---

### Check: resolution-title-spells-the-part-number

**Requirement:** A title that spells the client's own part number goes to a person
**Surface:** `spellsPartNumber` (`src/ranking.ts`), `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "a title that spells the client's own part number, whatever its spaces", "a spare part whose title states the product's own part number"; `test/newegg-names-another-brand-or-none.spec.ts`

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "spells the client's own part number|a spare part whose title"
```

**Expect**

All pass. "Blink 500 Pro X B2 …", sold as LORDWORLD under the seller's own model, goes to a person
for Saramonic's `BLINK500PROXB2` at Amazon, Best Buy, B&H and Newegg, before one that only looks
like it, and is proven where its page publishes the barcode. The reason names the other brand, or
none where it is the item's or not known; one whose page states the part number is filed as that.
Not carried: another barcode, a renewed one, a windscreen "for" it, "X B25", "iBlink", a word in
between, a part number of nine characters, of letters or digits only, and one only another store
proved. Nor is a spare part: "Vaxson LCD Screen Replacement 83JE01E2US", or ear pads called a
replacement or an accessory, unless a name of the item says so. The same microphone "with Charging
Case and Accessories", "with Accessories" or "& Accessories" still goes to a person; a "Neckband
Accessory" and a "Windscreen and Replacement Clip" do not. 🔴 Mutations: dropping any of those
conditions, either of those words or any of the three before "accessories", letting them excuse a
replacement, asking it of the client's name alone, asking it only where a part number needs its
brand, or letting a look-alike come first each redden a named test.

⚠️ **Known limit:** a listing of parts "and Accessories" that states the client's part number reads
as the product sold with some, and goes to a person. None of 23,753 saved cards is one (2026-12-25).

---

### Check: resolution-unbranded-listing-with-the-whole-name

**Requirement:** A listing under no brand that holds the whole name another store proved goes to a person
**Surface:** `unbrandedWords` (`src/ranking.ts`), `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "a listing under no brand, holding the whole name another store proved"; `test/newegg-names-another-brand-or-none.spec.ts`

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "a listing under no brand"
```

**Expect**

All pass. Razer's Kraken Kitty V2, sold under no brand, "-", "Generic", "Generic Brand" or
"Unbranded", goes to a person with its own reason, and is proven where its page publishes the
barcode. Not carried: another brand ("Generic Power Tools" is one), a word missing, the whole name
known only from the client, four words, none with a digit, another part number, a case "for" it, a
second-hand one, one beyond the 512 characters read, or another barcode. One of Razer's own comes
first, read or not, and the pink one before the black, which is still offered alone. Razer's own
listing with the part number in its title, under a seller's valid barcode, stays the proposal
beside it. On Newegg's real pages of 2026-12-25 (PreSonus, Razer, Adam and Saramonic, the last four
products it was wrongly said not to carry) the first is proven and the other three go to a person,
Razer's card naming "Generic Brand" and its page an empty barcode; `914a636` finds none of the
four. 🔴 Mutations: dropping any of those conditions, its place after the others and after an
unconfirmed one, its page or the known name's colour each redden a named test.

---

### Check: resolution-sellers-own-codes-rule-nothing-out

**Requirement:** A seller's own model or barcode does not rule a Newegg listing out
**Surface:** `QuerySupport.marketplaceCodesMayBeTheSellers`, `contradicts` (`src/ranking.ts`), `isManufacturersGtin` (`src/gtin.ts`), `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "a marketplace listing's own model and barcode, at Newegg"; `test/gtin.spec.ts` — "isManufacturersGtin", "holdsABarcode"

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts test/gtin.spec.ts -t "at Newegg|isManufacturersGtin|holdsABarcode"
```

**Expect**

All pass. The Wyze floodlight and the ASUS XC5, under models of their sellers' own, and the
Satechi mouse, under `482819823528`, go to a person, the last with the reason that the page
shows only the seller's own code and no barcode in the evidence. A model the title states,
another product's barcode, one of each, two in one field, Newegg's own listing and one with
no seller known stay not carried, and so do the listings at Amazon, Best Buy and B&H. A field
of words goes to a person as a page that publishes no barcode. The one page more, where the
look-up has one left, goes to a listing nothing is said against: it proves the item, fails it where unread, and
ruled out leaves the seller's. Beside a seller's listing, one with the client's part number
whose page went unread is asked again by the run and proves the item; one whose model is that
part number keeps its place under another product's barcode, and one whose title holds it
keeps its place under its seller's own. 🔴 Mutations:
dropping the title test, the seller test, the store's own fact, the 2-or-4 range, the check
digit, the one-number test, the words test, the order after other listings, the unread test,
the unconfirmed listing's place or the seller's reason each redden a named test; so do telling
`couldBeTheProduct` that a model may be its seller's, and asking that every barcode, not any,
be a manufacturer's.

---

### Check: resolution-never-offers-another-product

**Requirement:** A listing that is plainly another product is not offered to a person
**Surface:** `couldBeTheProduct` (`src/ranking.ts`), `mayBeOffered` in `resolveItem`
**Automated:** `test/match-review-offers-the-product.spec.ts`; `test/replays-unchanged.spec.ts` — "reproduces every row exactly"

**Do**

```bash
npx vitest run test/match-review-offers-the-product.spec.ts test/replays-unchanged.spec.ts
```

**Expect**

All pass. Of production's cases of 2026-12-24, eighteen listings are never offered (the
camera for a Scosche mount, the mug, the washers, the light bulb, seven laptops' screens and
screws, a camera's remote) and the ones that could be the product still are. The best
listing left takes the place; an unread one makes the item a failure; an agreeing barcode
still proves a listing whatever its title; and no page is opened that was not before. In
the four replays only one row differs: a Kingwin hub no longer offers two StarTech ones.
A page stating the exact part number keeps "Flush Mount Dome Camera by Ubiquiti"; the
brand alone does not keep another JOBY bracket; an unknown brand does not keep the
washers; and Razer's DeathAdder V3 is offered over a case that spells its part number. A
model of under four letters and digits that the part number merely holds (`1` in `10GBN9901`)
is no evidence under another brand or an unknown one, in all three places it is compared; one
of the item's own brand is, and so are four characters, an equal model and one holding the part
number. A keyboard of 2023 and an RTX 8000 are not offered for four digits of their model inside
the client's barcode; five are enough, and what ranks and opens a listing still counts four.
🔴 Mutations: counting four digits, or needing six; counting that model again in any of the three, counting its marks, never
counting it, taking an unknown brand as agreeing, dropping the evidence test, the brand-or-word test, the "for" cut, the brand
read anywhere, the part number the brand needs, the unknown-brand rule or the model name
as evidence each redden a named test.

---

### Check: resolution-another-model-is-never-offered

**Requirement:** Another model of the item's family is not offered to a person
**Surface:** `couldBeTheProduct`, `namesOneWhole` (`src/ranking.ts`), `mayBeOffered` in `resolveItem`
**Automated:** `test/match-review-offers-the-product.spec.ts` — "what Match Review may be offered", "a listing stating another model of the item's family"; `test/look-alike-goes-to-a-person.spec.ts` — "where something went unread, today's rule stands"

**Do**

```bash
npx vitest run test/match-review-offers-the-product.spec.ts test/look-alike-goes-to-a-person.spec.ts -t "may be offered|another model of"
```

**Expect**

All pass. Production's RTX 5090 is not offered for an RTX 5080, nor the 61-key Launchkey for
the 49, nor seven more of its cases that were (Alienware, Sapphire, Phanteks, Yeti, Bitspower,
SanDisk's 128GB card for the 32GB, WD's black drive for the blue one). A listing that names the
part number in its title, states it for another region (`-NA`, `-WW`, HP's `#ABA`; a colour's
`-BK` is none), holds the one the client's file cut short, or states one another store proved,
is. So is one whose title holds the model its name states and every other number of it (LG's C4,
Montech's RX120 PRO), until its page, read for this item or an earlier one, shows another
product's barcode; while nobody opened that page the item is a failure, never not carried.
Otherwise the item is not carried,
or goes to a listing that looks like it, read beside the other or opened after it; it is a
failure where a page or a search went unanswered; and the client's barcode still proves the
listing. The Wyze Cam OG (`WYZECGS`) is not offered for the Floodlight v2 (`WYZECFL2`) once its
page shows another barcode, because its model names no part number whole; it is while that page
is unread or publishes none, and a listing that looks like the product takes its place.

Under another barcode only a listing naming a part number of the item's whole is offered: Moza's
`RS07`, Intel's `BX80768265`, Ubiquiti's `UACC-AI-Theta-CMS` and DJI's `CP.MA.00000613.01 FM` are
not, whether or not the store answered the barcode with them; `SDPS31H-004T-GBCND`, a title
spelling it, before a "for" or after, Zoom's `ZV3-AG2-3` and a known one are. The right listing
under a barcode its seller bought (810084694435) is still filed for a person: WD's `WD40EFZZ`,
Lian Li's `GA2L24RB` and Adam's `H200`, which the item's name has too, as the model, and a title that goes on from a number the client's file cut at
15 characters. A title with `BX80768265KF` for a `BX80768265`, and the models `RZ04` and `BLACK`,
are not. 🔴 Mutations: asking for less than the whole, leaving out the model, the title, the region,
the item's barcode or the known ones, minding the hyphens, asking it before another barcode is
seen, taking a model with no digit, a piece of four characters the name has not or of three it has, not
taking one of four it has, any start of the number or any
length for a cut one, and `AM` for every maker's region, each redden a named test.

⚠️ **Known limit:** of 364 proven pairings that would be put forward under another barcode, one is
not (2026-12-25): Adesso's iMouse A30B (924373), whose title alone names `IMOUSE A30`. It is the
right mouse, proven at Best Buy by its barcode, and the test that refuses it is labelled a known
loss: one letter more is also what tells a 265KF from a 265. Its own barcode still proves it.

🔴 Mutations: offering it whatever its page shows, refusing it before its page is read, refusing
with it one another store proved, letting the start of a part number be enough again, not telling the
check the part numbers other stores proved, asking it of a listing that names the part number
too, reading no region or taking any two letters for one, dropping the name's model, asking for
the model without its other numbers or for the numbers without a model, and not telling it of
another barcode, or only of this item's, each redden a named test.

---

### Check: resolution-another-model-is-opened-last

**Requirement:** Another model of the item's family is opened after the rest of it
**Surface:** `isAnotherModel` (`src/ranking.ts`), the page loop of `resolveItem`
**Automated:** `test/match-review-offers-the-product.spec.ts` — "what is another model of the item's family", "another model of the item's family is opened after the rest of it"

**Do**

```bash
npx vitest run test/match-review-offers-the-product.spec.ts -t "another model of the item's family"
```

**Expect**

All pass. With three pages to open, LG's C4 comes before the B6, G6 and C6: the client's barcode
on it proves the item in one page, and another product's leaves it not carried after three. A G6
is still opened after it, and proven if it publishes the client's barcode. At Newegg and at Best
Buy, with more unrelated listings than pages, Corsair's kit under another spelling of its part
number, and the two products production proved under another part number (Razer's Atlas Pro,
SanDisk's 32GB card), are opened first; so is a G6 where a C4, new or renewed, ranks below the
unrelated ones. 🔴 Mutations: opening in the old order; putting such a listing after every other;
letting it change places with one of its family ranked below unrelated ones; and dropping any one
condition (the evidence, the part number named, the contradiction, the region, the known part
numbers, a name to go by, a number the title lacks, every name rather than one) each redden a
named test.

---

### Check: resolution-look-alike-one-page-more

**Requirement:** One page more is opened for a listing that looks like the product
**Surface:** `orLookAlike` in `resolveItem`
**Automated:** `test/look-alike-goes-to-a-person.spec.ts` — "the one page more"; `test/keeps-to-the-request-limit.spec.ts` — "the best listing it never opened goes to a person, its barcode unknown"; `test/newegg-names-another-brand-or-none.spec.ts`

**Do**

```bash
npx vitest run test/look-alike-goes-to-a-person.spec.ts -t "the one page more"
npx vitest run test/keeps-to-the-request-limit.spec.ts test/newegg-names-another-brand-or-none.spec.ts
```

**Expect**

All pass. One is opened, never two, and `requests` equals what was fetched. Its barcode
proves the item; unread, the item fails; no longer sold, it is a clean miss; behind an
unconfirmed listing, either leaves that listing as it was. One stating the client's part
number is filed as that. A listing the run already read another barcode on is never the
one. Where the item's own listings took the look-up's three pages it is not opened, and
the best of them goes to a person. At Newegg, Saramonic's listing is the sixth page: its
title spells the part number, so it goes to a person unopened, its barcode `null`. 🔴
Mutations: opening every look-alike reddens "is one, never two"; not asking what the run
already read reddens "is never a listing this run read another barcode on".

---

### Check: resolution-costco-own-numbers-never-verify

**Requirement:** Costco's own item numbers never prove a pairing
**Surface:** the Costco adapter's `parseProductPage`
**Automated:** `test/adapter-costco.spec.ts` — "a Costco-internal parent UPC is never published as a barcode", "are `4` and one of the page's item numbers, or a 49999… value", "on a page stating no item numbers, a 4000001… or 4000002… value is Costco's own (review finding 13)", "a parent-only page's 4000001… UPC is never published as its barcode"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "Costco-internal parent UPC|one of the page's item numbers|is Costco's own|parent-only page"
```

**Expect**

Four pass. Costco's internal values, `4` followed by one of the page's item
numbers, or a `49999…` value, or a `4000001…` / `4000002…` value on a page
stating no item numbers, are never published as a barcode, so they can never
verify anything.

---

### Check: resolution-costco-real-barcode-still-read

**Requirement:** Costco's own item numbers never prove a pairing
**Surface:** the Costco adapter's `parseProductPage`
**Automated:** `test/adapter-costco.spec.ts` — "never swallow a real barcode", "CONTROL: a real 400… EAN-13 is still a barcode, item numbers or none"

**Do**

```bash
npx vitest run test/adapter-costco.spec.ts -t "never swallow a real barcode|EAN-13 is still a barcode"
```

**Expect**

Two pass. A genuine EAN-13 beginning `400`, and every real barcode on the
committed pages, is still published. 🔑 The control: refusing every value
beginning `4` would pass the check above and lose real European barcodes.

---

### Check: resolution-known-part-number-asked-bare

**Requirement:** What another store proved decides what is asked, never what is proven
**Surface:** `knownQueries` and `askApart` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "what another store proved is asked apart from the client's own words"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "asked apart from"
```

**Expect**

All pass. The order is the barcode, each known part number, at most two pages, then
the client's own searches and pages, as many as the look-up has left; `100-100001973WOF` finds the listing
the client's cut `100-100001973WO` does not, in two requests. One the client's row
says already, the barcode as 14 digits, or `1` is not asked, `MGZ-NDSG-N07M-R2` is
asked beside `MGZNDSGN07MR2`, and one query is never paid for twice.
🔴 Mutations: dropping any one of those rules reddens a named test.

---

### Check: resolution-known-part-number-proves-nothing

**Requirement:** What another store proved decides what is asked, never what is proven
**Surface:** `askApart` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "two pages in all, and only a proof ends the item"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "only a proof ends the item"
```

**Expect**

All pass. A listing that is no longer sold, another barcode's, a partial answer
naming nothing, or off the store's own site proves nothing, and the item stays a
clean miss. Two pages in all: each value's first
listing of the item's brand that states it, then the others that do, then the store's
own order; of those that state it, the store's own offer comes before a marketplace
one. A page an earlier item of the run read is free, and one the barcode's answer
opened, read or no longer sold, is not opened again. 🔴 Mutations: accepting any of
those listings, one page or three, and the store's order alone each redden a named
test.

---

### Check: resolution-known-part-number-loses-nothing

**Requirement:** An item found by the client's own words is found whatever another store proved
**Surface:** `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "🔴 the client's own path ends exactly as it does with nothing known"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "ends exactly as it does with nothing known"
```

**Expect**

All pass. The same listing is filed, with the same alternatives and no failure, beside
a family name its siblings state (`SM-X520`, at Newegg and at Best Buy), a model twelve
products share (`H390`), a B&H listing no longer sold, a word all 48 of Amazon's
answers hold, and an unread page beside a refurbished proof. A listing shown to a
person stays the one shown, and a junk `1` leaves a clean miss. Every one of these
was lost or changed by the first version. 🔴 Mutations: putting the known listings in the
client's list, taking their pages from the item's own, ruling out what they found no
longer sold, and letting an unread one hold back a proof each redden a named test.

---

### Check: resolution-known-page-is-not-bought-twice

**Requirement:** An item found by the client's own words is found whatever another store proved
**Surface:** `askApart`, `probe` and `isSecondHand` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a page opened for another store's words, and the client's own path", "asks one query once, whichever path asks it first"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "and the client's own path|asks one query once"
```

**Expect**

All pass. Of four listings stating the client's part number, two were opened already
for another store's: neither is bought twice, and the look-up's third page proves the
third. A listing whose page said it is used is offered beside the proven one with no
price and no stock, though its card shows both. 🔴 Mutations: buying the page again, and
judging it by its card, each redden a named test.

---

### Check: resolution-known-part-number-finds-it-second-hand

**Requirement:** A product another store's part number finds only second-hand is that listing
**Surface:** `askApart` and `notFound` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a second-hand listing that agrees, found by what another store states"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "a second-hand listing that agrees"
```

**Expect**

All pass. Second-hand by its title or its store's condition, on its card or only on its
page, the listing is the item with no price and no stock, after the client's own words
were asked in full. New listings have the two pages first, and a used one only what
they leave, and one that agrees is enough. With a new listing's page unread by either
path the item fails; read when the client's words find it again, it no longer holds the
used one back. With any search unanswered the item fails and no used
listing is filed. A listing the client's words prove, or show to a person, stands. 🔴
Mutations: opening the used one first, opening a second, ignoring an unread page of
either path, and ending the item before the client's words are asked each redden a
named test.

---

### Check: resolution-foreign-shop-is-not-read

**Requirement:** A page of another country's shop is a page nobody read
**Surface:** `parseSearchResults`, `parseProductPage`, `readListingPage` and `readCategoryPage` at Newegg, Amazon and B&H; `parseProductPage` and `readListingPage` at Best Buy and Costco; B&H's `isNoLongerSoldPage`; `notInDollars`; Newegg's and Amazon's `fetchProfile`
**Automated:** `test/another-countrys-shop-is-not-read.spec.ts`; `test/fetch-profile.spec.ts` — "states the US and the vendor's own wait for Newegg and Amazon"

**Do**

```bash
npx vitest run test/another-countrys-shop-is-not-read.spec.ts && npx vitest run test/fetch-profile.spec.ts -t "states the US"
```

**Expect**

All pass. Newegg Thailand's real answer for `100-100001973WOF`, 18,791.86 baht for a
$454 processor, is no answer, and Newegg New Zealand's real product page is no page:
with their words for the country and the currency changed to the US's, both are read
and priced in dollars. A country other than USA with dollars, or the USA with another
currency, is refused by all four readers; one naming neither is read as before. ⚠️ No
Amazon page in another currency was ever captured, so its statement is put on
committed pages. 🔴 Mutations: dropping the country, the currency, or the check in any
one reader reddens a named test.

At Best Buy, B&H and Costco a real product page priced in `CAD`, by its offer, B&H's
shop or Costco's price, is no page, and says so; in `USD` it is read as before. So are
B&H's search, category and discontinued-item pages, and a discontinued one in `CAD`
never says the listing is gone. ⚠️ The committed pages are distilled and state no
currency, so the statement is put on them in the whole pages' form; no page of any
of the three in another currency was ever captured, and no B&H category page with a
shop statement was saved. 🔴 Mutations: dropping any one statement or any one
reader's check reddens a test.

---

### Check: resolution-foreign-shop-is-asked-again

**Requirement:** A page of another country's shop is a page nobody read
**Surface:** `runList` with the real live fetcher and its disk cache
**Automated:** `test/a-retry-asks-again.spec.ts` — "so is a page of another country's Newegg, and its price is never filed"

**Do**

```bash
npx vitest run test/a-retry-asks-again.spec.ts -t "another country's Newegg"
```

**Expect**

One passes. A product page, then a search, first answered by another country's shop is
asked for a second time after the run, and the item is proven at the US answer's price.
Where the search is never answered by the US shop, the item is a failure, never a miss
and never a price.

---

### Check: resolution-miss-counts-what-another-store-proved

**Requirement:** A miss counts what another store proved
**Surface:** `askApart` and `miss` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a miss, and what was known", "a listing for a person, where the client names no brand"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "a miss, and what was known|names no brand"
```

**Expect**

All pass. An unanswered known search or page makes the miss a failure. With everything
answered, a listing whose card or page states `TL-SG1024` under the item's brand and
publishes no barcode is `unverifiable`, never `verified`. It is not shown where its
barcode disagrees, its brand is another's, the client names no brand, it is
second-hand, it states `TL-SG1024D`, or the value is "Doorbell PoE". Where the client
names no brand, the Adam H200 stating the client's own `AMS-H200` is shown; one stating a
part number only another store proved, one as plain as `H-2000`, or the client's for another
region is not. 🔴 Mutations: dropping any one of those conditions reddens its own case.

---

### Check: resolution-known-fields-refused-when-malformed

**Requirement:** What another store proved decides what is asked, never what is proven
**Surface:** `parseJob`, `readJobEnvelope`, `runDispatchedJob`
**Automated:** `test/known-at-another-store.spec.ts` — "the job carries what another store proved"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "the job carries"
```

**Expect**

All pass. Absent and `null` read as nothing known. A value that is not a list, a
third part number, an entry that is not text of 1 to 128 characters, an empty name
and one of 513 characters each refuse the job, naming the field and the item, from
the gateway and from a job file alike. Both fields reach the resolver.

---

### Check: resolution-verified-model-comes-from-its-page

**Requirement:** A proven listing is filed with the model its own page states
**Surface:** `evidence` in `resolveItem`, and the run's `ProbeMemory`
**Automated:** `test/known-at-another-store.spec.ts` — "a verified listing carries the model its own page states"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "carries the model its own page states"
```

**Expect**

All pass. On Amazon's captured search and product page for barcode 735858550444 the
finding carries `BX80768265KF`, which the search result does not state. It is
carried when an earlier item read the page, a blank model stays `null`, and an
`unconfirmed` listing keeps its search result's. 🔴 Mutation: carrying it for every
outcome reddens the `unconfirmed` case.

---

### Check: resolution-cut-part-number-asked-trimmed

**Requirement:** A part number cut at 15 characters is also asked without its cut end
**Surface:** `trimmedPartNumber`, and `trimmedQuery` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a part number cut at 15 characters is asked trimmed, after a miss"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "asked trimmed, after a miss"
```

**Expect**

All pass. `WDBWLG0120HBK` is the last search and finds the listing, proven by its
page's barcode; an item proven without it is never asked it, and one that is not
answered makes the miss a failure. It is not asked where the part number as written
found one, where another store states a part number, at 16 characters, where the piece
left is under 7 characters, has no digit or is words (`128GB USB-C`), or at a store that
answers a barcode; a name another store states as a model ("My Book") does not stop
it. 🔴 Mutations: dropping any one of those conditions reddens its own case.

---

### Check: resolution-part-number-asked-without-punctuation

**Requirement:** A part number is also asked without its punctuation
**Surface:** `plainPartNumber`, and `plainQueries` and `askApart` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a part number is asked without its punctuation, after a miss"; `test/query-plan.spec.ts` — "a part number without its punctuation"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts test/query-plan.spec.ts -t "without its punctuation"
```

**Expect**

All pass. `SDCZ73512GA46` is the last search and its listing the only one of three opened,
proven by its page's barcode; stated in a title alone it is opened too. Nine listings that
state nothing cost no page, and nine that state it cost two. Another store's part number
is asked plain as well, each form once. An item proven without it is never asked it, and
only Newegg is. A search or page nobody answered fails a miss, and on the second try
leaves a look-alike to a person. 🔴 Mutations: asking it for a proven item, at every
store, or opening every listing, each redden a named test.

⚠️ **Known limit:** the ranking still compares part numbers with their punctuation, so a
plain one the item's own searches return has no evidence of its own there. This search is
what opens it.

---

### Check: resolution-miss-asked-by-the-known-name

**Requirement:** A miss is asked by the name another store uses
**Surface:** `shortName`, `sharedName`, `listingsNamed`, and `nameQueries` and `askApart` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "a miss is asked by the name another store uses, where a store answers no barcode", "and then by the words that name shares with the client's own"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "asked by the name another store uses|the words that name shares"
```

**Expect**

All pass. The five products Newegg was filed as not carrying on 2026-12-24 are proven,
each with one more search and one more page. The name is asked last, once, and never
where it is unknown or was asked already. Three pages at most, and no look-alike page
beside them; another product's barcode proves nothing; a second-hand listing gives no
price; a search or a page nobody answered is a failure. A listing already found for a
person is not lost to that failure: it is filed on the second try, unless one of the
item's own questions went unanswered too. A listing opened by name that states the
client's part number or a known one, and no barcode, goes to a person; one the run read
another barcode on uses up no page; the store's own comes before a seller's.

PreSonus's Eris 3.5BT, not among the 36 listed for that name, is found by "PreSonus ERIS
3.5BT" and proven. That second question is asked only where the first proved nothing, never
where the store was asked it, and never where the names share one word with no digit, or only
a colour or "USB". It is the client's brand, then up to four words in the name's order, and
may open three pages, of those the look-up has left. Unanswered, it is what the name's own
search is. Both are searches like any other: the name is not asked once the look-up has made
Newegg's five, and the finding then says that it stopped at its limit.

🔴 Mutations: removing the page limit, the failure on a search nobody answered, the
second-try rule, the part-number test or the skip of a listing already read; asking the
second question first or whatever the first proved; leaving it the pages the first did not
open, or more than three; one word with no digit, words that say nothing, the brand twice or more than four
words, each redden a named test.

⚠️ **Known limit:** measured on 43 products Newegg sells, either question lists 36, and their
pages prove 30 of them, against 25 by the name alone and 27 with three pages for both
(2026-12-25). That was with no limit on the look-up. Within five searches, the name was asked
of 48 of 179 saved products: the questions before it take the five.

---

### Check: resolution-known-name-asked-only-without-barcode-search

**Requirement:** A store that answers barcodes, or lists its products, is asked nothing more
**Surface:** `nameQueries` in `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "which answers barcodes, is asked exactly what it was", "the known name has two of the three pages, and the client's what is left", "is looked up once where both names are one"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "asked exactly what it was|two of the three pages|looked up once"
```

**Expect**

All pass. Best Buy, B&H and Amazon are sent the same requests with another store's name
as without it, also for an item whose barcode is not one. Costco is looked up by it once,
first, and never again. 🔴 Mutation: removing either half of the condition on the store
reddens these.

---

### Check: resolution-leading-asterisks-are-not-asked

**Requirement:** The asterisks before a client's product name are never asked
**Surface:** `resolveItem`
**Automated:** `test/known-at-another-store.spec.ts` — "the client's name is asked without its leading asterisks"

**Do**

```bash
npx vitest run test/known-at-another-store.spec.ts -t "without its leading asterisks"
```

**Expect**

Passes. `** 27" IPS 27G10 *MON*` is searched as `27" IPS 27G10 *MON*`; `5* HOTEL
LAMP` is searched as written; a name of asterisks only is no name.

---

### Check: resolution-shorthand-name-spelled-out

**Requirement:** A row with no part number is searched by its name spelled out
**Surface:** `planSearch` / `planQueries` in the query plan
**Automated:** `test/query-plan.spec.ts` — the spelled-out block, including all 25 Newegg misses table-driven and the plan-equals-`6c1368d` table

**Do**

```bash
npx vitest run test/query-plan.spec.ts
```

**Expect**

All pass. Each of the 25 Micro Center names Newegg missed in production plans its spelled-out form (e.g. `MSI MAG X870E TOMAHAWK MAX WIFI`), with only whole tokens expanded (`WFH`, `AORUSX`, `WF-7` untouched; `AX`, `PRO`, `ICE`, `MAX`, `ATX`, `MATX` never expanded); a name already led by its brand is not prefixed again. 🔑 The control: for every input in the table, the plan without the fallback equals `6c1368d`'s exactly, so a row with a client part number, or any row's capped six queries, are unchanged.

---

### Check: resolution-spelled-out-only-after-an-empty-answer

**Requirement:** A row with no part number is searched by its name spelled out
**Surface:** the search loop in `resolveItem`
**Automated:** `test/spelled-out-fallback.spec.ts`

**Do**

```bash
npx vitest run test/spelled-out-fallback.spec.ts
```

**Expect**

All pass. The spelled-out form is asked only after the name as written answered a results page with no listings, and finds the listing the name could not. It is not asked when the name found a listing, when the name's fetch failed or came back as something other than a results page, or for a row whose client supplied a part number. Removing the empty-answer condition reddens the three "NOT asked" cases; passing no client part number reddens the client-part-number case.

---

### Check: resolution-limit-holds

**Requirement:** One look-up of a product keeps to its store's limit of requests
**Surface:** `LookUpLimit` in `src/look-up-limit.ts`, through which `resolveItem` buys every page
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "one look-up keeps to its limit, whatever is left to ask"; `test/known-at-another-store.spec.ts` — "nor is the page that says so bought again by the item's second try", "nor is it offered by a second try that proves the item without it"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "keeps to its limit"
npx vitest run test/known-at-another-store.spec.ts -t "nor is the page that says so|nor is it offered"
```

**Expect**

All pass, counted at the fetcher and not in the plan. At each of the five stores an item with
more to ask and more to open than it may makes exactly three searches and opens exactly three
pages, five and five at Newegg, Costco's list apart. The client's catalogue page and the
search-engine look-up are among the searches. What was not asked is no failed search, no unread
page and not on the trail. A failed item's second try has the same limit again, so an item costs
12 pages at most, 20 at Newegg, and buys no page the first read, whether the client's own words or
another store's opened it, under another barcode or with none: with two such pages known, the
second try has one left for the listing that proves the item, and with three it still has all
three. A page saying the listing is no longer sold is not bought again either, and the second try
never offers that listing. 🔴 One read before counts as opened: one that only another store's name finds, its page
showing its seller's own code, goes to a person on the second try too, whether this item or an
earlier one of the run read it, and is never filed as not carried. Nor is it passed over for
another where the second try's own search is the first of the client's to find it. An item nothing
says how to search for stays a failure at its limit, and the failure names the part numbers other
stores use that were searched.
🔴 Mutations: one page more, one search more, a page bought outside the limit, a page another
store's words opened not remembered, or remembered for other items too, a listing read before
passed over, or bought again, each redden a named test; so do a listing no longer sold
bought again, or offered by the second try.

---

### Check: resolution-run-keeps-no-page

**Requirement:** A run keeps what its pages said, never the pages
**Surface:** `createProbeMemory`, `runList`, `runReadJob` and `createIndexCache`, whatever each holds to a run's end
**Automated:** `test/a-run-keeps-no-page.spec.ts` — "what a run keeps of its pages does not keep the pages"

**Do**

```bash
npx vitest run test/a-run-keeps-no-page.spec.ts
```

**Expect**

All pass. Each reads 24 saved pages padded to over 1 MB, drops them, collects, and measures the
memory in use (heap and external: Node holds a string that size outside the heap) while the run
still holds what it holds: under 6 MB is left. The cases are a remembered page at each of the five
stores, a whole run with half of its items held back for a second try, a monitoring run's
readings, and Costco's product list. 🔴 Mutations: not copying the product page where it is
bought, the finding, the reading or the product list each leaves about 24 MB and reddens a named
test.

---

### Check: resolution-limit-keeps-proven

**Requirement:** One look-up of a product keeps to its store's limit of requests
**Surface:** `resolveItem`, over the committed replays
**Automated:** `test/exit-criterion-53-rows.spec.ts`, `test/exit-criterion-bestbuy-20-rows.spec.ts`, `test/exit-criterion-bh-20-rows.spec.ts`, `test/exit-criterion-costco-20-rows.spec.ts`, `test/replays-unchanged.spec.ts`

**Do**

```bash
npx vitest run test/exit-criterion-53-rows.spec.ts test/exit-criterion-bestbuy-20-rows.spec.ts test/exit-criterion-bh-20-rows.spec.ts test/exit-criterion-costco-20-rows.spec.ts test/replays-unchanged.spec.ts
```

**Expect**

All pass. Every row proven without the limit is proven with it, on the same listing: 19 at
Newegg's 53 rows, and Best Buy's, B&H's and Costco's.

⚠️ Measured once more on pages saved on 2026-12-25 and not committed: 905 products at five
stores, counted at the fetcher. No look-up passed its store's limit, no product was proven by
another listing, and no proven one said it had stopped. Of the 300 products production holds a
store, by the searches and pages each proof needed:

| Store | Limit | Proven, of those proven now | Requests for the 300 | Stopped at the limit |
|---|---|---|---|---|
| Best Buy | 3 and 3 | 144 of 150 | 984 | 144 |
| B&H | 3 and 3 | 117 of 117 | 817 | 150 |
| Amazon | 3 and 3 | 179 of 183 | 1,053 | 120 |
| Costco | 3 and 3 | 1 of 1 | 202 | 18 |
| Newegg | 5 and 5 | 117 of 127 | 1,504 | 112 |

At four and four Newegg keeps 110 for 1,299 requests, and at three and three 91 for 1,050.

---

### Check: resolution-unopened-has-no-price

**Requirement:** One look-up of a product keeps to its store's limit of requests
**Surface:** `evidence` in `src/resolve.ts`
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "the best listing it never opened goes to a person", "so does one that only looks like the product"; `test/newegg-names-another-brand-or-none.spec.ts` — "one never opened reaches the gateway"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "never opened goes to a person|only looks like the product"
npx vitest run test/newegg-names-another-brand-or-none.spec.ts -t "reaches the gateway"
```

**Expect**

Three pass. Two at the look-up, one for the best listing and one for a listing with only the
product's part number in its title: each search result states $10.00 and in stock, and the finding
carries the listing with its barcode, price, price source and stock all null. The third is a whole
run on Newegg's saved search page for Saramonic 513598, whose result says $446.50 and in stock: what
is sent to the gateway has the same four null with `stoppedAtLimit`, and no picture is bought though
the item asks for one. 🔴 Mutations: the search result's price kept reddens all three; a picture
bought of it reddens the third.

---

### Check: resolution-limit-says-so

**Requirement:** A finding says that the limit ended its look-up
**Surface:** `stoppedAtLimit` on the resolution sent to the gateway
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "a finding says that the limit ended its look-up", "a finding with neither is sent as it always was, field for field"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "the limit ended its look-up|with neither"
```

**Expect**

All pass. An item with a question or a listing left when the limit was reached carries
`stoppedAtLimit: true`. One whose plan ended by itself carries no such field, nor does a proven
one, though more was left to open; its fields are the fifteen it always had. 🔴 Mutations: setting it on a proven finding, or whenever the
last search was made, each redden a named test.

---

### Check: resolution-says-brands-were-not-compared

**Requirement:** A finding for a person says that the brands were not compared
**Surface:** `brandNotCompared` on the resolution sent to the gateway
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "a finding says that the brands were not compared"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "the brands were not compared"
```

**Expect**

All pass. A listing for a person carries `brandNotCompared: true` where the client gave no brand
or the listing states none. Where both do, where a listing under no brand has a title that begins
with the client's, and on a proven finding or a miss, there is no such field.

---

### Check: resolution-newegg-asks-once

**Requirement:** Newegg is asked each question once
**Surface:** `ask` in `resolveItem`, and Newegg's `parseSearchResults`
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "Newegg is asked each question once"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "Newegg is asked each question once"
```

**Expect**

Two pass. "0 items" from Newegg's strict search costs one request, is reported as 0 listings and
leaves a miss with no failure. Its home page is no answer: the item fails, for the run's second
try.

---

### Check: resolution-newegg-asks-its-whole-plan

**Requirement:** Every search planned at Newegg is asked until a listing is the item's brand and part number
**Surface:** the plan's loop in `resolveItem`, `planSearch` and `hasConclusiveCandidate`
**Automated:** `test/keeps-to-the-request-limit.spec.ts` — "Newegg's plan is asked until a listing is the item's brand and part number"; `test/query-plan.spec.ts` — "the client's name and then the derivation come after the best, at Newegg"

**Do**

```bash
npx vitest run test/keeps-to-the-request-limit.spec.ts -t "Newegg's plan is asked until"
npx vitest run test/query-plan.spec.ts -t "come after the best, at Newegg"
```

**Expect**

All pass. After two searches answered with 36 or 70 other products each, and after one holding
another product whose model has four of the barcode's digits, the client's name and the number
taken from the barcode are still asked, and whichever finds the product proves it. A miss is clean
with all four on its trail. A listing of the client's brand whose model is the part number ends
the plan after one. Another maker's with that number does not (SteelSeries's 61606 is also an
Uttermost lamp), nor one the client gave no brand for, or a dash: the name proves the item. With
two part numbers from other stores the name is the fifth search. With no part number from the client
and two from the search-engine look-up, itself one of the five, the name and that number follow the
first, not the second. Best Buy still ends its plan past
60 listings, or at such a model, whoever makes it. 🔴 Mutations: either stop back at Newegg, the
brand not checked, the name asked last, or the name and that number asked after every part number,
each redden a named test.

⚠️ The order was measured on 179 products: the name ahead of the number from the barcode proves one
more (Koss's KPH7V) and loses none.

---

### Check: resolution-stem-any-case

**Requirement:** A part number is also searched without its region code, whatever its letter case
**Surface:** `partNumberStem`, `planQueries`
**Automated:** `test/identity-from-search-results.spec.ts` — "partNumberStem"; `test/query-plan.spec.ts` — "adds one search for the stem of", "adds a regional stem as an extra candidate, never a replacement"

**Do**

```bash
npx vitest run test/identity-from-search-results.spec.ts test/query-plan.spec.ts -t "partNumberStem|stem"
```

**Expect**

All pass. `K72337WW` and `k72337ww` each plan one search more, `Kensington K72337`. `ABC-12GWW`
and `BLACKUS` have no stem. 🔴 Mutation: matching upper case only reddens both files.

---

### Check: resolution-query-trail-counts-each-search

**Requirement:** Every search a resolution made reports how many listings it returned
**Surface:** `reportedQueries` and `resolveItem`; the resolution sent to the gateway
**Automated:** `test/query-trail.spec.ts`, `test/product-index.spec.ts` (the `index:<brand>` counts), `test/replays-unchanged.spec.ts` (every replay row's trail equals `queriesTried` and sums to `candidatesSeen`)

**Do**

```bash
npx vitest run test/query-trail.spec.ts test/product-index.spec.ts test/replays-unchanged.spec.ts
```

**Expect**

All pass. A two-query resolution sends `[{name, 0}, {spelled-out, 7}]`; an off-host listing still counts in its page's total; Costco's `index:<brand>` carries the entries it found; the trail always has `queriesTried`'s order and length, capped at 50 with each query cut to 500 characters. 🔑 The control: on all four replay records the trail's counts sum to `candidatesSeen`, the number the runtime already reported.

---

### Check: resolution-query-trail-unanswered-is-not-zero

**Requirement:** Every search a resolution made reports how many listings it returned
**Surface:** `reportedQueries`
**Automated:** `test/query-trail.spec.ts` — the failed-fetch and not-a-results-page cases

**Do**

```bash
npx vitest run test/query-trail.spec.ts -t "null"
```

**Expect**

A search whose fetch failed, or whose page was not a results page, reports `null`; an empty results page reports `0`. Changing the fallback for an unanswered query to `0` reddens three tests.

---

### Check: resolution-derived-brand-needs-agreement

**Requirement:** A brand is derived from search results only when they agree on it
**Surface:** `inferBrand` and `identityFromSearchResults`
**Automated:** `test/derived-brand-needs-agreement.spec.ts`, `test/client-part-number-and-brand.spec.ts` (the corrected control), `test/identity-from-search-results.spec.ts`

**Do**

```bash
npx vitest run test/derived-brand-needs-agreement.spec.ts test/client-part-number-and-brand.spec.ts test/identity-from-search-results.spec.ts
```

**Expect**

All pass. "WIRELESS MOUSE M310/…" titles (the September Amazon case) yield no brand, alone or with a second Wireless title; two titles leading "Logitech" in different case agree; one title, or one listing repeated, yields none; "UPC …", "New …", "64GB …" twice yield none, while "3M …" twice yields 3M (the control); a Hebrew title with "M310" mid-title yields none. Over the 68 committed search-engine pages, every derived brand is a maker behind those pages. An uploaded brand outranks titles that agree on another word. Removing the agreement rule, the stoplist or the dedupe reddens a named test.

---

### Check: resolution-derived-brand-replays-unchanged-but-named

**Requirement:** A brand is derived from search results only when they agree on it
**Surface:** the `newegg-53` replay
**Automated:** `test/replays-unchanged.spec.ts`, `test/unanswered-probes.spec.ts`, `test/exit-criterion-53-rows.spec.ts`

**Do**

```bash
npx vitest run test/replays-unchanged.spec.ts test/unanswered-probes.spec.ts test/exit-criterion-53-rows.spec.ts
```

**Expect**

All pass. 11 rows of `newegg-53` lose a brand and the queries built on it, named in the change log; no outcome or listing changes, except 812348012993, which now stops at a corpus gap (the phrase its plan reaches was never recorded; answered empty off-corpus it proposes the same listing). It is the only exemption in the unanswered-probes comparison, which asserts there is exactly one and fails if the row resolves again.

---

### Check: runtime-honours-retry-after

**Requirement:** A refused batch is sent again after the wait the gateway names
**Surface:** `GatewayClient` / `ReadRunClient` (every event, the job fetch)
**Automated:** `test/refused-batch-is-resent.spec.ts`

**Do**

```bash
npx vitest run test/refused-batch-is-resent.spec.ts
```

Under fake timers, answer an event 429 with `Retry-After: 7`, then 200; separately 503 with an HTTP-date 12 s ahead, then 200; a job fetch and a read run's event 429 then 200.

**Expect**

All pass. No second request at 6.999 s, the second at 7 s, and the event applied once; the HTTP-date is waited out to 12 s; the job fetch and the read event are resent after their named waits. 🔴 Mutations: ignoring `Retry-After` reddens the 7-second test; not reading an HTTP-date reddens the HTTP-date test.

---

### Check: runtime-resend-is-bounded

**Requirement:** A refused batch is sent again after the wait the gateway names
**Surface:** `nextWait`, `retryAfterMs`
**Automated:** `test/refused-batch-is-resent.spec.ts`

**Do**

Answer every attempt 429 `Retry-After: 0`; separately 503 with no wait named; `Retry-After: 120`; `Retry-After: 301`; a job fetch at 429 forever.

**Expect**

6 requests then `unreachable`; 6 requests with waits of 5, 15, 30, 60 and 120 s (about 3 min 50 s, inside the bound); 3 requests (two 120 s waits, a third would pass 5 minutes); 1 request and no wait at all; the job fetch throws after 6. A `Retry-After` that is neither whole seconds nor a readable date — `1.5`, `-1`, or one dated before 1970 — is read as none named, so the backoff's 5 s applies. 🔴 Mutations: one attempt too many, no wait bound, the old doubling backoff, accepting a pre-1970 date, and reading `1.5` as a date each redden a named test.

---

### Check: runtime-never-resends-another-4xx

**Requirement:** A refused batch is sent again after the wait the gateway names
**Surface:** `postWithRetries`
**Automated:** `test/refused-batch-is-resent.spec.ts`, `test/gateway-client.spec.ts`

**Do**

Answer an event 400, 401, 403, 405, 409, 413 and 422, each naming `Retry-After: 1`; separately 404.

**Expect**

One request each: `refused` with the status, and `run-gone` for the 404. 🔴 Mutation: resending every 4xx reddens it.

---

### Check: runtime-fails-loudly-resolution

**Requirement:** A resolution run that cannot file its findings never reports success
**Surface:** `GatewayReporter`, `runDispatchedJob`, the container's exit code
**Automated:** `test/unfiled-run-fails-loudly.spec.ts`, `test/reporting-reporter.spec.ts`

**Do**

```bash
npx vitest run test/unfiled-run-fails-loudly.spec.ts test/reporting-reporter.spec.ts
```

Refuse every findings batch 429 until the client gives up: through the reporter, through a dispatched run (batches of one, four items; with evidence capture on; and a run that crashes afterwards), and through the container entry point against a gateway and queue on the loopback with a replayed corpus. Separately: refuse with a 400; and send the container SIGTERM as its first batch arrives, answering that batch 429 `Retry-After: 60` (fake timers, 27.1 s past the signal), and as a control accepting it.

**Expect**

All pass. No `completed`, `yielded` or `error` is sent, in each case; the batch is kept and counted (`unfiled` equals the findings made); the log line reads "N finding(s) could not be filed"; the run takes no new item after the failure — after a 400 as well — and buys fewer pages than a run that files; no evidence is uploaded once filing has stopped (four pages when it works); the crash is rethrown with no `error`; the container exits 1. Stopped mid-resend, the container gives up at 27 s, has sent only the batch, and exits 1; the control sends `completed` and exits 0. A control whose batches clear inside the bound sends `completed` and exits 0; a 400 refusal still lets `error` through. 🔴 Mutations: splicing a batch before it is sent, sending `completed` after the failure, sending `error` after it, exit 0, taking new items after it, taking new items after a 400, uploading evidence after filing stopped, and counting nothing unfiled while reporting is still on (the SIGTERM case) each redden a named test.

---

### Check: runtime-failure-not-rerun-by-kubernetes

**Requirement:** A resolution run that cannot file its findings never reports success
**Surface:** runtime + queue + gateway, local
**Automated:** Manual (the catalogue-size rehearsal)

**Do**

Stop the local 3010 gateway for longer than the 5-minute resend window during a leg, then start it again.

**Expect**

The container exits 1; one pod for the task; the leg ends failed; the next leg serves only the unfiled items, and its request count equals the unfiled count.

---

### Check: runtime-resend-files-once

**Requirement:** A resent batch is filed once
**Surface:** runtime + gateway, local
**Automated:** Manual (the catalogue-size rehearsal, with `RESOLUTION_REPLAY_DROP_ANSWER_EVERY`)

**Do**

Replay a run with the answer to every Nth findings batch discarded, so each such batch is sent again.

**Expect**

One match and one observation per item of every resent batch.

---

### Check: runtime-rehearsal-hooks-stay-in-replay

**Requirement:** A resent batch is filed once
**Surface:** `fetcherFromEnv`, `replayDropAnswerEvery`, `GatewayReporter`
**Automated:** `test/replay-rehearsal-hooks.spec.ts`

**Do**

```bash
npx vitest run test/replay-rehearsal-hooks.spec.ts
```

**Expect**

All pass. `RESOLUTION_REPLAY_PAGE_DELAY_MS` is never read on the live path (the environment records no read of it); in a replay each page is served after the delay and not before. `RESOLUTION_REPLAY_DROP_ANSWER_EVERY` set on a live run is refused at start-up; in a replay, every second batch is sent twice and the acknowledgement journal holds each finding once. 🔴 Mutations: reading the delay before the replay check, and not refusing the hook on a live run, each redden a named test.

---

### Check: resolution-image-only-from-the-store

**Requirement:** A listing's image is published only from the store
**Surface:** `safeImageUrl`, every adapter's product page and search
**Automated:** `test/safe-image-url.spec.ts`

**Do**

Read a saved product page and a saved search of each store as it is; with its image host changed to the store's own; and with it changed to another. Give the function a look-alike host, a user name, a backslash, a port, `http:`, `data:`, `javascript:`, a relative path and 1,001 characters.

**Expect**

The image kept, kept, and none. None for each of the others. Newegg states a file's name, and its address is always on its image host. 🔴 Mutations: any https host, the raw text sent, no length, each store's image host forgotten, and the store's own hosts left out, each redden a named test.
