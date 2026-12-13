export type SpfQualifier = "+" | "-" | "?" | "~";

export type SpfMechanismKind = "all" | "include" | "a" | "mx" | "ptr" | "ip4" | "ip6" | "exists";

export interface SpfMechanism {
  readonly kind: SpfMechanismKind;
  readonly qualifier: SpfQualifier;
  readonly raw: string;
  readonly domainSpec?: string;
  readonly network?: string;
  readonly cidr4?: number;
  readonly cidr6?: number;
  readonly hasMacro: boolean;
}

export interface SpfModifier {
  readonly name: string;
  readonly value: string;
  readonly raw: string;
  readonly hasMacro: boolean;
}

export interface ParsedSpfRecord {
  readonly source: string;
  readonly mechanisms: readonly SpfMechanism[];
  readonly modifiers: readonly SpfModifier[];
  readonly hasMacro: boolean;
}

export type SpfParseResult =
  | { readonly ok: true; readonly record: ParsedSpfRecord }
  | { readonly ok: false; readonly error: string };

const mechanismNames = new Set<SpfMechanismKind>([
  "all",
  "include",
  "a",
  "mx",
  "ptr",
  "ip4",
  "ip6",
  "exists",
]);
const modifierNamePattern = /^[A-Za-z][A-Za-z0-9._-]*$/;
const modifierTermPattern = /^[A-Za-z][A-Za-z0-9._-]*=/;
const macroLetterPattern = /^[slodiphcrtv]$/i;
const macroDelimiterPattern = /^[.\-+,/_=]$/;

export function parseSpfRecord(source: string): SpfParseResult {
  if (!/^v=spf1(?: |$)/i.test(source) || /[^\x20-\x7e]/.test(source)) {
    return malformed("Invalid SPF version or character encoding.");
  }

  const body = source.slice(6);
  if (body !== "" && !/^ +(?:[^ ]+(?: +[^ ]+)*)? *$/.test(body)) {
    return malformed("Terms must be separated by ASCII spaces.");
  }

  const terms = body.trim() === "" ? [] : body.trim().split(/ +/);
  const mechanisms: SpfMechanism[] = [];
  const modifiers: SpfModifier[] = [];
  const knownModifiers = new Set<string>();

  for (const term of terms) {
    const parsed = modifierTermPattern.test(term)
      ? parseModifier(term, knownModifiers)
      : parseMechanism(term);
    if (!parsed.ok) {
      return parsed;
    }
    if ("kind" in parsed.value) {
      mechanisms.push(parsed.value);
    } else {
      modifiers.push(parsed.value);
    }
  }

  return {
    ok: true,
    record: Object.freeze({
      source,
      mechanisms: Object.freeze(mechanisms),
      modifiers: Object.freeze(modifiers),
      hasMacro: [...mechanisms, ...modifiers].some(({ hasMacro }) => hasMacro),
    }),
  };
}

