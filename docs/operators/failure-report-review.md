---
kind: guide
reader: user
---

# Review or delete a DMARC failure report

Use this workflow when a DMARC failure report is available and you need its privacy-reduced detail,
or when one report and its stored payload must be removed.

Only an authenticated administrator can open or delete failure-report data. Operator and viewer
roles see the stored failure-report count for the selected domain, but cannot access the details or
deletion controls. The administrator's **Failure reports shown** count covers the displayed list,
which can be smaller than the stored total.

## Open the detail

1. Open **Monitoring → Reports** and choose the policy domain.
2. Open the **Needs triage** tab.
3. Under **DMARC failure reports**, choose **Open failure report**.

An empty list is normal. Most major providers do not send DMARC failure reports, and their absence
does not mean aggregate reporting is broken.

The detail can show the reported authentication failure, alignment and delivery result, reported
domain, source, arrival information, DKIM and SPF fields, and schema generation. Privacy-sensitive
content is minimized before storage: the message body, subject and unnamed headers are discarded,
and address local parts are not retained. A displayed redaction is the stored privacy boundary, not
a hidden value the interface can reveal.

## Delete exactly one report

1. In the open detail, choose **Delete failure report**.
2. Read the consequence shown in the confirmation dialog. Focus starts on **Keep report**.
3. Choose **Permanently delete report**, or **Keep report** to cancel.

Single-report deletion removes that report row, minimized failure detail, warnings, authenticity
evidence, override and replay state, triage rows for the same archived object, and the raw archived
object. It leaves a content-free purge tombstone. Other reports and archive objects are left
unchanged.

Deletion is permanent. Closing the detail or cancelling the confirmation makes no change. The same
page also offers a separate domain purge, bounded to 16 failure reports per request; do not confuse
that broader action with single-report deletion.
