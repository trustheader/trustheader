import {
  createAlertChannelDelivery,
  createAlertChannelTargetStore,
  createAlertDigestDelivery,
  createD1AlertChannelDatabase,
} from "../alerting/channels";
import { resolveApprovedAlertChannelHosts } from "../alerting/channels/approval";
import { createDurableChatChannelCeiling } from "../alerting/channels/channel-ceiling";
import { AlertEventDispatcher } from "../alerting/engine";
import { AlertEvaluationEngine, type AlertRuleEvaluatorV1 } from "../alerting/evaluation";
import {
  createComplianceRegressionEvaluator,
  createD1ComplianceRegressionProvider,
} from "../alerting/evaluators/compliance-regression";
import { createDependencyFailureEvaluator } from "../alerting/evaluators/dependency-failure";
import {
  createD1DnsDriftProvider,
  createDnsDriftEvaluator,
} from "../alerting/evaluators/dns-drift";
import {
  createD1FailureSpikeProvider,
  createFailureSpikeEvaluator,
} from "../alerting/evaluators/failure-spike";
import {
  createD1InboundAlertObservationProvider,
  createInboundAlertEvaluators,
} from "../alerting/evaluators/inbound";
import {
  createD1IngestHealthVolumeProvider,
  createIngestHealthEvaluator,
} from "../alerting/evaluators/ingest-health";
import { lockdownDriftEvaluator } from "../alerting/evaluators/lockdown-drift";
import {
  createD1NewSenderProvider,
  createNewSenderEvaluator,
} from "../alerting/evaluators/new-sender";
import {
  createD1NoReportProvider,
  createNoReportEvaluator,
} from "../alerting/evaluators/no-report";
import {
  createD1PipelineQuietProvider,
  createPipelineQuietEvaluator,
} from "../alerting/evaluators/pipeline-quiet";
import {
  createD1RegistrationChangeProvider,
  createRegistrationChangeEvaluator,
} from "../alerting/evaluators/registration-change";
import { AlertMaintenanceProcessor, createD1AlertMaintenanceStore } from "../alerting/maintenance";
import { createAlertRepository, createD1AlertDatabase } from "../alerting/repository";
import { createCachedResolver } from "../assessment/cache";
import { loadPublicSuffixIndex } from "../assessment/checks/dmarc/public-suffix";
import type { AssessmentExecutionContext } from "../assessment/context";
import { createAssessmentRegistry } from "../assessment/index";
import { createAssessmentOrchestrator } from "../assessment/orchestrator";
import type { CheckRegistry } from "../assessment/registry";
import { scoreFindings } from "../assessment/scoring";
import { createSignedSmtpProberClient } from "../assessment/smtp-probe-client";
import { createD1DomainSnapshotStore } from "../data/domain-snapshots";
import { createD1MonitoredDomainStore } from "../data/domains";
import { createD1DependencyStateStore } from "../dns/dependencies";
import { requiresExternalAuthorization } from "../domains/records";
import { captureDomainDnsSnapshot } from "../domains/snapshot";
import { createExternalAuthorizationRecord } from "../ingest/addressing";
import { resolveStoreFirstSecret, type SecretStoreBinding } from "../security/access";
import { defaultFetch } from "../shared/fetcher";
import { createResolver } from "../shared/resolver";
import type { ChunkResult, LeaseKind, LeaseKindHandler } from "../shared/types";
import {
  createD1DkimSelectorDatabase,
  listDkimSelectorObservations,
  persistDkimKeyObservations,
} from "../storage/dkim-selectors";
import { createD1TriageDatabase } from "../storage/triage";
import type { TenantCoordinator } from "./tenant-coordinator";

export type LeaseKindHandlerRegistry = Record<LeaseKind, LeaseKindHandler>;

const ASSESSMENT_PERSISTENCE_BUDGET_MS = 1_000;

