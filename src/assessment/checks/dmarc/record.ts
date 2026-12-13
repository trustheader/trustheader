import { defineCheck } from "../../registry";
import { narrowAssessmentContext } from "../../context";
import type { Finding } from "../../../shared/types";
import { lookupTxt } from "./dns";

export type DmarcPolicy = "none" | "quarantine" | "reject";
export type DmarcGeneration = "current" | "legacy" | "common" | "mixed";
export type DmarcFailureOption = "0" | "1" | "d" | "s";

export interface DmarcReportingUri {
  readonly raw: string;
  readonly uri: string;
  readonly destinationDomain: string | null;
  readonly legacySizeLimit: string | null;
}

export interface DmarcTags {
  readonly v: "DMARC1";
  readonly p: DmarcPolicy | null;
  readonly sp: DmarcPolicy | null;
  readonly np: DmarcPolicy | null;
  readonly psd: "y" | "n" | "u" | null;
  readonly adkim: "r" | "s" | null;
  readonly aspf: "r" | "s" | null;
  readonly pct: number | null;
  readonly t: "y" | "n" | null;
  readonly fo: readonly DmarcFailureOption[] | null;
  readonly rua: readonly DmarcReportingUri[] | null;
  readonly ruf: readonly DmarcReportingUri[] | null;
  readonly rf: readonly string[] | null;
  readonly ri: number | null;
}

export interface DmarcTagEntry {
  readonly name: string;
  readonly value: string;
  /** Original trimmed tag text, retained for merge-safe reconstruction. */
  readonly raw?: string;
}

export interface WritableDmarcRecord {
  readonly p?: DmarcPolicy;
  readonly t?: "y" | "n";
  readonly psd?: "y" | "n" | "u";
  readonly np?: DmarcPolicy;
  readonly sp?: DmarcPolicy;
  readonly adkim?: "r" | "s";
  readonly aspf?: "r" | "s";
  readonly rua?: readonly string[];
  readonly ruf?: readonly string[];
  readonly fo?: readonly DmarcFailureOption[];
  readonly unknownTags?: readonly DmarcTagEntry[];
}

export interface ParsedDmarcRecord {
  readonly raw: string;
  readonly tags: DmarcTags;
  readonly generation: DmarcGeneration;
  readonly unknownTags: Readonly<Record<string, string>>;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly valid: boolean;
  readonly effectivePolicy: DmarcPolicy | null;
  readonly existingSubdomainPolicy: DmarcPolicy | null;
  readonly nonExistentSubdomainPolicy: DmarcPolicy | null;
  /**
   * Every accepted tag (known or unrecognised) in the order it first
   * appeared in the raw record, one entry per distinct tag name. A repeated
   * tag name is already an error and is not re-added here. This exists so a
   * record can be reconstructed or merged without re-deriving tag order from
   * `raw` a second time.
   */
  readonly orderedTags: readonly DmarcTagEntry[];
}

export interface DmarcRecordAssessment {
  readonly records: readonly ParsedDmarcRecord[];
  readonly status: "missing" | "multiple" | "invalid" | "valid";
  readonly findings: readonly string[];
}

const KNOWN_TAGS = new Set([
  "v",
  "p",
  "sp",
  "np",
  "psd",
  "adkim",
  "aspf",
  "pct",
  "t",
  "fo",
  "rua",
  "ruf",
  "rf",
  "ri",
]);
const CURRENT_ONLY_TAGS = new Set(["np", "psd", "t"]);
const LEGACY_ONLY_TAGS = new Set(["pct", "rf", "ri"]);
const POLICY_VALUES = new Set<DmarcPolicy>(["none", "quarantine", "reject"]);
const UINT32_MAX = 4_294_967_295;

