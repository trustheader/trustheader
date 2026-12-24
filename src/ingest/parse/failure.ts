import PostalMime, { type Attachment, type Email } from "postal-mime";
import { formatIpv6, parseIpv6 } from "../../shared/ip";
import type { FailureReportRecord } from "../../shared/types";
import { pushBenignParseWarning, ReceiptIngestBudget, ReceiptIngestBudgetError } from "../budget";
import { type ByteSource, decodeUtf8, toUint8Array } from "../decode/bytes";
import { DEFAULT_MAX_COMPRESSED_BYTES } from "../decode/limits";
import type { ParseWarning } from "./types";

/**
 * RFC 9991 failure reports are MIME messages, not XML payloads.  The caller
 * must invoke this parser only after the ingest decoder has applied its
 * decompressed-size and container-depth hardening.
 */
export const MAX_FAILURE_MESSAGE_BYTES = DEFAULT_MAX_COMPRESSED_BYTES;
const MAX_FEEDBACK_BODY_BYTES = 1 * 1024 * 1024;
const MAX_FEEDBACK_FIELD_LENGTH = 256 * 1024;
const MAX_FEEDBACK_FIELDS = 1024;
const MAX_MIME_NESTING_DEPTH = 32;
const MAX_MIME_HEADERS_SIZE = 256 * 1024;
const MAX_ARRIVAL_DATE_LENGTH = 128;
const MAX_ENVELOPE_ID_LENGTH = 256;
const MAX_SPF_DNS_LENGTH = 2048;
const SIGNATURE_MIME_TYPES = new Set([
  "application/pkcs7-signature",
  "application/x-pkcs7-signature",
  "application/pgp-signature",
]);

const REQUIRED_FIELDS = ["feedback-type", "user-agent", "version", "auth-failure"] as const;

const CONDITIONAL_RFC9991_FIELDS = [
  "dkim-domain",
  "dkim-identity",
  "dkim-selector",
  "spf-dns",
] as const;

const ONCE_FIELDS = new Set([
  "feedback-type",
  "user-agent",
  "version",
  "original-envelope-id",
  "original-mail-from",
  "arrival-date",
  "received-date",
  "reporting-mta",
  "source-ip",
  "source-port",
  "incidents",
  "delivery-result",
  "dkim-domain",
  "dkim-identity",
  "dkim-selector",
  "dkim-canonicalized-header",
  "dkim-canonicalized-body",
  "dkim-adsp-dns",
  "dkim-selector-dns",
  "identity-alignment",
]);

const KNOWN_FIELDS = new Set([
  ...ONCE_FIELDS,
  "authentication-results",
  "original-rcpt-to",
  "reported-domain",
  "reported-uri",
  "spf-dns",
]);

const AUTH_FAILURE_TYPES = new Set(["adsp", "bodyhash", "revoked", "signature", "spf", "dmarc"]);

export interface ParsedFailureSpfDns {
  readonly rrType: string;
  readonly domain: string;
  readonly record: string;
  readonly raw: string;
}

export interface ParsedFailureFeedback {
  readonly feedbackType: string | null;
  readonly userAgent: string | null;
  readonly version: string | null;
  readonly authFailure: readonly string[];
  readonly identityAlignment: readonly string[];
  readonly deliveryResult: string | null;
  readonly originalEnvelopeId: string | null;
  readonly originalMailFrom: string | null;
  readonly arrivalDate: string | null;
  readonly receivedDate: string | null;
  readonly reportingMta: string | null;
  readonly sourceIp: string | null;
  readonly sourcePort: number | null;
  readonly incidents: number | null;
  readonly authenticationResults: readonly string[];
  readonly originalRcptTo: readonly string[];
  readonly reportedDomain: readonly string[];
  readonly reportedUri: readonly string[];
  readonly dkimDomain: string | null;
  readonly dkimIdentity: string | null;
  readonly dkimSelector: string | null;
  readonly dkimCanonicalizedHeader: string | null;
  readonly dkimCanonicalizedBody: string | null;
  readonly dkimAdspDns: string | null;
  readonly dkimSelectorDns: string | null;
  readonly spfDns: readonly ParsedFailureSpfDns[];
  /** Every machine-part field, including registered extensions, by name. */
  readonly fields: Readonly<Record<string, readonly string[]>>;
  /** Only fields not defined by RFC 5965, RFC 6591, RFC 6692, or RFC 9991. */
  readonly extensionFields: Readonly<Record<string, readonly string[]>>;
}

