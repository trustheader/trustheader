#!/bin/sh

set -eu

usage() {
  cat <<'EOF'
Usage:
  scripts/ops/restore.sh \
    --state-dir PATH \
    --d1-database NAME \
    --d1-export FILE \
    --d1-verification FILE \
    --r2-source RCLONE_PATH \
    --r2-target RCLONE_PATH \
    --r2-writer-fence isolated-target \
    --durable-objects rebuild \
    [--config FILE] \
    [--kv-namespace-id ID --kv-backup FILE] \
    [--apply --confirm EXACT_TOKEN]

The default is a dry run. An applying run restores to clean, disabled target
resources and checkpoints each completed stage in --state-dir. R2 copy uses
--immutable and requires the target to be fenced from every other writer.
EOF
}

die() {
  printf 'restore: %s\n' "$*" >&2
  exit 1
}

require_value() {
  [ "$#" -ge 2 ] || die "missing value for $1"
  [ -n "$2" ] || die "empty value for $1"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command is unavailable: $1"
}

digest_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{ print $1 }'
    return
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{ print $1 }'
    return
  fi
  die "sha256sum or shasum is required"
}

digest_file() {
  digest_stdin < "$1"
}

mark_complete() {
  marker=$1
  printf '%s\n' "complete" > "$marker"
}

is_complete() {
  [ -f "$1" ] && [ "$(sed -n '1p' "$1")" = "complete" ]
}

config_file=wrangler.jsonc
state_dir=
d1_database=
d1_export=
d1_verification=
r2_source=
r2_target=
r2_writer_fence=
kv_namespace_id=
kv_backup=
do_recovery=
apply=false
confirmation=

while [ "$#" -gt 0 ]; do
  case "$1" in
    --config)
      require_value "$@"
      config_file=$2
      shift 2
      ;;
    --state-dir)
      require_value "$@"
      state_dir=$2
      shift 2
      ;;
    --d1-database)
      require_value "$@"
      d1_database=$2
      shift 2
      ;;
    --d1-export)
      require_value "$@"
      d1_export=$2
      shift 2
      ;;
    --d1-verification)
      require_value "$@"
      d1_verification=$2
      shift 2
      ;;
    --r2-source)
      require_value "$@"
      r2_source=$2
      shift 2
      ;;
    --r2-target)
      require_value "$@"
      r2_target=$2
      shift 2
      ;;
    --r2-writer-fence)
      require_value "$@"
      r2_writer_fence=$2
      shift 2
      ;;
    --kv-namespace-id)
      require_value "$@"
      kv_namespace_id=$2
      shift 2
      ;;
    --kv-backup)
      require_value "$@"
      kv_backup=$2
      shift 2
      ;;
    --durable-objects)
      require_value "$@"
      do_recovery=$2
      shift 2
      ;;
    --apply)
      apply=true
      shift
      ;;
    --confirm)
      require_value "$@"
      confirmation=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

[ -n "$state_dir" ] || die "--state-dir is required"
[ -n "$d1_database" ] || die "--d1-database is required"
[ -n "$d1_export" ] || die "--d1-export is required"
[ -n "$d1_verification" ] || die "--d1-verification is required"
[ -n "$r2_source" ] || die "--r2-source is required"
[ -n "$r2_target" ] || die "--r2-target is required"
[ "$r2_writer_fence" = "isolated-target" ] || die "--r2-writer-fence must be 'isolated-target'"
[ "$r2_source" != "$r2_target" ] || die "R2 source and target must differ"
[ "$do_recovery" = "rebuild" ] || die "--durable-objects must be 'rebuild' for a clean-target restore"
[ -f "$config_file" ] || die "Wrangler config does not exist: $config_file"
[ -f "$d1_export" ] || die "D1 export does not exist: $d1_export"
[ -f "$d1_verification" ] || die "D1 verification manifest does not exist: $d1_verification"

if [ -n "$kv_namespace_id" ] || [ -n "$kv_backup" ]; then
  [ -n "$kv_namespace_id" ] || die "--kv-namespace-id is required with --kv-backup"
  [ -n "$kv_backup" ] || die "--kv-backup is required with --kv-namespace-id"
  [ -f "$kv_backup" ] || die "KV backup does not exist: $kv_backup"
fi

kv_target=${kv_namespace_id:-skip}
expected_confirmation="d1=${d1_database};r2=${r2_target};kv=${kv_target};do=${do_recovery};fence=${r2_writer_fence}"

printf 'Restore target: %s\n' "$expected_confirmation"
printf 'Mode: %s\n' "$(if [ "$apply" = true ]; then printf apply; else printf dry-run; fi)"

