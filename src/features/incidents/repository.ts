import { prepareTenantScoped, type TenantDatabase } from "../../data/tenant";
import { annotateIncident, incidentSourceEntities } from "./attribution";
import type {
  IncidentAggregates,
  IncidentEvidenceObservation,
  IncidentRepository,
  IncidentStatus,
  IncidentSummary,
  IncidentTimelineEntry,
  IncidentUpdate,
  SpoofIncident,
  SpoofObservationInput,
  VerdictQuality,
} from "./types";

const clusterWindowMilliseconds = 24 * 60 * 60 * 1000;
const MAX_INCIDENTS_LIST = 200;
const MAX_INCIDENT_EVIDENCE_ROWS = 500;
const MAX_INCIDENT_TIMELINE_ROWS = 500;
const MAX_INCIDENT_OBSERVATION_VOLUME = 1_000_000_000;
const MAX_SAFE_SQL_INTEGER = "9007199254740991";

function saturatedTotalSql(column: string): string {
  return `CASE
    WHEN TOTAL(${column}) >= ${MAX_SAFE_SQL_INTEGER} THEN ${MAX_SAFE_SQL_INTEGER}
    WHEN TOTAL(${column}) <= 0 THEN 0
    ELSE CAST(TOTAL(${column}) AS INTEGER)
  END`;
}

function saturatedValueSql(column: string): string {
  return `CASE
    WHEN ${column} >= ${MAX_SAFE_SQL_INTEGER} THEN ${MAX_SAFE_SQL_INTEGER}
    WHEN ${column} <= 0 THEN 0
    ELSE ${column}
  END`;
}

export interface D1IncidentRepository extends IncidentRepository {
  /** Record one report's observations without loading incident detail. */
  recordReport(observations: readonly SpoofObservationInput[]): Promise<void>;
  acknowledge(
    tenantId: string,
    incidentId: string,
    update: IncidentUpdate,
    actor: string,
    at: string,
  ): Promise<SpoofIncident | null>;
}

