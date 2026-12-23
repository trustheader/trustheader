---
kind: guide
reader: user
---

# Run and review a domain assessment

Use **Monitoring → Assessments** when you want a fresh posture check for one monitored domain or need
to compare it with earlier runs.

## Start a run

1. Open **Assessments**.
2. Choose a monitored policy domain. The choice remains in the page URL, so the selected view can be
   bookmarked or reloaded.
3. In **Manual assessment**, choose **Run assessment**.

At most one assessment can be queued or running for a domain at a time. After accepting the run, the
page checks for a terminal result at most 60 times, five seconds apart. If that wait expires, it does
not cancel or discard the assessment: the run remains available through its history when processing
finishes.

## Review current and earlier results

The **Run history** list shows the run identifier, start time and current outcome. Choose a run to
open it. **Load older runs** appears when another page of history is available.

The assessment surface also shows the newest posture history and score changes. A skipped check is
shown as skipped and is excluded from both earned and available scoring weight; it is not treated as
a pass.

Running an assessment reads current posture and stores a new run. It does not reprocess reports,
change DNS, change a domain's monitoring state or retract an alert that has already been delivered.