export function parseDmarcRecord(raw: string): ParsedDmarcRecord {
  const errors: string[] = [];
  const warnings: string[] = [];
  const values = new Map<string, string>();
  const unknownTags: Record<string, string> = {};
  const orderedTags: DmarcTagEntry[] = [];
  const segments = raw.split(";");

  for (let index = 0; index < segments.length; index += 1) {
    const rawSegment = segments[index] ?? "";
    const segment = rawSegment.trim();
    if (segment === "") {
      if (index !== segments.length - 1) {
        errors.push("The record contains an empty tag.");
      }
      continue;
    }

    const match = /^([A-Za-z]+)\s*=\s*(.+)$/.exec(segment);
    if (match === null) {
      errors.push(`Malformed tag at position ${String(index + 1)}.`);
      continue;
    }

    const name = match[1]?.toLowerCase() ?? "";
    const value = match[2]?.trim() ?? "";
    if (values.has(name)) {
      errors.push(`Tag ${name} appears more than once.`);
      continue;
    }
    values.set(name, value);
    // The merge-safe writer owns delimiter spacing, so discard only the
    // segment's leading separator whitespace. Preserve spelling and trailing
    // whitespace before the next semicolon verbatim.
    orderedTags.push({ name, value, raw: rawSegment.trimStart() });
    if (!KNOWN_TAGS.has(name)) {
      unknownTags[name] = value;
    }
  }

  const firstTag = firstNonEmptySegment(segments);
  if (firstTag === null || !/^[vV]\s*=\s*DMARC1$/u.test(firstTag)) {
    errors.push("The first tag must be v=DMARC1 with a case-sensitive value.");
  }

  const currentTagsPresent = [...CURRENT_ONLY_TAGS].some((tag) => values.has(tag));
  const legacyTagsPresent = [...LEGACY_ONLY_TAGS].some((tag) => values.has(tag));
  const generation: DmarcGeneration = currentTagsPresent
    ? legacyTagsPresent
      ? "mixed"
      : "current"
    : legacyTagsPresent
      ? "legacy"
      : "common";

  if (generation === "mixed") {
    warnings.push(
      "The record mixes current-only and legacy-only tags; RFC 9989 receivers ignore legacy-only tags.",
    );
  } else if (generation === "common") {
    warnings.push("The record uses only tags common to both DMARC generations.");
  }

  const p = parsePolicy(values, "p", errors);
  const sp = parsePolicy(values, "sp", errors);
  const np = parsePolicy(values, "np", errors);
  const psd = parseEnum(values, "psd", ["y", "n", "u"], errors);
  const adkim = parseEnum(values, "adkim", ["r", "s"], errors);
  const aspf = parseEnum(values, "aspf", ["r", "s"], errors);
  const pct = parseInteger(values, "pct", 0, 100, errors);
  const t = parseEnum(values, "t", ["y", "n"], errors);
  const fo = parseFailureOptions(values.get("fo"), errors);
  const rua = parseReportingUris(values.get("rua"), "rua", errors, warnings);
  const ruf = parseReportingUris(values.get("ruf"), "ruf", errors, warnings);
  const rf = parseLegacyFormats(values.get("rf"), errors);
  const ri = parseInteger(values, "ri", 0, UINT32_MAX, errors);

  const hasValidRua = rua !== null && rua.length > 0;
  if (p === null) {
    if (generation === "legacy") {
      errors.push("Legacy DMARC records require a valid p tag.");
    } else if (!hasValidRua) {
      errors.push("A DMARC record without a p tag requires a valid rua tag under RFC 9989.");
    } else {
      warnings.push("The missing p tag defaults to none under RFC 9989.");
    }
  }

  if (rua === null || rua.length === 0) {
    warnings.push(
      "No aggregate reporting URI is published; reporting and selector discovery are unavailable.",
    );
  }
  if (fo !== null && (ruf === null || ruf.length === 0)) {
    warnings.push("The fo tag is ignored because no ruf tag is present.");
  }
  if (pct !== null) {
    warnings.push("The pct tag is legacy syntax and is not part of RFC 9989.");
  }
  if (rf !== null) {
    warnings.push("The rf tag is legacy syntax and is not part of RFC 9989.");
  }
  if (ri !== null) {
    warnings.push("The ri tag is legacy syntax and is not part of RFC 9989.");
  }
  if (t === "y") {
    warnings.push(
      "DMARC test mode reduces quarantine to none and reject to quarantine during enforcement.",
    );
  }

  const effectivePolicy =
    p ?? (!values.has("p") && generation !== "legacy" && hasValidRua ? "none" : null);
  return Object.freeze({
    raw,
    tags: Object.freeze({
      v: "DMARC1" as const,
      p,
      sp,
      np,
      psd,
      adkim,
      aspf,
      pct,
      t,
      fo,
      rua,
      ruf,
      rf,
      ri,
    }),
    generation,
    unknownTags: Object.freeze(unknownTags),
    errors: Object.freeze(errors),
    warnings: Object.freeze(warnings),
    valid: errors.length === 0,
    effectivePolicy,
    existingSubdomainPolicy: sp ?? effectivePolicy,
    nonExistentSubdomainPolicy: np ?? sp ?? effectivePolicy,
    orderedTags: Object.freeze(orderedTags),
  });
}

