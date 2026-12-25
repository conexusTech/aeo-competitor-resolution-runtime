---
type: Capability
title: A run is taken from the queue, streamed back to the gateway, and resumable
description: How this container is started, where it gets the client's list, how findings reach the gateway as they are made — at least every minute — how a run hands back unfinished work when its time limit is spent or the cluster stops it, and what a run killed part-way does and does not repeat when it starts again.
---

# A run is taken from the queue, streamed back to the gateway, and resumable

The queue starts this container with **one environment variable** and keeps the
job in the portal's own database. So the container fetches its reference,
fetches the client's list from the gateway, and streams findings back as it makes
them — reporting to the same durable callback the gateway built for it.

**Seeded 2026-09-10** by `resolution-runtime-gateway-dispatch`. Every scenario
below was executed, and **thirteen invariants were each broken deliberately and
shown to turn exactly the right check red**, then reverted.

**Extended 2026-11-11** by `insights-long-run-continues-past-the-job-timeout`,
the runtime's half: the last four scenarios — a run given a time limit, a run
the cluster stops, findings sent at least every minute, and every report naming
the container that sent it. Continuing a
handed-back run in a fresh container is the gateway's half, in `aeo-backend`.

⚠️ **Nothing here decides what a finding *is*.** Resolving one item and proving
the pairing is [competitor-resolution](/capabilities/competitor-resolution.md);
this is about how a run is started, reported and resumed.

⚠️ **Not yet run through the queue in production.** Registering the image in the
`conqrse-queue` catalog is a write to a live system and belongs to a runbook. So
these scenarios are proven against the contract's own surfaces — which is
everything the container can prove about itself, and it is why every check here
is automated.

Module map and the traps: [service.md](/service.md).

## Scenarios

#### Scenario: The job comes from the queue by reference, never from the environment or a file

- GIVEN a container started by the queue with only a task reference
- WHEN it works out what to do
- THEN it reads the task record and takes the run, tenant and organization from it
- AND it fetches the client's list from the gateway rather than from the dispatch
- AND a payload missing any required field is refused before anything is spent, naming every field that is absent
- AND a field name the gateway does not use is refused rather than accepted as a synonym

**Checked by:** dispatch-is-by-reference, dispatch-list-comes-from-the-gateway, dispatch-partial-payload-refused, dispatch-wrong-field-name-refused

#### Scenario: A container that cannot report refuses before it spends

- GIVEN a run whose queue address or gateway credential is not configured
- WHEN it starts
- THEN it refuses, naming the variable that is missing and where to declare it
- AND no request is made to the retailer

**Checked by:** dispatch-missing-queue-url-refused, dispatch-missing-credential-refused

#### Scenario: A run that has already ended is never started again

- GIVEN a run the gateway no longer considers live
- WHEN the container asks for its job
- THEN it stops without spending anything
- AND it exits as a container with nothing to do rather than as a failure

**Checked by:** dispatch-ended-run-has-no-job, dispatch-ended-run-is-not-a-failure

#### Scenario: Findings reach the gateway as they are made, not at the end

- GIVEN a run working through a client's list
- WHEN findings accumulate
- THEN they are sent in batches while the run is still going
- AND a batch never exceeds what the gateway will accept
- AND progress is reported without holding up the work

**Checked by:** dispatch-streams-in-batches, dispatch-batch-respects-the-gateway-cap, dispatch-progress-does-not-block

#### Scenario: A report never describes a finding that is not on disk

- GIVEN a finding the run has just made
- WHEN it is offered for reporting
- THEN the journal already holds it
- AND the ordering holds however many items are worked at once

**Checked by:** dispatch-journal-precedes-the-report

#### Scenario: What the gateway accepted is remembered, and only that

- GIVEN a batch of findings sent to the gateway
- WHEN the gateway accepts them
- THEN they are recorded as accepted
- AND a batch the gateway could not be reached about is recorded as nothing
- AND a batch the gateway refused is recorded as nothing

**Checked by:** dispatch-acknowledged-only-after-acceptance, dispatch-unreachable-records-nothing, dispatch-refused-records-nothing

#### Scenario: A run killed part-way resumes without re-buying or re-reporting

- GIVEN a run that was killed after part of a client's list
- WHEN it is started again over the same list
- THEN nothing already resolved is fetched again, and nothing is spent on it
- AND nothing the gateway already accepted is sent again
- AND findings that were made but never accepted **are** sent again
- AND a record whose last line was truncated mid-write is still usable

**Checked by:** dispatch-resume-buys-nothing-again, dispatch-resume-reports-nothing-twice, dispatch-resume-resends-the-unaccepted, dispatch-truncated-record-survives

#### Scenario: A reporting problem never throws away paid work

