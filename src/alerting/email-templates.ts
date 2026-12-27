import { channelTestCopy } from "../shared/operator-copy";
import type { AlertDispatchRequest } from "./engine";
import { incidentCopy } from "./incident-copy";
import type { FrozenAlertDigest } from "./maintenance";

export interface RenderedAlertEmail {
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface EmailLinks {
  readonly surfaceHref: string;
  readonly settingsHref: string;
}

interface IncidentEmailBase extends EmailLinks {
  readonly policyDomain: string;
}

export interface ComplianceRegressionEmail extends IncidentEmailBase {
  readonly kind: "compliance-regression";
  readonly previousAlignedPercent: number | null;
  readonly currentAlignedPercent: number | null;
  readonly responsibleSources: readonly string[];
}

export interface NewSenderEmail extends IncidentEmailBase {
  readonly kind: "new-sender";
  readonly sourceIp: string;
  readonly messageCount: number | null;
  readonly observationHours: number | null;
  readonly previouslyObserved: boolean | null;
}

export interface PolicyDowngradeEmail extends IncidentEmailBase {
  readonly kind: "policy-downgrade";
  readonly previousPolicy: string | null;
  readonly currentPolicy: string | null;
  readonly previousRecord: string | null;
  readonly currentRecord: string | null;
  readonly trustheaderInitiated: boolean | null;
}

export interface FailureSpikeEmail extends IncidentEmailBase {
  readonly kind: "failure-spike";
  readonly mechanism: string;
  readonly multiplier: number | null;
  readonly currentFailurePercent: number | null;
  readonly baselineFailurePercent: number | null;
  readonly baselineDays: number | null;
  readonly responsibleSources: readonly string[];
}

export interface TlsDeliveryEmail extends IncidentEmailBase {
  readonly kind: "tls-delivery";
  readonly severity?: "warn" | "critical";
  readonly resultType: string;
  readonly mxHost: string | null;
  readonly failedSessions: number | null;
  readonly reportingSenders: number | null;
}

export interface NoReportEmail extends IncidentEmailBase {
  readonly kind: "no-report";
  readonly quietSince: string | null;
}

export interface ScheduledExportDownload {
  readonly label: string;
  readonly filename: string;
  readonly href: string;
}

export interface ScheduledExportEmail extends IncidentEmailBase {
  readonly kind: "scheduled-export";
  /** Dashboard link for omitted attention items, separate from the export action. */
  readonly attentionHref?: string;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  /** Null means the notification did not contain a trustworthy artifact list. */
  readonly downloads: readonly ScheduledExportDownload[] | null;
  readonly summary: ScheduledExportSummary | null;
}

export interface ScheduledExportSummary {
  readonly posture: string;
  readonly messageCount: number | null;
  readonly alignedPassRate: number | null;
  readonly reportCount: number | null;
  readonly previousMessageCount: number | null;
  readonly previousAlignedPassRate: number | null;
  readonly previousReportCount: number | null;
  readonly attentionItemCount: number;
  readonly attentionItemsOmitted: number;
  readonly attentionItems: readonly {
    readonly title: string;
    readonly policyDomain: string | null;
    readonly detail: string | null;
  }[];
}

export type DigestDomainState =
  "healthy" | "action-needed" | "could-not-check" | "stale" | "unchecked";

export interface DigestDomain {
  readonly policyDomain: string;
  readonly state: DigestDomainState;
  readonly summary: string;
  readonly surfaceHref: string;
}

export interface DigestFinding {
  readonly title: string;
  readonly detail: string | null;
  readonly surfaceHref: string;
}

export interface DailyDigestEmail extends EmailLinks {
  readonly kind: "daily-digest";
  readonly channelId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly domains: readonly DigestDomain[];
  readonly findings: readonly DigestFinding[];
}

export interface GenericAlertEmail extends EmailLinks {
  readonly kind: "generic-alert";
  readonly severity: "critical" | "warn" | "info";
  readonly policyDomain: string | null;
  readonly eventType: string;
}

export type AlertEmailInput =
  | ComplianceRegressionEmail
  | NewSenderEmail
  | PolicyDowngradeEmail
  | FailureSpikeEmail
  | TlsDeliveryEmail
  | NoReportEmail
  | ScheduledExportEmail
  | (Omit<GenericAlertEmail, "kind"> & { kind: "incident"; title: string; step: string })
  | GenericAlertEmail
  | DailyDigestEmail;

export type AlertEmailTemplateKind = AlertEmailInput["kind"];

interface EmailBody {
  readonly subject: string;
  readonly preheader: string;
  readonly category: string;
  readonly tone: "info" | "warn" | "critical";
  readonly heading: string;
  readonly introduction: string;
  readonly evidenceHtml: string;
  readonly evidenceText: readonly string[];
  readonly reassurance: string;
  readonly actionLabel: string;
  readonly actionHref: string;
  readonly subscriptionReason: string;
  readonly settingsHref: string;
}

const colors = {
  info: { background: "#e2f0ea", foreground: "#00764d" },
  warn: { background: "#f8eace", foreground: "#905e00" },
  critical: { background: "#fbe2df", foreground: "#c21725" },
} as const;

export function renderAlertEmail(input: AlertEmailInput): RenderedAlertEmail {
  const body = emailBody(input);
  return {
    subject: body.subject,
    html: htmlDocument(body),
    text: textDocument(body),
  };
}

/** Select the destinations for delivery through the configured application URL. */
export function alertEmailLinks(
  base: string,
  surfaceTab: "channels" | "history" = "history",
): EmailLinks {
  return {
    surfaceHref: withLinkParameter(base, "tab", surfaceTab),
    settingsHref: withLinkParameter(base, "tab", "rules"),
  };
}

export function renderAlertDispatchEmail(
  event: AlertDispatchRequest,
  links: EmailLinks,
): RenderedAlertEmail {
  return renderAlertEmail(mappedAlertInput(event, links));
}

/**
 * Returns the renderer selected for a persisted alert event. The live
 * trigger harness uses this to reject the generic fallback before delivery.
 */
export function alertEmailTemplateKind(event: AlertDispatchRequest): AlertEmailTemplateKind {
  return mappedAlertInput(event, {
    surfaceHref: "/alerts",
    settingsHref: "/alerts",
  }).kind;
}

export function renderDailyDigestEmail(
  digest: FrozenAlertDigest,
  links: EmailLinks,
): RenderedAlertEmail {
  const membersByDomain = new Map<string, { critical: number; warn: number; info: number }>();
  for (const member of digest.members) {
    if (member.policyDomain === null) continue;
    const counts = membersByDomain.get(member.policyDomain) ?? {
      critical: 0,
      warn: 0,
      info: 0,
    };
    counts[member.severity] += 1;
    membersByDomain.set(member.policyDomain, counts);
  }
  const domains = [...membersByDomain.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([policyDomain, counts]) => ({
      policyDomain,
      state: "action-needed" as const,
      summary: severitySummary(counts),
      surfaceHref: alertHref(links.surfaceHref, policyDomain),
    }));
  const findings = digest.members.map((member) => ({
    title: `${incidentCopy(member.eventType, member.detail)?.title ?? humanEventType(member.eventType)} — ${member.policyDomain ?? "All monitored domains"}`,
    detail: digestFindingDetail(member),
    surfaceHref: alertHref(links.surfaceHref, member.policyDomain),
  }));
  return renderAlertEmail({
    kind: "daily-digest",
    channelId: digest.channelId,
    periodStart: digest.periodStart,
    periodEnd: digest.periodEnd,
    domains,
    findings,
    ...links,
  });
}

function emailBody(input: AlertEmailInput): EmailBody {
  switch (input.kind) {
    case "compliance-regression":
      return complianceBody(input);
    case "new-sender":
      return newSenderBody(input);
    case "policy-downgrade":
      return policyDowngradeBody(input);
    case "failure-spike":
      return failureSpikeBody(input);
    case "tls-delivery":
      return tlsDeliveryBody(input);
    case "no-report":
      return noReportBody(input);
    case "scheduled-export":
      return scheduledExportBody(input);
    case "incident": {
      const scope = input.policyDomain ?? "All monitored domains";
      return {
        subject: "TrustHeader: " + input.title,
        preheader: input.step,
        category: "Security alert",
        tone: input.severity,
        heading: input.title,
        introduction: "Review the finding and its scope before making changes.",
        evidenceHtml: detailList([
          ["Scope", scope],
          ["Severity", input.severity],
          ["Next step", input.step],
        ]),
        evidenceText: [
          "Scope: " + scope,
          "Severity: " + input.severity,
          "Next step: " + input.step,
        ],
        reassurance: "Open the alert to see the supporting evidence.",
        actionLabel: "Review alert",
        actionHref: input.surfaceHref,
        subscriptionReason: "This delivery channel receives " + input.eventType + " alerts.",
        settingsHref: input.settingsHref,
      };
    }
    case "generic-alert":
      return genericAlertBody(input);
    case "daily-digest":
      return digestBody(input);
  }
}

function mappedAlertInput(event: AlertDispatchRequest, links: EmailLinks): AlertEmailInput {
  const detail = parsedDetail(event.detail);
  if (event.eventType === "aligned-pass-rate-regression") {
    return {
      kind: "compliance-regression",
      policyDomain: event.policyDomain ?? "All monitored domains",
      previousAlignedPercent: numberField(detail, "baselineAlignedPercent"),
      currentAlignedPercent: numberField(detail, "comparisonAlignedPercent"),
      responsibleSources: stringArrayField(detail, "responsibleSources"),
      ...domainLinks(event, links),
    };
  }
  if (event.eventType === "new-sender") {
    const sourceIp = stringField(detail, "sourceIp");
    const onboardingUrl = stringField(detail, "onboardingUrl");
    return {
      kind: "new-sender",
      policyDomain: event.policyDomain ?? "All monitored domains",
      sourceIp: sourceIp ?? "Unavailable",
      messageCount: numberField(detail, "messageCount"),
      observationHours: numberField(detail, "observationHours"),
      previouslyObserved: booleanField(detail, "previouslyObserved"),
      ...links,
      surfaceHref:
        onboardingUrl === null
          ? domainLinks(event, links).surfaceHref
          : resolveRelativeHref(links.surfaceHref, onboardingUrl),
    };
  }
  if (event.eventType === "dns-policy-downgrade") {
    const change = firstPolicyChange(detail);
    return {
      kind: "policy-downgrade",
      policyDomain: event.policyDomain ?? "All monitored domains",
      previousPolicy: policyFromRecord(change?.previousRecord ?? null),
      currentPolicy: policyFromRecord(change?.currentRecord ?? null),
      previousRecord: change?.previousRecord ?? null,
      currentRecord: change?.currentRecord ?? null,
      trustheaderInitiated:
        booleanField(detail, "trustheaderInitiated") ??
        (event.ruleType === "dns-drift-policy-downgrade" ? false : null),
      ...domainLinks(event, links),
    };
  }
  if (event.eventType === "authentication-failure-spike") {
    return {
      kind: "failure-spike",
      policyDomain: event.policyDomain ?? "All monitored domains",
      mechanism: stringField(detail, "mechanism") ?? "Authentication",
      multiplier: failureMultiplier(detail),
      currentFailurePercent: numberField(detail, "comparisonFailurePercent"),
      baselineFailurePercent: numberField(detail, "baselineFailurePercent"),
      baselineDays: numberField(detail, "baselineDays"),
      responsibleSources: stringArrayField(detail, "responsibleSources"),
      ...domainLinks(event, links),
    };
  }
  if (event.eventType === "tls-delivery-failure" || event.eventType === "tls-certificate-expired") {
    return {
      kind: "tls-delivery",
      policyDomain: event.policyDomain ?? "All monitored domains",
      severity:
        event.severity === "warn" || event.severity === "critical"
          ? event.severity
          : event.eventType === "tls-certificate-expired"
            ? "critical"
            : "warn",
      resultType: stringArrayField(detail, "resultTypes")[0] ?? "Unavailable",
      mxHost: stringArrayField(detail, "mxHosts")[0] ?? null,
      failedSessions: numberField(detail, "failedSessions"),
      reportingSenders: numberField(detail, "reportingSenders"),
      ...domainLinks(event, links),
    };
  }
  if (event.eventType === "no-report") {
    return {
      kind: "no-report",
      policyDomain: event.policyDomain ?? "All monitored domains",
      quietSince: timestampField(detail, "lastQualifyingReceivedAt"),
      ...domainLinks(event, links),
    };
  }
  if (event.eventType === "scheduled-export") {
    const dashboardHref = safeHref(links.surfaceHref);
    return {
      kind: "scheduled-export",
      policyDomain: event.policyDomain ?? "All monitored domains",
      ...scheduledExportDetail(event.detail),
      ...links,
      attentionHref: links.surfaceHref,
      surfaceHref:
        dashboardHref === null || dashboardHref.startsWith("#")
          ? ""
          : resolveRelativeHref(dashboardHref, "/scheduled-exports"),
    };
  }
  const copy = incidentCopy(event.eventType, event.detail);
  if (copy)
    return {
      kind: "incident",
      ...copy,
      ...domainLinks(event, links),
      severity: event.severity,
      policyDomain: event.policyDomain,
      eventType: event.eventType,
    };
  return {
    kind: "generic-alert",
    severity: event.severity,
    policyDomain: event.policyDomain,
    eventType: event.eventType,
    ...(event.eventType === "channel-test" ? links : domainLinks(event, links)),
  };
}

function genericAlertBody(input: GenericAlertEmail): EmailBody {
  if (input.eventType === "channel-test") {
    return {
      subject: channelTestCopy.subject,
      preheader: channelTestCopy.message,
      category: "Test message",
      tone: "info",
      heading: channelTestCopy.heading,
      introduction: channelTestCopy.message,
      evidenceHtml: "",
      evidenceText: [],
      reassurance: "This message contains no report evidence.",
      actionLabel: "View alert settings",
      actionHref: input.surfaceHref,
      subscriptionReason:
        "You received this message because an operator requested a delivery channel test.",
      settingsHref: input.settingsHref,
    };
  }
  const scope = input.policyDomain ?? "All monitored domains";
  const finding = humanEventType(input.eventType);
  return {
    subject: `TrustHeader ${input.severity} alert: ${input.eventType}`,
    preheader: `${finding} requires review in TrustHeader.`,
    category: `${input.severity} alert`,
    tone: input.severity,
    heading: `${finding} for ${scope}`,
    introduction:
      "TrustHeader recorded an alert. The underlying report and authentication evidence remains in the protected application.",
    evidenceHtml: detailList([
      ["Severity", input.severity],
      ["Scope", scope],
      ["Event type", input.eventType],
      ["Detail", "Open TrustHeader to review the protected evidence."],
    ]),
    evidenceText: [
      `Severity: ${input.severity}`,
      `Scope: ${scope}`,
      `Event type: ${input.eventType}`,
      "Detail: Open TrustHeader to review the protected evidence.",
    ],
    reassurance: "This notification does not reproduce report contents or authentication detail.",
    actionLabel: "Review alert",
    actionHref: input.surfaceHref,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to ${input.eventType} alerts.`,
    settingsHref: input.settingsHref,
  };
}

function complianceBody(input: ComplianceRegressionEmail): EmailBody {
  const previous = percentage(input.previousAlignedPercent);
  const current = percentage(input.currentAlignedPercent);
  const sourceCount = input.responsibleSources.length;
  const sourceLabel = sourceCount === 1 ? "Source responsible" : "Sources responsible";
  return incidentBody(input, {
    subject: `Compliance regression for ${input.policyDomain}`,
    preheader: `Aligned authentication declined for ${input.policyDomain}.`,
    category: "Compliance regression",
    tone: "critical",
    heading: `Aligned authentication declined for ${input.policyDomain}`,
    introduction: `TrustHeader detected a decline in aligned authentication for ${input.policyDomain}.`,
    evidenceHtml:
      statRow([
        ["Previous", previous],
        ["Current", current],
        [sourceLabel, integerOrUnavailable(sourceCount)],
      ]) +
      (input.responsibleSources.length === 0
        ? ""
        : detailList(input.responsibleSources.map((source) => ["Source responsible", source]))),
    evidenceText: [
      `Previous aligned pass rate: ${previous}`,
      `Current aligned pass rate: ${current}`,
      `${sourceLabel}: ${integerOrUnavailable(sourceCount)}`,
      ...input.responsibleSources.map((source) => `- ${source}`),
    ],
    reassurance:
      "This is a monitoring alert only. TrustHeader did not change mail flow or block a source.",
    actionLabel: `Review ${input.policyDomain}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to compliance regression alerts for ${input.policyDomain}.`,
  });
}

function newSenderBody(input: NewSenderEmail): EmailBody {
  const messages = integerOrUnavailable(input.messageCount);
  const period =
    input.observationHours === null
      ? "Observation period unavailable"
      : `Last ${String(input.observationHours)} ${input.observationHours === 1 ? "hour" : "hours"}`;
  const history =
    input.previouslyObserved === null
      ? "Prior history unavailable"
      : input.previouslyObserved
        ? "Observed previously"
        : "No prior history";
  return incidentBody(input, {
    subject: `New sender detected for ${input.policyDomain}`,
    preheader: `${input.sourceIp} was detected sending for ${input.policyDomain}.`,
    category: "New sender",
    tone: "info",
    heading: `A new sender appeared for ${input.policyDomain}`,
    introduction: `TrustHeader observed ${input.sourceIp} sending mail using ${input.policyDomain}.`,
    evidenceHtml:
      statRow([
        ["Source", input.sourceIp],
        ["Messages", messages],
        ["History", history],
      ]) + detailList([["Observation period", period]]),
    evidenceText: [
      `Source: ${input.sourceIp}`,
      `Messages: ${messages}`,
      `Period: ${period}`,
      `History: ${history}`,
    ],
    reassurance:
      "New does not mean malicious. TrustHeader has not classified or blocked this source.",
    actionLabel: `Review ${input.sourceIp}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to new-sender alerts for ${input.policyDomain}.`,
  });
}

function policyDowngradeBody(input: PolicyDowngradeEmail): EmailBody {
  const previousPolicy = valueOrUnavailable(input.previousPolicy);
  const currentPolicy = valueOrUnavailable(input.currentPolicy);
  const initiated =
    input.trustheaderInitiated === null
      ? "Whether TrustHeader initiated this change is unavailable."
      : input.trustheaderInitiated
        ? "This change matches a TrustHeader-initiated domain mutation."
        : "No TrustHeader-initiated change is recorded for this observation.";
  return incidentBody(input, {
    subject: `Policy downgrade detected for ${input.policyDomain}`,
    preheader: `The published DMARC policy weakened for ${input.policyDomain}.`,
    category: "Policy downgrade",
    tone: "critical",
    heading: `DMARC enforcement weakened for ${input.policyDomain}`,
    introduction: `The stored DNS evidence shows a policy change from ${previousPolicy} to ${currentPolicy}.`,
    evidenceHtml: detailList([
      ["Previous record", valueOrUnavailable(input.previousRecord)],
      ["Current record", valueOrUnavailable(input.currentRecord)],
    ]),
    evidenceText: [
      `Previous policy: ${previousPolicy}`,
      `Current policy: ${currentPolicy}`,
      `Previous record: ${valueOrUnavailable(input.previousRecord)}`,
      `Current record: ${valueOrUnavailable(input.currentRecord)}`,
    ],
    reassurance: `This is a monitoring alert only. ${initiated}`,
    actionLabel: `Review ${input.policyDomain}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to DNS drift alerts for ${input.policyDomain}.`,
  });
}

function failureSpikeBody(input: FailureSpikeEmail): EmailBody {
  const multiplier =
    input.multiplier === null ? "Unavailable" : `${formatNumber(input.multiplier)}×`;
  const baseline =
    input.baselineDays === null
      ? "the unavailable baseline period"
      : `the ${String(input.baselineDays)}-day baseline`;
  return incidentBody(input, {
    subject: `${input.mechanism} failure spike for ${input.policyDomain}`,
    preheader: `${input.mechanism} failures increased for ${input.policyDomain}.`,
    category: "Failure spike",
    tone: "warn",
    heading: `${input.mechanism} failures spiked for ${input.policyDomain}`,
    introduction: `TrustHeader detected a statistically significant increase against ${baseline}.`,
    evidenceHtml:
      statRow([
        ["Above baseline", multiplier],
        ["Current failure rate", percentage(input.currentFailurePercent)],
        ["Baseline failure rate", percentage(input.baselineFailurePercent)],
      ]) +
      (input.responsibleSources.length === 0
        ? ""
        : detailList(input.responsibleSources.map((source) => ["Source responsible", source]))),
    evidenceText: [
      `Above baseline: ${multiplier}`,
      `Current failure rate: ${percentage(input.currentFailurePercent)}`,
      `Baseline failure rate: ${percentage(input.baselineFailurePercent)}`,
      ...input.responsibleSources.map((source) => `Source responsible: ${source}`),
    ],
    reassurance: "This is a monitoring alert only. TrustHeader has not blocked any source.",
    actionLabel: `Review ${input.policyDomain}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to failure spike alerts for ${input.policyDomain}.`,
  });
}

function tlsDeliveryBody(input: TlsDeliveryEmail): EmailBody {
  const reporters = integerOrUnavailable(input.reportingSenders);
  const tone = input.severity ?? (input.resultType === "certificate-expired" ? "critical" : "warn");
  const reporterIntroduction =
    input.reportingSenders === null
      ? `The number of reporting senders is unavailable. A ${input.resultType} result was submitted.`
      : `${reporters} reporting ${input.reportingSenders === 1 ? "sender" : "senders"} submitted a ${input.resultType} result.`;
  return incidentBody(input, {
    subject: `TLS delivery issue reported for ${input.policyDomain}`,
    preheader: `Senders reported ${input.resultType} for ${input.policyDomain}.`,
    category: "TLS delivery issue",
    tone,
    heading: `TLS delivery issue reported for ${input.policyDomain}`,
    introduction: `${reporterIntroduction} Reports may lag a real-world fix; this is submitted evidence, not a live probe.`,
    evidenceHtml: detailList([
      ["Affected host", valueOrUnavailable(input.mxHost)],
      ["Failed sessions", integerOrUnavailable(input.failedSessions)],
      ["Reporting senders", reporters],
    ]),
    evidenceText: [
      `Result: ${input.resultType}`,
      `Affected host: ${valueOrUnavailable(input.mxHost)}`,
      `Failed sessions: ${integerOrUnavailable(input.failedSessions)}`,
      `Reporting senders: ${reporters}`,
    ],
    reassurance:
      "This is a monitoring alert only. TrustHeader did not probe or change the receiving mail server.",
    actionLabel: `Review TLS delivery for ${input.policyDomain}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to TLS delivery alerts for ${input.policyDomain}.`,
  });
}

function noReportBody(input: NoReportEmail): EmailBody {
  const quietSince =
    input.quietSince === null || input.quietSince.trim() === ""
      ? "Unavailable"
      : formatTimestamp(input.quietSince);
  const introduction =
    quietSince === "Unavailable"
      ? `TrustHeader detected that qualifying DMARC aggregate-report receipt information is unavailable for ${input.policyDomain}.`
      : `TrustHeader has not received a qualifying DMARC aggregate report for ${input.policyDomain} since ${quietSince}.`;
  return incidentBody(input, {
    subject: `No DMARC aggregate report for ${input.policyDomain}`,
    preheader: `Qualifying DMARC aggregate reports have been quiet for ${input.policyDomain}.`,
    category: "No report",
    tone: "warn",
    heading: `No qualifying DMARC aggregate report for ${input.policyDomain}`,
    introduction,
    evidenceHtml: detailList([["Quiet since", quietSince]]),
    evidenceText: [`Quiet since: ${quietSince}`],
    reassurance:
      "This is a monitoring alert only. TrustHeader did not change mail flow or send a probe.",
    actionLabel: `Review ${input.policyDomain}`,
    subscriptionReason: `You're receiving this because this delivery channel is subscribed to no-report alerts for ${input.policyDomain}.`,
  });
}

