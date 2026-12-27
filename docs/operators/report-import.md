---
kind: guide
reader: operator
---

# Import report files

Import report files from the Reports page and check their processing outcomes. You need the
operator or admin role.

1. Open **Monitoring → Reports** and select an active monitored domain.
2. Choose **Import reports**, then select or drop one or more `.eml`, `.gz`, `.gzip`, `.zip`,
   `.xml` or `.json` files.
3. Check the outcome shown for each file. Acceptance means the file was archived; it does not mean
   parsing succeeded. If queueing fails, the file was archived but not queued. Submit the file again.

While a queued file is being parsed, its report type and policy domain are not yet established.
The displayed format can be a pre-parse hint. The parser takes the report type and policy domain
from the payload, not from the selected domain. If the parsed domain differs, the outcome identifies
the mismatch. A successfully stored report for another monitored domain is filed under that domain;
an unmonitored domain is recorded in triage.

After processing, the outcome can show stored reports, duplicates, triage items or a processing
failure. A file with multiple payload items can have more than one kind of outcome. If the status
check times out or fails, check the report browser or [triage](domain-report-triage.md) shortly.

For programmatic imports and status checks, see the [application API](../api/README.md).