/**
 * Writes the complete current RFC 9989 policy shape. Failure reporting is
 * opt-in: neither ruf nor fo is added unless the caller supplies it.
 */
export function writeDmarcRecord(input: WritableDmarcRecord): string {
  if (input.fo !== undefined && !validFailureOptions(input.fo)) {
    throw new Error("DMARC failure options are invalid or conflicting.");
  }
  const entries: DmarcTagEntry[] = [];
  append(entries, "p", input.p);
  append(entries, "t", input.t);
  append(entries, "psd", input.psd);
  append(entries, "np", input.np);
  append(entries, "sp", input.sp);
  append(entries, "adkim", input.adkim);
  append(entries, "aspf", input.aspf);
  append(entries, "rua", input.rua?.join(","));
  append(entries, "ruf", input.ruf?.join(","));
  append(entries, "fo", input.fo?.join(":"));

  const names = new Set(entries.map(({ name }) => name));
  for (const tag of input.unknownTags ?? []) {
    const name = tag.name.toLowerCase();
    if (
      !/^[a-z]+$/u.test(name) ||
      KNOWN_TAGS.has(name) ||
      names.has(name) ||
      !validTagValue(tag.value)
    ) {
      throw new Error("A DMARC future tag is invalid or duplicated.");
    }
    names.add(name);
    entries.push({ name, value: tag.value });
  }

  const value = [
    "v=DMARC1",
    ...entries.map(({ name, value: tagValue }) => `${name}=${tagValue}`),
  ].join("; ");
  const parsed = parseDmarcRecord(value);
  if (!parsed.valid) {
    throw new Error(`DMARC record configuration is invalid: ${parsed.errors.join(" ")}`);
  }
  return value;
}

function append(entries: DmarcTagEntry[], name: string, value: string | undefined): void {
  if (value !== undefined) entries.push({ name, value });
}

function validTagValue(value: string): boolean {
  return value.length > 0 && /^[\x20-\x3A\x3C-\x7E]+$/u.test(value);
}

export function assessDmarcRecords(rawRecords: readonly string[]): DmarcRecordAssessment {
  const candidates = rawRecords
    .map((record) => record.trim())
    .filter((record) => /^[vV]\s*=\s*DMARC1(?:\s*;|$)/u.test(record));

  if (candidates.length === 0) {
    return Object.freeze({
      records: Object.freeze([]),
      status: "missing" as const,
      findings: Object.freeze([
        rawRecords.length === 0
          ? "No DMARC policy record was found."
          : "TXT records were found, but none starts with v=DMARC1.",
      ]),
    });
  }

  const records = Object.freeze(candidates.map(parseDmarcRecord));
  if (records.length > 1) {
    return Object.freeze({
      records,
      status: "multiple" as const,
      findings: Object.freeze([
        "More than one DMARC policy record was found; all are discarded during discovery.",
      ]),
    });
  }

  const record = records[0];
  if (!record?.valid) {
    return Object.freeze({
      records,
      status: "invalid" as const,
      findings: Object.freeze(record?.errors ?? ["The DMARC record is invalid."]),
    });
  }

  const findings = [...record.warnings];
  const policy = record.effectivePolicy;
  if (policy === "none") {
    findings.push("The published policy is monitoring-only (none).");
  } else if (policy === "quarantine") {
    findings.push("The published policy requests quarantine.");
  } else if (policy === "reject") {
    findings.push("The published policy requests rejection.");
  }
  findings.push(
    `Existing subdomains fall back to ${record.existingSubdomainPolicy ?? "no policy"}; non-existent subdomains fall back to ${record.nonExistentSubdomainPolicy ?? "no policy"}.`,
  );

  return Object.freeze({
    records,
    status: "valid" as const,
    findings: Object.freeze(findings),
  });
}

