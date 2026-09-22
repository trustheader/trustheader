# How assessment works

TrustHeader's domain assessment engine runs a fixed set of checks against a monitored domain's DNS
posture and turns the results into a single weighted score. This page covers the engine: the
registry that holds checks, the finding contract every check must return, how prerequisites gate
dependent checks, and how scoring turns findings into a grade. For the checks themselves, see
[Check catalogue](check-catalogue.md).

## The check registry

Every check is a plain object matching a frozen `Check` interface (`src/shared/types.ts`), paired
with a list of prerequisite check IDs via `defineCheck()` (`src/assessment/registry.ts:39`). The
registry that actually runs checks, `createCheckRegistry()`, takes a module map — a
`Record<string, { default: CheckPlugin }>` — and is deliberately generic: it knows nothing about
which checks exist.

The module map itself lives in one file, `src/assessment/index.ts`, which statically imports every
check module and lists it once. This index is **owned by a single integration author by design**:
because every registered check has to be listed in the same object literal, two parallel lanes
adding checks at the same time would edit the same lines and collide. Keeping the registry
implementation (`registry.ts`) separate from the index (`index.ts`) means a check-author lane only
ever touches its own check module and never this shared wiring file.

Registration fails hard, not silently, in `discoverPlugins()` and `validateCheck()`
(`src/assessment/registry.ts:145`, `:195`): a module with no `default` export, a check missing a
required field, a duplicate check ID, or a prerequisite ID that names a check that does not exist
all throw during registry construction. A check ID must also match its category as a prefix (for
example `spf-record` must be categorised `spf`) under a fixed pattern
(`src/assessment/registry.ts:15`). None of this is recoverable at runtime — a malformed registration
prevents the Worker from starting an assessment at all, which is the point: a check silently missing
from a run is worse than a deployment that fails to boot.

Checks run in a fixed order: a topological sort over the prerequisite graph, with ties broken by
check ID (`src/assessment/registry.ts:215`). A cycle in the prerequisite graph is also a hard
construction-time error.

## The finding contract

Every check returns exactly one `Finding` (`src/shared/types.ts:83`): `checkId`, `status`,
`observed`, `expected`, `detail`. `status` is one of six values, and the distinction between them is
load-bearing for scoring and for how an operator should read a result:

| Status | Meaning |
|---|---|
| `pass` | The check ran and the domain met the expected posture. |
| `fail` | The check ran and the domain did not meet the expected posture. |
| `warn` | The check ran and found a posture that is not a clean pass but is not a `fail` either — a deprecated-but-working configuration, a partial deployment, or a state that merits attention without being wrong. |
| `info` | The check ran and produced a result worth surfacing that is neither a pass nor a problem — a recorded policy choice, a discovery result offered for context. |
| `skipped` | The check could not run to a conclusion because required evidence, configuration, or a prerequisite was unavailable. This is never a judgement about the domain's posture. |
| `error` | The check attempted to run and something failed unexpectedly — a DNS error, an unhandled exception, a result that failed the registry's own shape validation (`normalizeFinding()`, `src/assessment/registry.ts:285`). |

The registry itself only ever produces two additional synthetic findings, both fixed strings: an
`error` finding with detail `"Check execution failed."` when a check throws or returns a value that
does not match the `Finding` shape, and a `skipped` finding with detail `"Skipped because a
prerequisite check could not be completed."` when a prerequisite blocked the check
(`src/assessment/registry.ts:17-18`).

## Prerequisites: force-skip, not a retry

A `defineCheck(check, prerequisites)` call names the check IDs that must complete successfully
before this check is allowed to run. If any prerequisite's finding status is `skipped` or `error`,
the dependent check is force-skipped: the registry writes the fixed prerequisite-skip finding for it
and **the check's own `run()` is never called** (`src/assessment/registry.ts:64-82`).

