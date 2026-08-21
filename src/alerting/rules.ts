import type { AlertEvaluationSignal } from './evaluation';

export interface ReporterPeriod {
  readonly reporters: readonly ReporterMeasurement[];
}

export interface ReporterMeasurement {
  readonly reporterKey: string;
  readonly alignedMessages: number;
  readonly evaluatedMessages: number;
}

export interface ComplianceRegressionInput {
  readonly baseline: ReporterPeriod | null;
  readonly comparison: ReporterPeriod | null;
  readonly previousAssessmentScore: number | null;
  readonly currentAssessmentScore: number | null;
  readonly responsibleSources: readonly string[];
  readonly responsibleFindings: readonly string[];
  readonly minimumDropPercentagePoints: number;
  readonly minimumComparedMessages: number;
}

export function detectComplianceOrPostureRegression(
  input: ComplianceRegressionInput,
): AlertEvaluationSignal | null {
  const assessment = assessmentRegression(input);
  const compliance = complianceRegression(input);
  if (assessment === null) return compliance;
  if (compliance === null) return assessment;
  return assessment.value >= compliance.value ? assessment : compliance;
}

function complianceRegression(
  input: ComplianceRegressionInput,
): AlertEvaluationSignal | null {
  if (input.baseline === null || input.comparison === null) return null;
  const baseline = validatedReporters(input.baseline.reporters);
  const comparison = validatedReporters(input.comparison.reporters);
  const comparisonKeys = new Set(
    comparison.map((reporter) => reporter.reporterKey),
  );
  const baselineKeys = new Set(
    baseline.map((reporter) => reporter.reporterKey),
  );
  const sharedKeys = new Set(
    [...baselineKeys].filter((reporter) => comparisonKeys.has(reporter)),
  );
  const comparableBaseline = sumReporters(
    baseline.filter((reporter) => sharedKeys.has(reporter.reporterKey)),
  );
  const comparableCurrent = sumReporters(
    comparison.filter((reporter) => sharedKeys.has(reporter.reporterKey)),
  );
  if (
    comparableBaseline.evaluated === 0 ||
    comparableCurrent.evaluated === 0 ||
    comparableBaseline.evaluated < input.minimumComparedMessages ||
    comparableCurrent.evaluated < input.minimumComparedMessages
  ) {
    return null;
  }
  const baselineRate =
    comparableBaseline.aligned / comparableBaseline.evaluated;
  const currentRate = comparableCurrent.aligned / comparableCurrent.evaluated;
  const drop = (baselineRate - currentRate) * 100;
  if (
    drop < input.minimumDropPercentagePoints ||
    twoProportionZ(
      comparableBaseline.aligned,
      comparableBaseline.evaluated,
      comparableCurrent.aligned,
      comparableCurrent.evaluated,
    ) < 1.96
  ) {
    return null;
  }
  return {
    value: rounded(drop),
    eventType: 'aligned-pass-rate-regression',
    severity: 'critical',
    detail: JSON.stringify({
      baselineAlignedPercent: rounded(baselineRate * 100),
      comparisonAlignedPercent: rounded(currentRate * 100),
      reporterCoverageChanged:
        sharedKeys.size !== baselineKeys.size ||
        sharedKeys.size !== comparisonKeys.size,
      responsibleSources: input.responsibleSources,
    }),
  };
}

function assessmentRegression(
  input: ComplianceRegressionInput,
): AlertEvaluationSignal | null {
  if (
    input.previousAssessmentScore === null ||
    input.currentAssessmentScore === null
  ) {
    return null;
  }
  const drop = input.previousAssessmentScore - input.currentAssessmentScore;
  if (drop < input.minimumDropPercentagePoints) return null;
  return {
    value: rounded(drop),
    eventType: 'assessment-score-regression',
    severity: 'critical',
    detail: JSON.stringify({
      previousScore: input.previousAssessmentScore,
      currentScore: input.currentAssessmentScore,
      responsibleFindings: input.responsibleFindings,
    }),
  };
}

export interface FailureRateMeasurement {
  readonly failedMessages: number;
  readonly evaluatedMessages: number;
}

export interface TlsFailureMeasurement {
  readonly resultType: string;
  readonly failedSessions: number;
  readonly mxHost: string | null;
}

export interface FailureSpikeInput {
  readonly baseline: readonly FailureRateMeasurement[];
  readonly comparison: FailureRateMeasurement | null;
  readonly tlsFailures: readonly TlsFailureMeasurement[];
  readonly tlsReportingSenders?: number | null;
  readonly responsibleSources: readonly string[];
  readonly minimumBaselineDays: number;
  readonly minimumSpikePercentagePoints: number;
  readonly minimumComparedMessages: number;
}

export function detectFailureSpikeOrTlsIssue(
  input: FailureSpikeInput,
): AlertEvaluationSignal | null {
  const tls = tlsFailure(input.tlsFailures, input.tlsReportingSenders);
  if (tls?.severity === 'critical') return tls;
  const spike = authenticationSpike(input);
  return spike ?? tls;
}

