import type {
  ParseResult,
  ParseWarning,
  SchemaGeneration,
} from '../../shared/types';

export type { ParseResult, ParseWarning, SchemaGeneration };

export interface ParsedReportMetadata {
  orgName: string | null;
  email: string | null;
  extraContactInfo: string | null;
  reportId: string | null;
  dateRange: {
    begin: number | null;
    end: number | null;
  };
  errors: string[];
  generator: string | null;
}

export interface ParsedPolicyPublished {
  domain: string | null;
  discoveryMethod: string | null;
  p: string | null;
  sp: string | null;
  np: string | null;
  psd: string | null;
  fo: string | null;
  adkim: string | null;
  aspf: string | null;
  testing: string | null;
  pct: number | null;
}

export interface ParsedPolicyReason {
  type: string | null;
  comment: string | null;
}

export interface ParsedPolicyEvaluated {
  disposition: string | null;
  dkim: string | null;
  spf: string | null;
  reasons: ParsedPolicyReason[];
}

export interface ParsedAggregateRow {
  sourceIp: string | null;
  count: number | null;
  policyEvaluated: ParsedPolicyEvaluated;
}

export interface ParsedIdentifiers {
  headerFrom: string | null;
  envelopeFrom: string | null;
  envelopeTo: string | null;
}

export interface ParsedDkimAuthResult {
  domain: string | null;
  selector: string | null;
  result: string | null;
  humanResult: string | null;
}

export interface ParsedSpfAuthResult {
  domain: string | null;
  scope: string | null;
  result: string | null;
  humanResult: string | null;
}

export interface ParsedAuthResults {
  dkim: ParsedDkimAuthResult[];
  spf: ParsedSpfAuthResult[];
}

export interface ParsedAggregateRecord {
  row: ParsedAggregateRow;
  identifiers: ParsedIdentifiers;
  authResults: ParsedAuthResults;
}

export interface ParsedAggregateReport {
  version: string | null;
  reportMetadata: ParsedReportMetadata;
  policyPublished: ParsedPolicyPublished;
  records: ParsedAggregateRecord[];
}

export type AggregateParseResult = ParseResult<ParsedAggregateReport>;