/** Metadata only: the payload of the failed message is deliberately left out. */
export type ParsedFailureReport = Omit<FailureReportRecord, "reportId">;

export interface FailureParseResult {
  readonly ok: boolean;
  readonly schemaGeneration: "rfc9991";
  readonly data: ParsedFailureReport | null;
  readonly warnings: ParseWarning[];
  readonly error: string | null;
}

interface Field {
  readonly name: string;
  readonly value: string;
  readonly line: number;
}

interface FeedbackState {
  readonly warnings: CappedWarnings;
  invalid: boolean;
}

class CappedWarnings extends Array<ParseWarning> {
  readonly #ingestBudget: ReceiptIngestBudget;
  readonly #isFatal: () => boolean;

  constructor(ingestBudget: ReceiptIngestBudget, isFatal: () => boolean) {
    super();
    this.#ingestBudget = ingestBudget;
    this.#isFatal = isFatal;
  }

  override push(...items: ParseWarning[]): number {
    for (const item of items) {
      if (this.#isFatal()) {
        this.#ingestBudget.charge("parseWarnings");
        super.push(item);
      } else {
        pushBenignParseWarning(this.#ingestBudget, this, item);
      }
    }
    return this.length;
  }
}

/** Parse one post-hardening RFC 9991 message. */
export async function parseFailureReport(
  input: ByteSource,
  ingestBudget = new ReceiptIngestBudget(),
): Promise<FailureParseResult> {
  const rejectMalformed = (error: string, issue: ParseWarning): FailureParseResult => {
    ingestBudget.charge("parseWarnings");
    return malformed(error, issue);
  };
  const bytes = toUint8Array(input);
  if (bytes.byteLength > MAX_FAILURE_MESSAGE_BYTES) {
    return rejectMalformed(
      "The DMARC failure report exceeds the parser byte ceiling.",
      warning("message-size-exceeded", "The failure report exceeds the parser byte ceiling.", null),
    );
  }
  if (bytes.byteLength === 0) {
    return rejectMalformed(
      "The DMARC failure report is empty.",
      warning("empty-document", "The failure report is empty.", null),
    );
  }

  let email: Email;
  try {
    email = await PostalMime.parse(bytes, {
      attachmentEncoding: "arraybuffer",
      forceRfc822Attachments: true,
      maxNestingDepth: MAX_MIME_NESTING_DEPTH,
      maxHeadersSize: MAX_MIME_HEADERS_SIZE,
      maxRfc822NestingDepth: 0,
      allocationGuard: ingestBudget.allocationGuard,
    });
  } catch (error: unknown) {
    if (error instanceof ReceiptIngestBudgetError) throw error;
    return rejectMalformed(
      "The DMARC failure report MIME structure is malformed.",
      warning(
        "malformed-mime",
        "The MIME structure could not be parsed within the configured safety limits.",
        null,
      ),
    );
  }

  const contentType = headerValue(email, "content-type");
  const isMultipartSigned = contentType !== null && isSignedMultipartContentType(contentType);
  if (
    contentType === null ||
    (!isFeedbackReportContentType(contentType) &&
      !(isMultipartSigned && hasEmbeddedFeedbackReportContentType(bytes)))
  ) {
    return rejectMalformed(
      "The DMARC failure report is not a multipart feedback report.",
      warning(
        "invalid-mime-type",
        "The top-level MIME type must be multipart/report with report-type=feedback-report.",
        null,
      ),
    );
  }

  const structure = reportParts(email.attachments, isMultipartSigned);
  if (structure.feedback === null) {
    return rejectMalformed(
      "The DMARC failure report has no message/feedback-report part.",
      warning("missing-feedback-part", "The machine-readable feedback part is required.", null),
    );
  }
  if (structure.original === null) {
    return rejectMalformed(
      "The DMARC failure report has no original-message part.",
      warning(
        "missing-original-part",
        "A message/rfc822 or text/rfc822-headers part is required.",
        null,
      ),
    );
  }
  if (structure.orderInvalid) {
    return rejectMalformed(
      "The DMARC failure report MIME parts are in the wrong order.",
      warning(
        "invalid-mime-order",
        "The machine-readable feedback part must precede the original-message part.",
        null,
      ),
    );
  }
  if (structure.extraCount > 0) {
    return rejectMalformed(
      "The DMARC failure report has an unexpected MIME part.",
      warning(
        "unexpected-mime-part",
        "The report contains a MIME attachment outside its three defined parts.",
        null,
      ),
    );
  }

  const feedbackBytes = attachmentBytes(structure.feedback);
  if (feedbackBytes.byteLength > MAX_FEEDBACK_BODY_BYTES) {
    return rejectMalformed(
      "The machine-readable feedback part exceeds the parser byte ceiling.",
      warning(
        "feedback-size-exceeded",
        "The machine-readable feedback part exceeds the parser byte ceiling.",
        "message/feedback-report",
      ),
    );
  }

  const feedbackState: FeedbackState = {
    warnings: new CappedWarnings(ingestBudget, () => feedbackState.invalid),
    invalid: false,
  };
  const feedback = parseFeedbackFields(decodeUtf8(feedbackBytes), feedbackState);
  const warnings = feedbackState.warnings;
  const data = feedbackState.invalid ? null : minimizeFeedback(feedback, feedbackState);
  return {
    ok: !feedbackState.invalid,
    schemaGeneration: "rfc9991",
    data,
    warnings,
    error: feedbackState.invalid ? "The machine-readable feedback part is malformed." : null,
  };
}

function minimizeFeedback(
  feedback: ParsedFailureFeedback,
  state: FeedbackState,
): ParsedFailureReport | null {
  if (feedback.feedbackType === null || feedback.authFailure.length === 0) {
    state.invalid = true;
    return null;
  }
  return {
    feedbackType: feedback.feedbackType,
    authFailure: feedback.authFailure,
    identityAlignment:
      feedback.identityAlignment.length === 0 ? null : feedback.identityAlignment.join(","),
    deliveryResult: feedback.deliveryResult,
    reportedDomain: normalizedDomain(firstValue(feedback.reportedDomain)),
    sourceIp: feedback.sourceIp,
    arrivalDate: feedback.arrivalDate,
    originalEnvelopeId: feedback.originalEnvelopeId,
    originalMailFromDomain: addressDomain(feedback.originalMailFrom, "original-mail-from", state),
    originalRcptToDomain: addressDomain(
      firstValue(feedback.originalRcptTo),
      "original-rcpt-to",
      state,
    ),
    dkimDomain: normalizedDomain(feedback.dkimDomain),
    dkimSelector: feedback.dkimSelector,
    dkimIdentityDomain: addressDomain(feedback.dkimIdentity, "dkim-identity", state),
    spfDns: feedback.spfDns[0]?.raw ?? null,
    schemaGeneration: "rfc9991",
  };
}

function firstValue(values: readonly string[]): string | null {
  return values[0] ?? null;
}

function normalizedDomain(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized.length === 0 ||
    normalized.length > 253 ||
    /[\s@<>]/u.test(normalized) ||
    !isDnsDomain(normalized)
  ) {
    return null;
  }
  return normalized;
}

