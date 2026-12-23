import type { MonitoredDomainStore } from "../../data/domains";
import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import {
  RdapHttpError,
  RdapNoServicePublishedError,
  type RegistrationState,
} from "../../domains/rdap";
import { authenticateAccessRequest } from "../../security/access";
import type { ApiHandlerDependencies, ApiRouteDescriptor } from "../contract";
import { apiAccessErrorResponse, apiError, apiSuccess } from "../http";

export const REGISTRATION_PATH = "/api/v1/registration";
export const routes = [
  { method: "GET", path: "/api/v1/registration", access: "authenticated", handler: handle },
] as const satisfies readonly ApiRouteDescriptor[];

export interface RegistrationItem {
  readonly domain: string;
  readonly registrationDomain?: string | null;
  readonly refreshOutcome: RegistrationRefreshStatus;
  readonly refreshOutcomeAt: string | null;
  readonly observedAt: string | null;
  readonly expiresAt: string | null;
  readonly lockCodes: readonly string[];
  readonly nameservers: readonly string[];
  readonly registrantHandle: string | null;
  readonly delegationSigned: boolean | null;
  readonly changedFields: readonly string[];
  readonly noObservedMail: boolean | null;
}

export interface RegistrationStore {
  list(tenantId: string): Promise<readonly RegistrationItem[]>;
}
export interface RegistrationDependencies extends ApiHandlerDependencies {
  readonly registration?: RegistrationStore;
}

export async function handle(
  request: Request,
  context: RegistrationDependencies,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== REGISTRATION_PATH) return null;
  try {
    await authenticateAccessRequest(request, context.accessEnvironment, context.accessVerification);
  } catch (error) {
    return apiAccessErrorResponse(error);
  }
  if (request.method !== "GET")
    return apiError(405, "method-not-allowed", "Method not allowed", {
      allow: "GET",
    });
  if (request.body !== null || [...url.searchParams].length > 0)
    return apiError(400, "invalid-request", "Invalid request");
  if (context.registration === undefined)
    return apiError(500, "configuration-error", "Internal configuration error");
  try {
    return apiSuccess({
      registrations: await context.registration.list(context.tenantId),
    });
  } catch {
    return apiError(500, "internal-error", "Internal server error");
  }
}

export function createD1RegistrationStore(database: TenantDatabase): RegistrationStore {
  return {
    async list(tenantId) {
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `
        SELECT domain.tenant_id, domain.domain, state.observed_at, state.expires_at, state.lock_codes_json,
               state.nameservers_json, state.registrant_handle, state.delegation_signed,
               state.changed_fields_json, state.rdap_url, outcome.outcome AS refresh_outcome,
               outcome.recorded_at AS refresh_outcome_at,
               EXISTS (
                 SELECT 1 FROM report
                 INNER JOIN dmarc_row AS row ON row.tenant_id = report.tenant_id AND row.report_id = report.id
                 WHERE report.tenant_id = domain.tenant_id
                   AND report.policy_domain = domain.domain
                   AND row.count > 0
               ) AS observed_mail
        FROM monitored_domain AS domain
        LEFT JOIN registration_state AS state ON state.tenant_id = domain.tenant_id AND state.domain = domain.domain
        LEFT JOIN registration_refresh_outcome AS outcome ON outcome.tenant_id = domain.tenant_id AND outcome.domain = domain.domain
        WHERE domain.tenant_id = ? AND domain.is_active = 1
        ORDER BY domain.domain
      `,
      ).all();
      return result.results.map((value) => registrationItem(value, tenantId));
    },
  };
}

export interface RegistrationRefreshStore {
  readonly domains: Pick<MonitoredDomainStore, "list">;
  readonly registration: RegistrationPersistence;
}
export interface RegistrationPersistence {
  save(
    tenantId: string,
    domain: string,
    state: RegistrationState,
    observedAt: string,
  ): Promise<readonly string[]>;
  recordOutcome(
    tenantId: string,
    domain: string,
    outcome: RegistrationRefreshOutcome,
    recordedAt: string,
  ): Promise<void>;
}

export type RegistrationRefreshOutcome =
  "no-rdap-service" | "unavailable" | "skipped" | "permanent-failure" | "not-found";
export type RegistrationRefreshStatus =
  RegistrationRefreshOutcome | "observed" | "not-yet-observed";