export interface LeaseHandlerEnvironment {
  readonly DB: D1Database;
  readonly CACHE: KVNamespace;
  readonly REFERENCE_DATA: R2Bucket;
  readonly DNS_RESOLVER_PRIMARY: string;
  readonly DNS_RESOLVER_SECONDARY: string;
  readonly REPORTING_DOMAIN: string;
  readonly BLOCKLIST_ENABLED?: string;
  readonly BLOCKLIST_DQS_KEY?: string;
  readonly BLOCKLIST_DQS_KEY_STORE?: SecretStoreBinding;
  readonly SMTP_PROBE?: Pick<Fetcher, "fetch">;
  readonly SMTP_PROBE_SIGNING_IDENTITIES_STORE?: SecretStoreBinding;
}

interface AlertingLeaseHandlerEnvironment extends LeaseHandlerEnvironment {
  readonly EMAIL: SendEmail;
  readonly TENANT_COORDINATOR: Cloudflare.ProcessorEnv["TENANT_COORDINATOR"];
  readonly NOTIFICATION_FROM_ADDRESS?: string;
  readonly WEBHOOK_SIGNING_SECRET?: string;
  readonly WEBHOOK_SIGNING_SECRET_STORE?: SecretStoreBinding;
  readonly ALERT_CHANNEL_APPROVED_HOSTS?: string;
  readonly ALERT_CHANNEL_APPROVED_HOSTS_STORE?: SecretStoreBinding;
  readonly APPLICATION_BASE_URL: string;
}

export function createLeaseKindHandlerRegistry(
  env: AlertingLeaseHandlerEnvironment,
): LeaseKindHandlerRegistry {
  return {
    assessment: createAssessmentHandler(env),
    "alert-evaluation": createAlertEvaluationHandler(env),
    "index-refresh": unavailableHandler("index-refresh"),
    backfill: unavailableHandler("backfill"),
  };
}

export function createAlertEvaluationHandler(
  env: AlertingLeaseHandlerEnvironment,
  services: Partial<{
    readonly evaluators: readonly AlertRuleEvaluatorV1[];
    readonly listPolicyDomains: (tenantId: string) => Promise<readonly string[]>;
  }> = {},
): LeaseKindHandler {
  return {
    kind: "alert-evaluation",
    async runChunk(ctx): Promise<ChunkResult> {
      const database = createD1AlertDatabase(env.DB);
      const repository = createAlertRepository(database);
      const coordinator = env.TENANT_COORDINATOR.getByName(
        ctx.tenantId,
      ) as unknown as TenantCoordinator;
      const webhookSigningSecret = await resolveStoreFirstSecret(
        env.WEBHOOK_SIGNING_SECRET_STORE,
        env.WEBHOOK_SIGNING_SECRET,
      );
      const approvedExternalHosts = await resolveApprovedAlertChannelHosts(env);
      const delivery = alertDelivery(env, coordinator, webhookSigningSecret, approvedExternalHosts);
      const digestDelivery = alertDigestDelivery(
        env,
        ctx.tenantId,
        coordinator,
        webhookSigningSecret,
        approvedExternalHosts,
      );
      const dispatcher = new AlertEventDispatcher({
        coordinator,
        store: repository,
        delivery,
        now: () => new Date(),
        id: () => crypto.randomUUID(),
      });
      const evaluation = new AlertEvaluationEngine({
        store: repository,
        dispatcher,
        evaluators: services.evaluators ?? defaultAlertEvaluators(env.DB),
      });
      const policyDomains =
        services.listPolicyDomains === undefined
          ? await listAlertPolicyDomains(env.DB, ctx.tenantId)
          : await services.listPolicyDomains(ctx.tenantId);
      const result = await evaluation.evaluate({
        tenantId: ctx.tenantId,
        policyDomains: [...policyDomains, null],
        deadlineAt: ctx.deadlineAt,
      });
      const maintenance = new AlertMaintenanceProcessor({
        store: createD1AlertMaintenanceStore(database),
        coordinator,
        eventDelivery: delivery,
        digestDelivery,
      });
      await maintenance.processEventRetries(ctx.tenantId, {
        deadlineAt: ctx.deadlineAt,
      });
      await maintenance.processDigests(ctx.tenantId, {
        freezeOpen: isDailyDigestRun(new Date()),
        deadlineAt: ctx.deadlineAt,
      });
      return {
        outcome: result.errors.length === 0 ? "complete" : "partial",
        cursor: null,
        errorCode: result.errors.length === 0 ? null : "rule-evaluation-error",
      };
    },
  };
}

