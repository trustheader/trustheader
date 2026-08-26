import { WorkerEntrypoint } from "cloudflare:workers";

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

export type ExactValueDnsResult =
  | { readonly status: "verified" | "already-verified" }
  | { readonly status: "denied" | "conflict" | "stale-current" | "unavailable" };
export type ExactValueDnsReadBack =
  | { readonly status: "verified"; readonly values: readonly string[] }
  | { readonly status: "denied" | "unavailable" };
export interface ProofScratchWriteInput {
  readonly name: string;
  readonly type: string;
  readonly value: string;
}
export interface ProofTeardownInput {
  readonly name: string;
  readonly type: string;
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
      async () => {
        try {
          const service = await serviceFor(this.env, this.ctx.props);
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
      async () => {
        try {
          const service = await serviceFor(this.env, this.ctx.props);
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
      () => applyExactValue(this.env, this.ctx.props, input),
    );
  }

  async readBack(input: {
    readonly name: string;
    readonly type: string;
  }): Promise<ExactValueDnsReadBack> {
    return readBack(this.env, this.ctx.props, input);
  }

  /**
   * Proof-only DNS mutation. Its caller never supplies an operation ID, zone,
   * tenant, or provider configuration; the generated proof namespace is the
   * durable audit marker for the fixture-only operation.
   */
  async proofScratchWrite(input: ProofScratchWriteInput): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      () => proofScratchWrite(this.env, this.ctx.props, input),
    );
  }

  async proofTeardown(input: ProofTeardownInput): Promise<ExactValueDnsResult> {
    const operation = createOperationContext();
    return observeDirectOtlp(
      {
        worker: "report_auth_dns",
        operation: "rpc",
        correlationId: operation.correlationId,
        environment: this.env,
        context: this.ctx,
      },
      () => proofTeardown(this.env, this.ctx.props, input),
    );
  }
}

export interface ExactValueDnsRuntime {
  readonly createPublisher?: (token: string, zoneId: string) => ExactValueDnsPublisher;
  readonly readBack?: typeof readBack;
}

export async function applyExactValue(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: ExactValueDnsOperation,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  return applyExactValueInternal(env, props, input, runtime, false);
}

export async function proofScratchWrite(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: ProofScratchWriteInput,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  if (!validProofValue(input.value)) return denyProofTarget(env, props);
  return applyProofOperation(env, props, input.name, input.type, [input.value.trim()], runtime);
}

export async function proofTeardown(
  env: ReportAuthorizationDnsEnvironment,
  props: ReportAuthorizationDnsProps,
  input: ProofTeardownInput,
  runtime: ExactValueDnsRuntime = {},
): Promise<ExactValueDnsResult> {
  return applyProofOperation(env, props, input.name, input.type, [], runtime);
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
    if (token === "" || zoneId === "") return { status: "unavailable" };
    const publisher =
      runtime.createPublisher?.(token, zoneId) ??
      createExactValueDnsPublisher({ apiToken: token, zoneId });
    const expectedCurrent = canonicalValues(await publisher.read(name, "TXT"));
    return applyExactValueInternal(
      env,
      props,
      {
        operationId: proofOperationId(),
        tenantId,
        name,
        type: "TXT",
        expectedCurrent,
        proposed: canonicalValues(proposed),
      },
      runtime,
      true,
    );
  } catch {
    return { status: "unavailable" };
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
): Promise<ExactValueDnsResult> {
  const tenantId = props.tenantId?.trim() ?? "";
  const reportingDomain = normalizeMonitoredDomain(env.REPORTING_DOMAIN ?? "");
  if (env.DB === undefined || tenantId === "" || reportingDomain === null)
    return { status: "unavailable" };
  const name = normalizeDnsName(input.name);
  if (
    !validInput(input, proofOperation) ||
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
  const saved = await reserve(env.DB, normalized, fingerprint);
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
    if (
      token === "" ||
      zoneId === "" ||
      env.DNS_RESOLVER_PRIMARY === undefined ||
      env.DNS_RESOLVER_SECONDARY === undefined
    )
      return { status: "unavailable" };
    if (saved.state === "reserved") {
      const publisher =
        runtime.createPublisher?.(token, zoneId) ??
        createExactValueDnsPublisher({ apiToken: token, zoneId });
      const provider = await publisher.replace(
        normalized.name,
        normalized.type,
        normalized.expectedCurrent,
        normalized.proposed,
      );
      if (provider === "stale-current") {
        await markFailed(env.DB, normalized, "stale-current");
        return { status: "stale-current" };
      }
      await markPublished(env.DB, normalized);
    }
    const read = await (runtime.readBack ?? readBack)(env, props, normalized);
    const observed = read.status === "verified" ? read.values : [];
    if (!sameValues(observed, normalized.proposed)) return { status: "unavailable" };
    await markReadBackOkAndLedger(env.DB, normalized);
    return { status: "verified" };
  } catch {
    return { status: "unavailable" };
  }
}

