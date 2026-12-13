export interface DkimRecordTags {
  readonly v: string;
  readonly k: string;
  readonly p: string;
  readonly t: readonly string[];
  readonly h: readonly string[] | null;
  readonly s: readonly string[];
  readonly n: string | null;
}

export interface ParsedDkimRecord {
  readonly raw: string;
  readonly tags: DkimRecordTags;
  readonly unknownTags: Readonly<Record<string, string>>;
  readonly errors: readonly string[];
  readonly valid: boolean;
  readonly revoked: boolean;
}

export function parseDkimRecord(raw: string): ParsedDkimRecord {
  const errors: string[] = [];
  const values = new Map<string, string>();
  const unknownTags: Record<string, string> = {};
  const components = raw.split(";");

  for (let index = 0; index < components.length; index += 1) {
    const component = components[index]?.trim() ?? "";
    if (component === "") {
      if (index !== components.length - 1) {
        errors.push("The record contains an empty tag.");
      }
      continue;
    }
    const separator = component.indexOf("=");
    if (separator < 1) {
      errors.push(`Malformed tag at position ${String(index + 1)}.`);
      continue;
    }
    const name = component.slice(0, separator).trim();
    const value = component.slice(separator + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
      errors.push(`Invalid tag name at position ${String(index + 1)}.`);
      continue;
    }
    if (values.has(name)) {
      errors.push(`Tag ${name} appears more than once.`);
      continue;
    }
    values.set(name, value);
    if (!KNOWN_TAGS.has(name)) unknownTags[name] = value;
  }

  const firstTag = firstNonEmptyComponent(components);
  const versionValue = values.get("v");
  if (versionValue !== undefined) {
    if (firstTag === null || !/^v\s*=/u.test(firstTag)) {
      errors.push("The v tag must be first when present.");
    }
    if (versionValue !== "DKIM1") {
      errors.push(`The DKIM version ${versionValue || "(empty)"} is unsupported.`);
    }
  }
  if (!values.has("p")) errors.push("The p tag is required.");

  const keyType = (values.get("k") ?? "rsa").toLowerCase();
  if (!HYPHENATED_WORD.test(keyType)) {
    errors.push("The k tag contains an invalid key type.");
  }
  const publicKey = (values.get("p") ?? "").replace(/\s/g, "");
  if (publicKey !== "" && !BASE64.test(publicKey)) {
    errors.push("The p tag is not valid base64 text.");
  }
  const flags = parseList(values.get("t"), "t", [], errors);
  const hashes = parseList(values.get("h"), "h", null, errors);
  const services = parseList(values.get("s"), "s", ["*"], errors);
  const notes = parseNotes(values.get("n"), errors);

  return Object.freeze({
    raw,
    tags: Object.freeze({
      v: versionValue ?? "DKIM1",
      k: keyType,
      p: publicKey,
      t: flags,
      h: hashes,
      s: services,
      n: notes,
    }),
    unknownTags: Object.freeze(unknownTags),
    errors: Object.freeze(errors),
    valid: errors.length === 0,
    revoked: values.has("p") && publicKey === "",
  });
}

const KNOWN_TAGS = new Set(["v", "k", "p", "t", "h", "s", "n"]);
const HYPHENATED_WORD = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function firstNonEmptyComponent(components: readonly string[]): string | null {
  for (const component of components) {
    if (component.trim() !== "") return component.trim();
  }
  return null;
}

function parseList(
  value: string | undefined,
  tag: string,
  fallback: readonly string[],
  errors: string[],
): readonly string[];
function parseList(
  value: string | undefined,
  tag: string,
  fallback: null,
  errors: string[],
): readonly string[] | null;
function parseList(
  value: string | undefined,
  tag: string,
  fallback: readonly string[] | null,
  errors: string[],
): readonly string[] | null {
  if (value === undefined) {
    return fallback === null ? null : Object.freeze([...fallback]);
  }
  const entries = value.split(":").map((entry) => entry.trim().toLowerCase());
  if (entries.some((entry) => !HYPHENATED_WORD.test(entry) && entry !== "*")) {
    errors.push(`The ${tag} tag contains an invalid list value.`);
  }
  return Object.freeze(entries);
}

function parseNotes(value: string | undefined, errors: string[]): string | null {
  if (value === undefined) return null;
  let decoded = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (character !== "=") {
      decoded += character;
      continue;
    }
    const encoded = value.slice(index + 1, index + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(encoded)) {
      errors.push("The n tag contains invalid quoted-printable text.");
      return value;
    }
    decoded += String.fromCodePoint(Number.parseInt(encoded, 16));
    index += 2;
  }
  return decoded;
}