export function createD1IncidentRepository(
  database: TenantDatabase,
  createId: () => string = () => crypto.randomUUID(),
): D1IncidentRepository {
  return {
    async list(tenantId) {
      const result = await query(
        database,
        tenantId,
        `
        WITH recent_incidents AS (
          SELECT tenant_id, incident_id, source_ip, source_network, status,
            opened_at, last_observed_at, resolution
          FROM spoof_incident
          WHERE tenant_id = ?
          ORDER BY last_observed_at DESC, incident_id
          LIMIT ?
        )
        SELECT i.tenant_id, i.incident_id, i.source_ip, i.source_network, i.status,
          i.opened_at, i.last_observed_at, i.resolution,
          ${saturatedTotalSql("e.volume")} AS total_volume,
          COUNT(e.observation_key) AS observation_count
        FROM recent_incidents i
        LEFT JOIN spoof_incident_evidence e
          ON e.tenant_id = i.tenant_id AND e.incident_id = i.incident_id
        GROUP BY i.tenant_id, i.incident_id, i.source_ip, i.source_network, i.status,
          i.opened_at, i.last_observed_at, i.resolution
        ORDER BY i.last_observed_at DESC, i.incident_id
      `,
        MAX_INCIDENTS_LIST + 1,
      );
      const truncated = result.results.length > MAX_INCIDENTS_LIST;
      const incidents: IncidentSummary[] = [];
      for (const [index, row] of result.results.entries()) {
        if (typeof row === "object" && row !== null && !Array.isArray(row)) {
          assertTenant(row as Record<string, unknown>, tenantId);
        }
        if (index === MAX_INCIDENTS_LIST) break;
        try {
          incidents.push(summary(row, tenantId));
        } catch {
          // Isolate one malformed row so the remaining incidents for the tenant stay readable.
        }
      }
      const entities = await incidentSourceEntities(
        database,
        tenantId,
        incidents.map(({ sourceIp }) => sourceIp),
      );
      return {
        incidents: incidents.map((incident) => annotateIncident(incident, entities)),
        truncated,
      };
    },
    async get(tenantId, incidentId, purpose) {
      const row = await first(
        database,
        tenantId,
        `
        SELECT i.tenant_id, i.incident_id, i.source_ip, i.source_network, i.status,
          i.opened_at, i.last_observed_at, i.resolution,
          ${saturatedTotalSql("e.volume")} AS total_volume,
          COUNT(e.observation_key) AS observation_count
        FROM spoof_incident i
        LEFT JOIN spoof_incident_evidence e
          ON e.tenant_id = i.tenant_id AND e.incident_id = i.incident_id
        WHERE i.tenant_id = ? AND i.incident_id = ?
        GROUP BY i.tenant_id, i.incident_id
      `,
        incidentId,
      );
      if (row === null) return null;
      const incident = summary(row, tenantId);
      const entities = await incidentSourceEntities(database, tenantId, [incident.sourceIp]);
      const detail = await hydrate(database, tenantId, annotateIncident(incident, entities));
      if (purpose !== "artifact" || detail.observationCount <= detail.evidence.length)
        return detail;
      return { ...detail, aggregates: await incidentAggregates(database, tenantId, incidentId) };
    },
    async recordReport(observations) {
      const firstRow = observations[0];
      if (!firstRow) return;
      const { tenantId, observedAt, reportId } = firstRow;
      const threshold = new Date(Date.parse(observedAt) - clusterWindowMilliseconds).toISOString();
      for (const row of observations) {
        validateObservation(row);
        if (row.tenantId !== tenantId || row.observedAt !== observedAt || row.reportId !== reportId)
          throw new Error("Expected observations from one report.");
      }
      // Each batch sees earlier inserts in order. Re-evaluate membership inside the
      // transaction, including on retry after a partially processed report.
      for (let start = 0; start < observations.length; start += 50) {
        const rows = observations.slice(start, start + 50).map((row) => ({
          ...row,
          volume: Math.min(row.volume, MAX_INCIDENT_OBSERVATION_VOLUME),
          incidentId: createId(),
          eventId: createId(),
        }));
        const payload = JSON.stringify(rows);
        const fresh = `SELECT value AS item, value ->> 'sourceIp' AS ip,
          value ->> 'sourceNetwork' AS network FROM json_each(?2)
          WHERE NOT EXISTS (SELECT 1 FROM spoof_incident_evidence e
            WHERE e.tenant_id = ?1 AND e.observation_key = (value ->> 'observationKey'))`;
        const candidate = `SELECT incident_id FROM spoof_incident i
          WHERE i.tenant_id = ?1 AND i.source_ip = r.ip AND i.source_network = r.network
            AND i.last_observed_at >= ?3 AND i.status != 'resolved'
          ORDER BY i.last_observed_at DESC, i.incident_id LIMIT 1`;
        const statement = (sql: string) =>
          prepareTenantScoped(database, tenantId, sql, [payload, threshold]);
        await executeBatch(database, [
          prepareTenantScoped(
            database,
            tenantId,
            `INSERT INTO source (tenant_id, ip, first_seen, last_seen)
            SELECT ?1, ip, ?3, ?3 FROM (${fresh}) GROUP BY ip
            ON CONFLICT (tenant_id, ip) DO UPDATE SET last_seen = MAX(source.last_seen, excluded.last_seen)`,
            [payload, observedAt],
          ),
          statement(`INSERT INTO spoof_incident (tenant_id, incident_id, source_ip, source_network,
            status, opened_at, last_observed_at, updated_at, updated_by)
            SELECT ?1, MIN(item ->> 'incidentId'), ip, network, 'open', item ->> 'observedAt',
              item ->> 'observedAt', item ->> 'observedAt', 'processor'
            FROM (${fresh}) r WHERE NOT EXISTS (${candidate}) GROUP BY ip, network`),
          prepareTenantScoped(
            database,
            tenantId,
            `INSERT INTO spoof_incident_timeline
            (tenant_id, incident_id, event_id, event_kind, occurred_at, actor, detail)
            SELECT ?1, i.incident_id, value ->> 'eventId', 'opened', i.opened_at, 'processor',
              'Incident opened from aggregate spoof evidence.'
            FROM json_each(?2) JOIN spoof_incident i ON i.tenant_id = ?1 AND i.incident_id = (value ->> 'incidentId')`,
            [payload],
          ),
          prepareTenantScoped(
            database,
            tenantId,
            `UPDATE spoof_incident SET last_observed_at = MAX(last_observed_at, ?4), updated_at = ?4
            WHERE tenant_id = ?1 AND incident_id IN (SELECT (${candidate}) FROM (${fresh}) r)`,
            [payload, threshold, observedAt],
          ),
          statement(`INSERT INTO spoof_incident_timeline
            (tenant_id, incident_id, event_id, event_kind, occurred_at, actor, detail)
            SELECT ?1, (${candidate}), item ->> 'observationKey', 'observation', item ->> 'observedAt',
              'processor', 'Aggregate observation added (' || (item ->> 'volume') || ' messages, ' ||
              (item ->> 'verdict') || '/' || (item ->> 'verdictQuality') || ').'
            FROM (${fresh}) r WHERE true ON CONFLICT (tenant_id, incident_id, event_id) DO NOTHING`),
          statement(`INSERT INTO spoof_incident_evidence (tenant_id, incident_id, observation_key, report_id,
            source_ip, source_network, observed_at, volume, verdict, verdict_quality, policy_domain,
            recipient_domain, reporter_org, report_period_start, report_period_end)
            SELECT ?1, (${candidate}), item ->> 'observationKey', item ->> 'reportId', ip, network,
              item ->> 'observedAt', item ->> 'volume', item ->> 'verdict', item ->> 'verdictQuality',
              item ->> 'policyDomain', item ->> 'recipientDomain', item ->> 'reporterOrg',
              item ->> 'reportPeriodStart', item ->> 'reportPeriodEnd'
            FROM (${fresh}) r WHERE true ON CONFLICT (tenant_id, observation_key) DO NOTHING`),
        ]);
      }
    },
    async cluster(observation) {
      await this.recordReport([observation]);
      const existing = await first(
        database,
        observation.tenantId,
        `
        SELECT tenant_id, incident_id FROM spoof_incident_evidence
        WHERE tenant_id = ? AND observation_key = ?
      `,
        observation.observationKey,
      );
      if (existing === null) throw new Error("Stored incident evidence has no incident.");
      const incident = await this.get(observation.tenantId, stringValue(existing.incident_id));
      if (incident === null) throw new Error("Incident could not be loaded after clustering.");
      return incident;
    },
    async update(tenantId, incidentId, update, actor, at) {
      validateUpdate(update, actor, at);
      const current = await this.get(tenantId, incidentId);
      if (current === null) return null;
      const statements: ReturnType<typeof prepareTenantScoped>[] = [];
      if (update.status !== undefined || update.resolution !== undefined) {
        const status = update.status ?? current.status;
        const resolution = update.resolution ?? current.resolution;
        statements.push(
          prepareTenantScoped(
            database,
            tenantId,
            `
            UPDATE spoof_incident
            SET status = ?2, resolution = ?3, updated_at = ?4, updated_by = ?5
            WHERE tenant_id = ?1 AND incident_id = ?6
          `,
            [status, resolution, at, actor, incidentId],
          ),
        );
        if (update.status !== undefined && update.status !== current.status) {
          statements.push(
            timelineStatement(
              database,
              tenantId,
              incidentId,
              createId(),
              "status",
              at,
              actor,
              `Status changed from ${current.status} to ${update.status}.`,
            ),
          );
        }
        if (update.resolution !== undefined) {
          statements.push(
            timelineStatement(
              database,
              tenantId,
              incidentId,
              createId(),
              "resolution",
              at,
              actor,
              update.resolution,
            ),
          );
        }
      }
      if (update.note !== undefined) {
        statements.push(
          timelineStatement(
            database,
            tenantId,
            incidentId,
            createId(),
            "note",
            at,
            actor,
            update.note,
          ),
        );
      }
      await executeBatch(database, statements);
      return this.get(tenantId, incidentId);
    },
    async acknowledge(tenantId, incidentId, update, actor, at) {
      validateUpdate({ ...update, status: "investigating" }, actor, at);
      const current = await this.get(tenantId, incidentId);
      if (current === null) return null;
      if (current.status === "resolved") return current;
      const statements: ReturnType<typeof prepareTenantScoped>[] = [
        prepareTenantScoped(
          database,
          tenantId,
          `
          UPDATE spoof_incident
          SET status = 'investigating', updated_at = ?2, updated_by = ?3
          WHERE tenant_id = ?1 AND incident_id = ?4 AND status != 'resolved'
        `,
          [at, actor, incidentId],
        ),
      ];
      if (current.status !== "investigating") {
        statements.push(
          guardedTimelineStatement(
            database,
            tenantId,
            incidentId,
            createId(),
            "status",
            at,
            actor,
            `Status changed from ${current.status} to investigating.`,
          ),
        );
      }
      if (update.note !== undefined) {
        statements.push(
          guardedTimelineStatement(
            database,
            tenantId,
            incidentId,
            createId(),
            "note",
            at,
            actor,
            update.note,
          ),
        );
      }
      await executeBatch(database, statements);
      return this.get(tenantId, incidentId);
    },
  };
}

