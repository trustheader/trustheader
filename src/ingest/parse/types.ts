import type { ParseResult, ParseWarning, SchemaGeneration } from "../../shared/types";
import type { ParsedBimiReporting } from "./bimi-reporting";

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

/**
 * An RFC 9990 extension element preserved without assigning it product
 * semantics.  Extension content is sender-controlled, so it remains bounded
 * by the normal XML depth, text and receipt-cardinality limits.
 */
export interface ParsedAggregateExtension {
  local: string;
  namespace: string;
  attributes: Record<string, string>;
  text: string | null;
  children: ParsedAggregateExtension[];
}

export interface ParsedAggregateRecord {
  row: ParsedAggregateRow;
  identifiers: ParsedIdentifiers;
  authResults: ParsedAuthResults;
  /** RFC 9990 namespaced extension elements appended to this record. */
  extensions?: ParsedAggregateExtension[];
}

export interface ParsedAggregateReport {
  version: string | null;
  reportMetadata: ParsedReportMetadata;
  policyPublished: ParsedPolicyPublished;
  records: ParsedAggregateRecord[];
  /** RFC 9990 namespaced elements inside the file-level extension container. */
  extensions?: ParsedAggregateExtension[];
  /** Typed projection of draft-adams-bimi-reporting-11 when present. */
  bimiReporting?: ParsedBimiReporting;
}

export type AggregateParseResult = ParseResult<ParsedAggregateReport>;
