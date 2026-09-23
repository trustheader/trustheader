# Exact-value managed DNS API contract

Pinned 2026-09-23 from the published DNS Records API references below. All
record, zone, and account values are placeholders; this file contains no live
identifier or value.

## Published contract

- [List DNS records](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/)
  uses `GET /zones/{zone_id}/dns_records`, supports `type`, `name`, `page`, and
  `per_page`, and returns `success`, `result[]`, and pagination metadata in
  `result_info`. DNS record results expose `id` and `content`.
- [Batch DNS records](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/batch/)
  uses `POST /zones/{zone_id}/dns_records/batch`. Its request has operation
  arrays such as `deletes` and `posts`; a delete needs an `id`, while a post is
  a record object without an `id`. The response includes `success` and may
  include `result`.
- [Batch record changes](https://developers.cloudflare.com/dns/manage-dns-records/how-to/batch-record-changes/)
  states that deletes run before patches, puts, and posts, and that changes
  propagate across distributed systems rather than atomically.

## Current implementation comparison

Compared with `src/dns/exact-value-publisher.ts` at base
`7b00ecc8493e3499336386dc2392d1baffe43899` and its report-authorization callers:

| Contract field | Implementation | Finding |
| --- | --- | --- |
| List auth, method, and path | Bearer authorization; `GET /zones/{zone}/dns_records` | Matches the published endpoint. |
| List query and pagination | Sends `type`, `name`, `page`, and `per_page`; scans at most twenty pages and refuses missing, inconsistent, or incomplete pagination metadata | Matches the documented query and page fields. The reference describes `name` as a structured filter, so exact-match semantics for the flat `name=<encoded-name>` value remain **unverified**. The first-page-only gap in the Wave 85 comparison is not present in this base; MSS-0434 remains a separate tracker item. |
| List response | Requires `success === true`, an array `result`, and matching `result_info.page` / safe `result_info.total_pages`; reads string `id` and `content` from valid entries | Matches the documented envelope and fields. Entries without string `id` or `content` are ignored by the implementation; this is an implementation policy, not evidence that the provider returns malformed entries. |
| Batch request | `POST /zones/{zone}/dns_records/batch` with `deletes: [{id}]` and `posts: [{type, name, content, ttl: 300}]` | Matches the documented operation shape for the current TXT callers. The implementation quotes TXT content; the references do not settle whether that quoting is required or canonical. |
| Batch response and effect | Requires HTTP success and `success === true`; does not inspect optional `result` fields and returns `applied` | Matches the documented success envelope. The guide says changes are not atomically propagated; an accepted batch response alone does not prove that the requested values are visible in DNS. |

The current report-authorization call sites pass `TXT`. This contract pin does
not establish correct serialization or behavior for other record types accepted
by the publisher's string-typed interface.
