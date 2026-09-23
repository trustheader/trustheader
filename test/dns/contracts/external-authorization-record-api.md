# DMARC external authorization DNS API contract

Pinned 2026-09-23 from the published DNS Records API references below. The endpoint
and all record values in this note are schema placeholders; no zone, account,
record, or token value is included.

## Published contract

- [List DNS records](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/)
  uses `GET /zones/{zone_id}/dns_records`. Its filters include `type`, `name`,
  `page`, and `per_page`. The response has `success`, a `result` array whose
  records expose `id` and `content`, and `result_info.page` plus
  `result_info.total_pages`.
- [Create DNS record](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)
  uses `POST /zones/{zone_id}/dns_records`. Record bodies include `name`,
  `ttl`, `type`, and `content`, with `comment` available. The documented
  success envelope includes `success: true` and a `result` record.
- [Delete DNS record](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/delete/)
  uses `DELETE /zones/{zone_id}/dns_records/{dns_record_id}`. The published
  response example is `{ "result": { "id": "<record-id>" } }`; that example
  does not include `success`.

## Current implementation comparison

Compared with `src/dns/authorization-publisher.ts` at base
`7b00ecc8493e3499336386dc2392d1baffe43899`:

| Contract field | Implementation | Finding |
| --- | --- | --- |
| Auth and list method/path | Bearer authorization; `GET /zones/{zone}/dns_records` | Matches the documented method and route. |
| List filters and pagination | Sends `type=TXT`, `name=<encoded-name>`, `page`, and `per_page`; checks each returned page and reads at most eight pages | Pagination fields and page metadata match. The reference describes `name` as a structured filter, so exact-match semantics for the flat `name` query value remain **unverified**. |
| List response fields | Requires `success === true`, an array `result`, the requested `result_info.page`, and a safe integer `result_info.total_pages`; compares record `content` and uses `id` for deletion | Matches the documented envelope and fields. |
| Create method/body | `POST` with `type`, `name`, `content`, `ttl`, and `comment`; requires `success === true`, then reads back the record | Matches the documented method, body fields, and success flag. The API reference does not settle the DNS presentation semantics of quoting TXT `content`; that serialization remains **unverified** here. |
| Delete method/path and response | Sends `DELETE` by record `id`, then requires `success === true`, the requested `result.id`, and empty `errors` and `messages` arrays | Method and path match. The published response example shows `result.id` but omits the other required fields. The bounded synthetic-zone capture in MSS-0435 observed all four fields in a successful live deletion, with the requested ID matched and both arrays empty. |

The old first-page-only gap from the Wave 85 comparison is not present in this
base: lookup and read-back use the bounded page loop. MSS-0433 remains a
separate tracker item; this contract pin does not change its status or tests.