This is correct, not merely cautious. A check that depends on another check's evidence has no
independent way to produce a meaningful result once that evidence is missing — running it anyway
would mean either fabricating an assumption about the missing prerequisite or duplicating the
prerequisite's own DNS lookups and error handling inside every dependent check. Force-skipping keeps
the failure mode explicit (the dependent's finding says exactly why it did not run) and keeps each
check's logic scoped to what it actually tests. For example `dnssec-algorithm` and
`dnssec-chain-broken` both require `dnssec-records`; `tls-dane` requires both `mx-hygiene` and
`dnssec-records`; `mx-null` requires `mx-hygiene`.

## Scoring

Scoring turns a set of findings into a single number, and the rule that must hold for the product to
be honest is this: **a skipped check contributes nothing to the numerator and nothing to the
denominator.**

Each check carries a severity — `critical`, `warn`, or `info` — which maps to a fixed weight
(`src/assessment/scoring.ts:44`):

| Severity | Weight |
|---|---|
| `critical` | 10 |
| `warn` | 5 |
| `info` | 1 |

`scoreFindings()` (`src/assessment/scoring.ts:55`) turns each finding into a `ScoreComponent` with a
`weight`, a `credit` (0 to 1), an `earnedWeight` (`weight × credit`), and an `included` flag. The
`included` flag is set by exactly one rule: `included = finding.status !== "skipped"`
(`src/assessment/scoring.ts:77`). A skipped finding gets `credit = 0` unconditionally (its credit is
never computed from `creditForStatus`) and `included = false`.

The domain score is then:

```
availableWeight = sum of weight for every component where included is true
earnedWeight    = sum of earnedWeight for every component (skipped components contribute 0 by construction)
score           = availableWeight === 0 ? null : round((earnedWeight / availableWeight) * 100, 2)
```

Because a skipped component is excluded from `availableWeight` — the denominator — and its
`earnedWeight` is always 0, it cannot move the score in either direction. It is not the same as
scoring it as a fail (which would count against the denominator and contribute nothing to the
numerator, actively lowering the score) and it is not the same as scoring it as a pass (which would
inflate the numerator). It is excluded from the calculation entirely, both sides.

Credit for a non-skipped status (`creditForStatus()`, `src/assessment/scoring.ts:92`): `pass` and
`info` earn full credit (1), `warn` earns half credit (0.5), `fail` and `error` earn no credit (0).

### Worked example

Take a domain with three registered checks, invented for illustration: `dmarc-policy` (critical,
weight 10, status `pass`), `spf-record` (warn, weight 5, status `pass`), and `mx-hygiene` (critical,
weight 10, status `fail`).

```
availableWeight = 10 + 5 + 10 = 25
earnedWeight    = (10 × 1) + (5 × 1) + (10 × 0) = 15
score           = round(15 / 25 × 100, 2) = 60
```

Now suppose the registry adds a fourth check, `hygiene-blocklist` (warn, weight 5), and on this
domain it returns `skipped` because there is no observed sender evidence yet
(`src/assessment/checks/blocklist/assessment.ts:222`):

```
availableWeight = 10 + 5 + 10 + 0 = 25   (the skipped check contributes 0, not 5)
earnedWeight    = 15 + 0 = 15             (the skipped check contributes 0, not partial credit)
score           = round(15 / 25 × 100, 2) = 60   — unchanged
```

Adding a check that cannot currently run left the score exactly where it was. That is the property
the scorer is required to hold.

### `null` versus zero

If every registered check on a domain is `skipped` — for example a domain assessed with no resolver
context available at all — then `availableWeight` is 0 and `score` is `null`, not `0`
(`src/assessment/scoring.ts:65`). `grade` is likewise `null` in that case, not `"F"`
(`src/assessment/scoring.ts:69`). A score of 0 means the product evaluated the domain's posture and
found it fails every assessable check. A score of `null` means the product has no assessable evidence
at all. Rendering `null` as `0`, or as any grade, would tell an operator their domain failed an
assessment that never actually happened. The scorer keeps these two states structurally distinct
rather than leaving a caller to conflate them by convention.

!!! warning
    A skipped check is never a pass. Assessment findings distinguish `pass` from `skipped`
    deliberately, and — as shown above — a skipped check is excluded from both the numerator and the
    denominator of the score. Conflating them, anywhere in a UI or an export, inflates the domain's
    grade dishonestly. A domain-security tool that overstates a customer's posture is worse than no
    tool.

## The live SMTP prober seam — wired when configured

<span class="status-implemented">Implemented</span>

`src/assessment/prober.ts` defines a complete request/response contract for a live SMTP port-25
prober: `SMTP_PROBE_CONTRACT_VERSION`, a fixed HTTP shape (`SMTP_PROBE_HTTP_CONTRACT`), a strict
`SmtpProberClient` interface, and a runtime validator for both the request and result shapes
(`isSmtpProbeRequestV1`, `isSmtpProbeResultV1`). The contract specifies STARTTLS negotiation results,
the negotiated TLS session, the peer certificate chain, and DANE/TLSA match evidence.

The contract also fixes a strict abuse-prevention posture for any implementation of it
(`SMTP_PROBE_SECURITY_CONTRACT`, `src/assessment/prober.ts:13`): signed-request authentication with
replay protection and a 60-second clock-skew ceiling, a required target allowlist and tenant scope,
port 25 only, private/link-local/loopback/multicast/unspecified targets denied, DNS-rebinding
protection via resolve-and-pin, a required per-principal-and-target rate limit, at most 4 concurrent
probes per principal and 1 target per request, a 30-second probe ceiling, and open-relay testing,
arbitrary commands, and mail transactions all forbidden outright — the contract only ever describes a
STARTTLS/TLS handshake probe, never a message send.

`runSmtpProbeCheck()` is called by the DANE check (`src/assessment/checks/tls/dane.ts:189`). If given a `null` client it returns a fixed
`skipped` finding (`smtpProbeUnavailableFinding()`, `src/assessment/prober.ts:122`) with detail
`"Live SMTP probing is not configured; this check was not run."`; if given a client it validates the
request and result against the frozen shapes and cross-checks the result against its own request
before handing it to the caller's `evaluate()` function.

Scheduled assessment coordination constructs the signed client when both the `SMTP_PROBE` service
binding and `SMTP_PROBE_SIGNING_IDENTITIES_STORE` are available, then passes it with the D1-backed
target authorizer into the assessment run (`src/coordination/handlers.ts:371-388`). The processor's
assessment schedule enqueues active domains through that coordinator (`src/workers/processor.ts:561`).
The DANE check therefore uses live STARTTLS, certificate and TLSA-match evidence for an authorized
target when those bindings and signing identity are present.

The path remains deliberately optional. If either binding is unavailable, the coordinator supplies
no client; if the configured signing-identity ring has no usable identity for the tenant, the client
reports that unavailability. In both cases the DANE check returns the explicit `skipped` result
rather than inventing a pass or fail. A skipped result is excluded from both score numerator and
denominator.