if [ "$apply" != true ]; then
  printf 'No resources changed. Re-run with --apply --confirm %s\n' "$(printf '%s' "$expected_confirmation" | sed "s/'/'\\\\''/g; s/^/'/; s/$/'/")"
  exit 0
fi

[ "$confirmation" = "$expected_confirmation" ] || die "--confirm must exactly match the printed restore target"

wrangler_bin=${WRANGLER_BIN:-./node_modules/.bin/wrangler}
rclone_bin=${RCLONE_BIN:-rclone}
jq_bin=${JQ_BIN:-jq}
sleep_bin=${SLEEP_BIN:-sleep}

require_command "$wrangler_bin"
require_command "$rclone_bin"
require_command "$jq_bin"
require_command "$sleep_bin"

mkdir -p "$state_dir"
[ -d "$state_dir" ] || die "could not create state directory: $state_dir"

d1_digest=$(digest_file "$d1_export")
d1_verification_digest=$(digest_file "$d1_verification")
"$jq_bin" -e \
  'type == "object" and (keys | sort) == ["schema", "tables"] and (.schema | type == "array" and length > 0) and all(.schema[]; type == "object" and (keys | sort) == ["name", "sql", "tbl_name", "type"] and (.name | type == "string") and (.tbl_name | type == "string") and (.type | type == "string") and (.sql | type == "string")) and (.tables | type == "array" and length > 0) and all(.tables[]; type == "object" and (keys | sort) == ["name", "rowCount"] and (.name | test("^[A-Za-z_][A-Za-z0-9_]*$")) and (.rowCount | type == "number" and . >= 0 and floor == .)) and ((.tables | map(.name) | length) == (.tables | map(.name) | unique | length)) and (([.schema[] | select(.type == "table") | .name] | sort) == (.tables | map(.name) | sort))' \
  "$d1_verification" >/dev/null || die "D1 verification manifest is invalid"
kv_digest=skip
kv_record_count=0
if [ -n "$kv_backup" ]; then
  kv_digest=$(digest_file "$kv_backup")
  "$jq_bin" -e \
    'type == "array" and length <= 10000 and all(.[]; type == "object" and (keys | sort) == ["key", "value"] and (.key | type == "string") and (.key | startswith("lookalike:dismissal:v1:")) and (.value | type == "string")) and ((map(.key) | length) == (map(.key) | unique | length))' \
    "$kv_backup" >/dev/null || die "KV backup must contain at most 10,000 unique lookalike dismissal key/value records only"
  kv_record_count=$("$jq_bin" -er 'length' "$kv_backup") || die "could not count KV backup records"
fi

d1_info_json=$("$wrangler_bin" d1 info "$d1_database" --config "$config_file" --json)
d1_uuid=$(printf '%s' "$d1_info_json" | "$jq_bin" -er '.uuid | select(type == "string" and length > 0)') || die "could not resolve D1 target identity"
d1_target_fingerprint=$(printf '%s' "$d1_uuid" | digest_stdin)

cloudflare_identity_json=$("$wrangler_bin" whoami --json)
cloudflare_accounts=$(printf '%s' "$cloudflare_identity_json" | "$jq_bin" -ceS \
  '[.accounts[] | {id}] | sort_by(.id) | select(length > 0)') || die "could not resolve Cloudflare account identity"
cloudflare_account_fingerprint=$(printf '%s' "$cloudflare_accounts" | digest_stdin)

case "$r2_source" in
  *:*) r2_source_remote=${r2_source%%:*} ;;
  *) die "R2 source must use a named rclone remote" ;;
esac
case "$r2_target" in
  *:*) r2_target_remote=${r2_target%%:*} ;;
  *) die "R2 target must use a named rclone remote" ;;
esac
[ -n "$r2_source_remote" ] || die "R2 source remote name is empty"
[ -n "$r2_target_remote" ] || die "R2 target remote name is empty"
r2_source_config=$("$rclone_bin" config redacted "$r2_source_remote")
r2_target_config=$("$rclone_bin" config redacted "$r2_target_remote")
r2_source_fingerprint=$(printf '%s\n%s' "$r2_source" "$r2_source_config" | digest_stdin)
r2_target_fingerprint=$(printf '%s\n%s' "$r2_target" "$r2_target_config" | digest_stdin)

