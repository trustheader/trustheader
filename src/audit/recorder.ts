import { prepareTenantScoped, type TenantDatabase } from "../data/tenant";

export interface AuditEventInput {
  readonly actor: string;
  readonly method: string;
  readonly routePath: string;
  readonly pathParams: Readonly<Record<string, string>>;
  readonly outcome: number;
  readonly at: string;
}

export interface AuditRecorder {
  record(event: AuditEventInput): Promise<void>;
}

export interface AuditEvent extends AuditEventInput {
  readonly id: number;
}

export interface AuditEventFilters {
  readonly actor: string | null;
  readonly method: string | null;
  readonly routePath: string | null;
  readonly outcome: number | null;
  readonly cursor: number | null;
  readonly limit: number;
}

export interface AuditEventPage {
  readonly events: readonly AuditEvent[];
  readonly nextCursor: number | null;
}

export interface AuditEventStore {
  append(tenantId: string, event: AuditEventInput): Promise<void>;
  list(tenantId: string, filters: AuditEventFilters): Promise<AuditEventPage>;
}

export interface AuditRecorderEnvironment {
  readonly tenantId?: string;
  readonly audit?: Pick<AuditEventStore, "append">;
}

export function createAuditRecorder(environment: AuditRecorderEnvironment): AuditRecorder {
  return {
    async record(event) {
      if (environment.audit === undefined || environment.tenantId === undefined) {
        throw new Error("audit recorder is not configured");
      }
      await environment.audit.append(environment.tenantId, event);
    },
  };
}

export function createD1AuditStore(database: TenantDatabase): AuditEventStore {
  return {
    async append(tenantId, event) {
      const normalized = auditInput(event);
      await prepareTenantScoped(
        database,
        tenantId,
        `INSERT INTO audit_event
          (tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          normalized.actor,
          normalized.method,
          normalized.routePath,
          JSON.stringify(normalized.pathParams),
          normalized.outcome,
          normalized.at,
        ],
      ).run();
    },
    async list(tenantId, filters) {
      const predicates = ["tenant_id = ?"];
      const values: unknown[] = [];
      if (filters.actor !== null) {
        predicates.push("actor_key = ?");
        values.push(filters.actor);
      }
      if (filters.method !== null) {
        predicates.push("method = ?");
        values.push(filters.method);
      }
      if (filters.routePath !== null) {
        predicates.push("route_path = ?");
        values.push(filters.routePath);
      }
      if (filters.outcome !== null) {
        predicates.push("outcome = ?");
        values.push(filters.outcome);
      }
      if (filters.cursor !== null) {
        predicates.push("id < ?");
        values.push(filters.cursor);
      }
      values.push(filters.limit + 1);
      const result = await prepareTenantScoped(
        database,
        tenantId,
        `SELECT id, tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
         FROM audit_event
         WHERE ${predicates.join(" AND ")}
         ORDER BY id DESC
         LIMIT ?`,
        values,
      ).all();
      const decoded = result.results.map((row) => auditRow(row, tenantId));
      const events = decoded.slice(0, filters.limit);
      return {
        events,
        nextCursor: decoded.length > filters.limit ? (events.at(-1)?.id ?? null) : null,
      };
    },
  };
}

function auditInput(event: AuditEventInput): AuditEventInput {
  const actor = requiredString(event.actor, "audit actor", 512);
  const method = event.method.trim().toUpperCase();
  if (!/^[A-Z]{1,16}$/u.test(method)) {
    throw new Error("audit method is invalid");
  }
  const routePath = requiredString(event.routePath, "audit route path", 512);
  if (
    routePath !== "/api/v1" &&
    !routePath.startsWith("/api/v1/") &&
    routePath !== "/integrations/slack" &&
    routePath !== "/integrations/teams"
  ) {
    throw new Error("audit route path is invalid");
  }
  if (!Number.isInteger(event.outcome) || event.outcome < 100 || event.outcome > 599) {
    throw new Error("audit outcome is invalid");
  }
  const at = exactTimestamp(event.at);
  const pathParams = Object.fromEntries(
    Object.entries(event.pathParams).map(([key, value]) => [
      requiredString(key, "audit path parameter name", 128),
      requiredString(value, "audit path parameter value", 512),
    ]),
  );
  return { actor, method, routePath, pathParams, outcome: event.outcome, at };
}

function auditRow(value: unknown, tenantId: string): AuditEvent {
  if (!isRecord(value) || value.tenant_id !== tenantId) {
    throw new Error("audit row crossed tenant boundary");
  }
  const id = value.id;
  const pathParams = parsedPathParams(value.path_params_json);
  if (!Number.isSafeInteger(id) || typeof id !== "number") throw new Error("audit row is invalid");
  return {
    id,
    actor: requiredString(value.actor_key, "audit actor", 512),
    method: requiredString(value.method, "audit method", 16),
    routePath: requiredString(value.route_path, "audit route path", 512),
    pathParams,
    outcome: requiredInteger(value.outcome, "audit outcome"),
    at: exactTimestamp(value.occurred_at),
  };
}

function parsedPathParams(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== "string") throw new Error("audit path parameters are invalid");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("audit path parameters are invalid");
  }
  if (!isRecord(parsed) || Object.values(parsed).some((item) => typeof item !== "string")) {
    throw new Error("audit path parameters are invalid");
  }
  return parsed as Readonly<Record<string, string>>;
}

function exactTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new Error("audit timestamp is invalid");
  }
  const date = new Date(value);
  if (Number.isNaN(date.valueOf()) || date.toISOString() !== value) {
    throw new Error("audit timestamp is invalid");
  }
  return value;
}

function requiredString(value: unknown, label: string, maximum: number): string {
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maximum)
    throw new Error(`${label} is invalid`);
  return normalized;
}

function requiredInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error(`${label} is invalid`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
