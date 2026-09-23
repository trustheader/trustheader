# Primary Certificate Transparency search API contract

Pinned 2026-09-23 from the provider's published Certificate Transparency Search
API v1 reference. Search names and returned certificate values are not copied
into this file.

## Published contract

The [Certificate Transparency Search API v1 reference](https://sslmate.com/help/reference/ct_search_api_v1)
documents:

- First page: `GET https://api.certspotter.com/v1/issuances?domain=<domain>`.
- Later pages: `GET ...&after=<issuance-id>`.
- An array of issuance objects with string `id`, `tbs_sha256`,
  `cert_sha256`, RFC 3339 `not_before` and `not_after`. `dns_names` is returned
  when requested with the repeatable `expand=dns_names` parameter.
- Query options `include_subdomains`, `match_wildcards`, and repeatable
  `expand`.

## Current implementation comparison

Compared with `src/assessment/checks/lookalike/ct.ts` at base
`7b00ecc8493e3499336386dc2392d1baffe43899`:

| Contract field | Implementation | Finding |
| --- | --- | --- |
| Method, URL, and first-page query | `GET /v1/issuances` with `domain`, `include_subdomains=false`, `match_wildcards=false`, `expand=dns_names`, and JSON `Accept` | Matches the documented method, endpoint, query fields, and response expansion. |
| Later pages | Sets `after` from the final raw item's string `id`; stops after an empty array; returns `page-limit` unavailable after three nonempty pages | Cursor name and value type match the documented `after=<issuance-id>` shape. The first-page-only gap reported in Wave 85 is not present in this base; MSS-0436 remains a separate tracker item. The reference passage pinned here does not specify the empty-array end condition, so treating an empty page as terminal is **unverified** by that passage. The page limit fails closed rather than claiming a complete search. |
| Top-level response | Requires a JSON array; each raw item must have a nonempty string `id` for cursor progression | Matches the documented array and string identifier. |
| Issuance fields | Parses string `not_before` and `not_after`; retains `tbs_sha256` and `cert_sha256` only when they are strings; accepts `dns_names` as a string array when present | Matches documented field names. The reference lists string hash fields, while the implementation maps missing or non-string hashes to `null` and still accepts the row; whether that tolerance matches provider behavior is **unverified**. Date/freshness rejection is local policy. |
| Missing `dns_names` after requesting expansion | Substitutes `[candidate]` when the field is absent | The reference only establishes conditional presence when expansion is requested; it does not say a missing field proves the candidate name. This fallback is **unverified** against provider behavior and does not derive the name from the response. |

The reference establishes the request and issuance field names. It does not
prove that a particular live query returns every relevant issuance; this pin is
not a live-result or completeness claim.