- GIVEN a gateway that cannot be reached, or that refuses what it is sent
- WHEN a run is under way
- THEN the run continues and keeps journalling its findings, for as long as a transient failure stays inside the resend bound
- AND a transient failure is retried while a refusal is not
- AND a refusal, or a transient failure past the bound, stops the run taking items, so no page is bought that cannot be filed
- AND a lost progress report costs nothing but a stale number

**Checked by:** dispatch-outage-does-not-end-the-run, dispatch-transient-is-retried, dispatch-refusal-is-not-retried, dispatch-lost-progress-is-harmless

⚠️ **Narrowed 2026-12-18 by `resolution-runtime-retries-a-refused-batch`.** A transient failure (429,
5xx, the network) is resent after the gateway's `Retry-After`, else after 5, 15, 30, 60 and 120 s — up
to 6 attempts and 5 minutes of waiting (each attempt may also take up to 30 s to answer, so about 8 minutes in all). Past that, **or on a refusal no resend fixes** (400, 401, 403), the run
stops taking items and uploads no more evidence, sends no `completed` or `yielded`, and the container
exits 1; the next leg serves the unfiled items — see the last scenarios of
[competitor-resolution](/capabilities/competitor-resolution.md). A refusal still lets an `error` through
on a crash; a transient failure past the bound does not.

#### Scenario: A run the gateway says is gone stops rather than spending more

- GIVEN a gateway reporting that the run no longer exists
- WHEN the container learns this mid-run
- THEN it stops taking new items
- AND it does not claim the run completed

**Checked by:** dispatch-gone-run-stops-the-work, dispatch-gone-run-is-not-a-completion

#### Scenario: However a run ends, the gateway is told

- GIVEN a run that finishes, and separately one that crashes
- WHEN it ends
- THEN a clean finish reports completion and a crash reports the failure
- AND either way the findings already made are sent first
- AND the requests actually spent are reported, excluding anything served from cache

**Checked by:** dispatch-clean-finish-reports-completion, dispatch-crash-reports-the-failure, dispatch-findings-sent-before-the-terminal-report, dispatch-requests-exclude-cache-hits

#### Scenario: A run whose account is refused stops, and leaves what it did not finish untried

- GIVEN a run under way when the page-reading service refuses our account: a page or a picture still answered 401 or 402 on its last attempt, or an empty 200 whose headers carry such a refusal
- WHEN that answer arrives
- THEN nothing more is sent, for a page or a picture, and no further item is started
- AND an item already proven by its barcode is filed, and so is one whose whole look-up was answered
- AND an item whose look-up the refusal cut short is not filed, neither as failed nor as not carried, so it still counts as untried
- AND an item whose first look-up had failed is neither tried again nor filed
- AND after the findings, the run ends in an error that says our account was refused and gives the reason `account_refused`, with what was spent; how many products this container did is in its log only, because a run spans several containers
- AND it is never handed back, even when its time limit or a stop came too, because that would start another container at once
- AND a run with nothing left to do reports completion
- AND a 401 whose later attempt gets the page, a 403, or a retailer's own 401 relayed inside a 200, stops nothing
- AND the service is named only in the container's log, once, with no credential

**Checked by:** dispatch-refused-account-sends-nothing-more, dispatch-refused-account-wrapped-in-a-200, dispatch-refused-account-stops-the-run, dispatch-refused-account-leaves-cut-off-items-untried, dispatch-refused-account-items-in-flight, dispatch-refused-account-retries-nothing, dispatch-refused-account-never-yields, dispatch-refused-account-completes-when-nothing-is-left, dispatch-other-refusals-stop-nothing, dispatch-refused-account-log-has-no-credential

🔑 **Telling our refusal from the retailer's.** The service's documentation
(docs.brightdata.com/products/web-unlocker/error-codes) says a request refused
before it is unlocked gets a real 401, while a target's own status comes back
inside a 200, as `x-brd-status-code`. So a plain 401 is taken as ours. ⚠️ That is
documented, not measured (see [listing reads](/capabilities/listing-reads.md)).
⚠️ Our refusal can come inside a 200 too: recorded 2026-11-09 as
200, 0 bytes, `x-brd-status-code: 401`, `x-brd-err-code: client_10050`
(`ip_blacklisted`). A carried 401, 402 or 407 is therefore ours only with an
`x-brd-err-code` (or `x-brd-error-code`) that starts `client_`, or an
`x-brd-error` that starts `Auth Failed`.

#### Scenario: A failure's words carry no credential

- GIVEN an error whose words quote a key, a password, a token or a proxy login, as Node's own do when it refuses to send an `Authorization` header
- WHEN the failure is reported: of an item, a listing, a category, a screenshot or a whole run
- THEN those values are replaced by "[redacted]" and the rest is sent as it was said
- AND a failure with nothing to hide is sent unchanged