function scheduledExportBody(input: ScheduledExportEmail): EmailBody {
  const periodStart =
    input.periodStart === null || input.periodStart.trim() === ""
      ? null
      : formatTimestamp(input.periodStart);
  const periodEnd =
    input.periodEnd === null || input.periodEnd.trim() === ""
      ? null
      : formatTimestamp(input.periodEnd);
  const period =
    periodStart === null && periodEnd === null
      ? "Unavailable"
      : `${periodStart ?? "Unavailable"} to ${periodEnd ?? "Unavailable"}`;
  const downloads = input.downloads;
  const summary = input.summary;
  const attentionHref = input.attentionHref ?? input.surfaceHref;
  const downloadText =
    downloads === null
      ? ["Downloads:", "- Unavailable"]
      : downloads.length === 0
        ? ["Downloads:", "- No artifacts were generated."]
        : [
            "Downloads:",
            ...downloads.map(
              (download) =>
                `- ${download.label} (${download.filename}): ${textHref(download.href)}`,
            ),
          ];
  return incidentBody(input, {
    subject: "Your TrustHeader scheduled export periodic summary is ready",
    preheader: "Your scheduled posture and activity summary is ready.",
    category: "Periodic summary",
    tone: "info",
    heading: `Periodic summary for ${input.policyDomain}`,
    introduction:
      "TrustHeader generated this scheduled summary for the half-open period below. Unavailable evidence is not treated as healthy or as a pass.",
    evidenceHtml: `${detailList([
      ["Scope", input.policyDomain],
      ["Period", period],
    ])}${scheduledSummaryHtml(summary, attentionHref)}${scheduledDownloadList(downloads)}`,
    evidenceText: [
      `Scope: ${input.policyDomain}`,
      `Period: ${period}`,
      ...scheduledSummaryText(summary, attentionHref),
      ...downloadText,
    ],
    reassurance:
      "This summary contains aggregate posture and activity only. Artifact links remain available only to an authenticated operator.",
    actionLabel: "Open scheduled exports",
    subscriptionReason:
      "You're receiving this because this delivery channel is configured for scheduled export delivery.",
  });
}

