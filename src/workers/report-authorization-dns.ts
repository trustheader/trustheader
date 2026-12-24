import { WorkerEntrypoint } from "cloudflare:workers";
import { ulid } from "ulid";
import { parseWireMessage, type WireMessage } from "../assessment/checks/dnssec/wire";
import { createAuthorizationPublisher } from "../dns/authorization-publisher";
import {
  createExactValueDnsPublisher,
  type ExactValueDnsPublisher,
  sameValues,
} from "../dns/exact-value-publisher";
import { createD1ReportAuthorizationDnsRepository } from "../dns/report-authorization-repository";
import {
  createReportAuthorizationDnsService,
  type ReportAuthorizationDnsResult,
  type ReportAuthorizationDnsService,
} from "../dns/report-authorization-service";
import { normalizeMonitoredDomain } from "../domains/records";
import { type OtlpExportEnvironment, observeDirectOtlp } from "../observability";
import {
  resolveStoreFirstSecret,
  type SecretSource,
  type SecretStoreBinding,
} from "../security/access";
import { createOperationContext } from "../shared/logging";
import { createResolver } from "../shared/resolver";

interface ReportAuthorizationDnsEnvironment extends OtlpExportEnvironment {
  DB?: D1Database;
  REPORTING_DOMAIN?: string;
  REPORT_AUTH_DNS_TOKEN?: string;
  REPORT_AUTH_ZONE_ID?: string;
  REPORT_AUTH_DNS_TOKEN_STORE?: SecretStoreBinding;
  REPORT_AUTH_ZONE_ID_STORE?: SecretStoreBinding;
  DNS_PROOF_ALLOWLIST?: string;
  HOSTED_SPF_PROOF_PARENT_ALLOWLIST?: string;
  DNS_RESOLVER_PRIMARY?: string;
  DNS_RESOLVER_SECONDARY?: string;
  ALLOW_INSECURE_LOCAL_RESOLVER?: string;
}

interface ReportAuthorizationDnsProps {
  readonly tenantId?: string;
}

export interface ExactValueDnsOperation {
  readonly operationId: string;
  readonly tenantId: string;
  readonly name: string;
  readonly type: string;
  readonly expectedCurrent: readonly string[];
  readonly proposed: readonly string[];
}

export type ExactValueDnsFailureStage =
  "target-state" | "parent-read" | "publication" | "read-back";

export type ExactValueDnsResult =
  | { readonly status: "verified" | "already-verified" }
  | { readonly status: "denied" | "conflict" | "stale-current" }
  | { readonly status: "unavailable"; readonly stage?: ExactValueDnsFailureStage };
export type ExactValueDnsReadBack =
  | { readonly status: "verified"; readonly values: readonly string[] }
  | { readonly status: "denied" | "unavailable" };

export interface MtaStsDiscoveryWriteInput {
  readonly domain: string;
  readonly policyId: string | null;
}

function unavailableAt(stage?: ExactValueDnsFailureStage): ExactValueDnsResult {
  return stage === undefined ? { status: "unavailable" } : { status: "unavailable", stage };
}

export interface ProofScratchWriteInput {
  readonly name: string;
  readonly type: string;
  readonly value: string;
}
export interface ProofTeardownInput {
  readonly name: string;
  readonly type: string;
}
export interface ProofHostedSpfFixtureTeardownInput {
  readonly policyDomain: string;
}

/**
 * Credential-bearing RPC entrypoint. Cloudflare requires a handler to
 * register a default RPC entrypoint, so fetch fails closed with 404. The
 * Worker has no route, workers.dev address or preview URL; only Workers with
 * the service binding can invoke the useful capability. The binding's static
 * props fix the tenant; callers cannot select one.
 */
export default class ReportAuthorizationDnsEntrypoint extends WorkerEntrypoint<
  ReportAuthorizationDnsEnvironment,
  ReportAuthorizationDnsProps
