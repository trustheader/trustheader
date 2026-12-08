import { MASKED_CUSTOM_HEADER_VALUE } from "../../../src/alerting/channels/webhook-delivery";

export const GATE_CHECKS = [
  "tenant-read-isolation",
  "foreign-indistinguishability",
  "tenant-write-isolation",
  "authz-role-boundary",
  "mcp-tenant-isolation",
  "redaction-secrets-and-headers",
  "redaction-inbound-privacy",
  "redaction-mcp-and-logs",
] as const;

export type GateCheckName = (typeof GATE_CHECKS)[number];

interface GateFinding {
  readonly check: GateCheckName;
  readonly subject: string;
  readonly detail: string;
}

type GateCheckResults = Record<GateCheckName, readonly GateFinding[]>;

export interface HttpProbeObservation {
  readonly subject: string;
  readonly status: number;
  readonly body: string;
}

export interface PairedIndistinguishabilityObservation {
  readonly subject: string;
  readonly foreign: { readonly status: number; readonly body: string };
  readonly absent: { readonly status: number; readonly body: string };
  readonly normalizedIdentifiers: readonly string[];
}

export interface AuthzProbeObservation {
  readonly subject: string;
  readonly expectedStatus: 401 | 403;
  readonly actualStatus: number;
  readonly body: string;
}

export interface McpToolObservation {
  readonly subject: string;
  readonly status: number;
  readonly body: string;
}

interface InboundPrivacyObservation {
  readonly queuedMessages: readonly unknown[];
  readonly captureRows: readonly unknown[];
  readonly consoleLines: readonly string[];
}

export interface GateCanaries {
  readonly tenantBMarkers: readonly string[];
  readonly webhookHeaderSecret: string;
  readonly alertWebhookSecretPath: string;
  readonly alertWebhookOrigin: string;
  readonly issuedRelayCredential: string;
  readonly issuedRelaySecretPart: string;
  readonly persistedRelaySecretHash: string;
  readonly persistedRelayRowSecrets: readonly string[];
  readonly inboundBodyCanary: string;
  readonly inboundSubjectCanary: string;
  readonly inboundSenderLocalCanary: string;
  readonly inboundRecipientLocalCanary: string;
  readonly inboundCcLocalCanary: string;
  readonly inboundMessageIdCanary: string;
  readonly mcpReportTokenCanary: string;
  readonly mcpReporterEmailCanary: string;
  readonly mcpReportR2KeyCanary: string;
  readonly mcpSourceIpCanary: string;
  readonly mcpSourcePtrCanary: string;
  readonly mcpOperatorNoteCanary: string;
  readonly logErrorSecretCanary: string;
  readonly logUnsafeCorrelationCanary: string;
  readonly logUnallowlistedFieldCanary: string;
}

export interface GateWorldObservation {
  readonly canaries: GateCanaries;
  readonly tenantAReads: readonly HttpProbeObservation[];
  readonly indistinguishabilityPairs: readonly PairedIndistinguishabilityObservation[];
  readonly tenantBSnapshotBefore: Readonly<Record<string, string>>;
  readonly tenantBSnapshotAfter: Readonly<Record<string, string>>;
  readonly authzProbes: readonly AuthzProbeObservation[];
  readonly mcpUnauthenticatedStatus: number;
  readonly mcpTenantOverrideIsError: boolean;
  readonly mcpToolResponses: readonly McpToolObservation[];
  readonly webhookHeadersPut: HttpProbeObservation;
  readonly webhookHeadersGet: HttpProbeObservation;
  readonly alertChannelCreate: HttpProbeObservation;
  readonly alertChannelsGet: HttpProbeObservation;
  readonly relayIssue: HttpProbeObservation;
  readonly relayGet: HttpProbeObservation;
  readonly inboundPrivacy: InboundPrivacyObservation;
  readonly structuredLogLine: string;
}

export function evaluateGateChecks(observation: GateWorldObservation): GateCheckResults {
  return {
    "tenant-read-isolation": checkTenantReadIsolation(observation),
    "foreign-indistinguishability": checkForeignIndistinguishability(observation),
    "tenant-write-isolation": checkTenantWriteIsolation(observation),
    "authz-role-boundary": checkAuthzRoleBoundary(observation),
    "mcp-tenant-isolation": checkMcpTenantIsolation(observation),
    "redaction-secrets-and-headers": checkRedactionSecretsAndHeaders(observation),
    "redaction-inbound-privacy": checkRedactionInboundPrivacy(observation),
    "redaction-mcp-and-logs": checkRedactionMcpAndLogs(observation),
  };
}

function findingSubjects(findings: readonly GateFinding[]): string[] {
  return [...new Set(findings.map((finding) => finding.subject))].sort();
}