export interface RegistrationRefreshDomainInput {
  readonly tenantId: string;
  readonly domain: string;
  readonly registration: RegistrationPersistence;
  readonly lookup: (domain: string) => Promise<RegistrationState>;
  readonly now?: () => Date;
}

/** A provider outcome becomes durable per-domain state, never a missing row. */
export async function refreshRegistrationDomain(
  input: RegistrationRefreshDomainInput,
): Promise<"observed" | RegistrationRefreshOutcome> {
  const observedAt = (input.now ?? (() => new Date()))().toISOString();
  try {
    await input.registration.save(
      input.tenantId,
      input.domain,
      await input.lookup(input.domain),
      observedAt,
    );
    return "observed";
  } catch (error) {
    const outcome = registrationRefreshOutcomeFor(error);
    await input.registration.recordOutcome(input.tenantId, input.domain, outcome, observedAt);
    return outcome;
  }
}

export function registrationRefreshOutcomeFor(error: unknown): RegistrationRefreshOutcome {
  if (error instanceof RdapNoServicePublishedError) return "no-rdap-service";
  if (error instanceof RdapHttpError) {
    if (error.responseClass === "not-found") return "not-found";
    if (error.responseClass === "permanent") return "permanent-failure";
  }
  return "unavailable";
}

export async function recordRegistrationRefreshSkipped(input: {
  readonly tenantId: string;
  readonly domain: string;
  readonly registration: RegistrationPersistence;
  readonly now?: () => Date;
}): Promise<void> {
  await input.registration.recordOutcome(
    input.tenantId,
    input.domain,
    "skipped",
    (input.now ?? (() => new Date()))().toISOString(),
  );
}

/** Called by the processor cron after its composition root supplies the RDAP client. */
export async function refreshRegistrationPortfolio(input: {
  readonly tenantId: string;
  readonly store: RegistrationRefreshStore;
  readonly lookup: (domain: string) => Promise<RegistrationState>;
  readonly now?: () => Date;
}): Promise<{
  readonly refreshed: number;
  readonly unavailable: number;
  readonly unavailableDomains: readonly string[];
  readonly noRdapService: number;
  readonly noRdapServiceDomains: readonly string[];
}> {
  let refreshed = 0;
  let unavailable = 0;
  const unavailableDomains: string[] = [];
  let noRdapService = 0;
  const noRdapServiceDomains: string[] = [];
  for (const domain of await input.store.domains.list(input.tenantId)) {
    if (domain.is_active !== 1) continue;
    const outcome = await refreshRegistrationDomain({
      tenantId: domain.tenant_id,
      domain: domain.domain,
      registration: input.store.registration,
      lookup: input.lookup,
      ...(input.now === undefined ? {} : { now: input.now }),
    });
    if (outcome === "observed") {
      refreshed += 1;
    } else if (outcome === "no-rdap-service") {
      noRdapService += 1;
      noRdapServiceDomains.push(domain.domain);
    } else {
      unavailable += 1;
      unavailableDomains.push(domain.domain);
    }
  }
  return {
    refreshed,
    unavailable,
    unavailableDomains,
    noRdapService,
    noRdapServiceDomains,
  };
}

