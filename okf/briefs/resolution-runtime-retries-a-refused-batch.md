---
type: Brief
title: A batch the gateway refuses is sent again, and a run that still cannot file never reports success
description: Findings and readings the gateway refuses for being too many, or cannot take for a moment, are sent again after the wait it names, within a bound; a run that still cannot file fails loudly instead of claiming success.
tags: [competitor-insights, runtime-callback, rate-limit, micro-center, catalogue-scale]
timestamp: 2026-12-18
---

# A batch the gateway refuses is sent again, and a run that still cannot file never reports success

Phase MC-3 (catalogue scale), goal G3: a whole-list resolution and a daily pass finish cleanly, every
leg ending on the job limit and never on a refused request, every batch filed. The gateway's half
(each run held to its own ceiling, the wait named on a refusal) is `aeo-backend`'s row
`insights-runtime-callbacks-are-not-rate-limited`.

## Narrative

**What happens today.** A run sends what it found to the gateway in batches. When the gateway answers
"too many requests", the run stops sending for good and still ends as if it succeeded. When the gateway
cannot take a batch for a moment, the run tries four times in about seven seconds, drops the batch and
carries on to "completed".

**Why that is a problem, and for whom.** Either way, findings the retailer was already paid for are
lost: the gateway marks those items unresolved, and nothing says why. For Micro Center that is a daily
pass that silently misses part of the catalogue; for Meriwether it is spend with nothing to show for it.

**What will be different.**
- A batch refused as too many, or not taken for a moment, is sent again after the wait the gateway
  names — or, when it names none, after waits long enough to outlast a gateway restart — a bounded
  number of times. A batch is kept until the gateway has accepted it.
- A run the cluster stops while a batch is still waiting to be sent again ends as failed, never as
  succeeded. No evidence is kept once the run has stopped filing.
- If it still cannot file, the run never reports success.
  - A **resolution run** stops taking new items, sends no ending of its own and ends as failed. The
    queue marks it failed, the gateway ends only that turn, and the next turn serves only the items
    whose findings were not filed.
  - A **read run**, which has no next turn, says it failed, naming how many readings were not filed,
    and ends as failed.
- **What a failure can buy again is bounded.** Each next turn buys pages only for the still-unfiled
  items, and the run fails after three turns in a row file nothing. So a run that cannot file spends at
  most 3 × the unfiled items' pages.
- A page of evidence refused because the run is going too fast is sent again after the wait the gateway
  names. One refused because the organization's evidence allowance is spent is not: asking again does
  not change it.

**What somebody can do afterwards.** Trust that a run reporting success filed everything it found, and
that one which could not file is visible as a failure.

**What is deliberately not included.**
- Retrying a request to a retailer. CI-7.1's one request per match is unchanged.
- Resending a refusal no resend can fix (a malformed batch, a wrong credential): those still stop the
  filing at once. A run they stop now also takes no new item and ends as failed rather than succeeded.
- **Test tooling, not a product setting:** two settings that exist only for a replayed rehearsal — a
  delay on each replayed page, so a rehearsal runs at a retailer's pace, and the discarding of every Nth
  answer, so a rehearsal can prove a resent batch is filed once. A paid run never reads the first and
  refuses to start with the second set.

## Screens

None. The behaviour is the runtime's; what a person sees is the run's existing turn history and error.

## States

- **Empty:** not applicable; a run always has a list.
- **Loading / partly loaded:** a batch waiting out the gateway's named wait. Nothing new is filed until
  it is accepted or the bound is reached.
- **Error:** the job fetch itself is resent the same way; a job that still cannot be fetched ends the
  container as failed, as before.
- **Exists but its parts do not:** a run the gateway says has ended is never resent to; the run stops,
  as before.
- **Permission denied:** a wrong credential is never resent; filing stops at once, as before, and the run
  ends as failed.
- **Over limit:** at most 6 attempts and at most 5 minutes of waiting per batch (each attempt may also take up to 30 s to answer, so about 8 minutes in all). Then the run fails loudly.

## Scenarios

The scenarios moved, verbatim, to the capabilities that prove them.

#### Scenario: A refused batch is sent again after the wait the gateway names
In [competitor-resolution](/capabilities/competitor-resolution.md).

#### Scenario: A resolution run that cannot file its findings never reports success
In [competitor-resolution](/capabilities/competitor-resolution.md).

#### Scenario: A read run that cannot file its readings never reports success
In [listing-reads](/capabilities/listing-reads.md).

#### Scenario: A resent batch is filed once
In [competitor-resolution](/capabilities/competitor-resolution.md).

#### Scenario: A page of evidence refused at the run's ceiling is sent again; a spent allowance is not
In [resolution-evidence-capture](/capabilities/resolution-evidence-capture.md).

## Data each screen needs

None; there is no screen.

## Invented fields to check

- **6 attempts and 5 minutes of waiting per batch (each attempt may also take up to 30 s to answer, so about 8 minutes in all).** Ours. Five minutes outlasts the gateway's
  one-minute ceiling window several times over; longer would keep a container alive on a gateway that is
  down.

## Open dependencies

- **Kubernetes must never re-run a failed turn.** The queue's catalog entry for this runtime must not
  retry a failed container (read 2026-12-18: it does not). Read back before this row is released; if it
  retries, the release stops and Leo decides. Owner: Leo.
- **The gateway names the wait** (row `insights-runtime-callbacks-are-not-rate-limited`, owner: Leo). It
  is released before this row.
- **End to end** (row `insights-catalogue-size-rehearsed`, owner: Leo): a forced resend and a forced
  failure against the local gateway prove "filed once" and "the next turn serves only the unfiled items".
