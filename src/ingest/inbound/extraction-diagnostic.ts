import {
  INBOUND_EXTRACTION_REJECTION_REASONS,
  type InboundExtractionDiagnosticReason,
} from "../../shared/inbound-extraction-reasons";

export { INBOUND_EXTRACTION_REJECTION_REASONS, type InboundExtractionDiagnosticReason };

/** A coarse, closed MIME media class. Subtypes and parameters never cross the boundary. */
export type InboundExtractionContentTypeClass =
  | "application"
  | "audio"
  | "image"
  | "message"
  | "multipart"
  | "text"
  | "video";

/** The wrapper shape observed while reading the bounded MIME prefix. */
export type InboundExtractionWrapperClassification =
  | "direct"
  | "multipart"
  | "multipart-message-rfc822";

/** Fixed size buckets for already-consumed bytes in the current part. */
export type InboundExtractionSizeBucket =
  | "zero"
  | "under-1kib"
  | "1-4kib"
  | "4-16kib"
  | "16-64kib"
  | "64kib-plus";

const discardSubReasons = [
  "deadline-exceeded",
  "read-timeout",
  "read-limit-exceeded",
  "line-limit-exceeded",
  "line-bytes-exceeded",
  "byte-limit-exceeded",
  "unclosed-boundary",
] as const;

export type InboundDiscardSubReason = (typeof discardSubReasons)[number];

/** Shape-only data attached to an extraction Error. The sub-reason refines the legacy counter key. */
export interface InboundExtractionDiagnostic {
  readonly reason: InboundExtractionDiagnosticReason;
  readonly discardSubReason?: InboundDiscardSubReason;
  readonly partOrdinal: number | null;
  readonly contentTypeClass: InboundExtractionContentTypeClass | null;
  readonly sizeBucket: InboundExtractionSizeBucket | null;
  readonly wrapperClassification: InboundExtractionWrapperClassification | null;
  readonly totalPartCount: number | null;
  readonly nestingDepth: number | null;
}

/** Parser phases accepted by the pure observer. */
export type InboundExtractionDiagnosticPhase = "outer" | "parts" | "part-headers" | "embedded";

export interface InboundExtractionDiagnosticLineContext {
  readonly phase?: InboundExtractionDiagnosticPhase;
  /** The parser's current boundary, inspected transiently and never retained. */
  readonly boundary?: string | null;
  readonly byteLength?: number;
}

/**
 * Internal state for the pure line reducer. The underscored values are counts
 * and closed flags only; no raw line, filename, boundary or header value is
 * retained. The public attachment is constructed field by field below.
 */
export interface InboundExtractionDiagnosticState {
  readonly partOrdinal: number | null;
  readonly contentTypeClass: InboundExtractionContentTypeClass | null;
  readonly sizeBucket: InboundExtractionSizeBucket | null;
  readonly wrapperClassification: InboundExtractionWrapperClassification | null;
  readonly totalPartCount: number | null;
  readonly nestingDepth: number | null;
  readonly _observedPartBytes: number;
  readonly _partCount: number;
  readonly _sawMultipart: boolean;
  readonly _closedBoundary: boolean;
}

const diagnosticAttachment = Symbol("inbound-extraction-diagnostic");
const maxObservedPartCount = 128;
const maxObservedNestingDepth = 16;
const utf8Encoder = new TextEncoder();

export function initialInboundExtractionDiagnosticState(): InboundExtractionDiagnosticState {
  return {
    partOrdinal: null,
    contentTypeClass: null,
    sizeBucket: null,
    wrapperClassification: null,
    totalPartCount: null,
    nestingDepth: null,
    _observedPartBytes: 0,
    _partCount: 0,
    _sawMultipart: false,
    _closedBoundary: false,
  };
}

/**
 * Observe one already-consumed MIME line. This is deliberately a total,
 * synchronous reducer. The input is inspected transiently and no raw value is
 * copied into the returned state.
 */