function scheduledSummaryHtml(summary: ScheduledExportSummary | null, surfaceHref: string): string {
  if (summary === null) {
    return `${sectionLabel("Summary")}${detailList([["Summary", "Unavailable"]])}`;
  }
  const { reportCount, previousReportCount } = summary;
  const attention =
    summary.attentionItemCount === 0
      ? detailList([["Needs attention", "No open issues were recorded in the available checks."]])
      : summary.attentionItems.length === 0
        ? detailList([
            [
              "Needs attention",
              "Issue details were omitted. Review all items in the protected dashboard.",
            ],
          ])
        : detailList(
            summary.attentionItems.map((item) => [
              item.policyDomain === null ? item.title : `${item.title} (${item.policyDomain})`,
              item.detail ?? "Review this item in the protected dashboard.",
            ]),
          );
  const omitted =
    summary.attentionItemsOmitted === 0
      ? ""
      : `<p class="email-text" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#343b45;">${escapeHtml(String(summary.attentionItemsOmitted))} additional ${summary.attentionItemsOmitted === 1 ? "item was" : "items were"} omitted. <a class="email-link" href="${attribute(surfaceHref)}" style="color:#00764d;text-decoration:underline;font-weight:bold;">Review all items in the protected dashboard</a>.</p>`;
  return `${sectionLabel("Posture and activity")}${statRow([
    ["Posture", summary.posture],
    ["Messages", integerOrUnavailable(summary.messageCount)],
    ["Aligned pass rate", percentage(summary.alignedPassRate)],
    ["Reports", integerOrUnavailable(reportCount)],
  ])}${sectionLabel("Previous-period change")}${detailList([
    [
      "Volume",
      comparisonNumber(summary.messageCount, summary.previousMessageCount, "message", "messages"),
    ],
    ["Reports", comparisonNumber(reportCount, previousReportCount, "report", "reports")],
    [
      "Aligned pass rate",
      comparisonPoints(summary.alignedPassRate, summary.previousAlignedPassRate),
    ],
  ])}${sectionLabel("Needs attention")}${attention}${omitted}`;
}