function addressDomain(value: string | null, field: string, state: FeedbackState): string | null {
  if (value === null) return null;
  let address = value.includes(";") ? (value.split(";").at(-1)?.trim() ?? "") : value.trim();
  if (address.startsWith("<") && address.endsWith(">")) {
    address = address.slice(1, -1).trim();
  }
  const separator = address.lastIndexOf("@");
  const domain = separator < 0 ? null : normalizedDomain(address.slice(separator + 1));
  if (domain !== null) return domain;
  state.warnings.push(
    warning(
      "invalid-domain-field",
      "An address-bearing feedback field had no retainable domain; its value was discarded.",
      `message/feedback-report/${field}`,
    ),
  );
  return null;
}

function isDnsDomain(value: string): boolean {
  return value
    .split(".")
    .every(
      (label) =>
        label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
    );
}

function reportParts(
  attachments: readonly Attachment[],
  allowSignaturePart = false,
): {
  readonly feedback: Attachment | null;
  readonly original: Attachment | null;
  readonly orderInvalid: boolean;
  readonly extraCount: number;
} {
  let feedback: Attachment | null = null;
  let original: Attachment | null = null;
  let signatureSeen = false;
  let feedbackIndex = -1;
  let originalIndex = -1;
  let extraCount = 0;
  for (const [index, attachment] of attachments.entries()) {
    const mimeType = attachment.mimeType.toLowerCase();
    if (mimeType === "message/feedback-report" && feedback === null) {
      feedback = attachment;
      feedbackIndex = index;
    } else if (
      (mimeType === "message/rfc822" || mimeType === "text/rfc822-headers") &&
      original === null
    ) {
      original = attachment;
      originalIndex = index;
    } else if (allowSignaturePart && !signatureSeen && SIGNATURE_MIME_TYPES.has(mimeType)) {
      signatureSeen = true;
    } else {
      extraCount += 1;
    }
  }
  return {
    feedback,
    original,
    orderInvalid: feedbackIndex >= 0 && originalIndex >= 0 && feedbackIndex > originalIndex,
    extraCount,
  };
}