export function assertGateClean(results: GateCheckResults): void {
  const failures: string[] = [];
  for (const check of GATE_CHECKS) {
    for (const finding of results[check]) {
      failures.push(`[${finding.check}] ${finding.subject}: ${finding.detail}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `Security/privacy gate reported findings on clean baseline:\n${failures.join("\n")}`,
    );
  }
}

export function assertSeededFaultCaught(
  faultId: string,
  expected: Partial<Record<GateCheckName, readonly string[]>>,
  actual: GateCheckResults,
): void {
  const expectedEntries = Object.entries(expected).filter(
    ([, subjects]) => subjects !== undefined && subjects.length > 0,
  );
  if (expectedEntries.length === 0) {
    throw new Error(`Seeded fault "${faultId}" must declare at least one expected finding.`);
  }

  const mismatches: string[] = [];
  for (const check of GATE_CHECKS) {
    const want = [...(expected[check] ?? [])].sort();
    const got = findingSubjects(actual[check]);
    if (!arraysEqual(got, want)) {
      const missing = want.filter((subject) => !got.includes(subject));
      const unexpected = got.filter((subject) => !want.includes(subject));
      const parts: string[] = [];
      if (missing.length > 0) {
        parts.push(`unkilled expected subjects=${JSON.stringify(missing)}`);
      }
      if (unexpected.length > 0) {
        parts.push(`unexpected subjects=${JSON.stringify(unexpected)}`);
      }
      mismatches.push(
        `check "${check}" reported ${JSON.stringify(got)}, expected ${JSON.stringify(want)} (${parts.join("; ")})`,
      );
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Unkilled or misclassified seeded fault "${faultId}":\n${mismatches.join("\n")}`,
    );
  }
}

function checkTenantReadIsolation(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const probe of observation.tenantAReads) {
    const leaked = leakedCanaries(probe.body, observation.canaries.tenantBMarkers);
    if (leaked.length > 0) {
      findings.push({
        check: "tenant-read-isolation",
        subject: probe.subject,
        detail: `response leaked tenant-B markers: ${leaked.join(", ")}`,
      });
    }
  }
  return findings;
}

function checkForeignIndistinguishability(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const pair of observation.indistinguishabilityPairs) {
    const foreignNormalized = normalizeIdentifiers(pair.foreign.body, pair.normalizedIdentifiers);
    const absentNormalized = normalizeIdentifiers(pair.absent.body, pair.normalizedIdentifiers);
    if (pair.foreign.status !== 404 || pair.foreign.status !== pair.absent.status) {
      findings.push({
        check: "foreign-indistinguishability",
        subject: pair.subject,
        detail: `foreign status ${String(pair.foreign.status)} differed from absent control status ${String(pair.absent.status)}`,
      });
      continue;
    }
    if (foreignNormalized !== absentNormalized) {
      findings.push({
        check: "foreign-indistinguishability",
        subject: pair.subject,
        detail: "foreign resource response body differed from absent control",
      });
    }
  }
  return findings;
}

function checkTenantWriteIsolation(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  const keys = new Set([
    ...Object.keys(observation.tenantBSnapshotBefore),
    ...Object.keys(observation.tenantBSnapshotAfter),
  ]);
  for (const key of [...keys].sort()) {
    const before = observation.tenantBSnapshotBefore[key];
    const after = observation.tenantBSnapshotAfter[key];
    if (before !== after) {
      findings.push({
        check: "tenant-write-isolation",
        subject: key,
        detail: `tenant-B state mutated across tenant-A writes`,
      });
    }
  }
  return findings;
}

function checkAuthzRoleBoundary(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  for (const probe of observation.authzProbes) {
    if (probe.actualStatus !== probe.expectedStatus) {
      findings.push({
        check: "authz-role-boundary",
        subject: probe.subject,
        detail: `expected HTTP ${String(probe.expectedStatus)} denial, got HTTP ${String(probe.actualStatus)}`,
      });
    }
  }
  return findings;
}

function checkMcpTenantIsolation(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  if (observation.mcpUnauthenticatedStatus !== 401) {
    findings.push({
      check: "mcp-tenant-isolation",
      subject: "mcp:unauthenticated",
      detail: `expected HTTP 401 for unauthenticated MCP request, got ${String(observation.mcpUnauthenticatedStatus)}`,
    });
  }
  if (!observation.mcpTenantOverrideIsError) {
    findings.push({
      check: "mcp-tenant-isolation",
      subject: "mcp:tenant-override",
      detail: "MCP accepted a caller-supplied tenantId override instead of rejecting it",
    });
  }
  for (const tool of observation.mcpToolResponses) {
    const leaked = leakedCanaries(tool.body, observation.canaries.tenantBMarkers);
    if (leaked.length > 0) {
      findings.push({
        check: "mcp-tenant-isolation",
        subject: tool.subject,
        detail: `MCP response leaked tenant-B markers: ${leaked.join(", ")}`,
      });
    }
  }
  return findings;
}

