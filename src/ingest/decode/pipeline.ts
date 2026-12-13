import { ReceiptIngestBudget, ReceiptIngestBudgetError } from "../budget";
import { disambiguateReport, type ReportType } from "./disambiguate";
import { asDecodeError, DecodeError, type DecodeErrorCode } from "./errors";
import { type DecodeLimits, normalizeDecodeLimits } from "./limits";
import {
  isArfMessage,
  isArfOriginalPart,
  isArfReportPart,
  type MimeAttachment,
  type MimeParseOptions,
  type MimeParseResult,
  type MimeSource,
  parseMimeMessage,
} from "./mime";
import { type DecodeBudget, type UnwrappedPayload, unwrapPayload } from "./unwrap";

export interface DecodedReport {
  readonly reportType: ReportType;
  readonly payload: UnwrappedPayload | null;
  readonly attachment: MimeAttachment | null;
  readonly error: {
    readonly kind: "malformed-input";
    readonly code: DecodeErrorCode;
    readonly message: string;
    readonly dimension?: string;
    readonly maximum?: number;
    readonly attempted?: number;
  } | null;
}

export interface DecodeMessageOptions extends MimeParseOptions, DecodeLimits {}

export interface DecodedMessage {
  readonly mime: MimeParseResult;
  readonly reports: readonly DecodedReport[];
}

/**
 * Parse a raw message, then harden and classify each attachment. An expected
 * malformed attachment is returned as a report outcome so a queue consumer can
 * record it without turning hostile input into an internal failure.
 */
export async function decodeMessage(
  source: MimeSource,
  options: DecodeMessageOptions = {},
): Promise<DecodedMessage> {
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  const mime = await parseMimeMessage(source, { ...options, ingestBudget });
  if (!mime.ok || mime.attachments.length === 0) {
    return {
      mime,
      reports: [
        {
          reportType: "unknown",
          payload: null,
          attachment: null,
          error: mime.ok
            ? null
            : errorRecord(
                mime.decodeError ??
                  new DecodeError(mime.error ?? "MIME message is malformed", "mime-malformed"),
              ),
        },
      ],
    };
  }

  const reports: DecodedReport[] = [];
  const limits = normalizeDecodeLimits(options);
  const budget: DecodeBudget = { decompressedBytes: 0 };
  const hasArfMachinePart =
    isArfMessage(mime) && mime.attachments.some(({ mimeType }) => isArfReportPart(mimeType));
  for (const attachment of mime.attachments) {
    // The original-message part is evidence belonging to the ARF envelope, not a
    // second report. Account its bytes against the shared ceiling without
    // unwrapping or scanning for XML DOCTYPE/ENTITY declarations, because
    // original messages legitimately carry HTML `<!DOCTYPE html>` bodies.
    if (hasArfMachinePart && isArfOriginalPart(attachment.mimeType)) {
      budget.decompressedBytes += attachment.bytes.byteLength;
      if (budget.decompressedBytes > limits.maxDecompressedBytes) {
        reports.push({
          reportType: "unknown",
          payload: null,
          attachment,
          error: errorRecord(
            new DecodeError(
              `decompressed output exceeds ${String(limits.maxDecompressedBytes)} bytes`,
              "decompressed-size-exceeded",
            ),
          ),
        });
      }
      continue;
    }
    let payloads: readonly UnwrappedPayload[];
    try {
      payloads = await unwrapPayload(attachment.bytes, {
        ...options,
        filename: attachment.filename,
        declaredContentType: attachment.mimeType,
        budget,
        ingestBudget,
      });
    } catch (error: unknown) {
      reports.push({
        reportType: "unknown",
        payload: null,
        attachment,
        error: errorRecord(asDecodeError(error, "mime-malformed", "attachment is malformed")),
      });
      if (error instanceof ReceiptIngestBudgetError) return { mime, reports };
      continue;
    }
    for (const payload of payloads) {
      try {
        ingestBudget.charge("parsedChildren");
        const classification = disambiguateReport({
          bytes: payload.bytes,
          mime,
          subject: mime.subject,
          filename: payload.diagnostics.filename,
          declaredContentType: payload.diagnostics.declaredContentType,
        });
        reports.push({
          reportType: classification.reportType,
          payload,
          attachment,
          error: null,
        });
      } catch (error: unknown) {
        reports.push({
          reportType: "unknown",
          payload,
          attachment,
          error: errorRecord(asDecodeError(error, "mime-malformed", "report payload is malformed")),
        });
        if (error instanceof ReceiptIngestBudgetError) return { mime, reports };
      }
    }
  }
  return { mime, reports };
}

function errorRecord(error: DecodeError): DecodedReport["error"] {
  return {
    kind: error.kind,
    code: error.code,
    message: error.message,
    ...(error instanceof ReceiptIngestBudgetError
      ? {
          dimension: error.dimension,
          maximum: error.maximum,
          attempted: error.attempted,
        }
      : {}),
  };
}