> {
  async fetch(request: Request): Promise<Response> {
    const operation = createOperationContext(request.headers.get("x-correlation-id") ?? undefined);
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "fetch",
        correlationId: operation.correlationId,
        httpMethod: request.method,
        environment: this.env,
        context: this.ctx,
      },
      () => new Response(null, { status: 404 }),
    );
  }

  async reconcile(policyDomain: string): Promise<ReportAuthorizationDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      async (tracedEnv) => {
        try {
          const service = await serviceFor(tracedEnv, this.ctx.props);
          return service === null ? { status: "unavailable" } : service.reconcile(policyDomain);
        } catch {
          return { status: "unavailable" };
        }
      },
    );
  }

  async processDue(): Promise<{ readonly processed: number; readonly unavailable: number }> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      async (tracedEnv) => {
        try {
          const service = await serviceFor(tracedEnv, this.ctx.props);
          return service === null ? { processed: 0, unavailable: 1 } : service.processDue();
        } catch {
          return { processed: 0, unavailable: 1 };
        }
      },
    );
  }

  /**
   * Closed, tenant-fixed RPC for pending changes and managed-record restores.
   * It reserves durable intent before touching the provider and never trusts a
   * caller-selected zone, tenant, provider credential, or resolver result.
   */
  async applyExactValue(input: ExactValueDnsOperation): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => applyExactValue(tracedEnv, this.ctx.props, input),
    );
  }

  async readBack(input: {
    readonly name: string;
    readonly type: string;
  }): Promise<ExactValueDnsReadBack> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => readBack(tracedEnv, this.ctx.props, input),
    );
  }

  /**
   * Tenant-fixed publication seam for hosted MTA-STS discovery. The caller
   * supplies only the monitored domain and content-addressed policy id; this
   * Worker derives the target beneath its configured reporting zone and
   * verifies both recursive resolvers before returning success.
   */
  async writeMtaStsDiscovery(input: MtaStsDiscoveryWriteInput): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => writeMtaStsDiscovery(tracedEnv, this.ctx.props, input),
    );
  }

  /**
   * Proof-only DNS mutation. Its caller never supplies an operation ID, zone,
   * tenant, or provider configuration; the generated proof namespace is the
   * durable audit marker for the fixture-only operation.
   */
  async proofScratchWrite(input: unknown): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => proofScratchWrite(tracedEnv, this.ctx.props, input),
    );
  }

  async proofTeardown(input: unknown): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => proofTeardown(tracedEnv, this.ctx.props, input),
    );
  }

  /**
   * Fixture-only hosted-SPF cleanup. The policy domain is an exact configured
   * fixture parent; the target is loaded from durable tenant state and is never
   * accepted from the caller.
   */
  async proofHostedSpfFixtureTeardown(input: unknown): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      (tracedEnv) => proofHostedSpfFixtureTeardown(tracedEnv, this.ctx.props, input),
    );
  }
}

export interface ExactValueDnsRuntime {
  readonly createPublisher?: (token: string, zoneId: string) => ExactValueDnsPublisher;
  readonly readBack?: typeof readBack;
}

const PROOF_MUTATION_LEASE_MS = 60_000;
const PROOF_MUTATION_PROVIDER_TIMEOUT_MS = 5_000;
const STALE_OPERATION_LOCK_MS = 10 * 60 * 1_000;

export async function applyExactValue(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: ExactValueDnsOperation,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  return applyExactValueInternal(env, props, input, runtime, false);
}

export async function writeMtaStsDiscovery(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: unknown,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (!isMtaStsDiscoveryWriteInput(input) || tenantId === "" || reportingDomain === null) {
    if (env.DB !== undefined) await appendDenial(env.DB, tenantId, null, "mta-sts-target-denied");
    return { status: "denied" };
  }
  const domain = normalizeMonitoredDomain(input.domain);
  const target = domain === null ? null : normalizeDnsName(`_mta-sts.${domain}.${reportingDomain}`);
  if (target === null || !insideZone(target, reportingDomain)) {
    if (env.DB !== undefined) await appendDenial(env.DB, tenantId, null, "mta-sts-target-denied");
    return { status: "denied" };
  }
  const proposed =
    input.policyId === null ? [] : ([`v=STSv1; id=${input.policyId}`] satisfies readonly string[]);
  if (env.DB === undefined || validatedResolverEndpoints(env) === null) {
    return { status: "unavailable" };
  }
  const [tokenValue, zoneValue] = await Promise.all([
    resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
      secretName: "REPORT_AUTH_DNS_TOKEN",
      validate: nonBlankStoreValue,
    }),
    resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
      secretName: "REPORT_AUTH_ZONE_ID",
      validate: nonBlankStoreValue,
    }),
  ]);
  const token = tokenValue?.trim() ?? "";
  const zoneId = zoneValue?.trim() ?? "";
  if (token === "" || zoneId === "") return { status: "unavailable" };
  const publisher =
    runtime.createPublisher?.(token, zoneId) ??
    createExactValueDnsPublisher({ apiToken: token, zoneId });
  let expectedCurrent: readonly string[];
  try {
    expectedCurrent = canonicalValues(await publisher.read(target, "TXT"));
  } catch {
    return { status: "unavailable" };
  }
  if (sameValues(expectedCurrent, proposed)) {
    const observed = await (runtime.readBack ?? readBack)(env, props, {
      name: target,
      type: "TXT",
    });
    if (observed.status !== "verified" || !sameValues(observed.values, proposed)) {
      return { status: observed.status === "denied" ? "denied" : "unavailable" };
    }
    return { status: "already-verified" };
  }
  return applyExactValueInternal(
    env,
    props,
    {
      operationId: ulid(),
      tenantId,
      name: target,
      type: "TXT",
      expectedCurrent,
      proposed,
    },
    {
      ...runtime,
      createPublisher: () => publisher,
    },
    false,
    false,
    false,
    true,
  );
}

export async function proofScratchWrite(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: unknown,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  if (!isProofScratchWriteInput(input)) return denyProofTarget(env, props);
  if (!validProofValue(input.value)) return denyProofTarget(env, props);
  return applyProofOperation(env, props, input.name, input.type, [input.value.trim()], runtime);
}

export async function proofTeardown(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: unknown,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  if (!isProofTeardownInput(input)) return denyProofTarget(env, props);
  return applyProofOperation(env, props, input.name, input.type, [], runtime);
}

/**
 * Removes only the target already bound to an exact configured fixture parent.
 * The parent must have been restored to the durable portable value first, so a
 * caller cannot use this proof path to withdraw a still-referenced target.
 */