function defaultAlertEvaluators(database: D1Database): readonly AlertRuleEvaluatorV1[] {
  return [
    createRegistrationChangeEvaluator(createD1RegistrationChangeProvider(database)),
    createDependencyFailureEvaluator(createD1DependencyStateStore(database)),
    lockdownDriftEvaluator,
    createIngestHealthEvaluator(
      createD1IngestHealthVolumeProvider(createD1TriageDatabase(database)),
    ),
    createPipelineQuietEvaluator(createD1PipelineQuietProvider(database)),
    createNewSenderEvaluator(createD1NewSenderProvider(database)),
    createNoReportEvaluator(createD1NoReportProvider(database)),
    createComplianceRegressionEvaluator(createD1ComplianceRegressionProvider(database)),
    createDnsDriftEvaluator(createD1DnsDriftProvider(database)),
    createFailureSpikeEvaluator(createD1FailureSpikeProvider(database)),
    ...createInboundAlertEvaluators(createD1InboundAlertObservationProvider(database)),
  ];
}

function alertDelivery(
  env: AlertingLeaseHandlerEnvironment,
  coordinator: TenantCoordinator,
  webhookSigningSecret: string | undefined,
  approvedExternalHosts: ReadonlySet<string>,
) {
  const candidate = env.NOTIFICATION_FROM_ADDRESS?.trim() ?? "";
  const sender = isNotificationSender(candidate, env.REPORTING_DOMAIN) ? candidate : "";
  return createAlertChannelDelivery({
    channels: createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB)),
    email: env.EMAIL,
    emailFrom: sender,
    alertHref: alertHref(env.APPLICATION_BASE_URL),
    chatCeiling: createDurableChatChannelCeiling(coordinator),
    ...(webhookSigningSecret === undefined || webhookSigningSecret === ""
      ? {}
      : { webhookSigningSecret }),
    approvedExternalHosts,
  });
}

function alertDigestDelivery(
  env: AlertingLeaseHandlerEnvironment,
  tenantId: string,
  coordinator: TenantCoordinator,
  webhookSigningSecret: string | undefined,
  approvedExternalHosts: ReadonlySet<string>,
) {
  const candidate = env.NOTIFICATION_FROM_ADDRESS?.trim() ?? "";
  const sender = isNotificationSender(candidate, env.REPORTING_DOMAIN) ? candidate : "";
  return createAlertDigestDelivery({
    channels: createAlertChannelTargetStore(createD1AlertChannelDatabase(env.DB)),
    email: env.EMAIL,
    emailFrom: sender,
    tenantId,
    alertHref: alertHref(env.APPLICATION_BASE_URL),
    chatCeiling: createDurableChatChannelCeiling(coordinator),
    ...(webhookSigningSecret === undefined || webhookSigningSecret === ""
      ? {}
      : { webhookSigningSecret }),
    approvedExternalHosts,
  });
}

function alertHref(applicationBaseUrl: string): string {
  const base = new URL(applicationBaseUrl);
  if (
    base.protocol !== "https:" ||
    base.username !== "" ||
    base.password !== "" ||
    base.pathname !== "/" ||
    base.search !== "" ||
    base.hash !== ""
  ) {
    throw new Error("application base URL is invalid");
  }
  return new URL("/alerts", base).toString();
}

async function listAlertPolicyDomains(
  database: D1Database,
  tenantId: string,
): Promise<readonly string[]> {
  const result = await database
    .prepare(
      `SELECT domain FROM monitored_domain
       WHERE tenant_id = ? AND is_active = 1 ORDER BY domain`,
    )
    .bind(tenantId)
    .all<{ domain: string }>();
  return result.results.map((row) => row.domain);
}

function isNotificationSender(sender: string, reportingDomain: string): boolean {
  const domain = reportingDomain.trim().toLowerCase();
  const at = sender.lastIndexOf("@");
  const localPart = sender.slice(0, at);
  const safeLocalPart = Array.from(localPart).every((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint > 0x20 && codePoint !== 0x7f && character !== "@";
  });
  return at > 0 && safeLocalPart && sender.slice(at + 1).toLowerCase() === domain;
}