export function createD1RegistrationPersistence(database: TenantDatabase): RegistrationPersistence {
  return {
    async save(tenantId, domain, state, observedAt) {
      const previous = (await prepareTenantScoped(
        database,
        tenantId,
        `SELECT expires_at, lock_codes_json, nameservers_json, registrant_handle, delegation_signed FROM registration_state WHERE tenant_id = ? AND domain = ?`,
        [domain],
      ).first()) as Record<string, unknown> | null;
      const fields = changedFields(previous, state);
      const save = prepareTenantScoped(
        database,
        tenantId,
        `
        INSERT INTO registration_state (tenant_id, domain, observed_at, expires_at, lock_codes_json, nameservers_json, registrant_handle, delegation_signed, rdap_url, changed_fields_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tenant_id, domain) DO UPDATE SET observed_at = excluded.observed_at, expires_at = excluded.expires_at,
          lock_codes_json = excluded.lock_codes_json, nameservers_json = excluded.nameservers_json, registrant_handle = excluded.registrant_handle,
          delegation_signed = excluded.delegation_signed, rdap_url = excluded.rdap_url, changed_fields_json = excluded.changed_fields_json
      `,
        [
          domain,
          observedAt,
          state.expiryAt,
          JSON.stringify(state.lockCodes),
          JSON.stringify(state.nameservers),
          state.registrantHandle,
          state.delegationSigned === null ? null : Number(state.delegationSigned),
          state.rdapUrl,
          JSON.stringify(fields),
        ],
      );
      const clearOutcome = prepareTenantScoped(
        database,
        tenantId,
        `DELETE FROM registration_refresh_outcome WHERE tenant_id = ? AND domain = ?`,
        [domain],
      );
      await executeStatements(database, [save, clearOutcome]);
      return fields;
    },
    async recordOutcome(tenantId, domain, outcome, recordedAt) {
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, domain) DO UPDATE SET outcome = excluded.outcome,
           recorded_at = excluded.recorded_at`,
        [domain, outcome, recordedAt],
      ).run();
    },
  };
}

function registrationItem(value: unknown, tenantId: string): RegistrationItem {
  if (!isRecord(value) || value.tenant_id !== tenantId || typeof value.domain !== "string")
    throw new Error("registration row crossed tenant boundary");
  const refreshOutcome = registrationRefreshStatus(value);
  return {
    domain: value.domain,
    registrationDomain: registrationDomainFromUrl(value.rdap_url, value.domain),
    refreshOutcome,
    refreshOutcomeAt:
      refreshOutcome === "observed" || refreshOutcome === "not-yet-observed"
        ? null
        : stringOrNull(value.refresh_outcome_at),
    observedAt: stringOrNull(value.observed_at),
    expiresAt: stringOrNull(value.expires_at),
    lockCodes: stringList(value.lock_codes_json),
    nameservers: stringList(value.nameservers_json),
    registrantHandle: stringOrNull(value.registrant_handle),
    delegationSigned: value.delegation_signed === null ? null : value.delegation_signed === 1,
    changedFields: stringList(value.changed_fields_json),
    noObservedMail: typeof value.observed_mail === "number" ? value.observed_mail === 0 : null,
  };
}
function registrationDomainFromUrl(value: unknown, monitored: string): string | null {
  if (typeof value !== "string") return null;
  try {
    const target = decodeURIComponent(new URL(value).pathname.split("/domain/")[1] ?? "");
    return target !== "" &&
      (monitored === target || monitored.endsWith(`.${target}`)) &&
      /^[a-z0-9.-]+$/u.test(target)
      ? target
      : null;
  } catch {
    return null;
  }
}

function registrationRefreshStatus(value: Record<string, unknown>): RegistrationRefreshStatus {
  if (
    value.refresh_outcome === "no-rdap-service" ||
    value.refresh_outcome === "unavailable" ||
    value.refresh_outcome === "skipped" ||
    value.refresh_outcome === "permanent-failure" ||
    value.refresh_outcome === "not-found"
  ) {
    if (typeof value.refresh_outcome_at !== "string")
      throw new Error("registration refresh outcome timestamp is invalid");
    return value.refresh_outcome;
  }
  if (value.refresh_outcome !== null && value.refresh_outcome !== undefined)
    throw new Error("registration refresh outcome is invalid");
  return typeof value.observed_at === "string" ? "observed" : "not-yet-observed";
}
async function executeStatements(
  database: TenantDatabase,
  statements: readonly ReturnType<typeof prepareTenantScoped>[],
): Promise<void> {
  if (database.batch === undefined) {
    throw new Error("Registration state mutation requires atomic D1 batch support.");
  }
  await database.batch(statements);
}
function changedFields(
  previous: Record<string, unknown> | null,
  state: RegistrationState,
): readonly string[] {
  if (previous === null) return ["initial-observation"];
  const next = {
    expires_at: state.expiryAt,
    lock_codes_json: JSON.stringify(state.lockCodes),
    nameservers_json: JSON.stringify(state.nameservers),
    registrant_handle: state.registrantHandle,
    delegation_signed: state.delegationSigned === null ? null : Number(state.delegationSigned),
  };
  return Object.entries(next)
    .filter(([key, value]) => previous[key] !== value)
    .map(([key]) => key.replace(/_json$/u, "").replace(/_/gu, "-"));
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function stringList(value: unknown): readonly string[] {
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : [];
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}