function scheduledSummaryText(
  summary: ScheduledExportSummary | null,
  surfaceHref: string,
): string[] {
  if (summary === null) return ["Summary: Unavailable"];
  const { reportCount } = summary;
  return [
    `Posture: ${summary.posture}`,
    `Messages observed: ${integerOrUnavailable(summary.messageCount)}`,
    `Aligned pass rate: ${percentage(summary.alignedPassRate)}`,
    `Reports received: ${integerOrUnavailable(reportCount)}`,
    `Previous-period volume: ${comparisonNumber(summary.messageCount, summary.previousMessageCount, "message", "messages")}`,
    `Previous-period reports: ${comparisonNumber(reportCount, summary.previousReportCount, "report", "reports")}`,
    `Previous-period aligned pass rate: ${comparisonPoints(summary.alignedPassRate, summary.previousAlignedPassRate)}`,
    "Needs attention:",
    ...(summary.attentionItemCount === 0
      ? ["- No open issues were recorded in the available checks."]
      : summary.attentionItems.length === 0
        ? ["- Issue details were omitted."]
        : summary.attentionItems.map(
            (item) =>
              `- ${item.title}${item.policyDomain === null ? "" : ` (${item.policyDomain})`}${item.detail === null ? "" : `: ${item.detail}`}`,
          )),
    ...(summary.attentionItemsOmitted === 0
      ? []
      : [
          `${String(summary.attentionItemsOmitted)} additional ${summary.attentionItemsOmitted === 1 ? "item was" : "items were"} omitted. Review all items: ${textHref(surfaceHref)}`,
        ]),
  ];
}

