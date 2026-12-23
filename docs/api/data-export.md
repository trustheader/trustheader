---
kind: reference
reader: integrator
---

# Supported data export

The authenticated application exposes this capability at `/data-export` under **Data export**.

`GET /api/v1/export` is the supported way to take report data, observed sources and assessment findings out of a deployment. The route is served by the authenticated app Worker. It performs the same in-code Cloudflare Access JWT verification as every other application API handler; an outer Access policy is defence in depth, not a replacement for that check.

The response is streamed from bounded, tenant-scoped D1 pages. It does not materialise the full export in Worker memory. Every storage query binds the configured tenant first, and the HTTP request cannot select another tenant.

## Request

The route accepts these query parameters:

| Parameter      |      Required | Values                                               |
| -------------- | ------------: | ---------------------------------------------------- |
| `resource`     |           yes | `reports`, `sources` or `findings`                   |
| `format`       |           yes | `csv` or `json`                                      |
| `policyDomain` |            no | a DNS domain in any case, with or without a last dot |
| `from`         |            no | a UTC date (`YYYY-MM-DD`) or UTC instant             |
| `to`           |            no | a UTC date or UTC instant; must not precede `from`   |
| `status`       | findings only | `pass`, `fail`, `warn`, `info`, `skipped` or `error` |
| `severity`     | findings only | `critical`, `warn` or `info`                         |
| `limit`        |            no | 1 through 100,000; defaults to 10,000                |

Repeated or unknown parameters, finding-only filters on another resource, invalid dates and out-of-range limits are rejected before D1 access.

Dates cover the complete UTC day. Instant bounds are inclusive. Report bounds apply to `report.received_at`. Finding bounds apply to the owning assessment run's `started_at`. A filtered source export includes source-cache rows that have a tenant-scoped DMARC observation in a report matching the requested policy domain and report-received bounds.

For example:

```http
GET /api/v1/export?resource=findings&format=csv&policyDomain=example.invalid&status=fail&from=2026-08-01&to=2026-08-31
```

## Output

| Resource | Fields, in order                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| reports  | `id`, `report_type`, `reporter_org`, `reporter_email`, `external_report_id`, `policy_domain`, `period_start`, `period_end`, `r2_key`, `schema_generation`, `received_at`, `record_count` |
| sources  | `ip`, `ptr`, `fcrdns_ok`, `asn`, `as_org`, `provider_key`, `classification`, `first_seen`, `last_seen`                                                                                   |
| findings | `assessment_run_id`, `check_id`, `status`, `severity`, `observed`, `expected`, `detail`                                                                                                  |

JSON responses are one streamed array. CSV responses include a header and use RFC-style quoting for commas, quotes and newlines. Cells beginning with a spreadsheet formula marker are prefixed with a single quote to prevent formula execution when the file is opened.

Results are stable newest-first pages: reports by received time and ID, sources by last-seen time and IP, and findings by assessment start time, run ID and stored finding order. The exported source row is the current enrichment-cache snapshot; it is not a historical copy of enrichment at report receipt.

The response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and an attachment filename. The D1 detail window is the export boundary. Permanent raw objects in R2 are not returned by this route.

## Failure ordering

Authentication runs before method or input validation. Validation completes before repository setup. D1 is not read until the client pulls the response body. A setup failure returns the normal sanitised JSON `internal-error` envelope.

Once a streamed response has begun with status 200, its status cannot be changed. If a later D1 page fails, the body terminates early and the client must discard the incomplete CSV or JSON and retry. Cancelling the response closes the lazy iterator and stops further D1 reads.

## Compatibility

The route reads the already-applied `report`, `dmarc_row`, `source`, `assessment_run` and `assessment_finding` tables. It adds no migration and changes no stored rows. The `/api/v1` prefix is the compatibility boundary: an incompatible request or response change requires a new version rather than a silent change to v1.