function parseMechanism(
  raw: string,
):
  | { readonly ok: true; readonly value: SpfMechanism }
  | { readonly ok: false; readonly error: string } {
  let qualifier: SpfQualifier = "+";
  let value = raw;
  if (/^[+?~-]/.test(value)) {
    qualifier = value[0] as SpfQualifier;
    value = value.slice(1);
  }
  if (value === "") {
    return malformed("A qualifier must precede a mechanism.");
  }

  const nameMatch = /^[A-Za-z0-9]+/.exec(value);
  const kind = nameMatch?.[0].toLowerCase() as SpfMechanismKind | undefined;
  if (kind === undefined || !mechanismNames.has(kind)) {
    return malformed(`Unknown SPF mechanism "${raw}".`);
  }

  const suffix = value.slice(kind.length);
  const base = { kind, qualifier, raw } as const;
  if (kind === "all") {
    return suffix === ""
      ? success({ ...base, hasMacro: false })
      : malformed("The all mechanism has no arguments.");
  }

  if (kind === "include" || kind === "exists") {
    if (!suffix.startsWith(":") || suffix.length === 1) {
      return malformed(`${kind} requires a domain-spec.`);
    }
    const domainSpec = suffix.slice(1);
    return validDomainSpec(domainSpec)
      ? success({ ...base, domainSpec, hasMacro: hasMacro(domainSpec) })
      : malformed(`Invalid ${kind} domain-spec.`);
  }

  if (kind === "ptr") {
    if (suffix === "") {
      return success({ ...base, hasMacro: false });
    }
    if (!suffix.startsWith(":") || !validDomainSpec(suffix.slice(1))) {
      return malformed("Invalid ptr domain-spec.");
    }
    const domainSpec = suffix.slice(1);
    return success({ ...base, domainSpec, hasMacro: hasMacro(domainSpec) });
  }

  if (kind === "ip4" || kind === "ip6") {
    if (!suffix.startsWith(":")) {
      return malformed(`${kind} requires an address.`);
    }
    const addressAndPrefix = suffix.slice(1);
    const separator = addressAndPrefix.lastIndexOf("/");
    const network = separator === -1 ? addressAndPrefix : addressAndPrefix.slice(0, separator);
    const prefixText = separator === -1 ? undefined : addressAndPrefix.slice(separator + 1);
    const maximum = kind === "ip4" ? 32 : 128;
    const prefix = prefixText === undefined ? maximum : decimalInRange(prefixText, 0, maximum);
    const validAddress = kind === "ip4" ? parseIpv4(network) !== undefined : parseIpv6(network);
    if (!validAddress || prefix === undefined) {
      return malformed(`Invalid ${kind} network.`);
    }
    return success({
      ...base,
      network,
      ...(kind === "ip4" ? { cidr4: prefix } : { cidr6: prefix }),
      hasMacro: false,
    });
  }

  const dual = parseDualCidr(suffix);
  if (dual === undefined) {
    return malformed(`Invalid ${kind} domain-spec or CIDR length.`);
  }
  if (dual.domainSpec !== undefined && !validDomainSpec(dual.domainSpec)) {
    return malformed(`Invalid ${kind} domain-spec.`);
  }
  return success({
    ...base,
    ...(dual.domainSpec === undefined ? {} : { domainSpec: dual.domainSpec }),
    ...(dual.cidr4 === undefined ? {} : { cidr4: dual.cidr4 }),
    ...(dual.cidr6 === undefined ? {} : { cidr6: dual.cidr6 }),
    hasMacro: dual.domainSpec !== undefined && hasMacro(dual.domainSpec),
  });
}

function parseModifier(
  raw: string,
  knownModifiers: Set<string>,
):
  | { readonly ok: true; readonly value: SpfModifier }
  | { readonly ok: false; readonly error: string } {
  if (/^[+?~-]/.test(raw)) {
    return malformed("Modifiers cannot have qualifiers.");
  }
  const equals = raw.indexOf("=");
  const name = raw.slice(0, equals).toLowerCase();
  const value = raw.slice(equals + 1);
  if (!modifierNamePattern.test(name) || !validMacroString(value)) {
    return malformed("Invalid SPF modifier.");
  }
  if (name === "redirect" || name === "exp") {
    if (knownModifiers.has(name) || !validDomainSpec(value)) {
      return malformed(`Invalid or duplicate ${name} modifier.`);
    }
    knownModifiers.add(name);
  }
  return success({ name, value, raw, hasMacro: hasMacro(value) });
}

function parseDualCidr(suffix: string):
  | {
      readonly domainSpec?: string;
      readonly cidr4?: number;
      readonly cidr6?: number;
    }
  | undefined {
  let remaining = suffix;
  let cidr6Text: string | undefined;
  let cidr4Text: string | undefined;
  const cidr6Match = /\/\/(\d{1,3})$/.exec(remaining);
  if (cidr6Match !== null) {
    cidr6Text = cidr6Match[1];
    remaining = remaining.slice(0, cidr6Match.index);
  }
  const cidr4Match = /\/(\d{1,2})$/.exec(remaining);
  if (cidr4Match !== null) {
    cidr4Text = cidr4Match[1];
    remaining = remaining.slice(0, cidr4Match.index);
  }
  if (remaining !== "" && !remaining.startsWith(":")) return undefined;
  const domainSpec = remaining === "" ? undefined : remaining.slice(1);
  if (domainSpec === "") return undefined;
  const cidr4 = cidr4Text === undefined ? undefined : decimalInRange(cidr4Text, 0, 32);
  const cidr6 = cidr6Text === undefined ? undefined : decimalInRange(cidr6Text, 0, 128);
  if (
    (cidr4Text !== undefined && cidr4 === undefined) ||
    (cidr6Text !== undefined && cidr6 === undefined)
  ) {
    return undefined;
  }
  return {
    ...(domainSpec === undefined ? {} : { domainSpec }),
    ...(cidr4 === undefined ? {} : { cidr4 }),
    ...(cidr6 === undefined ? {} : { cidr6 }),
  };
}

