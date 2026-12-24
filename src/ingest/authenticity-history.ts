import type { ReportAuthenticationProvenance } from "../shared/types";
import {
  assessReportAuthenticity,
  type ReportAuthenticityAssessment,
  type ReportAuthenticitySignals,
} from "./authenticity";
import type { TrustedAuthenticationEvidence } from "./authenticity-provenance";

export type { ReportAuthenticationProvenance } from "../shared/types";

export interface AuthenticityHistoryReport {
  readonly reportType: string;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly policyDomain: string;
  readonly envelopeFrom: string | null;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly receivedAt: string;
  readonly volume: number;
  readonly provenance: ReportAuthenticationProvenance | null;
  readonly effectiveDisposition: "include" | "exclude";
}

export interface CurrentAuthenticityReport {
  readonly reportType: string;
  readonly reporterEmail: string;
  readonly externalReportId: string;
  readonly policyDomain: string;
  readonly envelopeFrom: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly receivedAt: string;
  readonly volume: number;
  readonly authenticationEvidence: TrustedAuthenticationEvidence;
}

export interface AuthenticityHistoryAssessment {
  readonly baselineCount: number;
  readonly signals: ReportAuthenticitySignals;
  readonly assessment: ReportAuthenticityAssessment;
}

export function assessReportAuthenticityFromHistory(
  input: CurrentAuthenticityReport,
  history: readonly AuthenticityHistoryReport[],
): AuthenticityHistoryAssessment {
  const baseline = selectBaseline(input, history);
  const currentEnvelopeDomain =
    input.authenticationEvidence.provenance?.source !== "arc-sealed-receipt"
      ? null
      : emailDomain(input.envelopeFrom);
  const priorEnvelopeDomains = new Set(
    baseline.flatMap((report) => {
      const domain =
        report.provenance?.source !== "arc-sealed-receipt" || report.envelopeFrom === null
          ? null
          : emailDomain(report.envelopeFrom);
      return domain === null ? [] : [domain];
    }),
  );
  const reportPeriodPlausibility = periodPlausibility(input, baseline);
  const reportVolumePlausibility = volumePlausibility(input, baseline);
  const reporterDomain = emailDomain(input.reporterEmail);
  const signals: ReportAuthenticitySignals = {
    senderAuthentication: input.authenticationEvidence.senderAuthentication,
    reporterDomainMatch:
      currentEnvelopeDomain === null || reporterDomain === null
        ? "unknown"
        : currentEnvelopeDomain === reporterDomain ||
            currentEnvelopeDomain.endsWith(`.${reporterDomain}`)
          ? "supporting"
          : "concerning",
    reporterIdentityConsistency:
      baseline.length < 5 || currentEnvelopeDomain === null
        ? "unknown"
        : priorEnvelopeDomains.has(currentEnvelopeDomain)
          ? "supporting"
          : "concerning",
    reportPeriodPlausibility,
    reportVolumePlausibility,
  };
  return {
    baselineCount: baseline.length,
    signals,
    assessment: assessReportAuthenticity(signals),
  };
}

function volumePlausibility(
  input: CurrentAuthenticityReport,
  baseline: readonly AuthenticityHistoryReport[],
): ReportAuthenticitySignals["reportVolumePlausibility"] {
  if (!Number.isFinite(input.volume) || input.volume < 0) return "concerning";
  if (baseline.length < 5) return "unknown";
  const volumes = baseline
    .map((report) => report.volume)
    .filter((volume) => Number.isFinite(volume) && volume >= 0);
  if (volumes.length < 5) return "unknown";
  const medianVolume = median(volumes);
  return input.volume > medianVolume * 4 ? "concerning" : "supporting";
}

function periodPlausibility(
  input: CurrentAuthenticityReport,
  baseline: readonly AuthenticityHistoryReport[],
): ReportAuthenticitySignals["reportPeriodPlausibility"] {
  const duration = input.periodEnd - input.periodStart;
  const receivedAtSeconds = Date.parse(input.receivedAt) / 1000;
  if (
    !Number.isFinite(duration) ||
    !Number.isFinite(receivedAtSeconds) ||
    duration <= 0 ||
    duration > 7 * 86_400 ||
    input.periodEnd > receivedAtSeconds + 86_400
  ) {
    return "concerning";
  }
  if (baseline.length < 5) return "unknown";
  const durations = baseline
    .map((report) => report.periodEnd - report.periodStart)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (durations.length < 5) return "unknown";
  const medianDuration = median(durations);
  return duration < medianDuration / 2 || duration > medianDuration * 2
    ? "concerning"
    : "supporting";
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted[middle];
  if (value === undefined) return Number.NaN;
  if (sorted.length % 2 === 1) return value;
  const left = sorted[middle - 1];
  return left === undefined ? value : (left + value) / 2;
}

function selectBaseline(
  input: CurrentAuthenticityReport,
  history: readonly AuthenticityHistoryReport[],
): readonly AuthenticityHistoryReport[] {
  const currentReceivedAt = Date.parse(input.receivedAt);
  const cutoff = currentReceivedAt - 90 * 86_400_000;
  const reporterDomain = emailDomain(input.reporterEmail);
  const policyDomain = normalizeDomain(input.policyDomain);
  if (!Number.isFinite(currentReceivedAt) || reporterDomain === null) return [];

  const seen = new Set<string>();
  const currentIdentity = reportIdentity(input);
  return history
    .filter((report) => {
      const receivedAt = Date.parse(report.receivedAt);
      return (
        isEligibleBaselineProvenance(report.provenance) &&
        report.effectiveDisposition === "include" &&
        emailDomain(report.reporterEmail) === reporterDomain &&
        normalizeDomain(report.policyDomain) === policyDomain &&
        Number.isFinite(receivedAt) &&
        receivedAt >= cutoff &&
        receivedAt < currentReceivedAt &&
        reportIdentity(report) !== currentIdentity
      );
    })
    .sort((left, right) => Date.parse(right.receivedAt) - Date.parse(left.receivedAt))
    .filter((report) => {
      const identity = reportIdentity(report);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    .slice(0, 30);
}

function isEligibleBaselineProvenance(provenance: ReportAuthenticationProvenance | null): boolean {
  if (provenance?.source === "operator-upload") return true;
  return (
    provenance?.source === "arc-sealed-receipt" &&
    provenance.sourceEventId !== null &&
    provenance.sourceEventId.trim() !== ""
  );
}

function reportIdentity(
  report:
    | CurrentAuthenticityReport
    | Pick<
        AuthenticityHistoryReport,
        "reportType" | "reporterEmail" | "externalReportId" | "periodStart" | "periodEnd"
      >,
): string {
  return [
    report.reportType,
    normalizeEmail(report.reporterEmail),
    report.externalReportId,
    report.periodStart,
    report.periodEnd,
  ].join("\u0000");
}

function emailDomain(value: string): string | null {
  const normalized = normalizeEmail(value);
  const separator = normalized.lastIndexOf("@");
  if (separator <= 0 || separator !== normalized.indexOf("@")) return null;
  const domain = normalizeDomain(normalized.slice(separator + 1));
  return domain.length === 0 ? null : domain;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeDomain(value: string): string {
  const normalized = value.trim().toLowerCase();
  let end = normalized.length;
  while (end > 0 && normalized.charCodeAt(end - 1) === 0x2e) {
    end -= 1;
  }
  return normalized.slice(0, end);
}
