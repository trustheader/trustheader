export {
  DMARC_CURRENT_NAMESPACE,
  KNOWN_POLICY_REASON_TYPES,
  parseAggregateReport,
  parseAggregateReportStream,
} from "./aggregate";
export {
  parseFailureReport,
  parseFailureReportMessage,
  parseFailureReportPayload,
} from "./failure";
export type {
  FailureParseResult,
  ParsedFailureFeedback,
  ParsedFailureOriginal,
  ParsedFailureReport,
  ParsedFailureSpfDns,
} from "./failure";
export type {
  AggregateParseResult,
  ParsedAggregateRecord,
  ParsedAggregateReport,
  ParsedAggregateRow,
  ParsedAuthResults,
  ParsedDkimAuthResult,
  ParsedIdentifiers,
  ParsedPolicyEvaluated,
  ParsedPolicyReason,
  ParsedPolicyPublished,
  ParsedReportMetadata,
  ParsedSpfAuthResult,
} from "./types";
export * from "./tlsrpt";