function isFeedbackReportContentType(value: string): boolean {
  const type = value.split(";", 1)[0]?.trim().toLowerCase();
  return (
    type === "multipart/report" &&
    /(?:^|;)\s*report-type\s*=\s*(?:"feedback-report"|feedback-report)\s*(?:;|$)/iu.test(value)
  );
}

function isSignedMultipartContentType(value: string): boolean {
  return value.split(";", 1)[0]?.trim().toLowerCase() === "multipart/signed";
}

function hasEmbeddedFeedbackReportContentType(bytes: Uint8Array): boolean {
  const sample = decodeUtf8(bytes.subarray(0, Math.min(bytes.byteLength, 64 * 1024)));
  const lines = sample.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const headerStart = /content-type[ \t]*:/iu.exec(line);
    if (headerStart === null) continue;
    const chunks = [line.slice(headerStart.index + headerStart[0].length)];
    while (index + 1 < lines.length && /^[ \t]/u.test(lines[index + 1] ?? "")) {
      index += 1;
      chunks.push(lines[index] ?? "");
    }
    const unfolded = chunks.join(" ");
    const mediaType = /^\s*multipart\/report\b/iu.exec(unfolded);
    if (mediaType === null) continue;
    if (
      /report-type\s*=\s*(?:"feedback-report"|feedback-report)/iu.test(
        unfolded.slice(mediaType[0].length),
      )
    ) {
      return true;
    }
  }
  return false;
}

function headerValue(email: Email, name: string): string | null {
  const header = email.headers.find((entry) => entry.key === name);
  return header?.value ?? null;
}

function attachmentBytes(attachment: Attachment): Uint8Array {
  if (typeof attachment.content === "string") return new TextEncoder().encode(attachment.content);
  if (attachment.content instanceof Uint8Array) return new Uint8Array(attachment.content);
  return new Uint8Array(attachment.content);
}