export function policyStrength(policy: DmarcPolicy | null): number {
  if (policy === "reject") return 2;
  if (policy === "quarantine") return 1;
  return 0;
}

export function isBasicDmarcRecord(raw: string): boolean {
  const segments = raw.split(";");
  const first = firstNonEmptySegment(segments);
  if (first === null || !/^[vV]\s*=\s*DMARC1$/u.test(first)) return false;
  return segments.every((segment, index) => {
    const trimmed = segment.trim();
    return (
      (trimmed === "" && index === segments.length - 1) || /^[A-Za-z]+\s*=\s*[^;]+$/.test(trimmed)
    );
  });
}

function firstNonEmptySegment(segments: readonly string[]): string | null {
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function parsePolicy(
  values: ReadonlyMap<string, string>,
  tag: string,
  errors: string[],
): DmarcPolicy | null {
  const value = values.get(tag);
  if (value === undefined) return null;
  const normalized = value.toLowerCase();
  if (!POLICY_VALUES.has(normalized as DmarcPolicy)) {
    errors.push(`Tag ${tag} has invalid policy value ${value}.`);
    return null;
  }
  return normalized as DmarcPolicy;
}

function parseEnum<const T extends string>(
  values: ReadonlyMap<string, string>,
  tag: string,
  allowed: readonly T[],
  errors: string[],
): T | null {
  const value = values.get(tag);
  if (value === undefined) return null;
  const normalized = value.toLowerCase();
  if (!allowed.includes(normalized as T)) {
    errors.push(`Tag ${tag} has invalid value ${value}.`);
    return null;
  }
  return normalized as T;
}

function parseInteger(
  values: ReadonlyMap<string, string>,
  tag: string,
  minimum: number,
  maximum: number,
  errors: string[],
): number | null {
  const value = values.get(tag);
  if (value === undefined) return null;
  if (!/^\d+$/.test(value)) {
    errors.push(`Tag ${tag} must be an unsigned integer.`);
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    errors.push(`Tag ${tag} must be between ${String(minimum)} and ${String(maximum)}.`);
    return null;
  }
  return parsed;
}

function parseFailureOptions(
  value: string | undefined,
  errors: string[],
): readonly DmarcFailureOption[] | null {
  if (value === undefined) return null;
  const options = value.toLowerCase().split(":");
  if (!validFailureOptions(options)) {
    errors.push("Tag fo contains invalid, duplicate, or conflicting options.");
    return null;
  }
  return Object.freeze(options);
}

function validFailureOptions(options: readonly string[]): options is readonly DmarcFailureOption[] {
  const allowed = new Set<DmarcFailureOption>(["0", "1", "d", "s"]);
  return (
    options.length > 0 &&
    options.every((option) => allowed.has(option as DmarcFailureOption)) &&
    new Set(options).size === options.length &&
    !(options.includes("0") && options.includes("1"))
  );
}

function parseLegacyFormats(value: string | undefined, errors: string[]): readonly string[] | null {
  if (value === undefined) return null;
  const formats = value.split(":");
  if (formats.some((format) => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(format))) {
    errors.push("Tag rf contains an invalid report format.");
    return null;
  }
  return Object.freeze(formats);
}

function parseReportingUris(
  value: string | undefined,
  tag: string,
  errors: string[],
  warnings: string[],
): readonly DmarcReportingUri[] | null {
  if (value === undefined) return null;
  const parsed: DmarcReportingUri[] = [];
  for (const rawUri of value.split(",")) {
    const raw = rawUri.trim();
    if (raw === "") {
      errors.push(`Tag ${tag} contains an empty URI.`);
      continue;
    }
    const legacyMatch = /!(\d+[kmgt]?)$/i.exec(raw);
    const uri = legacyMatch === null ? raw : raw.slice(0, legacyMatch.index);
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      errors.push(`Tag ${tag} contains an invalid URI.`);
      continue;
    }
    const destinationDomain = reportingDestinationDomain(url);
    if (url.protocol === "mailto:" && destinationDomain === null) {
      errors.push(`Tag ${tag} contains a mailto URI without a valid domain.`);
      continue;
    }
    if (legacyMatch !== null) {
      warnings.push(
        `Tag ${tag} uses the obsolete report-size modifier ${legacyMatch[0]}; reporters ignore it.`,
      );
    }
    parsed.push(
      Object.freeze({
        raw,
        uri,
        destinationDomain,
        legacySizeLimit: legacyMatch?.[1]?.toLowerCase() ?? null,
      }),
    );
  }
  return Object.freeze(parsed);
}

