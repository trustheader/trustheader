import PostalMime, {
  type Attachment as PostalAttachment,
  type Header as PostalHeader,
  type RawEmail,
} from "postal-mime";

import { ReceiptIngestBudget } from "../budget";
import { type ByteSource, toUint8Array } from "./bytes";
import { asDecodeError, type DecodeError } from "./errors";

export interface MimeHeader {
  readonly key: string;
  readonly originalKey: string;
  readonly value: string;
}

export interface MimeAttachment {
  readonly filename: string | null;
  readonly mimeType: string;
  readonly disposition: "attachment" | "inline" | null;
  readonly contentId: string | null;
  readonly description: string | null;
  readonly related: boolean;
  readonly bytes: Uint8Array;
}

export interface MimeParseResult {
  readonly ok: boolean;
  readonly subject: string | null;
  readonly messageId: string | null;
  readonly headers: readonly MimeHeader[];
  readonly attachments: readonly MimeAttachment[];
  readonly error: string | null;
  readonly decodeError: DecodeError | null;
}

export interface MimeParseOptions {
  readonly maxNestingDepth?: number;
  readonly maxHeadersSize?: number;
  readonly maxRfc822NestingDepth?: number;
  /** @internal The one budget shared by every path processing this receipt. */
  readonly ingestBudget?: ReceiptIngestBudget;
}

export type MimeSource = ByteSource | ReadableStream<Uint8Array> | Blob;

const DEFAULT_MIME_NESTING_DEPTH = 16;
const DEFAULT_MIME_HEADERS_SIZE = 256 * 1024;

export async function parseMimeMessage(
  source: MimeSource,
  options: MimeParseOptions = {},
): Promise<MimeParseResult> {
  const ingestBudget = options.ingestBudget ?? new ReceiptIngestBudget();
  try {
    const email = await PostalMime.parse(source as RawEmail, {
      attachmentEncoding: "arraybuffer",
      maxNestingDepth: options.maxNestingDepth ?? DEFAULT_MIME_NESTING_DEPTH,
      maxHeadersSize: options.maxHeadersSize ?? DEFAULT_MIME_HEADERS_SIZE,
      allocationGuard: ingestBudget.allocationGuard,
      ...(options.maxRfc822NestingDepth === undefined
        ? {}
        : { maxRfc822NestingDepth: options.maxRfc822NestingDepth }),
    });
    return {
      ok: true,
      subject: email.subject ?? null,
      messageId: email.messageId ?? null,
      headers: email.headers.map(copyHeader),
      attachments: email.attachments.map(copyAttachment),
      error: null,
      decodeError: null,
    };
  } catch (error: unknown) {
    const decodeError = asDecodeError(error, "mime-malformed", "MIME message is malformed");
    return {
      ok: false,
      subject: null,
      messageId: null,
      headers: [],
      attachments: [],
      error: decodeError.message,
      decodeError,
    };
  }
}

export function isArfMessage(result: MimeParseResult): boolean {
  const contentType = result.headers.find((header) => header.key === "content-type")?.value;
  if (contentType !== undefined) {
    if (
      /multipart\/report\b/iu.test(contentType) &&
      /report-type\s*=\s*["']?feedback-report\b/iu.test(contentType)
    ) {
      return true;
    }
  }
  return result.attachments.some((attachment) => isArfReportPart(attachment.mimeType));
}

export function isArfReportPart(contentType: string | null | undefined): boolean {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === "message/feedback-report";
}

export function isArfOriginalPart(contentType: string | null | undefined): boolean {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "message/rfc822" || mediaType === "text/rfc822-headers";
}

export function isTlsRptMessage(result: MimeParseResult): boolean {
  const contentType = result.headers.find((header) => header.key === "content-type")?.value;
  return (
    contentType !== undefined &&
    /multipart\/report\b/iu.test(contentType) &&
    /report-type\s*=\s*["']?tlsrpt\b/iu.test(contentType)
  );
}

export function isTlsRptReportPart(contentType: string | null | undefined): boolean {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/tlsrpt+json" || mediaType === "application/tlsrpt+gzip";
}

function copyHeader(header: PostalHeader): MimeHeader {
  return {
    key: header.key,
    originalKey: header.originalKey,
    value: header.value,
  };
}

function copyAttachment(attachment: PostalAttachment): MimeAttachment {
  return {
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    disposition: attachment.disposition,
    contentId: attachment.contentId ?? null,
    description: attachment.description ?? null,
    related: attachment.related ?? false,
    bytes: toUint8Array(attachment.content),
  };
}