function parseFeedbackFields(body: string, state: FeedbackState): ParsedFailureFeedback {
  const fields = parseFieldLines(body, state);
  const values: Record<string, string[]> = {};
  for (const field of fields) {
    const key = field.name.toLowerCase();
    const existing = values[key] ?? [];
    existing.push(field.value);
    values[key] = existing;
  }

  for (const fieldName of ONCE_FIELDS) {
    if ((values[fieldName]?.length ?? 0) > 1) {
      state.invalid = true;
      state.warnings.push(
        warning(
          "duplicate-field",
          "A field that may appear only once appeared more than once.",
          `message/feedback-report/${fieldName}`,
        ),
      );
    }
  }
  for (const fieldName of REQUIRED_FIELDS) {
    if (first(values, fieldName) === null) {
      state.invalid = true;
      state.warnings.push(
        warning(
          "missing-required-field",
          "A required feedback field is absent. Redacted optional fields remain absent.",
          `message/feedback-report/${fieldName}`,
        ),
      );
    }
  }
  const feedbackType = tokenValue(state, first(values, "feedback-type"), "feedback-type");
  if (feedbackType !== null && feedbackType !== "auth-failure") {
    state.invalid = true;
    state.warnings.push(
      warning(
        "unsupported-feedback-type",
        "The failure parser accepts only auth-failure feedback reports.",
        "message/feedback-report/feedback-type",
      ),
    );
  }
  const authFailure = (values["auth-failure"] ?? [])
    .map((value) => tokenValue(state, value, "auth-failure"))
    .filter((value): value is string => value !== null);
  for (const value of authFailure) {
    if (!AUTH_FAILURE_TYPES.has(value)) {
      state.warnings.push(
        warning(
          "unknown-auth-failure",
          "An unregistered authentication failure value was retained as an open string.",
          "message/feedback-report/auth-failure",
        ),
      );
    }
  }

  const fieldsCopy = copyFields(values);
  const extensionFields = copyFields(
    Object.fromEntries(Object.entries(values).filter(([name]) => !KNOWN_FIELDS.has(name))),
  );
  const sourceIp = sourceIpValue(state, first(values, "source-ip"));
  const sourcePort = unsignedValue(state, first(values, "source-port"), 65_535, "source-port");
  const incidents = unsignedValue(state, first(values, "incidents"), 4_294_967_295, "incidents");
  const identityAlignment = identityAlignmentValue(state, first(values, "identity-alignment"));
  if (first(values, "identity-alignment") === null) {
    preRfc9991Warning(state, "identity-alignment");
    for (const fieldName of CONDITIONAL_RFC9991_FIELDS) {
      if (first(values, fieldName) === null) {
        preRfc9991Warning(state, fieldName);
      }
    }
  } else {
    if (identityAlignment.includes("dkim")) {
      for (const fieldName of CONDITIONAL_RFC9991_FIELDS.slice(0, 3)) {
        if (first(values, fieldName) === null) {
          preRfc9991Warning(state, fieldName);
        }
      }
    }
    if (identityAlignment.includes("spf") && first(values, "spf-dns") === null) {
      preRfc9991Warning(state, "spf-dns");
    }
  }
  const spfDns = values["spf-dns"]
    ?.map((value) => parseSpfDns(state, value))
    .filter((entry): entry is ParsedFailureSpfDns => entry !== null);
  const arrivalDate = first(values, "arrival-date");
  const receivedDate = first(values, "received-date");
  if (arrivalDate !== null && receivedDate !== null) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "conflicting-arrival-date",
        "Arrival-Date and the historic Received-Date field cannot both appear.",
        "message/feedback-report/arrival-date",
      ),
    );
  }
  if (arrivalDate === null && receivedDate !== null) {
    state.warnings.push(
      warning(
        "received-date-alias",
        "The historic Received-Date field is interpreted as Arrival-Date.",
        "message/feedback-report/received-date",
      ),
    );
  }
  const validatedArrivalDate = arrivalDateValue(
    state,
    arrivalDate ?? receivedDate,
    arrivalDate !== null ? "arrival-date" : "received-date",
  );
  const dkimSelector = dkimSelectorValue(state, first(values, "dkim-selector"));
  const originalEnvelopeId = boundedEnvelopeId(first(values, "original-envelope-id"));

  return {
    feedbackType,
    userAgent: first(values, "user-agent"),
    version: first(values, "version"),
    authFailure,
    identityAlignment,
    deliveryResult: tokenValue(state, first(values, "delivery-result"), "delivery-result"),
    originalEnvelopeId,
    originalMailFrom: first(values, "original-mail-from"),
    arrivalDate: validatedArrivalDate,
    receivedDate,
    reportingMta: first(values, "reporting-mta"),
    sourceIp,
    sourcePort,
    incidents,
    authenticationResults: values["authentication-results"] ?? [],
    originalRcptTo: values["original-rcpt-to"] ?? [],
    reportedDomain: values["reported-domain"] ?? [],
    reportedUri: values["reported-uri"] ?? [],
    dkimDomain: first(values, "dkim-domain"),
    dkimIdentity: first(values, "dkim-identity"),
    dkimSelector,
    dkimCanonicalizedHeader: base64Value(
      state,
      first(values, "dkim-canonicalized-header"),
      "dkim-canonicalized-header",
    ),
    dkimCanonicalizedBody: base64Value(
      state,
      first(values, "dkim-canonicalized-body"),
      "dkim-canonicalized-body",
    ),
    dkimAdspDns: quotedValue(state, first(values, "dkim-adsp-dns"), "dkim-adsp-dns"),
    dkimSelectorDns: quotedValue(state, first(values, "dkim-selector-dns"), "dkim-selector-dns"),
    spfDns: spfDns ?? [],
    fields: fieldsCopy,
    extensionFields,
  };
}

