# Loop: trustheader
tier: guarded
gate: just check
ci-required: ci-success, pr-metadata-success
tracker: github
landing: pr
guarded-paths: migrations/**, src/security/**, src/api/authorization.ts, src/api/request-origin.ts, src/api/modules/roles.ts, src/integrations/chat/crypto.ts, src/integrations/chat/teams-jwt.ts, src/integrations/chat/identity.ts, src/integrations/chat/index.ts, src/smtp-probe/auth.ts, src/alerting/channels/approval.ts, src/alerting/channels/signature.ts, src/features/relay/index.ts, src/features/relay/repository.ts, src/ingest/decode/hardening.ts, src/shared/outbound-url.ts, src/workers/app.ts, src/workers/public.ts, src/workers/mcp.ts, src/workers/relay-control.ts, src/workers/smtp-probe.ts, src/workers/report-authorization-dns.ts, src/data/domain-purge.ts, scripts/policy/public-identifiers.mjs, scripts/policy/public-names.mjs, scripts/policy/protected-config-logging.mjs, scripts/policy/production-deploy.mjs, scripts/ci/create-immutable-release.mjs, scripts/ci/write-production-secret-files.mjs, scripts/release/**, .github/workflows/release.yml, LOOP.md

Run `just` with stdin from `/dev/null`. See `AGENTS.md` for repository rules, verification and
task commands.