function reportingDestinationDomain(url: URL): string | null {
  if (url.protocol === "mailto:") {
    let mailbox: string;
    try {
      mailbox = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    const at = mailbox.lastIndexOf("@");
    if (at < 1 || at === mailbox.length - 1) return null;
    return normalizeDomain(mailbox.slice(at + 1));
  }
  return url.hostname === "" ? null : normalizeDomain(url.hostname);
}

export function normalizeDomain(domain: string): string | null {
  const candidate = domain.trim().replace(/\.$/, "").toLowerCase();
  if (candidate === "" || /(?:[\\/@:?#%]|\[|\])/.test(candidate)) return null;
  let hostname: string;
  try {
    hostname = new URL(`https://${candidate}`).hostname.replace(/\.$/, "");
  } catch {
    return null;
  }
  if (
    hostname.length > 253 ||
    hostname
      .split(".")
      .some(
        (label) =>
          label.length === 0 ||
          label.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
  ) {
    return null;
  }
  return hostname;
}

const recordCheck = defineCheck({
  id: "dmarc-policy",
  category: "dmarc",
  severity: "critical",
  title: "DMARC policy record",
  rationale:
    "A single valid current or legacy DMARC record establishes policy and reporting behavior.",
  remediation: "Publish exactly one valid DMARC TXT record whose first tag is v=DMARC1.",
  async run(context): Promise<Finding> {
    let narrowed;
    try {
      narrowed = narrowAssessmentContext(context);
    } catch {
      return {
        checkId: "dmarc-policy",
        status: "skipped",
        observed: null,
        expected: "A domain and DNS resolver",
        detail: "DMARC policy assessment requires a valid domain and resolver.",
      };
    }
    let lookup;
    try {
      lookup = await lookupTxt(narrowed.resolver, `_dmarc.${narrowed.domain}`);
    } catch {
      return {
        checkId: "dmarc-policy",
        status: "error",
        observed: "DNS lookup failed",
        expected: "A conclusive DMARC TXT response",
        detail: "The DMARC record lookup could not be completed.",
      };
    }
    const assessment = assessDmarcRecords(lookup.records);
    const record = assessment.records[0];
    const weakPolicy =
      assessment.status === "valid" && policyStrength(record?.effectivePolicy ?? null) < 2;
    const noRua =
      assessment.status === "valid" && (record?.tags.rua === null || record?.tags.rua.length === 0);
    const actionableWarning = record?.warnings.some(
      (warning) => warning !== "The record uses only tags common to both DMARC generations.",
    );
    return {
      checkId: "dmarc-policy",
      status:
        assessment.status === "valid"
          ? weakPolicy || noRua || actionableWarning === true
            ? "warn"
            : "pass"
          : "fail",
      observed:
        record === undefined
          ? `${String(assessment.records.length)} DMARC records`
          : `${record.generation} generation; policy ${record.effectivePolicy ?? "unavailable"}; test mode ${record.tags.t ?? "n"}; existing subdomains ${record.existingSubdomainPolicy ?? "uncovered"}; non-existent subdomains ${record.nonExistentSubdomainPolicy ?? "uncovered"}`,
      expected:
        "One valid record, reject policy, explicit subdomain coverage, and aggregate reporting",
      detail: assessment.findings.join(" "),
    };
  },
});

export default recordCheck;
