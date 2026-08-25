# Assessment scoring methodology

An assessment is a weighted summary of individual security checks. It preserves each check's status,
severity, weight, credit, and inclusion decision so an operator can inspect the derivation rather
than treating a grade as an unexplained verdict.
[src/assessment/scoring.ts:8-25](../../src/assessment/scoring.ts)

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

The weights and credits are defined in
[src/assessment/scoring.ts:44-48](../../src/assessment/scoring.ts) and
[src/assessment/scoring.ts:92-104](../../src/assessment/scoring.ts).

For every included check, `earned weight = severity weight × status credit`. The reported score is:

```text
100 × (sum of earned weights / sum of available weights)
```

It is rounded to two decimal places. [src/assessment/scoring.ts:55-73](../../src/assessment/scoring.ts),
[src/assessment/scoring.ts:107-109](../../src/assessment/scoring.ts)

## Skipped checks are not passes

`skipped` means a check was not applicable or could not run; it does **not** mean that the check
passed. A skipped check is excluded from both the available-weight denominator and the earned-weight
numerator. It therefore cannot raise, lower, or otherwise improve the grade.

The implementation makes that explicit: only a status other than `skipped` is included, and a
skipped component has zero credit and zero earned weight.
[src/assessment/scoring.ts:76-89](../../src/assessment/scoring.ts)

If every check is skipped, the available weight is zero. In that case the result is `null` for both
score and grade, not a passing score or a letter grade.
[src/assessment/scoring.ts:60-72](../../src/assessment/scoring.ts)

## Grade bands

| Score | Grade |
| --- | --- |
| 90–100 | A |
| 80–89.99 | B |
| 70–79.99 | C |
| 60–69.99 | D |
| Below 60 | F |

The score is matched against the highest minimum threshold in this order: A, B, C, D, then F.
[src/assessment/scoring.ts:28-42](../../src/assessment/scoring.ts),
[src/assessment/scoring.ts:111-117](../../src/assessment/scoring.ts)

## Reading a result

A score reports the weighted outcome of the checks that were actually evaluated. It is not evidence
that every possible check ran, and it does not convert unavailable evidence into a pass. Review the
per-check components alongside the score, especially any `skipped` or `error` status, before making
an operational decision.