// Keep domain membership independent of verdict totals so a recipient cannot double the volume.
async function incidentAggregates(
  database: TenantDatabase,
  tenantId: string,
  incidentId: string,
): Promise<IncidentAggregates> {
  const rows = await query(
    database,
    tenantId,
    `
    WITH evidence AS (
      SELECT tenant_id, verdict, verdict_quality, volume, policy_domain, recipient_domain
      FROM spoof_incident_evidence
      WHERE tenant_id = ? AND incident_id = ?
    ), domains AS (
      SELECT tenant_id, policy_domain AS domain FROM evidence
      UNION
      SELECT tenant_id, recipient_domain FROM evidence WHERE recipient_domain IS NOT NULL
    )
    SELECT tenant_id, verdict, verdict_quality,
      ${saturatedTotalSql("volume")} AS volume,
      NULL AS domain
    FROM evidence GROUP BY tenant_id, verdict, verdict_quality
    UNION ALL
    SELECT tenant_id, NULL, NULL, NULL, domain FROM domains
  `,
    incidentId,
  );
  const verdicts = [];
  const affectedDomains: string[] = [];
  for (const row of rows.results) {
    const value = record(row);
    assertTenant(value, tenantId);
    if (value.domain !== null) {
      affectedDomains.push(stringValue(value.domain));
      continue;
    }
    const quality = stringValue(value.verdict_quality);
    if (!isQuality(quality)) throw new Error("Invalid verdict quality.");
    verdicts.push({
      verdict: stringValue(value.verdict),
      quality,
      volume: saturatingNonnegativeInteger(value.volume),
    });
  }
  return { verdicts, affectedDomains };
}