function comparisonNumber(
  current: number | null,
  previous: number | null,
  singular: string,
  plural: string,
): string {
  if (current === null || previous === null || previous === 0) return "Unavailable";
  const noun = current === 1 ? singular : plural;
  const delta = Math.round(((current - previous) / previous) * 1_000) / 10;
  if (delta === 0) return `Unchanged at ${integerOrUnavailable(current)} ${noun}`;
  return `${String(Math.abs(delta))}% ${delta > 0 ? "higher" : "lower"} (${integerOrUnavailable(previous)} to ${integerOrUnavailable(current)} ${noun})`;
}

function comparisonPoints(current: number | null, previous: number | null): string {
  if (current === null || previous === null) return "Unavailable";
  const delta = Math.round((current - previous) * 10) / 10;
  if (delta === 0) return `Unchanged at ${percentage(current)}`;
  const absDelta = Math.abs(delta);
  return `${String(absDelta)} ${absDelta === 1 ? "percentage point" : "percentage points"} ${delta > 0 ? "higher" : "lower"} (${percentage(previous)} to ${percentage(current)})`;
}

function digestBody(input: DailyDigestEmail): EmailBody {
  const collectionWindow = `${formatTimestamp(input.periodStart)} to ${formatTimestamp(input.periodEnd)}`;
  const findingCountText = `${String(input.findings.length)} ${input.findings.length === 1 ? "finding" : "findings"}`;
  const domainCountText =
    input.domains.length === 0
      ? "no named domains with included findings"
      : `${String(input.domains.length)} ${input.domains.length === 1 ? "domain" : "domains"} with included findings`;
  const noNamedDomainNote =
    input.findings.length === 0
      ? "No named domains have included findings in this digest; domain monitoring remains active."
      : "No named domains have included findings; included findings apply channel-wide and domain monitoring remains active.";
  const preheader =
    input.domains.length === 0
      ? input.findings.length === 0
        ? "0 findings; no named domains with included findings."
        : `${findingCountText} (channel-wide); no named domains with included findings.`
      : `${findingCountText} across ${domainCountText}.`;
  const domainScopeNote =
    input.domains.length === 0 && input.findings.length > 0 ? " (channel-wide only)" : "";
  const domainRows =
    input.domains.length === 0
      ? detailList([["Domains with included findings", noNamedDomainNote]])
      : `<table role="presentation" class="email-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e0ded9;border-radius:10px;">${input.domains
          .map(
            (domain, index) =>
              `<tr><td class="email-panel-row email-domain-cell email-domain-name" style="padding:12px 16px;${index + 1 === input.domains.length ? "" : "border-bottom:1px solid #e0ded9;"}font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#11161f;font-weight:bold;overflow-wrap:break-word;word-break:break-word;"><a class="email-domain-link" href="${attribute(domain.surfaceHref)}" style="color:#11161f;text-decoration:underline;">${escapeHtml(domain.policyDomain)}</a></td><td class="email-panel-row email-domain-cell email-domain-status ${domainStatusClass(domain.state)}" style="padding:12px 16px;${index + 1 === input.domains.length ? "" : "border-bottom:1px solid #e0ded9;"}font-family:Arial,Helvetica,sans-serif;font-size:13px;color:${domainColor(domain.state)};text-align:right;overflow-wrap:break-word;word-break:break-word;">${escapeHtml(domain.summary)}</td></tr>`,
          )
          .join("")}</table>`;
  const findingRows =
    input.findings.length === 0
      ? detailList([["Open findings", "No findings were included in this digest."]])
      : `<table role="presentation" class="email-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e0ded9;border-radius:10px;">${input.findings
          .map(
            (finding, index) =>
              `<tr><td class="email-panel-row email-text" style="padding:14px 16px;${index + 1 === input.findings.length ? "" : "border-bottom:1px solid #e0ded9;"}font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#343b45;overflow-wrap:break-word;word-break:break-word;"><a class="email-link" href="${attribute(finding.surfaceHref)}" style="color:#00764d;text-decoration:underline;font-weight:bold;">${escapeHtml(finding.title)}</a>${finding.detail === null ? "" : `<br>${escapeHtml(finding.detail)}`}</td></tr>`,
          )
          .join("")}</table>`;
  return {
    subject: `Your daily TrustHeader digest`,
    preheader,
    category: "Daily digest",
    tone: "info",
    heading: `Your daily TrustHeader digest`,
    introduction: `This digest includes ${findingCountText} across ${domainCountText}${domainScopeNote}. Collection window: ${collectionWindow}; findings can also be carried forward from earlier failed deliveries.`,
    evidenceHtml: `${sectionLabel("Domains with included findings")}${domainRows}${sectionLabel("Open findings")}${findingRows}`,
    evidenceText: [
      `Delivery channel: ${input.channelId}`,
      `Collection window: ${collectionWindow}`,
      "Domains with included findings:",
      ...(input.domains.length === 0
        ? [`- ${noNamedDomainNote}`]
        : input.domains.map(
            (domain) =>
              `- ${domain.policyDomain}: ${domain.summary} (${textHref(domain.surfaceHref)})`,
          )),
      "Open findings:",
      ...(input.findings.length === 0
        ? ["- None included."]
        : input.findings.map(
            (finding) =>
              `- ${finding.title}${finding.detail === null ? "" : ` — ${finding.detail}`} (${textHref(finding.surfaceHref)})`,
          )),
    ],
    reassurance:
      "Only domains with included findings are listed; other monitored domains had no included digest findings. Included findings come from the stated collection window or are carried forward from earlier failed deliveries. Critical alerts continue to deliver immediately.",
    actionLabel: "Review alert history",
    actionHref: input.surfaceHref,
    subscriptionReason: `You're receiving this because delivery channel ${input.channelId} is subscribed to the daily digest.`,
    settingsHref: input.settingsHref,
  };
}

