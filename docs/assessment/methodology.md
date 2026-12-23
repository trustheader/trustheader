---
kind: reference
reader: user
---

# Assessment scoring methodology

An assessment is a weighted summary of individual security checks. It preserves each check's status,
severity, weight, credit, and inclusion decision so an operator can inspect the derivation rather
than treating a grade as an unexplained verdict (`src/assessment/scoring.ts`).

## Score calculation

Each finding has a severity-derived weight and a status-derived credit:

| Severity | Weight |
| --- | ---: |
| Critical | 10 |
| Warning | 5 |
| Informational | 1 |

| Finding status | Credit |
| --- | ---: |
| `pass` | 1 |
| `info` | 1 |
| `warn` | 0.5 |
| `fail` | 0 |
| `error` | 0 |

The weights and credits are defined in `src/assessment/scoring.ts`.

For every included check, `earned weight = severity weight × status credit`. The reported score is:

```text
100 × (sum of earned weights / sum of available weights)
```

It is rounded to two decimal places (`src/assessment/scoring.ts`).

## Skipped checks are not passes

`skipped` means a check was not applicable or could not run; it does **not** mean that the check
passed. A skipped check is excluded from both the available-weight denominator and the earned-weight
numerator. It therefore cannot raise, lower, or otherwise improve the grade.

The implementation makes that explicit: only a status other than `skipped` is included, and a
skipped component has zero credit and zero earned weight (`src/assessment/scoring.ts`).

If every check is skipped, the available weight is zero. In that case the result is `null` for both
score and grade, not a passing score or a letter grade (`src/assessment/scoring.ts`).

## Worked example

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

## `null` versus zero

If every registered check on a domain is `skipped` — for example a domain assessed with no resolver
context available at all — then `availableWeight` is 0 and `score` is `null`, not `0`
(`src/assessment/scoring.ts:65`). `grade` is likewise `null` in that case, not `"F"`
(`src/assessment/scoring.ts:69`). A score of 0 means the product evaluated the domain's posture and
found it fails every assessable check. A score of `null` means the product has no assessable evidence
at all. Rendering `null` as `0`, or as any grade, would tell an operator their domain failed an
assessment that never actually happened. The scorer keeps these two states structurally distinct
rather than leaving a caller to conflate them by convention.

## Grade bands

| Score | Grade |
| --- | --- |
| 90–100 | A |
| 80–89.99 | B |
| 70–79.99 | C |
| 60–69.99 | D |
| Below 60 | F |

The score is matched against the highest minimum threshold in this order: A, B, C, D, then F
(`src/assessment/scoring.ts`).

## Reading a result

A score reports the weighted outcome of the checks that were actually evaluated. It is not evidence
that every possible check ran, and it does not convert unavailable evidence into a pass. Review the
per-check components alongside the score, especially any `skipped` or `error` status, before making
an operational decision.
