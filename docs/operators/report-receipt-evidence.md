---
kind: guide
reader: user
---

# Check what was recorded when a report arrived

Use receipt evidence when you need to distinguish what was recorded at ingest from what was derived
or enriched later.

## Open receipt evidence

1. Open **Monitoring → Reports** and choose the policy domain.
2. Stay on **Ingested reports**.
3. Find the report and choose **Review receipt evidence**.

The detail opens with the canonical report summary: report type, policy domain, reporting period and
record count. When receipt evidence was captured, it also shows the detected format, schema
generation, receipt time, stored byte size, SHA-256 digest, parser warnings, authenticity reasons and
the trusted receipt provenance when one was available.

Evidence does not expose the archive object key, envelope sender or source event identifier. For a
report that predates evidence capture, the page says **Not recorded** and treats the missing evidence
as unknown rather than as an empty successful result.

Aggregate reports excluded from analytics do not create spoof-incident observations at ingest. The
report and its receipt evidence remain available for review.

## What happens as detail ages

Derived DMARC aggregate rows and SMTP TLS policy/failure details have a 730-day rolling retention
window. Daily maintenance removes at most 32 top-level detail parents per run, oldest first. If more
than 32 eligible parents exist, the visible data converges over later daily runs rather than
disappearing all at once.

The cutoff is based on the parent report's receipt time. A parent exactly at the cutoff survives that
run; older eligible detail is removed. This maintenance does not itself delete the top-level report
summary or its raw archive object, so an older report can remain listed after the derived rows that
fed its detailed views and exports have expired. Failure reports follow their own shorter,
privacy-driven retention policy and can also be deleted explicitly from the interface.