**Checked by:** dispatch-failure-notes-carry-no-credential

#### Scenario: A run can still be driven with no queue and no gateway

- GIVEN a job described in a file
- WHEN the container is started without a task reference
- THEN it runs the list and reports to standard output
- AND it needs neither the queue nor the gateway to do so

**Checked by:** dispatch-file-mode-needs-no-services

#### Scenario: The retailer is named by the job, and refused early if unsupported

- GIVEN a job naming a retailer this image carries no adapter for
- WHEN the run starts
- THEN it refuses by name, before anything is spent
- AND the adapter is chosen from the job rather than from the dispatch

**Checked by:** dispatch-unknown-retailer-refused-by-name, dispatch-adapter-comes-from-the-job

#### Scenario: A run given a time limit hands back what it has not reached

- GIVEN a run whose job says to take no new item after a set number of seconds
- WHEN that time passes with items still to do
- THEN no further item is started, and nothing is bought for one
- AND an item already started is finished and its finding is filed
- AND items whose first look-up failed are still tried a second time in this container, for up to 30 minutes past the limit; any not reached by then are filed as the failures they were, never as not carried
- AND the items handed back are only those never started, so no item is both filed and handed back
- AND every finding is filed before the run is handed back, and the hand-back carries what this container spent
- AND a run that finished every item inside its time reports completion, exactly as a run with no limit does
- AND a job with no time limit is worked to the end however long it takes, while a limit that is not a whole number of seconds from one to a day is refused before anything is bought

**Checked by:** dispatch-time-limit-read-from-the-job, dispatch-time-limit-takes-no-new-item, dispatch-time-limit-finishes-the-item-in-flight, dispatch-time-limit-retries-what-it-held-back, dispatch-retry-cap-files-the-first-attempt, dispatch-hand-back-is-only-what-was-never-taken, dispatch-hand-back-files-findings-first, dispatch-hand-back-carries-the-spend, dispatch-time-limit-completes-when-nothing-is-left, dispatch-no-time-limit-never-hands-back

#### Scenario: A run the cluster stops files what it found and hands back the rest before it is killed

- GIVEN a run under way when the cluster tells its container to stop — an eviction, the queue's deadline, a cancel or a node drain
- WHEN the signal arrives
- THEN no further item is started
- AND items already started get up to 20 seconds to finish, and one still going after that is left for the next container
- AND every finding made is filed, then the run is handed back, all inside the cluster's 30-second grace period
- AND a gateway that does not answer cannot keep the container alive past that grace period: at worst the hand-back is abandoned unconfirmed, and the container still ends
- AND an item whose first look-up failed is not tried again but filed as that failure — unless an item stuck in flight uses up the wait first, when it is left for the next container and the log says how many
- AND nothing is filed after the hand-back: an item that finishes late is left for the next container, with no finding and no evidence uploaded for it, and no progress report arrives after it
- AND a second signal changes nothing
- AND a run told to stop after its last item finished reports completion

**Checked by:** dispatch-stop-takes-no-new-item, dispatch-stop-waits-for-items-in-flight, dispatch-stop-abandons-a-stuck-item, dispatch-stop-never-outlasts-the-grace, dispatch-stop-files-held-back-first-attempts, dispatch-stop-names-held-back-left-unfinished, dispatch-stop-files-nothing-after-the-hand-back, dispatch-stop-uploads-no-evidence-after-the-hand-back, dispatch-end-is-the-last-event, dispatch-stop-ends-the-process-itself, dispatch-stop-ignores-a-second-signal, dispatch-stop-after-the-last-item-completes, dispatch-stop-in-a-real-process

#### Scenario: A finding never waits more than a minute to reach the gateway

- GIVEN a run making findings slowly, or a short list that never fills a batch
- WHEN a finding has waited a minute
- THEN it is sent, with everything waiting beside it, without waiting for the batch to fill
- AND the minute counts from the oldest waiting finding, so a steady trickle cannot hold them back
- AND a full batch is still sent at once
- AND the end of the run is never reported ahead of a batch still on its way, and a finished run is not kept alive by the wait

**Checked by:** dispatch-findings-wait-at-most-a-minute, dispatch-minute-counts-from-the-oldest, dispatch-short-list-reports-as-it-goes, dispatch-end-never-overtakes-a-batch, dispatch-no-wait-left-behind

#### Scenario: Every report says which container of the run sent it

- GIVEN a run that may be worked by several containers, one after another
- WHEN the job names the container it was given to
- THEN every report that container sends about the run — progress, findings, completion, hand-back, failure — names it
- AND a job that names no container gets reports exactly as before
- AND a name that is not a well-formed identifier is refused before anything is bought

**Checked by:** dispatch-leg-id-read-from-the-job, dispatch-every-event-names-its-leg, dispatch-no-leg-no-change