manifest="target=${expected_confirmation}
d1_export_sha256=${d1_digest}
d1_verification_sha256=${d1_verification_digest}
r2_source=${r2_source}
r2_source_sha256=${r2_source_fingerprint}
cloudflare_account_sha256=${cloudflare_account_fingerprint}
d1_target_sha256=${d1_target_fingerprint}
r2_target_sha256=${r2_target_fingerprint}
kv_backup_sha256=${kv_digest}"
manifest_file="$state_dir/manifest"
if [ -f "$manifest_file" ]; then
  [ "$(cat "$manifest_file")" = "$manifest" ] || die "state directory belongs to different restore inputs or resolved targets"
else
  printf '%s\n' "$manifest" > "$manifest_file"
fi

d1_marker="$state_dir/d1-complete"
d1_import_marker="$state_dir/d1-import-complete"
r2_marker="$state_dir/r2-complete"
kv_marker="$state_dir/kv-complete"
if ! is_complete "$d1_marker" && ! is_complete "$d1_import_marker"; then
  printf 'D1: preflight proving target is empty\n'
  schema_json=$("$wrangler_bin" d1 execute "$d1_database" \
    --remote --config "$config_file" \
    --command "SELECT COUNT(*) AS object_count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'" \
    --json)
  object_count=$(printf '%s' "$schema_json" | "$jq_bin" -er '.[0].results[0].object_count') || die "could not read D1 target schema count"
  [ "$object_count" -eq 0 ] || die "D1 target is not empty; use a fresh target or the provider's in-place Time Travel procedure"
fi

if [ -n "$kv_backup" ] && ! is_complete "$kv_marker"; then
  printf 'KV: preflight proving durable prefix is empty\n'
  kv_listing=$("$wrangler_bin" kv key list \
    --namespace-id "$kv_namespace_id" --remote \
    --prefix 'lookalike:dismissal:v1:')
  printf '%s' "$kv_listing" | "$jq_bin" -e \
    'type == "array" and length == 0' >/dev/null || die "KV target durable prefix is not empty; use a fresh target"
fi

if is_complete "$r2_marker"; then
  printf 'R2: already complete\n'
else
  printf 'R2: preflight proving target is empty\n'
  r2_listing=$("$rclone_bin" lsf "$r2_target" --max-depth 1)
  [ -z "$r2_listing" ] || die "R2 target is not empty; use a fresh target"
  printf 'R2: copying under the operator-confirmed isolated-target writer fence\n'
  "$rclone_bin" copy "$r2_source" "$r2_target" --metadata --immutable
  "$rclone_bin" check "$r2_source" "$r2_target" --metadata --download
  mark_complete "$r2_marker"
fi

if is_complete "$d1_marker"; then
  printf 'D1: already complete\n'
else
  if is_complete "$d1_import_marker"; then
    printf 'D1: import already complete; resuming verification\n'
  else
    printf 'D1: proving target remained empty\n'
    schema_json=$("$wrangler_bin" d1 execute "$d1_database" \
      --remote --config "$config_file" \
      --command "SELECT COUNT(*) AS object_count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'" \
      --json)
    object_count=$(printf '%s' "$schema_json" | "$jq_bin" -er '.[0].results[0].object_count') || die "could not read D1 target schema count"
    [ "$object_count" -eq 0 ] || die "D1 target is not empty; use a fresh target or the provider's in-place Time Travel procedure"

    printf 'D1: importing export\n'
    "$wrangler_bin" d1 execute "$d1_database" \
      --remote --config "$config_file" --file "$d1_export" --yes
    mark_complete "$d1_import_marker"
  fi

  quick_check_json=$("$wrangler_bin" d1 execute "$d1_database" \
    --remote --config "$config_file" --command "PRAGMA quick_check" --json)
  printf '%s' "$quick_check_json" | "$jq_bin" -e \
    '.[0].results | length > 0 and all(.[]; .quick_check == "ok")' >/dev/null || die "D1 quick check failed"

  foreign_key_json=$("$wrangler_bin" d1 execute "$d1_database" \
    --remote --config "$config_file" --command "PRAGMA foreign_key_check" --json)
  printf '%s' "$foreign_key_json" | "$jq_bin" -e \
    '.[0].results | length == 0' >/dev/null || die "D1 foreign key check failed"

  printf 'D1: verifying schema and table row counts\n'
  d1_schema_query="SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name"
  "$wrangler_bin" d1 execute "$d1_database" \
    --remote --config "$config_file" --command "$d1_schema_query" --json \
    > "$state_dir/d1-schema-readback.json"
  # $expected and $actual are jq variables, not shell variables.
  # shellcheck disable=SC2016
  "$jq_bin" -n -e \
    --slurpfile expected "$d1_verification" \
    --slurpfile actual "$state_dir/d1-schema-readback.json" \
    '$expected[0].schema == $actual[0][0].results' >/dev/null || die "D1 restored schema did not match the verification manifest"

  "$jq_bin" -c '.tables[]' "$d1_verification" | while IFS= read -r table_record; do
    table_name=$(printf '%s' "$table_record" | "$jq_bin" -er '.name') || die "could not read expected D1 table name"
    expected_count=$(printf '%s' "$table_record" | "$jq_bin" -er '.rowCount') || die "could not read expected D1 table count"
    count_json=$("$wrangler_bin" d1 execute "$d1_database" \
      --remote --config "$config_file" \
      --command "SELECT COUNT(*) AS row_count FROM \"${table_name}\"" --json)
    actual_count=$(printf '%s' "$count_json" | "$jq_bin" -er '.[0].results[0].row_count') || die "could not read restored D1 table count for ${table_name}"
    [ "$actual_count" -eq "$expected_count" ] || die "D1 restored row count did not match for ${table_name}"
  done
  mark_complete "$d1_marker"
