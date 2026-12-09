# OpenTelemetry Weaver registry and TypeScript codegen

This directory is the source of truth for the telemetry `dmarc-reporties` Workers emit.
[OpenTelemetry Weaver](https://github.com/open-telemetry/weaver) validates the registry, generates typed TypeScript constants (`src/observability/semconv.generated.ts`) and Markdown reference docs (`docs/telemetry.md`), and live-checks real Worker OTLP emissions against the registry.

## Layout

- `telemetry/registry/` - YAML registry (`definition_manifest/2.0`) pinning upstream OpenTelemetry semantic conventions (`v1.43.0`) and defining only custom attributes, resource groups, metrics and spans missing from upstream conventions.
- `telemetry/templates/registry/ts/` - Weaver Forge Jinja template generating `src/observability/semconv.generated.ts` (`SEMCONV_ATTRIBUTES`, `SEMCONV_ATTRIBUTE_VALUES`, `SEMCONV_METRICS`).
- `telemetry/templates/registry/markdown/` - Weaver Forge Jinja template generating `docs/telemetry.md`.
- `telemetry/.weaver.toml` - Weaver live-check configuration (`fail_on = "violation"`, with span-only deprecation filtering retained solely for `peer.service`, which Grafana Cloud Tempo requires for service-graph virtual nodes because it does not read `service.peer.name`).
- `semconv.just` - Digest-pinned `otel/weaver` recipes imported by the root `justfile` (`just semconv`, `just semconv-check`, `just semconv-live-check`, `just semconv-live-check-listen`).
- `scripts/semconv/otlp-json-to-weaver.mjs` - Zero-dependency adapter translating OTLP/HTTP JSON payloads (`resourceLogs`, `resourceSpans`, `resourceMetrics`) into Weaver `registry live-check --input-format json` samples.

## Commands

Run all `just` recipes with stdin from `/dev/null`:

- `just semconv </dev/null` - Validate `telemetry/registry/`, regenerate `src/observability/semconv.generated.ts` and `docs/telemetry.md`, and format the generated TypeScript with Biome.
- `just semconv-check </dev/null` - Validate the registry and fail if either generated file has drifted from `telemetry/registry/`. Runs in CI (`static` job, gated by `ci-success`).
- `just semconv-live-check </dev/null` - Run `test/observability/semconv-live-check.test.ts`, which exercises real Worker handlers and OTLP emitters and pipes the captured payloads through `otel/weaver registry live-check`.
- `just semconv-live-check-listen </dev/null` - Start Weaver's local OTLP/gRPC (`4317`) and binary OTLP/HTTP protobuf (`4318`) listener for ad-hoc manual inspection.

## Adopting this pattern in another TypeScript / Cloudflare Worker repository

This layout is designed to drop cleanly into another Cloudflare Worker repository (such as a signing or control-plane Worker) with no runtime npm dependencies added to the Worker bundle:

1. **Copy the scaffold**: copy `semconv.just`, `telemetry/templates/`, `scripts/semconv/otlp-json-to-weaver.mjs`, and add `import 'semconv.just'` to the root `justfile` plus `/.tools/` to `.gitignore`.
   - Keep the `docker create` + `docker cp` + `docker start -a` pattern (never `-v` bind mounts) in both `semconv.just` and `otlp-json-to-weaver.mjs`. Self-hosted Docker-out-of-Docker CI runners (`ci-fleet-x64*`) share the host Docker daemon, so `-v "$PWD:/src"` mounts a non-existent host path instead of the runner container's checkout; copying `telemetry/.` into `/tmp/telemetry` and a `0777` seed directory into `/tmp/out` works identically locally and in DooD CI.
2. **Track the digest pin in Renovate**: copy the `semconv.just` regex custom manager from `renovate.json` so digest updates to `otel/weaver` are managed in one place. `scripts/semconv/otlp-json-to-weaver.mjs` reads the pin directly from `semconv.just`.
3. **Author `telemetry/registry/`**:
   - Start with `manifest.yaml` (`file_format: definition_manifest/2.0`) pinning an upstream `open-telemetry/semantic-conventions` release archive.
   - Define only service-specific attributes under `registry.<namespace>`, plus `resource.<namespace>.*`, `metrics.yaml`, and `spans.yaml` referencing upstream OTel attributes rather than redefining them.
   - Keep `telemetry/templates/registry/ts/weaver.yaml` stripping markdown URLs from JSDoc briefs (`plain_brief`) and adjusting `params.namespace` and `params.service_name` for the target repository.
4. **Format generated TypeScript with the repository formatter**: `semconv-check` formats temporary output through `npx biome format --stdin-file-path=<target>` rather than `--write` on a gitignored `.tools/` path, because Biome's VCS ignore integration skips gitignored paths.
5. **Wire emitters to the generated constants**: import `SEMCONV_ATTRIBUTES`, `SEMCONV_ATTRIBUTE_VALUES`, and `SEMCONV_METRICS` in Worker OTLP emitters so attribute keys, enum values, metric names and units cannot drift from the registry and Knip reports zero unused exports.
6. **Live-check OTLP/HTTP JSON without protobuf in Workers**:
   - Cloudflare Workers typically export OTLP/HTTP JSON (`content-type: application/json`) to avoid bundling a protobuf encoder.
   - `otel/weaver:v0.29.0`'s `--otlp-http-port` listener accepts only uncompressed `application/x-protobuf` (returning HTTP `415` for JSON).
   - Intercept the Worker's real OTLP/HTTP JSON requests in a Vitest or Miniflare test harness, translate them verbatim with `otlpJsonToWeaverSamples`, and pipe them into `weaver registry live-check --input-source stdin --input-format json --format json --no-stream --fail-on violation`.
   - Include negative test cases that inject an undocumented attribute and a type-mismatched attribute into a real Worker payload and assert `exitCode === 1` (`missing_attribute` and `type_mismatch`) so the check is proved red-capable.
7. **Gate CI**: run `just semconv-check </dev/null` in the static CI job (gated by `ci-success`), and include the live-check test in the test suite on runners with Docker available. Add `docs/telemetry.md` to the repository's documentation manifest (`docs.toml`) if present.