function isDailyDigestRun(now: Date): boolean {
  return now.getUTCHours() >= 3;
}

function isEnabledConfig(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function createAssessmentHandler(env: LeaseHandlerEnvironment): LeaseKindHandler {
  return {
    kind: "assessment",
    async runChunk(ctx): Promise<ChunkResult> {
      if (ctx.cursor === null) {
        throw new Error("No assessment subject was dequeued.");
      }

      const deadline = createAssessmentDeadline(ctx.deadlineAt);
      const timing = createStepTimer("inputs");
      let completed = false;
      try {
        const fetcher = timing.countFetches(createDeadlineBoundFetcher(deadline.signal));
        const resolver = createCachedResolver({
          resolver: createResolver({
            primaryEndpoint: env.DNS_RESOLVER_PRIMARY,
            secondaryEndpoint: env.DNS_RESOLVER_SECONDARY,
            fetch: fetcher,
          }),
          cache: env.CACHE,
          policy: {
            ttlFloorSeconds: 60 * 60,
            ttlCeilingSeconds: 24 * 60 * 60,
            negativeTtlSeconds: 5 * 60,
          },
        });
        let assessmentInputs: StoredAssessmentInputs = {};
        try {
          assessmentInputs = await settleBeforeAbort(
            loadStoredAssessmentInputs(env, ctx.tenantId, ctx.cursor),
            deadline.signal,
          );
        } catch (error: unknown) {
          if (!deadline.signal.aborted) throw error;
          throw new Error("Assessment execution was aborted.", {
            cause: error,
          });
        }
        const monitoredDomain = await createD1MonitoredDomainStore(env.DB).find(
          ctx.tenantId,
          ctx.cursor,
        );
        if (monitoredDomain !== null) {
          timing.step("dns-snapshot");
          const externalAuthorizationNames =
            monitoredDomain.ingest_mode === "central" &&
            requiresExternalAuthorization(ctx.cursor, env.REPORTING_DOMAIN)
              ? [createExternalAuthorizationRecord(ctx.cursor, env.REPORTING_DOMAIN).name]
              : [];
          const snapshot = await captureDomainDnsSnapshot({
            tenantId: ctx.tenantId,
            domain: ctx.cursor,
            trigger: "scheduled",
            observedAt: new Date().toISOString(),
            resolver,
            reportingDomain: env.REPORTING_DOMAIN,
            dkimSelectors: (assessmentInputs.dkimSelectorObservations ?? []).map(
              (observation) => observation.selector,
            ),
            externalAuthorizationNames,
          });
          if (deadline.signal.aborted) {
            throw new Error("Assessment execution was aborted.");
          }
          timing.step("snapshot-store");
          await createD1DomainSnapshotStore(env.DB).persist(snapshot);
          await persistDkimKeyObservations(env.DB, snapshot);
        }
        timing.step("check-setup");
        const blocklistKey = await resolveStoreFirstSecret(
          env.BLOCKLIST_DQS_KEY_STORE,
          env.BLOCKLIST_DQS_KEY,
          { secretName: "BLOCKLIST_DQS_KEY" },
        );
        const blocklistEnabled = isEnabledConfig(env.BLOCKLIST_ENABLED);
        const runtimeAssessmentRegistry = createAssessmentRegistry({
          blocklistEnabled,
          hasBlocklistKeyBinding: blocklistKey !== undefined,
        });
        const smtpProber =
          env.SMTP_PROBE === undefined || env.SMTP_PROBE_SIGNING_IDENTITIES_STORE === undefined
            ? undefined
            : createSignedSmtpProberClient({
                service: env.SMTP_PROBE,
                signingIdentities: env.SMTP_PROBE_SIGNING_IDENTITIES_STORE,
                tenantId: ctx.tenantId,
                signal: deadline.signal,
              });
        const result = await createAssessmentOrchestrator(
          deadlineBoundRegistry(runtimeAssessmentRegistry, deadline.signal, (checkId) =>
            timing.step(checkId),
          ),
        ).runScheduled({
          domain: ctx.cursor,
          tenantId: ctx.tenantId,
          resolver,
          fetcher,
          ...(smtpProber === undefined ? {} : { smtpProber }),
          smtpProbeAuthorizer: createD1SmtpProbeAuthorizer(env.DB),
          abortSignal: deadline.signal,
          reportingDomain: env.REPORTING_DOMAIN,
          blocklistEnabled,
          ...(blocklistKey === undefined ? {} : { blocklistKey }),
          ...assessmentInputs,
        });
        if (deadline.signal.aborted) {
          throw new Error("Assessment execution was aborted.");
        }
        const checksById = new Map(
          runtimeAssessmentRegistry.checks.map((check) => [check.id, check]),
        );
        const weightedFindings = result.findings.map((finding) => {
          const check = checksById.get(finding.checkId);
          if (check === undefined) {
            throw new Error("Assessment result contains an unknown check.");
          }
          return { finding, severity: check.severity };
        });
        const score = scoreFindings(weightedFindings);
        const outcome = result.completeness;
        timing.step("store-result");
        const runInsert = env.DB.prepare(
          `INSERT INTO assessment_run
           (tenant_id, domain, started_at, finished_at, score, grade,
            kind, outcome, error_code)
         VALUES (?, ?, ?, ?, ?, ?, 'assessment', ?, NULL)`,
        ).bind(
          ctx.tenantId,
          result.domain,
          new Date(result.startedAt).toISOString(),
          new Date(result.finishedAt).toISOString(),
          score.score,
          score.grade,
          outcome,
        );
        await env.DB.batch([
          runInsert,
          ...weightedFindings.map(({ finding, severity }) =>
            env.DB.prepare(
              `INSERT INTO assessment_finding
                 (tenant_id, assessment_run_id, check_id, status, severity, observed, expected, detail)
               SELECT ?, id, ?, ?, ?, ?, ?, ?
               FROM assessment_run
               WHERE tenant_id = ?
               ORDER BY id DESC
               LIMIT 1`,
            ).bind(
              ctx.tenantId,
              finding.checkId,
              finding.status,
              severity,
              finding.observed,
              finding.expected,
              finding.detail,
              ctx.tenantId,
            ),
          ),
        ]);

        completed = true;
        return { outcome, cursor: null, errorCode: null };
      } finally {
        deadline.cancel();
        timing.log(completed);
      }
    },
  };
}

function createD1SmtpProbeAuthorizer(database: D1Database) {
  return {
    async authorize(input: { readonly tenantId: string; readonly policyDomain: string }) {
      const row = await database
        .prepare(
          `SELECT tenant_id, domain
           FROM monitored_domain
           WHERE tenant_id = ? AND domain = ? AND is_active = 1
           LIMIT 1`,
        )
        .bind(input.tenantId, input.policyDomain)
        .first<{ tenant_id: string; domain: string }>();
      if (
        row === null ||
        row.tenant_id !== input.tenantId ||
        row.domain.toLowerCase() !== input.policyDomain.toLowerCase()
      ) {
        return { status: "denied" as const };
      }
      return {
        status: "authorized" as const,
        tenantId: row.tenant_id,
        policyDomain: row.domain,
      };
    },
  };
}

type StoredAssessmentInputs = Partial<
  Pick<
    AssessmentExecutionContext,
    | "dkimSelectorObservations"
    | "observedSourceIps"
    | "observedSourceIpsComplete"
    | "publicSuffixIndex"
  >
>;

const MAX_OBSERVED_SOURCE_IPS = 1_000;

interface StoredSourceIpRow {
  readonly tenant_id: string;
  readonly source_ip: string;
}

async function loadStoredAssessmentInputs(
  env: LeaseHandlerEnvironment,
  tenantId: string,
  domain: string,
): Promise<StoredAssessmentInputs> {
  const [dkimSelectorObservations, observedSources, publicSuffixIndex] = await Promise.all([
    listDkimSelectorObservations(createD1DkimSelectorDatabase(env.DB), tenantId, domain),
    loadObservedSourceIps(env.DB, tenantId, domain),
    loadPublicSuffixIndex({ bucket: env.REFERENCE_DATA }).catch(() => undefined),
  ]);
  return {
    dkimSelectorObservations,
    observedSourceIps: observedSources.addresses,
    observedSourceIpsComplete: observedSources.complete,
    ...(publicSuffixIndex === undefined ? {} : { publicSuffixIndex }),
  };
}

async function loadObservedSourceIps(
  database: D1Database,
  tenantId: string,
  domain: string,
): Promise<{
  readonly addresses: readonly string[];
  readonly complete: boolean;
}> {
  const rows = await database
    .prepare(
      `SELECT report.tenant_id, row.source_ip
       FROM report
       INNER JOIN dmarc_row AS row
         ON row.tenant_id = report.tenant_id
        AND row.report_id = report.id
       WHERE report.tenant_id = ?
         AND report.policy_domain = ?
         AND (report.authenticity_effective_disposition IS NULL
           OR report.authenticity_effective_disposition = 'include')
       GROUP BY report.tenant_id, row.source_ip
       ORDER BY row.source_ip
       LIMIT ?`,
    )
    .bind(tenantId, domain, MAX_OBSERVED_SOURCE_IPS + 1)
    .all<StoredSourceIpRow>();
  if (rows.results.some((row) => row.tenant_id !== tenantId)) {
    throw new Error("Stored assessment source-address query crossed the tenant boundary.");
  }
  const complete = rows.results.length <= MAX_OBSERVED_SOURCE_IPS;
  return Object.freeze({
    addresses: Object.freeze(
      rows.results.slice(0, MAX_OBSERVED_SOURCE_IPS).map((row) => row.source_ip),
    ),
    complete,
  });
}

function settleBeforeAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error("Assessment execution was aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error("Assessment execution was aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void operation.then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(
          error instanceof Error ? error : new Error("Stored assessment input loading failed."),
        );
      },
    );
  });
}

