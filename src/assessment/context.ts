import type { AssessmentContext } from '../shared/types';
import type { Resolver } from '../shared/resolver';

/**
 * Internal runtime inputs for check implementations. The public Check seam
 * deliberately remains AssessmentContext = unknown; every check narrows it
 * through this module before use.
 */
export interface AssessmentExecutionContext {
  readonly domain: string;
  readonly resolver: Resolver;
  readonly fetcher?: typeof fetch;
  readonly now?: number;
  readonly reportVolume?: number;
  readonly intentionallyNonSending?: boolean;
  readonly dnssecExpiryWarningMs?: number;
  readonly certificateExpiryWarningMs?: number;
  readonly knownDkimSelectors?: readonly string[];
  readonly reportingDomain?: string;
}

export class AssessmentContextError extends Error {
  constructor() {
    super('Assessment context is missing or invalid');
    this.name = 'AssessmentContextError';
  }
}

export function narrowAssessmentContext(
  value: AssessmentContext,
): AssessmentExecutionContext {
  if (!isRecord(value)) {
    throw new AssessmentContextError();
  }

  const {
    domain,
    resolver,
    fetcher,
    now,
    reportVolume,
    intentionallyNonSending,
    dnssecExpiryWarningMs,
    certificateExpiryWarningMs,
    knownDkimSelectors,
    reportingDomain,
  } = value;

  if (
    !isDomain(domain) ||
    !isResolver(resolver) ||
    (fetcher !== undefined && !isFetcher(fetcher)) ||
    (now !== undefined && !isNonNegativeFiniteNumber(now)) ||
    (reportVolume !== undefined && !isNonNegativeSafeInteger(reportVolume)) ||
    (intentionallyNonSending !== undefined &&
      typeof intentionallyNonSending !== 'boolean') ||
    (dnssecExpiryWarningMs !== undefined &&
      !isNonNegativeFiniteNumber(dnssecExpiryWarningMs)) ||
    (certificateExpiryWarningMs !== undefined &&
      !isNonNegativeFiniteNumber(certificateExpiryWarningMs)) ||
    (knownDkimSelectors !== undefined &&
      (!Array.isArray(knownDkimSelectors) ||
        !knownDkimSelectors.every(isNonEmptyString))) ||
    (reportingDomain !== undefined && !isDomain(reportingDomain))
  ) {
    throw new AssessmentContextError();
  }

  return Object.freeze({
    domain,
    resolver,
    ...(fetcher === undefined ? {} : { fetcher }),
    ...(now === undefined ? {} : { now }),
    ...(reportVolume === undefined ? {} : { reportVolume }),
    ...(intentionallyNonSending === undefined
      ? {}
      : { intentionallyNonSending }),
    ...(dnssecExpiryWarningMs === undefined ? {} : { dnssecExpiryWarningMs }),
    ...(certificateExpiryWarningMs === undefined
      ? {}
      : { certificateExpiryWarningMs }),
    ...(knownDkimSelectors === undefined
      ? {}
      : { knownDkimSelectors: Object.freeze([...knownDkimSelectors]) }),
    ...(reportingDomain === undefined ? {} : { reportingDomain }),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isResolver(value: unknown): value is Resolver {
  return isRecord(value) && typeof value.query === 'function';
}

function isFetcher(value: unknown): value is typeof fetch {
  return typeof value === 'function';
}

function isDomain(value: unknown): value is string {
  return (
    isNonEmptyString(value) &&
    value.length <= 253 &&
    !/\s/.test(value) &&
    !value.includes('..')
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}
