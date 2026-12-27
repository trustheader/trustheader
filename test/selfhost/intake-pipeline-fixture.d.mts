import type { DecodedMessage } from "../../src/ingest/decode/index";
import type { IngestMessage } from "../../src/shared/types";

export const TEST_REPORTING_DOMAIN: string;
export const TEST_REPORT_TOKEN: string;
export const TEST_REPORT_ADDRESS: string;
export const TEST_INTAKE_TOKEN: string;

export function buildDmarcAggregateEmail(options?: {
  reportId?: string;
  from?: string;
  to?: string;
  extraHeaders?: readonly string[];
}): Uint8Array;

export function buildAdversarialEmail(fixtureId: string, options?: { to?: string }): Uint8Array;

export interface LocalIntakeServer {
  readonly url: string;
  readonly intakeToken: string;
  readonly archived: Map<string, Uint8Array>;
  readonly queued: IngestMessage[];
  readonly decoded: {
    readonly r2Key: string;
    readonly envelopeFrom: string;
    readonly envelopeTo: string;
    readonly rawBytes: Uint8Array;
    readonly result: DecodedMessage;
  }[];
  setRateLimitAllow(fn: () => boolean): void;
  setFailNextRequests(count: number): void;
  close(): Promise<void>;
}

export function startLocalIntakeServer(options?: {
  intakeToken?: string;
  reportingDomain?: string;
  maxRawReportBytes?: number;
  maxDecompressedBytes?: number;
  rateLimitAllow?: () => boolean;
  failNextRequests?: number;
}): Promise<LocalIntakeServer>;