function deadlineBoundRegistry(
  registry: CheckRegistry,
  signal: AbortSignal,
  onCheckStart: (checkId: string) => void,
): CheckRegistry {
  return {
    checks: registry.checks,
    plugins: registry.plugins,
    run: (context) => registry.run(context, { signal, onCheckStart }),
  };
}

/**
 * Where an assessment chunk's time went, in one log line: step and check names, milliseconds and a
 * request count only. Never a domain, an address or anything read from DNS or a report.
 */
function createStepTimer(firstStep: string) {
  const steps: string[] = [];
  let current = firstStep;
  let since = Date.now();
  let fetches = 0;
  const close = () => {
    const now = Date.now();
    steps.push(`${current}=${now - since}`);
    since = now;
  };
  return {
    step(name: string): void {
      close();
      current = name;
    },
    countFetches(fetcher: typeof fetch): typeof fetch {
      return (input, init) => {
        fetches += 1;
        return fetcher(input, init);
      };
    },
    log(completed: boolean): void {
      close();
      console.info(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "info",
          event: "assessment-chunk-timing",
          worker: "processor",
          completed,
          lastStep: current,
          fetches,
          steps: steps.join(","),
        }),
      );
    },
  };
}

function createAssessmentDeadline(deadlineAt: number): {
  readonly signal: AbortSignal;
  cancel(): void;
} {
  const controller = new AbortController();
  const delayMs = Math.max(
    0,
    Math.trunc(deadlineAt - Date.now() - ASSESSMENT_PERSISTENCE_BUDGET_MS),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (delayMs === 0) {
    controller.abort();
  } else {
    timer = setTimeout(() => {
      controller.abort();
    }, delayMs);
  }
  return {
    signal: controller.signal,
    cancel(): void {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function createDeadlineBoundFetcher(signal: AbortSignal): typeof fetch {
  return (input, init = {}) =>
    defaultFetch(input, {
      ...init,
      signal:
        init.signal === undefined || init.signal === null
          ? signal
          : AbortSignal.any([signal, init.signal]),
    });
}

function unavailableHandler(kind: Exclude<LeaseKind, "assessment">): LeaseKindHandler {
  return {
    kind,
    runChunk(): Promise<ChunkResult> {
      return Promise.reject(new Error("Lease-kind handler is unavailable."));
    },
  };
}
