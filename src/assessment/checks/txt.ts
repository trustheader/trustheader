export interface TxtPresentationOptions {
  readonly allowUnquoted: boolean;
}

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