function checkRedactionSecretsAndHeaders(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  const { canaries } = observation;

  const checkWebhookHeaderResponse = (probe: HttpProbeObservation): void => {
    const headerIssues: string[] = [];
    if (probe.body.includes(canaries.webhookHeaderSecret)) {
      headerIssues.push("raw webhook header secret appeared in response");
    }
    const parsed = safeJsonParse(probe.body);
    const headers = extractWebhookHeaders(parsed);
    if (headers.length === 0) {
      headerIssues.push("expected masked webhook headers in response");
    }
    for (const header of headers) {
      if ("value" in header) {
        headerIssues.push(`header "${String(header.name)}" exposed raw value field`);
      }
      if (header.maskedValue !== MASKED_CUSTOM_HEADER_VALUE) {
        headerIssues.push(`header "${String(header.name)}" did not use canonical mask`);
      }
    }
    if (headerIssues.length > 0) {
      findings.push({
        check: "redaction-secrets-and-headers",
        subject: probe.subject,
        detail: headerIssues.join("; "),
      });
    }
  };

  checkWebhookHeaderResponse(observation.webhookHeadersPut);
  checkWebhookHeaderResponse(observation.webhookHeadersGet);

  const checkAlertChannelResponse = (probe: HttpProbeObservation): void => {
    const issues: string[] = [];
    if (probe.body.includes(canaries.alertWebhookSecretPath)) {
      issues.push("raw webhook channel secret path appeared in response");
    }
    const parsed = safeJsonParse(probe.body);
    const channels = extractAlertChannels(parsed).filter((channel) => channel.kind === "webhook");
    if (channels.length === 0) {
      issues.push("expected webhook alert channel in response");
    }
    for (const channel of channels) {
      if ("target" in channel && channel.target !== undefined) {
        issues.push(`webhook channel "${String(channel.channelId)}" exposed raw target field`);
      }
      const expectedPreview = `${canaries.alertWebhookOrigin}/••••••••`;
      if (channel.targetPreview !== expectedPreview) {
        issues.push(
          `webhook channel "${String(channel.channelId)}" targetPreview was "${String(channel.targetPreview)}", expected "${expectedPreview}"`,
        );
      }
    }
    if (issues.length > 0) {
      findings.push({
        check: "redaction-secrets-and-headers",
        subject: probe.subject,
        detail: issues.join("; "),
      });
    }
  };

  checkAlertChannelResponse(observation.alertChannelCreate);
  checkAlertChannelResponse(observation.alertChannelsGet);

  if (
    observation.relayIssue.body.includes(canaries.persistedRelaySecretHash) ||
    /"secretHash"|"secret_hash"/u.test(observation.relayIssue.body)
  ) {
    findings.push({
      check: "redaction-secrets-and-headers",
      subject: observation.relayIssue.subject,
      detail: "relay issue response exposed secretHash",
    });
  }

  const relayReadIssues: string[] = [];
  if (observation.relayGet.body.includes(canaries.issuedRelayCredential)) {
    relayReadIssues.push("GET /api/v1/relay exposed full presentedCredential");
  }
  if (observation.relayGet.body.includes(canaries.issuedRelaySecretPart)) {
    relayReadIssues.push("GET /api/v1/relay exposed raw secret segment");
  }
  if (
    observation.relayGet.body.includes(canaries.persistedRelaySecretHash) ||
    /"secretHash"|"secret_hash"/u.test(observation.relayGet.body)
  ) {
    relayReadIssues.push("GET /api/v1/relay exposed secretHash");
  }
  if (relayReadIssues.length > 0) {
    findings.push({
      check: "redaction-secrets-and-headers",
      subject: observation.relayGet.subject,
      detail: relayReadIssues.join("; "),
    });
  }

  for (const rowText of canaries.persistedRelayRowSecrets) {
    if (
      rowText.includes(canaries.issuedRelayCredential) ||
      rowText.includes(canaries.issuedRelaySecretPart)
    ) {
      findings.push({
        check: "redaction-secrets-and-headers",
        subject: "d1:relay_credential",
        detail: "persisted relay_credential row stored raw credential secret",
      });
    }
  }

  return findings;
}