async function hydrate(
  database: TenantDatabase,
  tenantId: string,
  item: IncidentSummary,
): Promise<SpoofIncident> {
  const evidence = await query(
    database,
    tenantId,
    `
    SELECT tenant_id, observation_key, report_id, source_ip, source_network, observed_at,
      ${saturatedValueSql("volume")} AS volume, verdict, verdict_quality, policy_domain,
      recipient_domain, reporter_org, report_period_start, report_period_end
    FROM spoof_incident_evidence
    WHERE tenant_id = ? AND incident_id = ?
    ORDER BY observed_at, observation_key
    LIMIT ?
  `,
    item.incidentId,
    MAX_INCIDENT_EVIDENCE_ROWS,
  );
  const timelineRows = await query(
    database,
    tenantId,
    `
    SELECT tenant_id, event_id, event_kind, occurred_at, actor, detail
    FROM spoof_incident_timeline
    WHERE tenant_id = ? AND incident_id = ?
    ORDER BY occurred_at DESC, event_id DESC
    LIMIT ?
  `,
    item.incidentId,
    MAX_INCIDENT_TIMELINE_ROWS,
  );
  return {
    ...item,
    evidence: evidence.results.map((row) => evidenceObservation(row, tenantId)),
    timeline: timelineRows.results.map((row) => timelineEntry(row, tenantId)).reverse(),
  };
}