export function observeInboundExtractionLine(
  previous: InboundExtractionDiagnosticState,
  rawLine: string,
  context: InboundExtractionDiagnosticLineContext = {},
): InboundExtractionDiagnosticState {
  const state = validState(previous);
  if (typeof rawLine !== "string") return state;

  const lineBytes = (context.byteLength ?? utf8Encoder.encode(rawLine).byteLength) + 2;
  const contentType = contentTypeToken(rawLine, context.phase);
  const nextContentTypeClass =
    contentType === null ? state.contentTypeClass : contentTypeClass(contentType);
  const sawMultipart = state._sawMultipart || contentType?.startsWith("multipart/") === true;
  const nextNestingDepth = nestingDepthFor(state.nestingDepth, contentType, sawMultipart);
  const wrapperClassification = wrapperFor(state.wrapperClassification, contentType, sawMultipart);

  const boundary = boundaryKind(rawLine, context.phase, context.boundary);
  if (boundary === "open") {
    const partCount = Math.min(maxObservedPartCount, state._partCount + 1);
    const partOrdinal = partCount > 0 ? partCount : null;
    return freezeState({
      partOrdinal,
      contentTypeClass: null,
      sizeBucket: "zero",
      wrapperClassification: wrapperClassification ?? (sawMultipart ? "multipart" : null),
      totalPartCount: null,
      nestingDepth: nextNestingDepth,
      _observedPartBytes: 0,
      _partCount: partCount,
      _sawMultipart: sawMultipart,
      _closedBoundary: false,
    });
  }

  if (boundary === "close") {
    return freezeState({
      partOrdinal: state.partOrdinal,
      contentTypeClass: nextContentTypeClass,
      sizeBucket: state.sizeBucket,
      wrapperClassification: wrapperClassification ?? (sawMultipart ? "multipart" : null),
      totalPartCount: state._partCount > 0 ? state._partCount : null,
      nestingDepth: nextNestingDepth,
      _observedPartBytes: state._observedPartBytes,
      _partCount: state._partCount,
      _sawMultipart: sawMultipart,
      _closedBoundary: true,
    });
  }

  const observedPartBytes = boundedAdd(state._observedPartBytes, lineBytes);
  return freezeState({
    partOrdinal: state.partOrdinal,
    contentTypeClass: nextContentTypeClass,
    sizeBucket: state.partOrdinal === null ? null : sizeBucketFor(observedPartBytes),
    wrapperClassification: wrapperClassification ?? (sawMultipart ? "multipart" : null),
    totalPartCount: state.totalPartCount,
    nestingDepth: nextNestingDepth,
    _observedPartBytes: observedPartBytes,
    _partCount: state._partCount,
    _sawMultipart: sawMultipart,
    _closedBoundary: state._closedBoundary,
  });
}

/** Count-only body observation. No body byte or boundary candidate enters this reducer. */
export function observeInboundExtractionBodyBytes(
  state: InboundExtractionDiagnosticState,
  bytes: number,
): InboundExtractionDiagnosticState {
  const observed = boundedAdd(state._observedPartBytes, bytes);
  return freezeState({
    ...state,
    _observedPartBytes: observed,
    sizeBucket: state.partOrdinal === null ? null : sizeBucketFor(observed),
  });
}

/**
 * Convert observer state plus an existing extraction Error into the closed
 * attachment shape. Unknown errors return null and remain entirely unobserved.
 */
export function diagnosticForError(
  error: unknown,
  state: InboundExtractionDiagnosticState,
  discardSubReason?: InboundDiscardSubReason,
): InboundExtractionDiagnostic | null {
  const reason = extractionReason(error);
  if (reason === null) return null;
  const current = validState(state);
  return Object.freeze({
    reason,
    ...(discardSubReason === undefined ? {} : { discardSubReason }),
    partOrdinal: safeOrdinal(current.partOrdinal),
    contentTypeClass: current.contentTypeClass,
    sizeBucket: current.sizeBucket,
    wrapperClassification: current.wrapperClassification,
    // An early rejection has not observed future MIME boundaries. Keep the
    // count null even when an already-seen boundary supplied the current part.
    totalPartCount: current._closedBoundary ? safeOrdinal(current.totalPartCount) : null,
    nestingDepth: safeDepth(current.nestingDepth),
  });
}

/** Attach the diagnostic without changing the Error's identity or enumerable shape. */
export function attachInboundExtractionDiagnostic(
  error: unknown,
  diagnostic: InboundExtractionDiagnostic | null,
): unknown {
  if (diagnostic === null || !isObjectLike(error)) return error;
  try {
    Object.defineProperty(error, diagnosticAttachment, {
      configurable: false,
      enumerable: false,
      value: diagnostic,
      writable: false,
    });
  } catch {
    // A frozen foreign Error cannot carry the optional diagnostic. The caller
    // must still rethrow the exact original object.
  }
  return error;
}

/** Read the non-enumerable closed diagnostic, if one was attached by the extractor. */
export function readInboundExtractionDiagnostic(
  error: unknown,
): InboundExtractionDiagnostic | null {
  if (!isObjectLike(error)) return null;
  const candidate = (error as Record<PropertyKey, unknown>)[diagnosticAttachment];
  return isInboundExtractionDiagnostic(candidate) ? candidate : null;
}

export function isInboundExtractionDiagnosticReason(
  value: unknown,
): value is InboundExtractionDiagnosticReason {
  return (
    typeof value === "string" &&
    INBOUND_EXTRACTION_REJECTION_REASONS.includes(value as InboundExtractionDiagnosticReason)
  );
}

function extractionReason(error: unknown): InboundExtractionDiagnosticReason | null {
  if (!isObjectLike(error)) return null;
  const code = (error as Record<PropertyKey, unknown>).code;
  if (code === "cardinality-budget-exceeded") return code;
  if (!(error instanceof Error)) return null;
  return isInboundExtractionDiagnosticReason(error.message) ? error.message : null;
}