function validDomainSpec(value: string): boolean {
  if (value === "" || !validMacroString(value, false)) return false;
  if (hasMacro(value)) return validMacroDomainEnd(value);
  const normalized = value.endsWith(".") ? value.slice(0, -1) : value;
  if (normalized.length > 253 || !normalized.includes(".")) return false;
  const labels = normalized.split(".");
  const lastLabel = labels.at(-1);
  const isPlainDomainName = /^[A-Za-z0-9_.-]+$/.test(normalized);
  return (
    lastLabel !== undefined &&
    (!isPlainDomainName ||
      labels.every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/.test(label),
      )) &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(lastLabel) &&
    /[A-Za-z]/.test(lastLabel)
  );
}

function validMacroDomainEnd(value: string): boolean {
  let endsWithMacroExpand = false;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charAt(index) !== "%") {
      endsWithMacroExpand = false;
      continue;
    }
    const next = value[index + 1];
    if (next === "%" || next === "_" || next === "-") {
      index += 1;
      endsWithMacroExpand = index === value.length - 1;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", index + 2);
      if (end === -1) return false;
      index = end;
      endsWithMacroExpand = index === value.length - 1;
    }
  }
  if (endsWithMacroExpand) return true;
  const trimmed = value.endsWith(".") ? value.slice(0, -1) : value;
  const lastDot = trimmed.lastIndexOf(".");
  if (lastDot === -1) return false;
  const topLabel = trimmed.slice(lastDot + 1);
  if (topLabel.length === 0 || topLabel.length > 63 || topLabel.includes("%")) return false;
  return (
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(topLabel) &&
    (/[A-Za-z]/.test(topLabel) || topLabel.includes("-"))
  );
}

function validMacroString(value: string, explanation = true): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    if (character !== "%") {
      if (character < "!" || character > "~") return false;
      continue;
    }
    const next = value[index + 1];
    if (next === "%" || next === "_" || next === "-") {
      index += 1;
      continue;
    }
    if (next !== "{") return false;
    const end = value.indexOf("}", index + 2);
    if (end === -1 || !validMacroExpansion(value.slice(index + 2, end), explanation)) {
      return false;
    }
    index = end;
  }
  return true;
}

function validMacroExpansion(value: string, explanation: boolean): boolean {
  if (value === "" || !macroLetterPattern.test(value.charAt(0))) return false;
  if (!explanation && /^[crt]$/i.test(value.charAt(0))) return false;
  let index = 1;
  while (index < value.length && /\d/.test(value.charAt(index))) index += 1;
  if (value[index]?.toLowerCase() === "r") index += 1;
  while (index < value.length) {
    if (!macroDelimiterPattern.test(value.charAt(index))) return false;
    index += 1;
  }
  return true;
}

function hasMacro(value: string): boolean {
  return value.includes("%");
}

function decimalInRange(value: string, minimum: number, maximum: number): number | undefined {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) return undefined;
  const parsed = Number(value);
  return parsed >= minimum && parsed <= maximum ? parsed : undefined;
}

export function parseIpv4(value: string): number | undefined {
  const parts = value.split(".");
  if (parts.length !== 4) return undefined;
  let result = 0;
  for (const part of parts) {
    const octet = decimalInRange(part, 0, 255);
    if (octet === undefined) return undefined;
    result = result * 256 + octet;
  }
  return result;
}

export function parseIpv6(value: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(value) || value.includes(":::")) return false;
  const halves = value.split("::");
  if (halves.length > 2) return false;
  const left = ipv6Groups(halves[0] ?? "");
  const right = ipv6Groups(halves[1] ?? "");
  if (left === undefined || right === undefined) return false;
  return halves.length === 2 ? left.length + right.length < 8 : left.length === 8;
}

function ipv6Groups(value: string): number[] | undefined {
  if (value === "") return [];
  const parts = value.split(":");
  const groups: number[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.includes(".")) {
      if (index !== parts.length - 1) return undefined;
      const ipv4 = parseIpv4(part);
      if (ipv4 === undefined) return undefined;
      groups.push(Math.floor(ipv4 / 65_536), ipv4 % 65_536);
    } else {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(part)) return undefined;
      groups.push(Number.parseInt(part, 16));
    }
  }
  return groups;
}

function success<T>(value: T): { readonly ok: true; readonly value: T } {
  return { ok: true, value };
}

function malformed(error: string): {
  readonly ok: false;
  readonly error: string;
} {
  return { ok: false, error };
}