function timelineStatement(
  database: TenantDatabase,
  tenantId: string,
  incidentId: string,
  eventId: string,
  kind: IncidentTimelineEntry["kind"],
  at: string,
  actor: string,
  detail: string,
) {
  return prepareTenantScoped(
    database,
    tenantId,
    `
    INSERT INTO spoof_incident_timeline (
      tenant_id, incident_id, event_id, event_kind, occurred_at, actor, detail
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, incident_id, event_id) DO NOTHING
  `,
    [incidentId, eventId, kind, at, actor, detail],
  );
}

function guardedTimelineStatement(
  database: TenantDatabase,
  tenantId: string,
  incidentId: string,
  eventId: string,
  kind: IncidentTimelineEntry["kind"],
  at: string,
  actor: string,
  detail: string,
) {
  return prepareTenantScoped(
    database,
    tenantId,
    `
    INSERT INTO spoof_incident_timeline (
      tenant_id, incident_id, event_id, event_kind, occurred_at, actor, detail
    )
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
    FROM spoof_incident
    WHERE tenant_id = ?1 AND incident_id = ?2 AND status != 'resolved'
    ON CONFLICT (tenant_id, incident_id, event_id) DO NOTHING
  `,
    [incidentId, eventId, kind, at, actor, detail],
  );
}

async function executeBatch(
  database: TenantDatabase,
  statements: readonly ReturnType<typeof prepareTenantScoped>[],
): Promise<void> {
  if (statements.length === 0) return;
  if (database.batch !== undefined) {
    await database.batch(statements);
    return;
  }
  for (const statement of statements) {
    await statement.run();
  }
}

async function query(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  ...values: unknown[]
) {
  return prepareTenantScoped(database, tenantId, sql, values).all();
}

async function first(
  database: TenantDatabase,
  tenantId: string,
  sql: string,
  ...values: unknown[]
): Promise<Record<string, unknown> | null> {
  const row = await prepareTenantScoped(database, tenantId, sql, values).first();
  if (row === null) return null;
  if (typeof row !== "object" || row === null || Array.isArray(row))
    throw new Error("Invalid incident row.");
  assertTenant(row as Record<string, unknown>, tenantId);
  return row as Record<string, unknown>;
}

function summary(row: unknown, tenantId: string): IncidentSummary {
  const value = record(row);
  assertTenant(value, tenantId);
  const status = stringValue(value.status);
  if (!isStatus(status)) throw new Error("Invalid incident status.");
  return {
    incidentId: stringValue(value.incident_id),
    sourceIp: stringValue(value.source_ip),
    sourceNetwork: stringValue(value.source_network),
    status,
    openedAt: stringValue(value.opened_at),
    lastObservedAt: stringValue(value.last_observed_at),
    resolution: nullableString(value.resolution),
    totalVolume: saturatingNonnegativeInteger(value.total_volume),
    observationCount: saturatingNonnegativeInteger(value.observation_count),
  };
}