function incidentBody(
  input: IncidentEmailBase,
  body: Omit<EmailBody, "actionHref" | "settingsHref">,
): EmailBody {
  return {
    ...body,
    actionHref: input.surfaceHref,
    settingsHref: input.settingsHref,
  };
}

const EMAIL_STYLES = [
  ":root { color-scheme: light dark; supported-color-schemes: light dark; }",
  "@media only screen and (max-width: 600px) {",
  "  .email-outer-pad { padding: 16px 8px !important; }",
  "  .email-section-pad { padding-left: 20px !important; padding-right: 20px !important; }",
  "  .email-heading { font-size: 19px !important; }",
  "  .email-stat-cell { display: block !important; width: 100% !important; box-sizing: border-box !important; border-left: 0 !important; border-top: 1px solid #e0ded9 !important; padding: 12px 16px !important; }",
  "  .email-stat-cell-first { border-top: 0 !important; }",
  "  .email-domain-cell { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: left !important; }",
  "  .email-domain-name { border-bottom: 0 !important; padding-bottom: 2px !important; }",
  "  .email-domain-status { padding-top: 2px !important; }",
  "}",
  "@media (prefers-color-scheme: dark) {",
  "  body, .email-canvas { background-color: #11161f !important; }",
  "  .email-card { background-color: #1a212d !important; border-color: #2f3847 !important; }",
  "  .email-header, .email-footer, .email-panel, .email-panel-row, .email-stat-cell { border-color: #2f3847 !important; }",
  "  .email-brand-mark { background-color: #34244d !important; color: #d8c2ff !important; }",
  "  .email-heading, .email-value, .email-domain-link, .email-stat-value { color: #f3f5f8 !important; }",
  "  .email-text { color: #d3d8e0 !important; }",
  "  .email-muted, .email-stat-label { color: #9ba3b0 !important; }",
  "  .email-link { color: #4fd1a5 !important; }",
  "  .email-cta { background-color: #0b7e56 !important; }",
  "  .email-cta-link { color: #ffffff !important; }",
  "  .email-stat-row { background-color: #222a38 !important; }",
  "  .email-badge-info { background-color: #13382b !important; color: #7be0b8 !important; }",
  "  .email-badge-warn { background-color: #3d2c10 !important; color: #f6c978 !important; }",
  "  .email-badge-critical { background-color: #451a1d !important; color: #ff9ea5 !important; }",
  "  .email-status-healthy { color: #7be0b8 !important; }",
  "  .email-status-action-needed { color: #ff9ea5 !important; }",
  "  .email-status-warn { color: #f6c978 !important; }",
  "  .email-status-muted { color: #9ba3b0 !important; }",
  "}",
].join("\n");

function htmlDocument(body: EmailBody): string {
  const tone = colors[body.tone];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escapeHtml(body.subject)}</title><style>${EMAIL_STYLES}</style><!--[if mso]><style>table {border-collapse:collapse}.fallback-font{font-family:Arial,sans-serif!important}</style><![endif]--></head>
<body class="email-canvas" style="margin:0;padding:0;background-color:#f9f6f2;"><div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#f9f6f2;">${escapeHtml(body.preheader)}</div>
<table role="presentation" class="email-canvas" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f9f6f2;"><tr><td class="email-outer-pad" align="center" style="padding:32px 16px;">
<!--[if mso]><table role="presentation" align="center" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;"><tr><td><![endif]-->
<table role="presentation" class="email-card" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e0ded9;border-radius:12px;">
<tr><td class="email-section-pad email-header" style="padding:28px 40px 20px;border-bottom:1px solid #e0ded9;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="email-brand-mark" style="width:28px;height:28px;background-color:#ece2ff;border-radius:7px;text-align:center;vertical-align:middle;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#7b50b9;">T</td><td class="email-heading" style="padding-left:10px;font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:bold;color:#11161f;">TrustHeader</td></tr></table></td></tr>
<tr><td class="email-section-pad" style="padding:32px 40px 8px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="email-badge-${body.tone}" style="background-color:${tone.background};color:${tone.foreground};border-radius:999px;padding:4px 12px;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:bold;text-transform:uppercase;letter-spacing:.5px;">${escapeHtml(body.category)}</td></tr></table><h1 class="email-heading" style="margin:16px 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:21px;line-height:1.35;color:#11161f;">${escapeHtml(body.heading)}</h1><p class="email-text" style="margin:0 0 20px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#343b45;">${escapeHtml(body.introduction)}</p></td></tr>
<tr><td class="email-section-pad" style="padding:0 40px 4px;">${body.evidenceHtml}</td></tr>
<tr><td class="email-section-pad" style="padding:20px 40px 4px;"><p class="email-muted" style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.6;color:#6c727b;">${escapeHtml(body.reassurance)}</p></td></tr>
<tr><td class="email-section-pad" style="padding:24px 40px 8px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#00764d" class="email-cta" style="background-color:#00764d;border-radius:8px;"><a href="${attribute(body.actionHref)}" class="email-cta-link" target="_blank" style="display:block;padding:12px 22px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:bold;color:#fff;text-decoration:none;border-radius:8px;">${escapeHtml(body.actionLabel)} &rarr;</a></td></tr></table></td></tr>
<tr><td class="email-section-pad email-footer" style="padding:28px 40px 32px;border-top:1px solid #e0ded9;"><p class="email-muted" style="margin:20px 0 8px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#6c727b;">${escapeHtml(body.subscriptionReason)}</p><p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;"><a href="${attribute(body.settingsHref)}" class="email-link" style="color:#00764d;text-decoration:underline;">Manage alert settings</a></p></td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

function textDocument(body: EmailBody): string {
  return [
    "TrustHeader",
    body.category,
    "",
    body.heading,
    body.introduction,
    "",
    ...body.evidenceText,
    "",
    body.reassurance,
    "",
    `${body.actionLabel}: ${textHref(body.actionHref)}`,
    "",
    body.subscriptionReason,
    `Manage alert settings: ${textHref(body.settingsHref)}`,
  ].join("\n");
}

