---
kind: guide
reader: user
---

# Download data for offline analysis

Use **Automation → Data export** when you need a bounded copy of report data, observed sending
sources or assessment findings. The page prepares one download immediately; it does not create a
recurring job.

## Prepare the download

1. Open **Data export** in the **Automation** navigation group.
2. Choose **Reports**, **Observed sources** or **Assessment findings**.
3. Choose CSV or JSON.
4. Optionally narrow the download by policy domain and UTC date range.
5. Set **Maximum rows**, then choose **Download export**.

The policy-domain filter narrows data within the signed-in tenant. It cannot select or cross into
another tenant. Both date fields cover the complete UTC day and include their boundary dates.

For assessment findings, you can additionally filter by status and severity. Those controls are not
available for reports or sources because the values apply only to findings.

## Bounds and non-effects

- A download contains between 1 and 100,000 rows. The form starts at 10,000 rows.
- Reports are bounded by receipt time. Findings are bounded by the assessment run's start time.
  Source filtering uses report observations that match the chosen domain and receipt-time bounds.
- Results come from the rolling derived-detail window. Permanent raw archive objects are not part of
  this download.
- A source row is the current enrichment snapshot, not a reconstruction of what enrichment said when
  the report arrived.
- Downloading data does not change reports, findings, sources, domains or scheduled exports.

Use [scheduled exports](scheduled-exports.md) when the same report should be produced on a cadence.
