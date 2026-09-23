# Community Certificate Transparency observed response

## Evidence boundary

No provider-published JSON API contract was found in the Wave 85 reference
review. The [crt.sh home page](https://crt.sh/) exposes a search interface, not a
published JSON response schema. This pin therefore records one observed,
redacted response shape, not a guarantee about future responses.

Root's single authorized `GET` used the configured HTTPS endpoint with
`q=<redacted-query>&output=json` and `Accept: application/json`. It returned
HTTP 200 and a JSON array of length 2. Capture provenance: SHA-256
`24a31ed7ce0d86ebd4f538fa9b0905adfa30080bfcac8f27d6f3d8c3e8423aaf`.
Only this redacted shape is pinned; no query value or certificate value is
included:

```text
top level: JSON array
observed item fields:
  common_name: string
  id: integer
  issuer_ca_id: integer
  issuer_name: string
  name_value: string
  not_after: string
  not_before: string
  result_count: integer
  serial_number: string
```

## Current implementation comparison

Compared with `src/assessment/checks/lookalike/supplement.ts` at base
`7b00ecc8493e3499336386dc2392d1baffe43899`:

| Field or shape | Observed response | Parser requirement/use | Finding |
| --- | --- | --- | --- |
| Request and top level | `GET` with `q` and `output=json`; JSON array | Uses those query keys and requires a JSON array | Matches this one observation. No published API contract makes the request shape stable. |
| `id` | Integer | Accepts string or number, converts to a string, and prefixes the community source | Matches the observed type. |
| `entry_timestamp` | **Absent from the captured item shape** | Required to be a string before any row is accepted | **Confirmed mismatch for this observed HTTP 200 response.** `parseCommunityIssuances` rejects the array because this required field is absent. With no usable cached rows the result is `unavailable` with `invalid-response`; a nonempty cached result instead produces the stale-cache path. This is evidence about the captured response only, not every future response. |
| `not_before`, `not_after` | Strings | Required strings and parsed as dates | Matches the observed types. |
| `name_value` | String | Required string; split on newlines and normalized as names | Matches the observed type. |
| `common_name`, `issuer_ca_id`, `issuer_name`, `result_count`, `serial_number` | Present as listed above | Not consumed by the parser | Extra fields; no mismatch established. |

The existing mocked test supplies `entry_timestamp`; that fixture proves only
the mock contract. It does not override the pinned live shape. No additional
provider request was made by this lane.
