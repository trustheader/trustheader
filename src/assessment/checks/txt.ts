import type { DnsResponse } from "../../shared/resolver";
import { parseWireMessage } from "./dnssec/wire";

export interface TxtAnswer {
  readonly responseCode: 0 | 3;
  readonly records: readonly string[];
}

/** Reads TXT content without interpreting published quotes or backslashes as syntax. */
export function readTxtAnswer(response: DnsResponse): TxtAnswer {
  if (response.transport === "json") {
    // The structured resolver answer is already content. Zone-file quoting
    // cannot be inferred by looking at the first character of that content.
    const { Status, TC, Answer } = response.message;
    if (TC === true || (Status !== 0 && Status !== 3)) {
      throw new Error("DNS TXT response was inconclusive.");
    }
    return {
      responseCode: Status,
      records:
        Status === 3
          ? []
          : (Answer ?? []).filter(({ type }) => type === 16).map(({ data }) => data),
    };
  }

  const bytes = response.message;
  // Require a complete reply before treating an empty answer as absence.
  const flags = bytes.byteLength < 12 ? 0 : new DataView(bytes).getUint16(2);
  if ((flags & 0x8000) === 0 || (flags & 0x0200) !== 0) {
    throw new Error("DNS TXT response was inconclusive.");
  }
  const { status, records } = parseWireMessage(bytes);
  if (status !== 0 && status !== 3) throw new Error("DNS TXT response was inconclusive.");
  return {
    responseCode: status,
    records:
      status === 3
        ? []
        : records
            .filter(
              ({ section, type, classCode }) =>
                section === "answer" && type === 16 && classCode === 1,
            )
            .map(({ data }) => readWireTxt(data)),
  };
}

function readWireTxt(data: Uint8Array): string {
  if (data.length === 0) throw new Error("DNS TXT response has no character-string.");
  const joined = new Uint8Array(data.length);
  let next = 0;
  for (let offset = 0; offset < data.length; ) {
    const length = data[offset] ?? 0;
    const end = offset + 1 + length;
    if (end > data.length) throw new Error("DNS TXT character-string is truncated.");
    joined.set(data.subarray(offset + 1, end), next);
    next += length;
    offset = end;
  }
  // A published BOM is content, not a transport marker. Decode after joining
  // in case a multi-byte character is split between DNS character-strings.
  return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(
    joined.subarray(0, next),
  );
}

export interface TxtPresentationOptions {
  readonly allowUnquoted: boolean;
}

/** Decodes presentation syntax for legacy SPF RRs (type 99), not TXT answers. */
export function decodeTxtPresentation(
  data: string,
  options: TxtPresentationOptions,
): string | null {
  const presentation = data.trim();
  if (!presentation.startsWith('"')) {
    return options.allowUnquoted ? decodeUnquoted(presentation) : null;
  }

  let index = 0;
  let value = "";
  while (index < presentation.length) {
    while (/\s/.test(presentation[index] ?? "")) index += 1;
    if (presentation[index] !== '"') return null;
    index += 1;

    let closed = false;
    while (index < presentation.length) {
      const character = presentation[index];
      index += 1;
      if (character === '"') {
        closed = true;
        break;
      }
      if (character === "\\") {
        const escaped = decodeEscape(presentation, index);
        if (escaped === null) return null;
        value += escaped.value;
        index = escaped.next;
        continue;
      }
      value += character ?? "";
    }
    if (!closed) return null;
  }
  return value;
}

function decodeUnquoted(presentation: string): string | null {
  let index = 0;
  let value = "";
  while (index < presentation.length) {
    const character = presentation[index];
    index += 1;
    if (character === '"') return null;
    if (character === "\\") {
      const escaped = decodeEscape(presentation, index);
      if (escaped === null) return null;
      value += escaped.value;
      index = escaped.next;
      continue;
    }
    value += character ?? "";
  }
  return value;
}

function decodeEscape(
  presentation: string,
  index: number,
): { readonly value: string; readonly next: number } | null {
  if (index >= presentation.length) return null;
  const decimal = presentation.slice(index, index + 3);
  if (/^\d{3}$/.test(decimal)) {
    const codePoint = Number(decimal);
    if (codePoint > 255) return null;
    return { value: String.fromCodePoint(codePoint), next: index + 3 };
  }
  return { value: presentation[index] ?? "", next: index + 1 };
}
