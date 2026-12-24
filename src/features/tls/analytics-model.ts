export interface TlsRptAnalyticsQuery {
  readonly policyDomain: string;
  readonly receivedSince: string;
}

export interface TlsRptSessionTotals {
  readonly successfulSessions: number;
  readonly failedSessions: number;
}

export interface TlsRptTimePoint extends TlsRptSessionTotals {
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly policyMxTargets: readonly string[];
  readonly successRate?: number | null;
  readonly saturated?: boolean;
}

export interface TlsRptFailureType {
  readonly resultType: string;
  readonly failedSessions: number;
  readonly explanation: string;
  readonly registered: boolean;
}

export interface TlsRptFailingMxHost {
  readonly rank: number;
  readonly mxHost: string;
  readonly failedSessions: number;
}

export interface TlsRptReporterCoverage extends TlsRptSessionTotals {
  readonly reporter: string;
  readonly reportCount: number;
  readonly firstPeriodStart: number;
  readonly lastPeriodEnd: number;
}

export interface TlsRptAnalytics {
  readonly policyDomain: string;
  readonly receivedSince: string;
  readonly totals: TlsRptSessionTotals;
  readonly timeSeries: readonly TlsRptTimePoint[];
  readonly failureTypes: readonly TlsRptFailureType[];
  readonly failingMxHosts: readonly TlsRptFailingMxHost[];
  readonly reporters: readonly TlsRptReporterCoverage[];
  readonly truncated?: boolean;
  readonly saturated?: boolean;
}

export interface TlsRptAnalyticsRepository {
  getDomainAnalytics(tenantId: string, query: TlsRptAnalyticsQuery): Promise<TlsRptAnalytics>;
}