function preRfc9991Warning(state: FeedbackState, fieldName: string): void {
  state.warnings.push(
    warning(
      "pre-rfc9991-field",
      "An RFC 9991 feedback field is absent; the pre-RFC-9991 report was retained.",
      `message/feedback-report/${fieldName}`,
    ),
  );
}

function parseFieldLines(body: string, state: FeedbackState): readonly Field[] {
  const fields: Field[] = [];
  let current: { name: string; value: string; line: number } | null = null;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (line.length > MAX_FEEDBACK_FIELD_LENGTH) {
      current = null;
      state.invalid = true;
      state.warnings.push(
        warning(
          "feedback-line-too-long",
          "A feedback field line exceeds the parser line ceiling.",
          `message/feedback-report/line/${String(lineNumber)}`,
        ),
      );
      continue;
    }
    if (line === "") {
      if (current !== null && !storeFeedbackField(fields, current, state)) {
        return fields;
      }
      current = null;
      continue;
    }
    if (/^[ \t]/u.test(line)) {
      if (current === null) {
        state.invalid = true;
        state.warnings.push(
          warning(
            "orphan-folded-line",
            "A folded feedback line has no preceding field.",
            `message/feedback-report/line/${String(lineNumber)}`,
          ),
        );
      } else {
        current.value = appendBounded(current.value, ` ${line.trim()}`, state, current.line);
      }
      continue;
    }
    if (current !== null && !storeFeedbackField(fields, current, state)) {
      return fields;
    }
    const separator = line.indexOf(":");
    if (separator <= 0) {
      current = null;
      state.invalid = true;
      state.warnings.push(
        warning(
          "invalid-feedback-field",
          "A feedback line is not a field with a name and colon.",
          `message/feedback-report/line/${String(lineNumber)}`,
        ),
      );
      continue;
    }
    const name = line.slice(0, separator).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u.test(name)) {
      current = null;
      state.invalid = true;
      state.warnings.push(
        warning(
          "invalid-feedback-field-name",
          "A feedback field name contains invalid characters.",
          `message/feedback-report/line/${String(lineNumber)}`,
        ),
      );
      continue;
    }
    current = {
      name,
      value: appendBounded(
        "",
        trimHorizontalWhitespace(line.slice(separator + 1)),
        state,
        lineNumber,
      ),
      line: lineNumber,
    };
  }
  if (current !== null) storeFeedbackField(fields, current, state);
  return fields;
}

function trimHorizontalWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)
  ) {
    end -= 1;
  }
  return value.slice(start, end);
}

function storeFeedbackField(fields: Field[], field: Field, state: FeedbackState): boolean {
  if (fields.length >= MAX_FEEDBACK_FIELDS) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "feedback-field-count-exceeded",
        "The feedback part contains more fields than the parser safety limit permits.",
        "message/feedback-report",
      ),
    );
    return false;
  }
  fields.push(field);
  return true;
}

function appendBounded(
  previous: string,
  addition: string,
  state: FeedbackState,
  line: number,
): string {
  if (previous.length >= MAX_FEEDBACK_FIELD_LENGTH) return previous;
  const available = MAX_FEEDBACK_FIELD_LENGTH - previous.length;
  if (addition.length > available) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "feedback-field-too-long",
        "A folded feedback field exceeds the parser field ceiling.",
        `message/feedback-report/line/${String(line)}`,
      ),
    );
  }
  return previous + addition.slice(0, available);
}

function first(values: Record<string, string[]>, key: string): string | null {
  const value = values[key]?.[0];
  return value === undefined || value.length === 0 ? null : value;
}

function tokenValue(state: FeedbackState, value: string | null, field: string): string | null {
  if (value === null) return null;
  const token =
    value
      .split(/[ \t(]/u, 1)[0]
      ?.trim()
      .toLowerCase() ?? "";
  if (token === "") return null;
  if (token !== value) {
    state.warnings.push(
      warning(
        "field-comments-normalized",
        "Comments and surrounding text were removed from a token field.",
        `message/feedback-report/${field}`,
      ),
    );
  }
  return token;
}

function identityAlignmentValue(state: FeedbackState, value: string | null): readonly string[] {
  if (value === null) return [];
  const tokens = value
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  if (
    tokens.length === 0 ||
    (tokens.includes("none") && tokens.length !== 1) ||
    tokens.some((token) => token !== "none" && token !== "dkim" && token !== "spf") ||
    new Set(tokens).size !== tokens.length
  ) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "invalid-identity-alignment",
        "Identity-Alignment must be none or a unique comma-separated dkim/spf list.",
        "message/feedback-report/identity-alignment",
      ),
    );
  }
  return tokens;
}

function unsignedValue(
  state: FeedbackState,
  value: string | null,
  maximum: number,
  field: string,
): number | null {
  if (value === null) return null;
  if (!/^\d+$/u.test(value)) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "invalid-integer",
        "A numeric feedback field must contain only decimal digits.",
        `message/feedback-report/${field}`,
      ),
    );
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "integer-out-of-range",
        "A numeric feedback field is outside its allowed range.",
        `message/feedback-report/${field}`,
      ),
    );
    return null;
  }
  return parsed;
}

function sourceIpValue(state: FeedbackState, value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    state.warnings.push(
      warning(
        "invalid-source-ip",
        "Source-IP is not a valid IPv4 or IPv6 address; its value was discarded.",
        "message/feedback-report/source-ip",
      ),
    );
    return null;
  }
  if (isValidIpv4(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes(":")) {
    const address = trimmed.toLowerCase().split("%", 1)[0] ?? trimmed.toLowerCase();
    const groups = parseIpv6(address);
    if (groups !== null) {
      const normalized = formatIpv6(groups, { ipv4MappedDotted: true });
      if (normalized !== trimmed) {
        state.warnings.push(
          warning(
            "ipv6-normalized",
            "IPv6 addresses are stored in canonical form.",
            "message/feedback-report/source-ip",
          ),
        );
      }
      return normalized;
    }
  }
  state.warnings.push(
    warning(
      "invalid-source-ip",
      "Source-IP is not a valid IPv4 or IPv6 address; its value was discarded.",
      "message/feedback-report/source-ip",
    ),
  );
  return null;
}

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return false;
    const octet = Number(part);
    return octet >= 0 && octet <= 255;
  });
}

