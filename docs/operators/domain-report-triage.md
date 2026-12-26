---
kind: guide
reader: user
---

# Triage unresolved arrivals for one domain

Use the domain-keyed triage view when an arrival was attributed to a monitored policy domain but
could not become trusted report evidence.

## Open the domain's queue

1. Open **Monitoring → Reports**.
2. Choose the monitored policy domain you are investigating.
3. Open **Needs triage**.

The selected report tab is kept in the URL. When you open a sending source from the forwarded-mail
triage on Reports, **Back to reports** returns to the same report view and filters. A confirmed domain is remembered for Reports,
Assessments and TLS when your browser allows local storage. The assessment and TLS reporting ranges
are also kept in their URLs.

The count and list are scoped to the selected domain. They are not a tenant-wide count and they do
not include another monitored domain's rows.

The interface states the historical exclusion exactly:

> Rows received before domain-scoped triage recording are excluded; no domain is inferred for them.

Those older rows have no recorded policy-domain identity. Assigning one from later context would turn
an inference into stored evidence, so they remain outside every domain-keyed view. An empty list means
that no unresolved rows attributed to the selected domain are shown; earlier unkeyed rows may still
exist outside this view.

## Reprocess only after understanding the failure

The row explains why the payload reached triage. Reprocessing asks the pipeline to evaluate the
archived payload again under the current parser and storage code. It does not mark the payload as
valid, edit its bytes or assign a domain to a historical unkeyed row.

Read [Reprocess a report](../runbooks/reprocess-a-report.md) before using that action. In particular,
reprocessing an already-stored report is normally deduplicated and does not rebuild its derived
rows.
