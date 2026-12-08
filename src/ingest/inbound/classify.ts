import { MAX_HEADER_VALUE_BYTES } from "./headers";
import {
  type ExtractedInboundCopy,
  INBOUND_VERDICT_PROVENANCE,
  type InboundClassificationResult,
} from "./types";

const utf8Encoder = new TextEncoder();

/** Detect RFC 3464 DSNs from the outer Content-Type, before selecting any attached original. */
export function classifyInboundOuterDiscard(
  contentType: string | null | undefined,
): "inbound-delivery-status-notification" | null {
  if (
    contentType == null ||
    contentType.length > MAX_HEADER_VALUE_BYTES ||
    utf8Encoder.encode(contentType).byteLength > MAX_HEADER_VALUE_BYTES
  ) {
    return null;
  }
  const [mediaType, ...parameters] = mimeContentTypeFields(contentType);
  if (mediaType === undefined || !/^multipart\s*\/\s*report$/iu.test(mediaType.trim())) {
    return null;
  }
  return parameters.some((parameter) =>
    /^report-type\s*=\s*(?:delivery-status|"delivery-status")$/iu.test(parameter.trim()),
  )
    ? "inbound-delivery-status-notification"
    : null;
}

// Semicolons in quoted values or MIME comments do not start parameters.
function mimeContentTypeFields(value: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  let commentDepth = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    if (char === "\\" && (quoted || commentDepth > 0)) {
      const escaped = value.charAt(++index);
      if (quoted) field += escaped;
    } else if (commentDepth > 0) {
      if (char === "(") commentDepth++;
      if (char === ")") commentDepth--;
    } else if (!quoted && char === "(") {
      commentDepth = 1;
      field += " ";
    } else if (!quoted && char === ";") {
      fields.push(field);
      field = "";
    } else {
      if (char === '"') quoted = !quoted;
      field += char;
    }
  }
  if (quoted || commentDepth > 0) return [];
  fields.push(field);
  return fields;
}

export function classifyInboundCopy(
  extracted: ExtractedInboundCopy,
  tenantDomains: ReadonlySet<string>,
  reportingDomains: ReadonlySet<string>,
): InboundClassificationResult {
  const evidence = extracted.embedded ?? extracted.outer;
  const senderIsTenant =
    evidence.senderDomain !== null && tenantDomains.has(evidence.senderDomain.toLowerCase());
  const hasExternalRecipient = evidence.recipientDomains.some(
    (domain) => !tenantDomains.has(domain.toLowerCase()),
  );

  if (senderIsTenant && hasExternalRecipient) {
    return {
      classification: "outbound-copy",
      evidence,
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
  }
  if (extracted.embedded !== null) {
    return {
      classification: "journal-wrapper",
      evidence,
      verdictProvenance: INBOUND_VERDICT_PROVENANCE,
    };
  }
  const hasOriginalRecipient = evidence.recipientDomains.some(
    (domain) => !reportingDomains.has(domain.toLowerCase()),
  );
  return {
    classification: hasOriginalRecipient ? "dual-delivery" : "ordinary-mail",
    evidence,
    verdictProvenance: INBOUND_VERDICT_PROVENANCE,
  };
}