function hasForbiddenLineOrNullControl(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

function arrivalDateValue(
  state: FeedbackState,
  value: string | null,
  field: "arrival-date" | "received-date",
): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ARRIVAL_DATE_LENGTH ||
    hasForbiddenLineOrNullControl(trimmed) ||
    !Number.isFinite(Date.parse(trimmed))
  ) {
    state.warnings.push(
      warning(
        "invalid-arrival-date",
        "Arrival-Date is not a valid bounded timestamp; its value was discarded.",
        `message/feedback-report/${field}`,
      ),
    );
    return null;
  }
  return trimmed;
}

function dkimSelectorValue(state: FeedbackState, value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 253 ||
    !trimmed
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/iu.test(label),
      )
  ) {
    state.warnings.push(
      warning(
        "invalid-dkim-selector",
        "DKIM-Selector is not a valid bounded selector; its value was discarded.",
        "message/feedback-report/dkim-selector",
      ),
    );
    return null;
  }
  return trimmed;
}

function boundedEnvelopeId(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ENVELOPE_ID_LENGTH ||
    hasForbiddenLineOrNullControl(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function base64Value(state: FeedbackState, value: string | null, field: string): string | null {
  if (value === null) return null;
  const compact = value.replace(/[ \t\r\n]/gu, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(compact)) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "invalid-base64",
        "A DKIM canonicalized field is not valid base64.",
        `message/feedback-report/${field}`,
      ),
    );
    return null;
  }
  return compact;
}

function quotedValue(state: FeedbackState, value: string | null, field: string): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\([\\"])/gu, "$1");
  }
  state.warnings.push(
    warning(
      "unquoted-structured-field",
      "A quoted ARF structured field was retained without its quotes.",
      `message/feedback-report/${field}`,
    ),
  );
  return trimmed;
}

function parseSpfDns(state: FeedbackState, value: string): ParsedFailureSpfDns | null {
  const trimmed = value.trim();
  if (trimmed.length > MAX_SPF_DNS_LENGTH || hasForbiddenLineOrNullControl(trimmed)) {
    state.warnings.push(
      warning(
        "invalid-spf-dns",
        "SPF-DNS exceeds the parser length ceiling or contains control characters; its value was discarded.",
        "message/feedback-report/spf-dns",
      ),
    );
    return null;
  }
  const match = /^(txt|spf)\s*:\s*([^:\s]+)\s*:\s*(.*)$/iu.exec(trimmed);
  if (match === null) {
    state.invalid = true;
    state.warnings.push(
      warning(
        "invalid-spf-dns",
        "SPF-DNS does not contain an RRTYPE, domain, and record.",
        "message/feedback-report/spf-dns",
      ),
    );
    return null;
  }
  const rrType = match[1]?.toLowerCase() ?? "";
  const domain = normalizedDomain(match[2] ?? null);
  if (domain === null) {
    state.warnings.push(
      warning(
        "invalid-spf-dns",
        "SPF-DNS domain is invalid; its value was discarded.",
        "message/feedback-report/spf-dns",
      ),
    );
    return null;
  }
  const record = quotedValue(state, match[3] ?? "", "spf-dns");
  return { rrType, domain, record: record ?? "", raw: trimmed };
}

function copyFields(
  values: Record<string, string[]> | Readonly<Record<string, string[]>>,
): Readonly<Record<string, readonly string[]>> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(values).map(([key, fieldValues]) => [key, Object.freeze([...fieldValues])]),
    ),
  );
}

function warning(code: string, message: string, path: string | null): ParseWarning {
  return { code, message, path };
}

function malformed(error: string, issue: ParseWarning): FailureParseResult {
  return {
    ok: false,
    schemaGeneration: "rfc9991",
    data: null,
    warnings: [issue],
    error,
  };
}
