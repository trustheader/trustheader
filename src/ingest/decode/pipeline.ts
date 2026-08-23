import { disambiguateReport, type ReportType } from "./disambiguate";
import { asDecodeError, DecodeError, type DecodeErrorCode } from "./errors";
import type { DecodeLimits } from "./limits";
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
  const mime = await parseMimeMessage(source, options);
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
                new DecodeError(mime.error ?? "MIME message is malformed", "mime-malformed"),
              ),
        },
      ],
    };
  }

  const reports: DecodedReport[] = [];
  const budget: DecodeBudget = { decompressedBytes: 0 };
  const hasArfMachinePart =
    isArfMessage(mime) && mime.attachments.some(({ mimeType }) => isArfReportPart(mimeType));
  for (const attachment of mime.attachments) {
    let payloads: readonly UnwrappedPayload[];
    try {
      payloads = await unwrapPayload(attachment.bytes, {
        ...options,
        filename: attachment.filename,
        declaredContentType: attachment.mimeType,
        budget,
      });
    } catch (error: unknown) {
      reports.push({
        reportType: "unknown",
        payload: null,
        attachment,
        error: errorRecord(asDecodeError(error, "mime-malformed", "attachment is malformed")),
      });
      continue;
    }
    // The original-message part is evidence belonging to the ARF envelope, not a
    // second report. It is still unwrapped above so hostile-input byte and entity
    // limits apply before the failure parser receives the complete raw message.
    if (hasArfMachinePart && isArfOriginalPart(attachment.mimeType)) continue;
    for (const payload of payloads) {
      try {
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
  };
}
