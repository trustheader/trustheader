export type AuthenticitySignal = "supporting" | "concerning" | "unknown";
export type SenderAuthenticationResult = "pass" | "fail" | "unknown";

export interface ReportAuthenticitySignals {
  readonly senderAuthentication: SenderAuthenticationResult;
  readonly reporterDomainMatch: AuthenticitySignal;
  readonly reporterIdentityConsistency: AuthenticitySignal;
  readonly reportPeriodPlausibility: AuthenticitySignal;
  readonly reportVolumePlausibility: AuthenticitySignal;
}

export interface AuthenticityReason {
  readonly code: string;
  readonly signal: AuthenticitySignal;
  readonly detail: string;
}

export interface ReportAuthenticityAssessment {
  readonly confidenceScore: number;
  readonly flagged: boolean;
  readonly excludeFromAnalyticsByDefault: boolean;
  readonly reasons: readonly AuthenticityReason[];
  readonly limitation: string;
}

export function assessReportAuthenticity(
  signals: ReportAuthenticitySignals,
): ReportAuthenticityAssessment {
  const senderFailed = signals.senderAuthentication === "fail";
  const senderSignal: AuthenticitySignal =
    signals.senderAuthentication === "pass"
      ? "supporting"
      : senderFailed
        ? "concerning"
        : "unknown";
  const reasons: AuthenticityReason[] = [
    reason(
      senderSignal,
      "sender-authentication-passed",
      "sender-authentication-failed",
      "sender-authentication-unavailable",
      "The envelope sender passed basic authentication.",
      "The envelope sender failed basic authentication.",
      "A trusted basic sender-authentication result is unavailable.",
    ),
    reason(
      signals.reporterDomainMatch,
      "reporter-domain-matched",
      "reporter-domain-mismatch",
      "reporter-domain-unavailable",
      "The claimed reporter domain matches the envelope sender.",
      "The claimed reporter domain does not match the envelope sender.",
      "Reporter-domain matching could not be assessed.",
    ),
    reason(
      signals.reporterIdentityConsistency,
      "reporter-identity-consistent",
      "reporter-identity-inconsistent",
      "reporter-identity-new",
      "The reporter identity is consistent with prior reports.",
      "The reporter identity differs from prior reports.",
      "No prior reporter identity is available for comparison.",
    ),
    reason(
      signals.reportPeriodPlausibility,
      "report-period-plausible",
      "report-period-implausible",
      "report-period-unavailable",
      "The report period is plausible.",
      "The report period is implausible.",
      "Report-period plausibility could not be assessed.",
    ),
    reason(
      signals.reportVolumePlausibility,
      "report-volume-plausible",
      "report-volume-implausible",
      "report-volume-unavailable",
      "The report volume is plausible against history.",
      "The report volume is implausible against history.",
      "Report-volume plausibility could not be assessed.",
    ),
  ];
  const weights = [40, 20, 20, 10, 10] as const;
  const confidenceScore = reasons.reduce((score, item, index) => {
    const weight = weights[index] ?? 0;
    if (item.signal === "supporting") return score + weight;
    if (item.signal === "unknown") return score + weight / 2;
    return score;
  }, 0);
  return {
    confidenceScore,
    flagged: senderFailed || confidenceScore < 70,
    excludeFromAnalyticsByDefault: senderFailed,
    reasons,
    limitation:
      "These signals raise the cost of report forgery but cannot prove that a report is genuine.",
  };
}

function reason(
  signal: AuthenticitySignal,
  supportingCode: string,
  concerningCode: string,
  unknownCode: string,
  supportingDetail: string,
  concerningDetail: string,
  unknownDetail: string,
): AuthenticityReason {
  if (signal === "supporting") {
    return { code: supportingCode, signal, detail: supportingDetail };
  }
  if (signal === "concerning") {
    return { code: concerningCode, signal, detail: concerningDetail };
  }
  return { code: unknownCode, signal, detail: unknownDetail };
}