function evidenceObservation(row: unknown, tenantId: string): IncidentEvidenceObservation {
  const value = record(row);
  assertTenant(value, tenantId);
  const quality = stringValue(value.verdict_quality);
  if (!isQuality(quality)) throw new Error("Invalid verdict quality.");
  return {
    observationKey: stringValue(value.observation_key),
    reportId: numberValue(value.report_id),
    sourceIp: stringValue(value.source_ip),
    sourceNetwork: stringValue(value.source_network),
    observedAt: stringValue(value.observed_at),
    volume: saturatingNonnegativeInteger(value.volume),
    verdict: stringValue(value.verdict),
    verdictQuality: quality,
    policyDomain: stringValue(value.policy_domain),
    recipientDomain: nullableString(value.recipient_domain),
    reporterOrg: stringValue(value.reporter_org),
    reportPeriodStart: stringValue(value.report_period_start),
    reportPeriodEnd: stringValue(value.report_period_end),
  };
}

function timelineEntry(row: unknown, tenantId: string): IncidentTimelineEntry {
  const value = record(row);
  assertTenant(value, tenantId);
  const kind = stringValue(value.event_kind);
  if (!(["opened", "observation", "status", "note", "resolution"] as string[]).includes(kind))
    throw new Error("Invalid timeline kind.");
  return {
    eventId: stringValue(value.event_id),
    kind: kind as IncidentTimelineEntry["kind"],
    occurredAt: stringValue(value.occurred_at),
    actor: stringValue(value.actor),
    detail: stringValue(value.detail),
  };
}

function validateObservation(value: SpoofObservationInput) {
  for (const field of [
    value.tenantId,
    value.observationKey,
    value.sourceIp,
    value.sourceNetwork,
    value.observedAt,
    value.verdict,
    value.policyDomain,
    value.reporterOrg,
    value.reportPeriodStart,
    value.reportPeriodEnd,
  ])
    if (field.trim() === "") throw new Error("Incident observation is incomplete.");
  if (
    !Number.isSafeInteger(value.reportId) ||
    value.reportId < 1 ||
    !Number.isSafeInteger(value.volume) ||
    value.volume < 1
  )
    throw new Error("Incident observation numbers are invalid.");
  if (!isQuality(value.verdictQuality) || Number.isNaN(Date.parse(value.observedAt)))
    throw new Error("Incident observation is invalid.");
}

function validateUpdate(value: IncidentUpdate, actor: string, at: string) {
  if (
    actor.trim() === "" ||
    Number.isNaN(Date.parse(at)) ||
    Object.keys(value).length === 0 ||
    (value.status !== undefined && !isStatus(value.status)) ||
    (value.note !== undefined && (value.note.trim() === "" || value.note.length > 4000)) ||
    (value.resolution !== undefined &&
      (value.resolution.trim() === "" || value.resolution.length > 4000))
  )
    throw new Error("Incident update is invalid.");
}

function isStatus(value: string): value is IncidentStatus {
  return ["open", "investigating", "mitigated", "resolved"].includes(value);
}
function isQuality(value: string): value is VerdictQuality {
  return ["observed", "inferred", "unknown"].includes(value);
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Invalid incident row.");
  return value as Record<string, unknown>;
}
function assertTenant(row: Record<string, unknown>, tenantId: string) {
  if (row.tenant_id !== tenantId) throw new Error("Tenant mismatch in incident row.");
}
function stringValue(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new Error("Invalid incident string.");
  return value;
}
function nullableString(value: unknown): string | null {
  return value === null ? null : stringValue(value);
}
function numberValue(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid incident number.");
  return parsed;
}
function saturatingNonnegativeInteger(value: unknown): number {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error("Invalid incident number.");
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
  }
  if (typeof value === "number") {
    if (Number.isNaN(value) || value < 0) throw new Error("Invalid incident number.");
    if (!Number.isFinite(value) || value >= Number.MAX_SAFE_INTEGER) {
      return Number.MAX_SAFE_INTEGER;
    }
    if (!Number.isInteger(value)) throw new Error("Invalid incident number.");
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed) && parsed >= 0) {
      if (!Number.isFinite(parsed) || parsed >= Number.MAX_SAFE_INTEGER) {
        return Number.MAX_SAFE_INTEGER;
      }
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  throw new Error("Invalid incident number.");
}