fi

if [ -z "$kv_backup" ]; then
  printf 'KV: skipped; caches regenerate and lookalike dismissals were not supplied\n'
elif is_complete "$kv_marker"; then
  printf 'KV: already complete\n'
else
  printf 'KV: restoring durable lookalike dismissal prefix\n'
  if [ "$kv_record_count" -gt 0 ]; then
    "$wrangler_bin" kv bulk put "$kv_backup" --namespace-id "$kv_namespace_id" --remote
    "$jq_bin" '[.[].key]' "$kv_backup" > "$state_dir/kv-pending-keys.json"
    printf '%s\n' '{}' > "$state_dir/kv-readback.json"
    readback_attempt=1
    readback_delay=1
    while :; do
      pending_count=$("$jq_bin" -er 'length' "$state_dir/kv-pending-keys.json") || die "could not count pending KV read-back keys"
      batch_number=0
      batch_start=0
      while [ "$batch_start" -lt "$pending_count" ]; do
        batch_file="$state_dir/kv-keys-${readback_attempt}-${batch_number}.json"
        readback_file="$state_dir/kv-readback-${readback_attempt}-${batch_number}.json"
        # $start is a jq variable, not a shell variable.
        # shellcheck disable=SC2016
        "$jq_bin" --argjson start "$batch_start" \
          '.[$start:$start + 100]' "$state_dir/kv-pending-keys.json" > "$batch_file"
        "$wrangler_bin" kv bulk get "$batch_file" \
          --namespace-id "$kv_namespace_id" --remote > "$readback_file"
        batch_number=$((batch_number + 1))
        batch_start=$((batch_start + 100))
      done
      "$jq_bin" -s 'add' "$state_dir"/kv-readback-"$readback_attempt"-*.json \
        > "$state_dir/kv-attempt-readback.json"
      "$jq_bin" -s '.[0] * .[1]' \
        "$state_dir/kv-readback.json" "$state_dir/kv-attempt-readback.json" \
        > "$state_dir/kv-readback-next.json"
      mv "$state_dir/kv-readback-next.json" "$state_dir/kv-readback.json"
      # $expected and $actual are jq variables, not shell variables.
      # shellcheck disable=SC2016
      "$jq_bin" -n \
        --slurpfile expected "$kv_backup" \
        --slurpfile actual "$state_dir/kv-readback.json" \
        '[$expected[0][] | select($actual[0][.key].value != .value) | .key]' \
        > "$state_dir/kv-pending-keys.json"
      pending_count=$("$jq_bin" -er 'length' "$state_dir/kv-pending-keys.json") || die "could not count mismatched KV read-back keys"
      [ "$pending_count" -gt 0 ] || break
      [ "$readback_attempt" -lt 8 ] || die "KV read-back did not converge within the 60-second propagation window"
      printf 'KV: %s record(s) pending read-back; retrying in %s second(s)\n' "$pending_count" "$readback_delay"
      "$sleep_bin" "$readback_delay"
      readback_attempt=$((readback_attempt + 1))
      case "$readback_delay" in
        1) readback_delay=2 ;;
        2) readback_delay=4 ;;
        4) readback_delay=8 ;;
        *) readback_delay=15 ;;
      esac
    done
  else
    printf 'KV: supplied durable backup is empty; no records written\n'
  fi
  mark_complete "$kv_marker"
fi

printf '%s\n' 'Durable Objects: rebuild selected; no namespace state was copied.'
printf '%s\n' 'Restore stages complete. Keep Workers disabled until the runbook verification and cutover checks pass.'