function statRow(values: readonly (readonly [string, string])[]): string {
  return `<table role="presentation" class="email-stat-row" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f9f6f2;border-radius:10px;"><tr>${values
    .map(
      ([label, value], index) =>
        `<td class="email-stat-cell${index === 0 ? " email-stat-cell-first" : ""}" width="${String(Math.floor(100 / values.length))}%" align="center" style="padding:18px 8px;${index === 0 ? "" : "border-left:1px solid #e0ded9;"}"><div class="email-stat-value" style="font-family:'Courier New',Courier,monospace;font-size:20px;font-weight:bold;color:#343b45;overflow-wrap:break-word;word-break:break-word;">${escapeHtml(value)}</div><div class="email-stat-label" style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#6c727b;margin-top:4px;">${escapeHtml(label)}</div></td>`,
    )
    .join("")}</tr></table>`;
}

function detailList(values: readonly (readonly [string, string])[]): string {
  return `<table role="presentation" class="email-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e0ded9;border-radius:10px;">${values
    .map(
      ([label, value], index) =>
        `<tr><td class="email-panel-row email-text" style="padding:14px 16px;${index + 1 === values.length ? "" : "border-bottom:1px solid #e0ded9;"}font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#343b45;overflow-wrap:break-word;word-break:break-word;"><strong>${escapeHtml(label)}:</strong><br><span class="email-value" style="font-family:'Courier New',Courier,monospace;color:#11161f;font-size:12px;overflow-wrap:break-word;word-break:break-word;">${escapeHtml(value)}</span></td></tr>`,
    )
    .join("")}</table>`;
}

function scheduledDownloadList(downloads: readonly ScheduledExportDownload[] | null): string {
  if (downloads === null) {
    return `${sectionLabel("Downloads")}${detailList([["Downloads", "Unavailable"]])}`;
  }
  if (downloads.length === 0) {
    return `${sectionLabel("Downloads")}${detailList([["Downloads", "No artifacts were generated."]])}`;
  }
  return `${sectionLabel("Downloads")}<table role="presentation" class="email-panel" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e0ded9;border-radius:10px;">${downloads
    .map(
      (download, index) =>
        `<tr><td class="email-panel-row email-text" style="padding:14px 16px;${index + 1 === downloads.length ? "" : "border-bottom:1px solid #e0ded9;"}font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#343b45;overflow-wrap:break-word;word-break:break-word;"><a class="email-link" href="${attribute(download.href)}" target="_blank" style="color:#00764d;text-decoration:underline;font-weight:bold;">${escapeHtml(download.label)}</a><br><span class="email-value" style="font-family:'Courier New',Courier,monospace;color:#11161f;font-size:12px;overflow-wrap:break-word;word-break:break-word;">${escapeHtml(download.filename)}</span></td></tr>`,
    )
    .join("")}</table>`;
}

function sectionLabel(label: string): string {
  return `<p class="email-muted" style="margin:20px 0 10px;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:bold;text-transform:uppercase;letter-spacing:.5px;color:#6c727b;">${escapeHtml(label)}</p>`;
}

function percentage(value: number | null): string {
  return value === null ? "Unavailable" : `${formatNumber(value)}%`;
}

function integerOrUnavailable(value: number | null): string {
  return value === null ? "Unavailable" : value.toLocaleString("en-GB");
}

function valueOrUnavailable(value: string | null): string {
  return value === null || value.trim() === "" ? "Unavailable" : value;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

const UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return value;
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = UTC_MONTHS[date.getUTCMonth()] ?? "";
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = date.getUTCSeconds();
  const time =
    seconds === 0
      ? `${hours}:${minutes}`
      : `${hours}:${minutes}:${String(seconds).padStart(2, "0")}`;
  return `${day} ${month} ${year}, ${time} UTC`;
}

function domainColor(state: DigestDomainState): string {
  if (state === "healthy") return "#00764d";
  if (state === "action-needed") return "#c21725";
  if (state === "could-not-check" || state === "stale") return "#905e00";
  return "#6c727b";
}

function domainStatusClass(state: DigestDomainState): string {
  if (state === "healthy") return "email-status-healthy";
  if (state === "action-needed") return "email-status-action-needed";
  if (state === "could-not-check" || state === "stale") return "email-status-warn";
  return "email-status-muted";
}

function parsedDetail(value: string | null): Readonly<Record<string, unknown>> {
  if (value === null || value.length > 16_384) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function scheduledExportDetail(
  value: string | null,
): Pick<ScheduledExportEmail, "periodStart" | "periodEnd" | "downloads" | "summary"> {
  if (value === null || value.length > 16_384) {
    return { periodStart: null, periodEnd: null, downloads: null, summary: null };
  }
  const structured = structuredScheduledExportDetail(value);
  if (structured !== null) return structured;
  const match = /^Scheduled export for ([\s\S]+?) through ([\s\S]+?)\. ([\s\S]+)$/u.exec(value);
  if (match === null) {
    return { periodStart: null, periodEnd: null, downloads: null, summary: null };
  }
  const periodStart = validTimestamp(match[1]);
  const periodEnd = validTimestamp(match[2]);
  if (periodStart === null || periodEnd === null) {
    return { periodStart, periodEnd, downloads: null, summary: null };
  }
  const downloadDescription = match[3];
  if (downloadDescription === undefined) {
    return { periodStart, periodEnd, downloads: null, summary: null };
  }
  if (downloadDescription === "No artifacts were generated.") {
    return { periodStart, periodEnd, downloads: [], summary: null };
  }
  if (!downloadDescription.startsWith("Downloads: ")) {
    return { periodStart, periodEnd, downloads: null, summary: null };
  }
  const entries = downloadDescription.slice("Downloads: ".length).split(", ");
  if (entries.length === 0 || entries.some((entry) => entry.trim() === "")) {
    return { periodStart, periodEnd, downloads: null, summary: null };
  }
  const downloads = entries.map(parseScheduledDownload);
  const validDownloads = downloads.filter(
    (download): download is ScheduledExportDownload => download !== null,
  );
  return validDownloads.length !== downloads.length
    ? { periodStart, periodEnd, downloads: null, summary: null }
    : { periodStart, periodEnd, downloads: validDownloads, summary: null };
}

function structuredScheduledExportDetail(
  value: string,
): Pick<ScheduledExportEmail, "periodStart" | "periodEnd" | "downloads" | "summary"> | null {
  const detail = parsedDetail(value);
  if (detail.schema !== "scheduled-export-summary-v1") return null;
  const periodStart =
    typeof detail.periodStart === "string" ? validTimestamp(detail.periodStart) : null;
  const periodEnd = typeof detail.periodEnd === "string" ? validTimestamp(detail.periodEnd) : null;
  const downloads = scheduledDownloads(detail.downloads);
  const summary = scheduledSummary(detail.summary);
  return { periodStart, periodEnd, downloads, summary };
}

function scheduledDownloads(value: unknown): readonly ScheduledExportDownload[] | null {
  if (!Array.isArray(value) || value.length > 8) return null;
  const downloads = value.map((entry) => {
    if (!isRecord(entry)) return null;
    const href = typeof entry.href === "string" ? safeHref(entry.href) : null;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const filename = typeof entry.filename === "string" ? entry.filename.trim() : "";
    if (label === "" || filename === "" || href === null) {
      return null;
    }
    return { label, filename, href };
  });
  return downloads.some((entry) => entry === null)
    ? null
    : (downloads as ScheduledExportDownload[]);
}

function scheduledSummary(value: unknown): ScheduledExportSummary | null {
  if (
    !isRecord(value) ||
    typeof value.posture !== "string" ||
    value.posture.length === 0 ||
    value.posture.length > 64 ||
    !Array.isArray(value.attentionItems)
  ) {
    return null;
  }
  const nullableCountKeys = [
    "messageCount",
    "reportCount",
    "previousMessageCount",
    "previousReportCount",
  ] as const;
  if (
    nullableCountKeys.some((key) => !nullableNonnegativeInteger(value[key])) ||
    !nonnegativeInteger(value.attentionItemCount) ||
    !nonnegativeInteger(value.attentionItemsOmitted)
  ) {
    return null;
  }
  if (
    !nullablePercentage(value.alignedPassRate) ||
    !nullablePercentage(value.previousAlignedPassRate)
  ) {
    return null;
  }
  if (value.attentionItems.length > 5) return null;
  const attentionItems = value.attentionItems.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.title !== "string" ||
      entry.title.length === 0 ||
      entry.title.length > 512 ||
      (entry.policyDomain !== null && typeof entry.policyDomain !== "string") ||
      (typeof entry.policyDomain === "string" && entry.policyDomain.length > 253) ||
      (entry.detail !== null && typeof entry.detail !== "string") ||
      (typeof entry.detail === "string" && entry.detail.length > 512)
    ) {
      return null;
    }
    const { policyDomain } = entry;
    return {
      title: entry.title,
      policyDomain: policyDomain as string | null,
      detail: entry.detail as string | null,
    };
  });
  if (attentionItems.some((entry) => entry === null)) return null;
  if (
    value.attentionItemCount !==
    attentionItems.length + (value.attentionItemsOmitted as number)
  ) {
    return null;
  }
  const { reportCount, previousReportCount } = value;
  return {
    posture: value.posture,
    messageCount: value.messageCount as number | null,
    alignedPassRate: value.alignedPassRate as number | null,
    reportCount: reportCount as number | null,
    previousMessageCount: value.previousMessageCount as number | null,
    previousAlignedPassRate: value.previousAlignedPassRate as number | null,
    previousReportCount: previousReportCount as number | null,
    attentionItemCount: value.attentionItemCount as number,
    attentionItemsOmitted: value.attentionItemsOmitted as number,
    attentionItems: attentionItems as ScheduledExportSummary["attentionItems"],
  };
}

function nullableNonnegativeInteger(value: unknown): boolean {
  return value === null || nonnegativeInteger(value);
}

function nonnegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function nullablePercentage(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100)
  );
}

function parseScheduledDownload(value: string): ScheduledExportDownload | null {
  const hrefSeparator = value.lastIndexOf(": ");
  if (hrefSeparator < 1) return null;
  const href = safeHref(value.slice(hrefSeparator + 2));
  if (href === null) return null;
  const labelAndFilename = value.slice(0, hrefSeparator);
  const filenameSeparator = labelAndFilename.lastIndexOf(": ");
  if (filenameSeparator < 1) return null;
  const label = labelAndFilename.slice(0, filenameSeparator).trim();
  const filename = labelAndFilename.slice(filenameSeparator + 2).trim();
  if (label === "" || filename === "") return null;
  return { label, filename, href };
}

function validTimestamp(value: string | undefined): string | null {
  if (value === undefined) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function numberField(detail: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = detail[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function timestampField(detail: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = detail[key];
  if (typeof value !== "string") return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function digestFindingDetail(member: FrozenAlertDigest["members"][number]): string {
  if (member.eventType !== "no-report") return `Severity: ${member.severity}`;
  const quietSince = timestampField(parsedDetail(member.detail), "lastQualifyingReceivedAt");
  return `Severity: ${member.severity}; Quiet since: ${quietSince === null ? "Unavailable" : formatTimestamp(quietSince)}`;
}

function stringField(detail: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = detail[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function booleanField(detail: Readonly<Record<string, unknown>>, key: string): boolean | null {
  const value = detail[key];
  return typeof value === "boolean" ? value : null;
}

function stringArrayField(
  detail: Readonly<Record<string, unknown>>,
  key: string,
): readonly string[] {
  const value = detail[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string =>
      typeof item === "string" && item.length <= 253 && /^[A-Za-z0-9._:-]+$/u.test(item),
  );
}

interface PolicyChange {
  readonly previousRecord: string | null;
  readonly currentRecord: string | null;
}

function firstPolicyChange(detail: Readonly<Record<string, unknown>>): PolicyChange | null {
  const changes = detail.changes;
  if (!Array.isArray(changes)) return null;
  for (const change of changes) {
    if (!isRecord(change)) continue;
    if (change.recordKind !== "dmarc" && change.policyDowngrade !== true) continue;
    return {
      previousRecord: firstPresentRecord(change.before),
      currentRecord: firstPresentRecord(change.after),
    };
  }
  return null;
}

function firstPresentRecord(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const answer of value) {
    if (!isRecord(answer) || answer.state !== "present") continue;
    const record = answer.value;
    if (typeof record === "string" && record.trim() !== "") return record;
  }
  return null;
}

function policyFromRecord(value: string | null): string | null {
  if (value === null) return null;
  for (const part of value.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    if (part.slice(0, separator).trim().toLowerCase() !== "p") continue;
    const policy = part.slice(separator + 1).trim();
    return policy === "" ? null : policy;
  }
  return null;
}

function failureMultiplier(detail: Readonly<Record<string, unknown>>): number | null {
  const explicit = numberField(detail, "multiplier");
  if (explicit !== null) return explicit;
  const baseline = numberField(detail, "baselineFailurePercent");
  const current = numberField(detail, "comparisonFailurePercent");
  if (baseline === null || current === null || baseline <= 0) return null;
  const ratio = current / baseline;
  return Number.isFinite(ratio) ? ratio : null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function humanEventType(value: string): string {
  const words = value
    .split("-")
    .filter((word) => word !== "")
    .join(" ");
  return words === "" ? "Alert" : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function severitySummary(counts: {
  readonly critical: number;
  readonly warn: number;
  readonly info: number;
}): string {
  return [
    counts.critical === 0 ? null : `${String(counts.critical)} critical`,
    counts.warn === 0
      ? null
      : `${String(counts.warn)} ${counts.warn === 1 ? "warning" : "warnings"}`,
    counts.info === 0 ? null : `${String(counts.info)} informational`,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
}

function alertHref(base: string, policyDomain: string | null): string {
  return policyDomain === null ? base : withLinkParameter(base, "policyDomain", policyDomain);
}

function withLinkParameter(base: string, key: string, value: string): string {
  const href = safeHref(base);
  if (href === null || href.startsWith("#")) return base;
  const url = new URL(href, "https://trustheader.invalid");
  url.searchParams.set(key, value);
  return href.startsWith("/") ? `${url.pathname}${url.search}${url.hash}` : url.href;
}

function domainLinks(event: AlertDispatchRequest, links: EmailLinks): EmailLinks {
  return {
    ...links,
    surfaceHref: alertHref(links.surfaceHref, event.policyDomain),
  };
}

function resolveRelativeHref(base: string, candidate: string): string {
  const value = candidate.trim();
  if (value === "") return base;
  try {
    const relativeBase = base.startsWith("/") ? "https://trustheader.invalid" : base;
    const parsed = new URL(value, relativeBase);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return base;
    }
    if (base.startsWith("/") && parsed.origin === "https://trustheader.invalid") {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.toString();
  } catch {
    return base;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function attribute(value: string): string {
  return escapeHtml(safeHref(value) ?? "#");
}

function textHref(value: string): string {
  return safeHref(value) ?? "Unavailable";
}

function safeHref(value: string): string | null {
  const candidate = value.trim();
  if (candidate === "" || candidate.startsWith("//") || candidate.includes("\\")) {
    return null;
  }
  if (candidate.startsWith("#")) return candidate;
  if (candidate.startsWith("/")) {
    try {
      const parsed = new URL(candidate, "https://trustheader.invalid");
      if (parsed.origin !== "https://trustheader.invalid") return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