function authenticationSpike(
  input: FailureSpikeInput,
): AlertEvaluationSignal | null {
  if (
    input.comparison === null ||
    input.baseline.length < input.minimumBaselineDays
  ) {
    return null;
  }
  const baseline = input.baseline.reduce(
    (total, measurement) => {
      validFailureMeasurement(measurement);
      return {
        failed: total.failed + measurement.failedMessages,
        evaluated: total.evaluated + measurement.evaluatedMessages,
      };
    },
    { failed: 0, evaluated: 0 },
  );
  validFailureMeasurement(input.comparison);
  if (
    baseline.evaluated === 0 ||
    input.comparison.evaluatedMessages === 0 ||
    baseline.evaluated < input.minimumComparedMessages ||
    input.comparison.evaluatedMessages < input.minimumComparedMessages
  ) {
    return null;
  }
  const baselineRate = baseline.failed / baseline.evaluated;
  const currentRate =
    input.comparison.failedMessages / input.comparison.evaluatedMessages;
  const increase = (currentRate - baselineRate) * 100;
  if (
    increase < input.minimumSpikePercentagePoints ||
    twoProportionZ(
      input.comparison.failedMessages,
      input.comparison.evaluatedMessages,
      baseline.failed,
      baseline.evaluated,
    ) < 1.96
  ) {
    return null;
  }
  return {
    value: rounded(increase),
    eventType: 'authentication-failure-spike',
    severity: 'warn',
    detail: JSON.stringify({
      baselineFailurePercent: rounded(baselineRate * 100),
      comparisonFailurePercent: rounded(currentRate * 100),
      multiplier:
        baselineRate === 0 ? null : rounded(currentRate / baselineRate),
      mechanism: 'Authentication',
      baselineDays: input.baseline.length,
      responsibleSources: input.responsibleSources,
    }),
  };
}

function tlsFailure(
  failures: readonly TlsFailureMeasurement[],
  reportingSenders: number | null | undefined,
): AlertEvaluationSignal | null {
  const present = failures.filter((failure) => {
    if (
      !Number.isSafeInteger(failure.failedSessions) ||
      failure.failedSessions < 0
    ) {
      throw new Error('TLS failure count is invalid');
    }
    return failure.failedSessions > 0;
  });
  if (present.length === 0) return null;
  const expired = present.filter(
    (failure) => failure.resultType === 'certificate-expired',
  );
  const selected = expired.length === 0 ? present : expired;
  return {
    value: selected.reduce(
      (total, failure) => total + failure.failedSessions,
      0,
    ),
    eventType:
      expired.length === 0 ? 'tls-delivery-failure' : 'tls-certificate-expired',
    severity: expired.length === 0 ? 'warn' : 'critical',
    detail: JSON.stringify({
      resultTypes: [...new Set(selected.map((failure) => failure.resultType))],
      mxHosts: [
        ...new Set(
          selected.flatMap((failure) =>
            failure.mxHost === null ? [] : [failure.mxHost],
          ),
        ),
      ],
      failedSessions: selected.reduce(
        (total, failure) => total + failure.failedSessions,
        0,
      ),
      reportingSenders: reportingSenders ?? null,
    }),
  };
}

function validatedReporters(
  reporters: readonly ReporterMeasurement[],
): readonly ReporterMeasurement[] {
  const seen = new Set<string>();
  for (const reporter of reporters) {
    if (
      reporter.reporterKey.trim() === '' ||
      seen.has(reporter.reporterKey) ||
      !Number.isSafeInteger(reporter.alignedMessages) ||
      !Number.isSafeInteger(reporter.evaluatedMessages) ||
      reporter.alignedMessages < 0 ||
      reporter.evaluatedMessages < reporter.alignedMessages
    ) {
      throw new Error('reporter comparison input is invalid');
    }
    seen.add(reporter.reporterKey);
  }
  return reporters;
}

function sumReporters(reporters: readonly ReporterMeasurement[]) {
  return reporters.reduce(
    (total, reporter) => ({
      aligned: total.aligned + reporter.alignedMessages,
      evaluated: total.evaluated + reporter.evaluatedMessages,
    }),
    { aligned: 0, evaluated: 0 },
  );
}

function validFailureMeasurement(measurement: FailureRateMeasurement): void {
  if (
    !Number.isSafeInteger(measurement.failedMessages) ||
    !Number.isSafeInteger(measurement.evaluatedMessages) ||
    measurement.failedMessages < 0 ||
    measurement.evaluatedMessages < measurement.failedMessages
  ) {
    throw new Error('failure-rate input is invalid');
  }
}

function twoProportionZ(
  firstSuccess: number,
  firstTotal: number,
  secondSuccess: number,
  secondTotal: number,
): number {
  if (firstTotal === 0 || secondTotal === 0) return 0;
  const pooled = (firstSuccess + secondSuccess) / (firstTotal + secondTotal);
  const standardError = Math.sqrt(
    pooled * (1 - pooled) * (1 / firstTotal + 1 / secondTotal),
  );
  if (standardError === 0)
    return firstSuccess / firstTotal === secondSuccess / secondTotal
      ? 0
      : Infinity;
  return (
    Math.abs(firstSuccess / firstTotal - secondSuccess / secondTotal) /
    standardError
  );
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}