export async function proofHostedSpfFixtureTeardown(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: unknown,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  if (!isProofHostedSpfFixtureTeardownInput(input)) return denyProofTarget(env, props);
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  const policyDomain = normalizeDnsName(input.policyDomain);
  if (
    env.DB === undefined ||
    tenantId === "" ||
    reportingDomain === null ||
    policyDomain === null ||
    !insideZone(policyDomain, reportingDomain) ||
    !exactFixtureParentAllowed(env.HOSTED_SPF_PROOF_PARENT_ALLOWLIST, policyDomain)
  ) {
    return denyProofTarget(env, props);
  }
  if (validatedResolverEndpoints(env) === null) return unavailableAt("target-state");

  let failureStage: ExactValueDnsFailureStage = "target-state";
  try {
    const target = await durableHostedSpfFixtureTarget(
      env.DB,
      tenantId,
      policyDomain,
      reportingDomain,
    );
    if (target === null) return unavailableAt("target-state");
    failureStage = "publication";
    const [tokenValue, zoneValue] = await Promise.all([
      resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
        secretName: "REPORT_AUTH_DNS_TOKEN",
        validate: nonBlankStoreValue,
      }),
      resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
        secretName: "REPORT_AUTH_ZONE_ID",
        validate: nonBlankStoreValue,
      }),
    ]);
    const token = tokenValue?.trim() ?? "";
    const zoneId = zoneValue?.trim() ?? "";
    if (token === "" || zoneId === "") return unavailableAt("publication");
    const publisher =
      runtime.createPublisher?.(token, zoneId) ??
      createExactValueDnsPublisher({ apiToken: token, zoneId });
    let parentValues: readonly string[];
    try {
      parentValues = canonicalValues(await publisher.read(policyDomain, "TXT"));
    } catch {
      return unavailableAt("parent-read");
    }
    if (!sameValues(parentValues, [target.portableRecord])) return { status: "stale-current" };

    const candidate = {
      operationId: proofOperationId(),
      tenantId,
      name: target.targetName,
      type: "TXT",
      expectedCurrent: [target.activeValue],
      proposed: [],
    } satisfies ExactValueDnsOperation;
    const active = await activeProofOperation(env.DB, tenantId, target.targetName, "TXT");
    if (active === "ambiguous") return unavailableAt("target-state");
    if (
      active !== null &&
      (!sameValues(active.expectedCurrent, candidate.expectedCurrent) ||
        !sameValues(active.proposed, candidate.proposed))
    ) {
      return unavailableAt("target-state");
    }

    return applyExactValueInternal(env, props, active ?? candidate, runtime, true, false, true);
  } catch {
    return unavailableAt(failureStage);
  }
}

function isProofHostedSpfFixtureTeardownInput(
  value: unknown,
): value is ProofHostedSpfFixtureTeardownInput {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.policyDomain === "string" &&
    value.policyDomain.trim().length > 0 &&
    value.policyDomain.length <= 253
  );
}

function exactFixtureParentAllowed(rawValue: string | undefined, policyDomain: string): boolean {
  if (typeof rawValue !== "string" || rawValue.includes(",")) return false;
  return normalizeDnsName(rawValue) === policyDomain;
}

async function durableHostedSpfFixtureTarget(
  database: D1Database,
  tenantId: string,
  policyDomain: string,
  reportingDomain: string,
): Promise<{
  readonly targetName: string;
  readonly activeValue: string;
  readonly portableRecord: string;
} | null> {
  const rows = (await database
    .prepare(
      `SELECT target.target_id, revision.txt_value, bundle.portable_record
         FROM hosted_spf_target AS target
         INNER JOIN hosted_spf_revision AS revision
           ON revision.tenant_id = target.tenant_id
          AND revision.target_id = target.target_id
          AND revision.revision_id = target.active_revision_id
         INNER JOIN hosted_spf_portability_bundle AS bundle
           ON bundle.tenant_id = target.tenant_id
          AND bundle.target_id = target.target_id
        WHERE target.tenant_id = ?
          AND target.policy_domain = ?
          AND target.status = 'active'
          AND target.active_revision_id IS NOT NULL
          AND bundle.cleaned_at IS NULL
        LIMIT 2`,
    )
    .bind(tenantId, policyDomain)
    .all()) as { readonly results: readonly unknown[] };
  if (rows.results.length !== 1) return null;
  const row = rows.results[0];
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const values = row as Record<string, unknown>;
  const targetName = values.target_id;
  const activeValue = values.txt_value;
  const portableRecord = values.portable_record;
  if (
    typeof targetName !== "string" ||
    !isHostedSpfTarget(targetName, reportingDomain) ||
    typeof activeValue !== "string" ||
    activeValue === "" ||
    typeof portableRecord !== "string" ||
    portableRecord === "" ||
    activeValue !== portableRecord
  ) {
    return null;
  }
  return { targetName, activeValue, portableRecord };
}