function validInput(input: ExactValueDnsOperation, proofOperation = false): boolean {
  return (
    (proofOperation
      ? validProofOperationId(input.operationId)
      : validOperationId(input.operationId)) &&
    input.type === "TXT" &&
    Array.isArray(input.expectedCurrent) &&
    Array.isArray(input.proposed) &&
    input.expectedCurrent.every((value) => typeof value === "string") &&
    (proofOperation || input.proposed.length > 0) &&
    input.expectedCurrent.length <= 16 &&
    input.proposed.length <= 16 &&
    [...input.expectedCurrent, ...input.proposed].every(
      (value) => typeof value === "string" && value.length > 0 && value.length <= 4096,
    )
  );
}
function validOperationId(value: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]{26}$/u.test(value);
}
function validProofOperationId(value: string): boolean {
  return /^proof:[0-9A-HJKMNP-TV-Z]{26}$/u.test(value);
}
function validProofValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 4096;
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
async function reserve(
  database: D1Database,
  input: ExactValueDnsOperation,
  fingerprint: string,
): Promise<{ readonly state: "reserved" | "published" | "read-back-ok" } | "conflict"> {
  const now = new Date().toISOString();
  const inserted = await database
    .prepare(
      "INSERT INTO dns_operation (operation_id, tenant_id, canonical_fingerprint, name, record_type, expected_current_json, proposed_json, first_attempt_at, state, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', 1) ON CONFLICT (tenant_id, operation_id) DO NOTHING",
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
async function markPublished(database: D1Database, input: ExactValueDnsOperation): Promise<void> {
  await database
    .prepare(
      "UPDATE dns_operation SET state = 'published', last_error = NULL WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved'",
    )
    .bind(input.operationId, input.tenantId)
    .run();
}
async function markFailed(
  database: D1Database,
  input: ExactValueDnsOperation,
  error: string,
): Promise<void> {
  await database
    .prepare(
      "UPDATE dns_operation SET state = 'failed', last_error = ? WHERE operation_id = ? AND tenant_id = ? AND state = 'reserved'",
    )
    .bind(error, input.operationId, input.tenantId)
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
function txtValues(
  records: readonly { readonly type: number; readonly data: string }[],
): readonly string[] {
  return records
    .filter((record) => record.type === 16)
    .map((record) => record.data.trim().replace(/^"|"$/gu, ""))
    .sort();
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
  if (env.DNS_RESOLVER_PRIMARY === undefined || env.DNS_RESOLVER_SECONDARY === undefined)
    return { status: "unavailable" };
  try {
    const resolver = createResolver({
      primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
      secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
      allowInsecureLoopback: env.ALLOW_INSECURE_LOCAL_RESOLVER === "true",
    });
    const answer = await resolver.query(name, "TXT", { resolver: "primary" });
    return answer.transport === "json"
      ? { status: "verified", values: txtValues(answer.message.Answer ?? []) }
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