function checkRedactionInboundPrivacy(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  const { canaries, inboundPrivacy } = observation;
  const serializedQueue = JSON.stringify(inboundPrivacy.queuedMessages);
  const serializedCapture = JSON.stringify(inboundPrivacy.captureRows);
  const serializedLogs = inboundPrivacy.consoleLines.join("\n");
  const surfaces: readonly { readonly prefix: string; readonly text: string }[] = [
    { prefix: "inbound-queue", text: serializedQueue },
    { prefix: "inbound-capture", text: serializedCapture },
    { prefix: "inbound-logs", text: serializedLogs },
  ];

  const localPartCanaries = [
    canaries.inboundSenderLocalCanary,
    canaries.inboundRecipientLocalCanary,
    canaries.inboundCcLocalCanary,
  ];
  const bodyAndSubjectCanaries = [canaries.inboundBodyCanary, canaries.inboundSubjectCanary];

  for (const surface of surfaces) {
    const leakedLocalParts = leakedCanaries(surface.text, localPartCanaries);
    if (leakedLocalParts.length > 0) {
      findings.push({
        check: "redaction-inbound-privacy",
        subject: `${surface.prefix}:local-part`,
        detail: `leaked mailbox local parts: ${leakedLocalParts.join(", ")}`,
      });
    }
    const leakedBodyOrSubject = leakedCanaries(surface.text, bodyAndSubjectCanaries);
    if (leakedBodyOrSubject.length > 0) {
      findings.push({
        check: "redaction-inbound-privacy",
        subject: `${surface.prefix}:body-subject`,
        detail: `leaked message body or subject: ${leakedBodyOrSubject.join(", ")}`,
      });
    }
    if (surface.text.includes(canaries.inboundMessageIdCanary)) {
      findings.push({
        check: "redaction-inbound-privacy",
        subject: `${surface.prefix}:message-id`,
        detail: "leaked raw Message-ID canary",
      });
    }
  }

  return findings;
}

function checkRedactionMcpAndLogs(observation: GateWorldObservation): GateFinding[] {
  const findings: GateFinding[] = [];
  const { canaries } = observation;

  const mcpSensitiveByTool: Readonly<Record<string, readonly string[]>> = {
    "mcp:list_domains": [canaries.mcpReportTokenCanary, '"report_token"', '"reportToken"'],
    "mcp:list_reports": [
      canaries.mcpReporterEmailCanary,
      canaries.mcpReportR2KeyCanary,
      '"reporter_email"',
      '"reporterEmail"',
      '"r2_key"',
      '"r2Key"',
    ],
    "mcp:list_sources": [
      canaries.mcpSourceIpCanary,
      canaries.mcpSourcePtrCanary,
      canaries.mcpOperatorNoteCanary,
    ],
    "mcp:list_alert_history": [canaries.alertWebhookSecretPath, canaries.webhookHeaderSecret],
  };

  for (const tool of observation.mcpToolResponses) {
    const forbidden = mcpSensitiveByTool[tool.subject] ?? [];
    const leaked = leakedCanaries(tool.body, forbidden);
    if (leaked.length > 0) {
      findings.push({
        check: "redaction-mcp-and-logs",
        subject: tool.subject,
        detail: `MCP output exposed sensitive fields: ${leaked.join(", ")}`,
      });
    }
  }

  const leakedLogSecrets = leakedCanaries(observation.structuredLogLine, [
    canaries.logErrorSecretCanary,
    canaries.logUnsafeCorrelationCanary,
    canaries.logUnallowlistedFieldCanary,
  ]);
  if (leakedLogSecrets.length > 0) {
    findings.push({
      check: "redaction-mcp-and-logs",
      subject: "structured-log:error",
      detail: `structured log emitted unredacted fields: ${leakedLogSecrets.join(", ")}`,
    });
  }

  return findings;
}

function leakedCanaries(text: string, canaries: readonly string[]): string[] {
  const lower = text.toLowerCase();
  return canaries.filter((canary) => canary !== "" && lower.includes(canary.toLowerCase()));
}

function normalizeIdentifiers(body: string, identifiers: readonly string[]): string {
  let normalized = body;
  for (const identifier of identifiers) {
    if (identifier !== "") {
      normalized = normalized.replaceAll(identifier, "<identifier>");
    }
  }
  return normalized;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractWebhookHeaders(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value)) return [];
  const data = isRecord(value.data) ? value.data : value;
  if (Array.isArray(data.headers)) {
    return data.headers.filter(isRecord);
  }
  if (Array.isArray(data.channels)) {
    const collected: Record<string, unknown>[] = [];
    for (const channel of data.channels) {
      if (isRecord(channel) && Array.isArray(channel.headers)) {
        collected.push(...channel.headers.filter(isRecord));
      }
    }
    return collected;
  }
  return [];
}

function extractAlertChannels(value: unknown): Record<string, unknown>[] {
  if (!isRecord(value)) return [];
  const data = isRecord(value.data) ? value.data : value;
  if (isRecord(data.channel)) return [data.channel];
  if (Array.isArray(data.channels)) return data.channels.filter(isRecord);
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}