function isInboundExtractionDiagnostic(value: unknown): value is InboundExtractionDiagnostic {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<InboundExtractionDiagnostic>;
  return (
    isInboundExtractionDiagnosticReason(candidate.reason) &&
    (candidate.discardSubReason === undefined ||
      discardSubReasons.includes(candidate.discardSubReason)) &&
    nullableSafeOrdinal(candidate.partOrdinal) &&
    nullableContentTypeClass(candidate.contentTypeClass) &&
    nullableSizeBucket(candidate.sizeBucket) &&
    nullableWrapperClassification(candidate.wrapperClassification) &&
    nullableSafeOrdinal(candidate.totalPartCount) &&
    nullableSafeDepth(candidate.nestingDepth)
  );
}

function contentTypeToken(
  rawLine: string,
  phase: InboundExtractionDiagnosticPhase | undefined,
): string | null {
  if (phase !== "outer" && phase !== "part-headers" && phase !== "embedded") return null;
  const match = /^content-type\s*:\s*([^;\s]+)/iu.exec(rawLine);
  return match?.[1]?.toLowerCase() ?? null;
}

function contentTypeClass(value: string): InboundExtractionContentTypeClass | null {
  if (value === "message/rfc822" || value.startsWith("message/")) return "message";
  if (value.startsWith("multipart/")) return "multipart";
  if (value.startsWith("application/")) return "application";
  if (value.startsWith("audio/")) return "audio";
  if (value.startsWith("image/")) return "image";
  if (value.startsWith("text/")) return "text";
  if (value.startsWith("video/")) return "video";
  return null;
}

function wrapperFor(
  previous: InboundExtractionWrapperClassification | null,
  contentType: string | null,
  sawMultipart: boolean,
): InboundExtractionWrapperClassification | null {
  if (contentType === "message/rfc822") return "multipart-message-rfc822";
  if (previous === "multipart-message-rfc822") return previous;
  if (sawMultipart || contentType?.startsWith("multipart/") === true) return "multipart";
  return previous;
}

function nestingDepthFor(
  previous: number | null,
  contentType: string | null,
  sawMultipart: boolean,
): number | null {
  const current = previous ?? 0;
  if (contentType === "message/rfc822")
    return Math.min(maxObservedNestingDepth, Math.max(2, current));
  if (contentType?.startsWith("multipart/") === true || sawMultipart) {
    return Math.min(maxObservedNestingDepth, Math.max(1, current));
  }
  return previous;
}

function boundaryKind(
  rawLine: string,
  phase: InboundExtractionDiagnosticPhase | undefined,
  boundary: string | null | undefined,
): "open" | "close" | null {
  if (phase !== "parts" || typeof boundary !== "string" || boundary === "") return null;
  // Compare against the parser's actual boundary. The value is inspected
  // transiently and is never retained or returned by the reducer.
  if (rawLine === `--${boundary}--`) return "close";
  if (rawLine === `--${boundary}`) return "open";
  return null;
}

function sizeBucketFor(bytes: number): InboundExtractionSizeBucket {
  if (bytes <= 0) return "zero";
  if (bytes < 1_024) return "under-1kib";
  if (bytes < 4_096) return "1-4kib";
  if (bytes < 16_384) return "4-16kib";
  if (bytes < 65_536) return "16-64kib";
  return "64kib-plus";
}

function boundedAdd(left: number, right: number): number {
  const sum = left + right;
  return Number.isSafeInteger(sum) ? Math.min(sum, 65_536) : 65_536;
}

function freezeState(state: InboundExtractionDiagnosticState): InboundExtractionDiagnosticState {
  return Object.freeze(state);
}

function validState(value: InboundExtractionDiagnosticState): InboundExtractionDiagnosticState {
  if (value === null || typeof value !== "object") return initialInboundExtractionDiagnosticState();
  return value;
}

function isObjectLike(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function safeOrdinal(value: number | null): number | null {
  return nullableSafeOrdinal(value) ? value : null;
}

function nullableSafeOrdinal(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= maxObservedPartCount)
  );
}

function safeDepth(value: number | null): number | null {
  return nullableSafeDepth(value) ? value : null;
}

function nullableSafeDepth(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= maxObservedNestingDepth)
  );
}

function nullableContentTypeClass(
  value: unknown,
): value is InboundExtractionContentTypeClass | null {
  return (
    value === null ||
    value === "application" ||
    value === "audio" ||
    value === "image" ||
    value === "message" ||
    value === "multipart" ||
    value === "text" ||
    value === "video"
  );
}

function nullableSizeBucket(value: unknown): value is InboundExtractionSizeBucket | null {
  return (
    value === null ||
    value === "zero" ||
    value === "under-1kib" ||
    value === "1-4kib" ||
    value === "4-16kib" ||
    value === "16-64kib" ||
    value === "64kib-plus"
  );
}

function nullableWrapperClassification(
  value: unknown,
): value is InboundExtractionWrapperClassification | null {
  return (
    value === null ||
    value === "direct" ||
    value === "multipart" ||
    value === "multipart-message-rfc822"
  );
}
