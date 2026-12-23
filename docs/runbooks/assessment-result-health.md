---
kind: guide
reader: operator
---

# Assessment result health

This gate detects assessment checks that stop producing useful results across all active monitored
domains. It is operational health evidence, not a posture finding, and it never changes a grade.

The default trailing window is the latest 30 finished runs for each active domain. Output reports
separate counts for `pass`, `fail`, `warn`, `info`, `skipped`, `error` and `absent`; `unproven` is the
sum of skipped, error and absent observations. An empty run population exits non-zero rather than
passing.

The detector signals any check with no `pass`, `warn` or `info` result. That includes an entirely
absent check, only failed findings, mixed failed-and-absent findings, and populations containing
errors or unrecognised skips. BIMI absence is a real `info` result for `bimi-record-logo`, not an
exemption: optional non-publication must remain visible without becoming a posture penalty. The only
exemption is a population made up of absent findings plus recognised per-domain skips:
`bimi-certificate` may lack an evidence location or have an explicit no-logo declaration, `tls-dane`
may lack an assessable MX or TLSA lookup, and `mx-null` may still be waiting for report-volume
evidence. A new legitimate skip reason needs a focused test before it is exempted.

## Run against a deployed D1 database

Generate the exact read-only query and execute it with Wrangler from a neutral working directory and
an absolute resolved configuration path:

```bash
evidence_dir="$(mktemp -d)"
node scripts/ops/assessment-result-health.mjs --print-sql > "$evidence_dir/query.sql"
health_sql="$(<"$evidence_dir/query.sql")"
CI=1 NO_COLOR=1 npx wrangler d1 execute DB \
  --remote \
  --cwd /tmp \
  --config /absolute/path/to/resolved-wrangler.json \
  --env processor \
  --command "$health_sql" \
  --json > "$evidence_dir/result.json"
node scripts/ops/assessment-result-health.mjs --input "$evidence_dir/result.json"
```

Exit status `0` means the populated window has no product-defect signal. Status `1` means at least
one check is signalled and every listed check needs investigation. Status `2` means the gate could
not prove health, including an empty window or malformed query result; it is not a pass.

The JSON result can contain finding detail from monitored domains. Keep it outside the repository and
do not copy its contents into tasks, fixtures or documentation. Record only check identities,
distributions and counts.