function isHostedSpfTarget(name: string, reportingDomain: string): boolean {
  const suffix = reportingDomain.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^h-[0-9a-f]{24}\\._spf\\.${suffix}$`, "u").test(name);
}

async function applyProofOperation(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  rawName: string,
  type: string,
  proposed: readonly string[],
  runtime: ExactValueDnsRuntime,
): Promise<ExactValueDnsResult> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (env.DB === undefined || tenantId === "" || reportingDomain === null)
    return { status: "unavailable" };
  const name = normalizeDnsName(rawName);
  if (
    name === null ||
    type !== "TXT" ||
    !proofTargetAllowed(env.DNS_PROOF_ALLOWLIST, name) ||
    !insideZone(name, reportingDomain)
  ) {
    return denyProofTarget(env, props);
  }
  if (validatedResolverEndpoints(env) === null) return { status: "unavailable" };
  try {
    const canonicalProposed = canonicalValues(proposed);
    // Count before the active check and the provider read, so a later reservation is always noticed.
    const operationCount = await targetOperationCount(env.DB, tenantId, name, type);
    const active = await activeProofOperation(env.DB, tenantId, name, type);
    if (active === "ambiguous") return { status: "unavailable" };
    if (active !== null) {
      return sameValues(active.proposed, canonicalProposed)
        ? applyExactValueInternal(env, props, active, runtime, true)
        : { status: "unavailable" };
    }
    const [tokenValue, zoneValue] = await Promise.all([
      resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
        secretName: "REPORT_AUTH_DNS_TOKEN",
        validate: nonBlankStoreValue,
      }),
      resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
        secretName: "REPORT_AUTH_ZONE_ID",
        validate: nonBlankStoreValue,
      }),
    ]);
    const token = tokenValue?.trim() ?? "";
    const zoneId = zoneValue?.trim() ?? "";
    if (token === "" || zoneId === "") return { status: "unavailable" };
    const publisher =
      runtime.createPublisher?.(token, zoneId) ??
      createExactValueDnsPublisher({ apiToken: token, zoneId });
    const expectedCurrent = canonicalValues(await publisher.read(name, "TXT"));
    const candidate = {
      operationId: proofOperationId(),
      tenantId,
      name,
      type: "TXT",
      expectedCurrent,
      proposed: canonicalProposed,
    } satisfies ExactValueDnsOperation;
    const reservation = await reserveProofOperation(env.DB, candidate, operationCount);
    if (reservation === "ambiguous") return { status: "unavailable" };
    if (reservation !== "inserted") {
      return sameValues(reservation.proposed, canonicalProposed)
        ? applyExactValueInternal(env, props, reservation, runtime, true)
        : { status: "unavailable" };
    }
    return applyExactValueInternal(env, props, candidate, runtime, true, true);
  } catch {
    return { status: "unavailable" };
  }
}

async function activeProofOperation(
  database: D1Database,
  tenantId: string,
  name: string,
  type: string,
): Promise<ExactValueDnsOperation | "ambiguous" | null> {
  await expireStaleLocks(database, tenantId, name, type, null, Date.now());
  const rows = (await database
    .prepare(
      "SELECT operation_id, canonical_fingerprint, expected_current_json, proposed_json FROM dns_operation WHERE tenant_id = ? AND name = ? AND record_type = ? AND state IN ('reserved', 'published') ORDER BY first_attempt_at ASC LIMIT 2",
    )
    .bind(tenantId, name, type)
    .all()) as { readonly results: readonly unknown[] };
  if (rows.results.length === 0) return null;
  if (rows.results.length !== 1) return "ambiguous";
  const row = rows.results[0];
  if (typeof row !== "object" || row === null || Array.isArray(row)) return "ambiguous";
  const values = row as Record<string, unknown>;
  const operationId = values.operation_id;
  const fingerprint = values.canonical_fingerprint;
  const expectedCurrent = parseDnsValues(values.expected_current_json);
  const savedProposed = parseDnsValues(values.proposed_json);
  if (
    typeof operationId !== "string" ||
    !operationId.startsWith("proof:") ||
    typeof fingerprint !== "string" ||
    expectedCurrent === null ||
    savedProposed === null
  )
    return "ambiguous";
  const operation = {
    operationId,
    tenantId,
    name,
    type,
    expectedCurrent,
    proposed: savedProposed,
  } satisfies ExactValueDnsOperation;
  return (await fingerprintFor(operation)) === fingerprint ? operation : "ambiguous";
}

async function targetOperationCount(
  database: D1Database,
  tenantId: string,
  name: string,
  type: string,
): Promise<number> {
  const row = (await database
    .prepare(
      "SELECT COUNT(*) AS count FROM dns_operation WHERE tenant_id = ? AND name = ? AND record_type = ?",
    )
    .bind(tenantId, name, type)
    .first()) as { count?: unknown } | null;
  if (typeof row?.count !== "number") throw new Error("DNS operation count is unavailable");
  return row.count;
}

/**
 * Atomically reserves an otherwise-unclaimed proof target. The existing
 * fingerprint unique index is proposal-scoped, so it cannot prevent two
 * different proof proposals racing for the same DNS name. The count refuses a
 * reservation whose provider read may predate an operation that has since
 * finished. Operation rows are kept, so the count only grows.
 */
async function reserveProofOperation(
  database: D1Database,
  input: ExactValueDnsOperation,
  operationCount: number,
): Promise<"inserted" | ExactValueDnsOperation | "ambiguous"> {
  const fingerprint = await fingerprintFor(input);
  const inserted = await database
    .prepare(
      `INSERT INTO dns_operation (
        operation_id, tenant_id, canonical_fingerprint, name, record_type,
        expected_current_json, proposed_json, first_attempt_at, state, attempts
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1
       WHERE NOT EXISTS (
         SELECT 1 FROM dns_operation
          WHERE tenant_id = ? AND name = ? AND record_type = ?
            AND state IN ('reserved', 'published')
       )
       AND (
         SELECT COUNT(*) FROM dns_operation
          WHERE tenant_id = ? AND name = ? AND record_type = ?
       ) = ?`,
    )
    .bind(
      input.operationId,
      input.tenantId,
      fingerprint,
      input.name,
      input.type,
      JSON.stringify(input.expectedCurrent),
      JSON.stringify(input.proposed),
      new Date().toISOString(),
      input.tenantId,
      input.name,
      input.type,
      input.tenantId,
      input.name,
      input.type,
      operationCount,
    )
    .run();
  if (inserted.meta.changes === 1) return "inserted";
  const active = await activeProofOperation(database, input.tenantId, input.name, input.type);
  return active ?? "ambiguous";
}

function parseDnsValues(value: unknown): readonly string[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.length <= 16 &&
      parsed.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 4096)
      ? canonicalValues(parsed)
      : null;
  } catch {
    return null;
  }
}

async function denyProofTarget(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
): Promise<ExactValueDnsResult> {
  if (env.DB !== undefined)
    await appendDenial(env.DB, props.tenantId?.trim() ?? "", null, "proof-target-denied");
  return { status: "denied" };
}

async function applyExactValueInternal(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: ExactValueDnsOperation,
  runtime: ExactValueDnsRuntime,
  proofOperation: boolean,
  reservationAlreadyHeld = false,
  exposeFailureStage = false,
  allowRemoval = false,
): Promise<ExactValueDnsResult> {
  const unavailable = (stage: ExactValueDnsFailureStage) =>
    exposeFailureStage ? unavailableAt(stage) : unavailableAt();
  let failureStage: ExactValueDnsFailureStage = "publication";
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (env.DB === undefined || tenantId === "" || reportingDomain === null)
    return unavailable("publication");
  const name = normalizeDnsName(input.name);
  if (
    !validInput(input, proofOperation, allowRemoval) ||
    input.tenantId !== tenantId ||
    name === null ||
    !insideZone(name, reportingDomain)
  ) {
    await appendDenial(
      env.DB,
      tenantId,
      typeof input.operationId === "string" ? input.operationId : null,
      "tenant-or-zone-denied",
    );
    return { status: "denied" };
  }
  const normalized = {
    ...input,
    name,
    type: "TXT",
    expectedCurrent: canonicalValues(input.expectedCurrent),
    proposed: canonicalValues(input.proposed),
  };
  const fingerprint = await fingerprintFor(normalized);
  const saved = reservationAlreadyHeld
    ? { state: "reserved" as const }
    : await reserve(env.DB, normalized, fingerprint);
  if (saved === "conflict") {
    await appendDenial(env.DB, tenantId, input.operationId, "conflicting-operation-reuse");
    return { status: "conflict" };
  }
  if (saved.state === "read-back-ok") return { status: "already-verified" };
  try {
    const [tokenValue, zoneValue] = await Promise.all([
      resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
        secretName: "REPORT_AUTH_DNS_TOKEN",
        validate: nonBlankStoreValue,
      }),
      resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
        secretName: "REPORT_AUTH_ZONE_ID",
        validate: nonBlankStoreValue,
      }),
    ]);
    const token = tokenValue?.trim() ?? "";
    const zoneId = zoneValue?.trim() ?? "";
    if (token === "" || zoneId === "" || validatedResolverEndpoints(env) === null)
      return unavailable("publication");
    if (saved.state === "reserved") {
      const proofLeaseToken = proofOperation
        ? await claimProofMutation(env.DB, normalized)
        : undefined;
      if (proofOperation && proofLeaseToken === null) return unavailable("publication");
      const publisher =
        runtime.createPublisher?.(token, zoneId) ??
        createExactValueDnsPublisher({ apiToken: token, zoneId });
      let provider: Awaited<ReturnType<ExactValueDnsPublisher["replace"]>>;
      try {
        provider = await publisher.replace(
          normalized.name,
          normalized.type,
          normalized.expectedCurrent,
          normalized.proposed,
          { signal: AbortSignal.timeout(PROOF_MUTATION_PROVIDER_TIMEOUT_MS) },
        );
      } catch {
        if (typeof proofLeaseToken === "string") {
          await releaseAmbiguousProofLease(env.DB, normalized, proofLeaseToken);
        }
        return unavailable("publication");
      }
      if (provider === "stale-current") {
        const failed = await markFailed(
          env.DB,
          normalized,
          "stale-current",
          proofLeaseToken ?? undefined,
        );
        if (failed) return { status: "stale-current" };
        if (proofLeaseToken !== undefined) return unavailable("publication");
        const concurrentState = await operationState(env.DB, normalized);
        if (concurrentState !== "published" && concurrentState !== "read-back-ok") {
          return unavailable("publication");
        }
      } else {
        const published = await markPublished(env.DB, normalized, proofLeaseToken ?? undefined);
        if (!published) {
          if (proofLeaseToken !== undefined) return unavailable("publication");
          const concurrentState = await operationState(env.DB, normalized);
          if (concurrentState !== "published" && concurrentState !== "read-back-ok") {
            return unavailable("publication");
          }
        }
      }
    }
    failureStage = "read-back";
    const read = await (runtime.readBack ?? readBack)(env, props, normalized);
    if (read.status !== "verified" || !sameValues(read.values, normalized.proposed)) {
      return unavailable("read-back");
    }
    await markReadBackOkAndLedger(env.DB, normalized);
    return { status: "verified" };
  } catch {
    return unavailable(failureStage);
  }
}
function resolverEndpoints(
  env: ReportAuthorizationDnsEnvironment,
): { readonly primaryEndpoint: string; readonly secondaryEndpoint: string } | null {
  const primaryEndpoint = env.DNS_RESOLVER_PRIMARY?.trim() ?? "";
  const secondaryEndpoint = env.DNS_RESOLVER_SECONDARY?.trim() ?? "";
  return primaryEndpoint === "" || secondaryEndpoint === ""
    ? null
    : { primaryEndpoint, secondaryEndpoint };
}

function validatedResolverEndpoints(
  env: ReportAuthorizationDnsEnvironment,
): { readonly primaryEndpoint: string; readonly secondaryEndpoint: string } | null {
  const endpoints = resolverEndpoints(env);
  if (endpoints === null) return null;
  try {
    createResolver({
      ...endpoints,
      allowInsecureLoopback: env.ALLOW_INSECURE_LOCAL_RESOLVER === "true",
    });
    return endpoints;
  } catch {
    return null;
  }
}

function validInput(
  input: ExactValueDnsOperation,
  proofOperation = false,
  allowRemoval = false,
): boolean {
  return (
    (proofOperation
      ? validProofOperationId(input.operationId)
      : validOperationId(input.operationId)) &&
    input.type === "TXT" &&
    Array.isArray(input.expectedCurrent) &&
    Array.isArray(input.proposed) &&
    input.expectedCurrent.every((value) => typeof value === "string") &&
    (proofOperation || allowRemoval || input.proposed.length > 0) &&
    input.expectedCurrent.length <= 16 &&
    input.proposed.length <= 16 &&
    [...input.expectedCurrent, ...input.proposed].every(
      (value) => typeof value === "string" && value.length > 0 && value.length <= 4096,
    )
  );
}

function isMtaStsDiscoveryWriteInput(value: unknown): value is MtaStsDiscoveryWriteInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Object.keys(candidate).length === 2 &&
    typeof candidate.domain === "string" &&
    (candidate.policyId === null ||
      (typeof candidate.policyId === "string" && /^[a-f0-9]{16}$/u.test(candidate.policyId)))
  );
}
function validOperationId(value: string): boolean {
  return (
    /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  );
}
function validProofOperationId(value: string): boolean {
  return /^proof:[0-9A-HJKMNP-TV-Z]{26}$/u.test(value);
}
function validProofValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 4096;
}
function isProofScratchWriteInput(value: unknown): value is ProofScratchWriteInput {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.type === "string" &&
    typeof value.value === "string"
  );
}
function isProofTeardownInput(value: unknown): value is ProofTeardownInput {
  return isRecord(value) && typeof value.name === "string" && typeof value.type === "string";
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function proofTargetAllowed(rawAllowlist: string | undefined, name: string): boolean {
  if (typeof rawAllowlist !== "string" || rawAllowlist.trim() === "") return false;
  const names = rawAllowlist.split(",").map((entry) => normalizeDnsName(entry));
  return names.every((entry) => entry !== null) && names.includes(name);
}
function proofOperationId(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let timestamp = Date.now();
  let identifier = "";
  for (let index = 0; index < 10; index += 1) {
    identifier = alphabet[timestamp % 32] + identifier;
    timestamp = Math.floor(timestamp / 32);
  }
  const entropy = crypto.getRandomValues(new Uint8Array(16));
  for (const value of entropy) identifier += alphabet[value & 31];
  return `proof:${identifier}`;
}
function normalizeDnsName(value: string): string | null {
  const name = value.trim().toLowerCase().replace(/\.$/u, "");
  return name.length > 0 &&
    name.length <= 253 &&
    name.split(".").every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u.test(label))
    ? name
    : null;
}
function insideZone(name: string, reportingDomain: string): boolean {
  return name === reportingDomain || name.endsWith(`.${reportingDomain}`);
}
function canonicalValues(values: readonly string[]): readonly string[] {
  return [...values].map((value) => value.trim()).sort();
}
async function fingerprintFor(input: ExactValueDnsOperation): Promise<string> {
  const source = JSON.stringify([
    input.tenantId,
    input.name,
    input.type,
    input.expectedCurrent,
    input.proposed,
  ]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}
async function expireStaleLocks(
  database: D1Database,
  tenantId: string,
  name: string,
  type: string,
  excludeOperationId: string | null,
  nowMs: number,
): Promise<void> {
  const staleCutoff = new Date(nowMs - STALE_OPERATION_LOCK_MS).toISOString();
  if (excludeOperationId === null) {
    await database
      .prepare(
        `UPDATE dns_operation
         SET state = 'failed', last_error = 'stale-lock-expired'
         WHERE tenant_id = ? AND name = ? AND record_type = ?
           AND state IN ('reserved', 'published')
           AND first_attempt_at <= ?`,
      )
      .bind(tenantId, name, type, staleCutoff)
      .run();
    return;
  }
  await database
    .prepare(
      `UPDATE dns_operation
       SET state = 'failed', last_error = 'stale-lock-expired'
       WHERE tenant_id = ? AND name = ? AND record_type = ?
         AND operation_id <> ?
         AND state IN ('reserved', 'published')
         AND first_attempt_at <= ?`,
    )
    .bind(tenantId, name, type, excludeOperationId, staleCutoff)
    .run();
}

async function reserve(
  database: D1Database,
  input: ExactValueDnsOperation,
  fingerprint: string,
): Promise<{ readonly state: "reserved" | "published" | "read-back-ok" } | "conflict"> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await expireStaleLocks(
    database,
    input.tenantId,
    input.name,
    input.type,
    input.operationId,
    nowMs,
  );
  const inserted = await database
    .prepare(
      `INSERT INTO dns_operation (
        operation_id, tenant_id, canonical_fingerprint, name, record_type,
        expected_current_json, proposed_json, first_attempt_at, state, attempts
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1
       WHERE NOT EXISTS (
         SELECT 1 FROM dns_operation
          WHERE tenant_id = ? AND name = ? AND record_type = ?
            AND state IN ('reserved', 'published')
       )
      ON CONFLICT (tenant_id, operation_id) DO NOTHING`,
    )
    .bind(
      input.operationId,
      input.tenantId,
      fingerprint,
      input.name,
      input.type,
      JSON.stringify(input.expectedCurrent),
      JSON.stringify(input.proposed),
      now,
      input.tenantId,
      input.name,
      input.type,
    )
    .run();
  const row = (await database
    .prepare(
      "SELECT canonical_fingerprint, state FROM dns_operation WHERE operation_id = ? AND tenant_id = ?",
    )
    .bind(input.operationId, input.tenantId)
    .first()) as { canonical_fingerprint?: unknown; state?: unknown } | null;
  if (
    row?.canonical_fingerprint !== fingerprint ||
    !["reserved", "published", "read-back-ok"].includes(row.state as string)
  )
    return "conflict";
  if (row.state === "reserved" && inserted.meta.changes === 0)
    await database
      .prepare(
        "UPDATE dns_operation SET attempts = attempts + 1 WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved'",
      )
      .bind(input.operationId, input.tenantId)
      .run();
  return { state: row.state as "reserved" | "published" | "read-back-ok" };
}
async function claimProofMutation(
  database: D1Database,
  input: ExactValueDnsOperation,
): Promise<string | null> {
  const now = new Date();
  const leaseToken = crypto.randomUUID();
  const claimed = await database
    .prepare(
      "UPDATE dns_operation SET proof_lease_token = ?, proof_lease_expires_at = ? WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved' AND operation_id LIKE 'proof:%' AND (proof_lease_token IS NULL OR proof_lease_expires_at <= ?)",
    )
    .bind(
      leaseToken,
      new Date(now.getTime() + PROOF_MUTATION_LEASE_MS).toISOString(),
      input.operationId,
      input.tenantId,
      now.toISOString(),
    )
    .run();
  return claimed.meta.changes === 1 ? leaseToken : null;
}

async function operationState(
  database: D1Database,
  input: ExactValueDnsOperation,
): Promise<string | null> {
  const row = (await database
    .prepare("SELECT state FROM dns_operation WHERE operation_id = ? AND tenant_id = ?")
    .bind(input.operationId, input.tenantId)
    .first()) as { state?: unknown } | null;
  return typeof row?.state === "string" ? row.state : null;
}

async function markPublished(
  database: D1Database,
  input: ExactValueDnsOperation,
  proofLeaseToken?: string,
): Promise<boolean> {
  const statement =
    proofLeaseToken === undefined
      ? database
          .prepare(
            "UPDATE dns_operation SET state = 'published', last_error = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved'",
          )
          .bind(input.operationId, input.tenantId)
      : database
          .prepare(
            "UPDATE dns_operation SET state = 'published', last_error = NULL, proof_lease_token = NULL, proof_lease_expires_at = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved' AND proof_lease_token = ?",
          )
          .bind(input.operationId, input.tenantId, proofLeaseToken);
  const result = await statement.run();
  return result.meta.changes === 1;
}
async function markFailed(
  database: D1Database,
  input: ExactValueDnsOperation,
  error: string,
  proofLeaseToken?: string,
): Promise<boolean> {
  const statement =
    proofLeaseToken === undefined
      ? database
          .prepare(
            "UPDATE dns_operation SET state = 'failed', last_error = ? WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved'",
          )
          .bind(error, input.operationId, input.tenantId)
      : database
          .prepare(
            "UPDATE dns_operation SET state = 'failed', last_error = ?, proof_lease_token = NULL, proof_lease_expires_at = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved' AND proof_lease_token = ?",
          )
          .bind(error, input.operationId, input.tenantId, proofLeaseToken);
  const result = await statement.run();
  return result.meta.changes === 1;
}
async function releaseAmbiguousProofLease(
  database: D1Database,
  input: ExactValueDnsOperation,
  proofLeaseToken: string,
): Promise<void> {
  await database
    .prepare(
      "UPDATE dns_operation SET last_error = 'provider-outcome-ambiguous', proof_lease_token = NULL, proof_lease_expires_at = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved' AND proof_lease_token = ?",
    )
    .bind(input.operationId, input.tenantId, proofLeaseToken)
    .run();
}
async function markReadBackOkAndLedger(
  database: D1Database,
  input: ExactValueDnsOperation,
): Promise<void> {
  const at = new Date().toISOString();
  const update = database
    .prepare(
      "UPDATE dns_operation SET state = 'read-back-ok', last_error = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'published'",
    )
    .bind(input.operationId, input.tenantId);
  const ledger = database
    .prepare(
      "INSERT INTO dns_operation_ledger (tenant_id, operation_id, name, record_type, expected_current_json, proposed_json, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, operation_id) DO NOTHING",
    )
    .bind(
      input.tenantId,
      input.operationId,
      input.name,
      input.type,
      JSON.stringify(input.expectedCurrent),
      JSON.stringify(input.proposed),
      at,
    );
  await database.batch([update, ledger]);
}
async function appendDenial(
  database: D1Database,
  tenantId: string,
  operationId: string | null,
  reason: string,
): Promise<void> {
  try {
    await database
      .prepare(
        "INSERT INTO dns_operation_denial (tenant_id, operation_id, reason, occurred_at) VALUES (?, ?, ?, ?)",
      )
      .bind(tenantId, operationId, reason, new Date().toISOString())
      .run();
  } catch {
    /* denial auditing must not disclose or enable publication */
  }
}
function wireTxtValues(message: WireMessage, name: string): readonly string[] {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  return message.records
    .filter(
      (record) =>
        record.section === "answer" &&
        record.type === 16 &&
        record.classCode === 1 &&
        normalizeDnsName(record.name) === name,
    )
    .map((record) => {
      const chunks: string[] = [];
      for (let offset = 0; offset < record.data.length; ) {
        const length = record.data[offset];
        if (length === undefined || offset + 1 + length > record.data.length) {
          throw new Error("DNS TXT response is malformed");
        }
        chunks.push(decoder.decode(record.data.slice(offset + 1, offset + 1 + length)));
        offset += 1 + length;
      }
      return chunks.join("");
    })
    .sort();
}

function successfulWireValues(bytes: ArrayBuffer, name: string): readonly string[] | null {
  if (bytes.byteLength < 12) return null;
  const flags = new DataView(bytes).getUint16(2);
  if ((flags & 0x8000) === 0 || (flags & 0x0200) !== 0) return null;
  const message = parseWireMessage(bytes.slice(0));
  if (message.status !== 0 && message.status !== 3) return null;
  const values = wireTxtValues(message, name);
  return message.status === 3 && values.length !== 0 ? null : values;
}

async function readBack(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: { readonly name: string; readonly type: string },
): Promise<ExactValueDnsReadBack> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  const name = normalizeDnsName(input.name);
  if (
    tenantId === "" ||
    reportingDomain === null ||
    name === null ||
    input.type !== "TXT" ||
    !insideZone(name, reportingDomain)
  ) {
    if (env.DB !== undefined) await appendDenial(env.DB, tenantId, null, "read-back-zone-denied");
    return { status: "denied" };
  }
  const endpoints = validatedResolverEndpoints(env);
  if (endpoints === null) return { status: "unavailable" };
  try {
    const resolver = createResolver({
      ...endpoints,
      allowInsecureLoopback: env.ALLOW_INSECURE_LOCAL_RESOLVER === "true",
    });
    const primary = await resolver.query(name, "TXT", {
      resolver: "primary",
      transport: "wire",
    });
    const secondary = await resolver.query(name, "TXT", {
      resolver: "secondary",
      transport: "wire",
    });
    if (primary.transport !== "wire" || secondary.transport !== "wire") {
      return { status: "unavailable" };
    }
    const primaryValues = successfulWireValues(primary.message, name);
    const secondaryValues = successfulWireValues(secondary.message, name);
    return primaryValues !== null &&
      secondaryValues !== null &&
      sameValues(primaryValues, secondaryValues)
      ? { status: "verified", values: primaryValues }
      : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

async function serviceFor(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
): Promise<ReportAuthorizationDnsService | null> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (tenantId === "" || reportingDomain === null || env.DB === undefined) return null;

  const [apiTokenValue, zoneIdValue] = await Promise.all([
    resolveStoreFirstSecret(env.REPORT_AUTH_DNS_TOKEN_STORE, env.REPORT_AUTH_DNS_TOKEN, {
      secretName: "REPORT_AUTH_DNS_TOKEN",
      validate: nonBlankStoreValue,
    }),
    resolveStoreFirstSecret(env.REPORT_AUTH_ZONE_ID_STORE, env.REPORT_AUTH_ZONE_ID, {
      secretName: "REPORT_AUTH_ZONE_ID",
      validate: nonBlankStoreValue,
    }),
  ]);
  const apiToken = apiTokenValue?.trim() ?? "";
  const zoneId = zoneIdValue?.trim() ?? "";
  if (apiToken === "" || zoneId === "") return null;

  return createReportAuthorizationDnsService({
    tenantId,
    reportingDomain,
    repository: createD1ReportAuthorizationDnsRepository(env.DB),
    publisher: createAuthorizationPublisher({ apiToken, zoneId }),
  });
}

function nonBlankStoreValue(value: string, source: SecretSource): boolean {
  return source === "direct" || value.trim() !== "";
}
