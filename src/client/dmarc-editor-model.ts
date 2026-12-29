import {
  type DmarcFailureOption,
  type DmarcPolicy,
  type DmarcTagEntry,
  isValidUnknownDmarcTag,
  parseDmarcRecord,
  type WritableDmarcRecord,
  writeDmarcRecord,
} from "../assessment/checks/dmarc/codec";

export type { DmarcFailureOption };

export interface DmarcEditorDraft {
  readonly p: DmarcPolicy;
  readonly sp: "" | DmarcPolicy;
  readonly np: "" | DmarcPolicy;
  readonly adkim: "" | "r" | "s";
  readonly aspf: "" | "r" | "s";
  readonly rua: string;
  readonly ruf: string;
  readonly fo: readonly DmarcFailureOption[];
  readonly t: "" | "y" | "n";
  readonly psd?: "y" | "n" | "u";
  readonly pct?: number;
  readonly unknownTags: readonly DmarcTagEntry[];
}

export interface InitialDmarcDraftResult {
  readonly draft: DmarcEditorDraft;
  readonly observedLegacyPct: number | null;
  readonly observedErrors: readonly string[];
  readonly observedWarnings: readonly string[];
  readonly hasObservedRecord: boolean;
}

export type DmarcPreviewResult =
  | {
      readonly valid: true;
      readonly value: string;
      readonly error: null;
      readonly warnings: readonly string[];
    }
  | {
      readonly valid: false;
      readonly value: null;
      readonly error: string;
      readonly errorField: "rua" | "ruf" | undefined;
      readonly warnings: readonly string[];
    };

export interface ObservedDmarcExtraction {
  readonly observedRecord: string | null;
  readonly multipleObserved: boolean;
}

const FAILURE_OPTION_ORDER: readonly DmarcFailureOption[] = ["0", "1", "d", "s"];

export function createInitialDmarcDraft(
  observedRecord: string | null | undefined,
): InitialDmarcDraftResult {
  if (typeof observedRecord !== "string" || observedRecord.trim() === "") {
    return Object.freeze({
      draft: Object.freeze({
        p: "none",
        sp: "",
        np: "",
        adkim: "",
        aspf: "",
        rua: "",
        ruf: "",
        fo: Object.freeze([]),
        t: "",
        unknownTags: Object.freeze([]),
      }),
      observedLegacyPct: null,
      observedErrors: Object.freeze([]),
      observedWarnings: Object.freeze([]),
      hasObservedRecord: false,
    });
  }

  const parsed = parseDmarcRecord(observedRecord);
  const observedLegacyPct =
    parsed.tags.pct !== null && parsed.tags.pct < 100 ? parsed.tags.pct : null;
  const unknownTags: DmarcTagEntry[] = [];
  const extraErrors: string[] = [];
  const usedNames = new Set<string>();
  for (const [name, value] of Object.entries(parsed.unknownTags)) {
    const normalizedName = name.toLowerCase();
    if (isValidUnknownDmarcTag(normalizedName, value, usedNames)) {
      usedNames.add(normalizedName);
      unknownTags.push(Object.freeze({ name: normalizedName, value }));
    } else {
      extraErrors.push(`Observed tag ${name} cannot be preserved in the generated record.`);
    }
  }

  const draft: DmarcEditorDraft = {
    p: parsed.tags.p ?? parsed.effectivePolicy ?? "none",
    sp: parsed.tags.sp ?? "",
    np: parsed.tags.np ?? "",
    adkim: parsed.tags.adkim ?? "",
    aspf: parsed.tags.aspf ?? "",
    rua: (parsed.tags.rua ?? []).map((entry) => entry.uri).join(", "),
    ruf: (parsed.tags.ruf ?? []).map((entry) => entry.uri).join(", "),
    fo: Object.freeze(parsed.tags.fo ? [...parsed.tags.fo] : []),
    t: parsed.tags.t ?? "",
    ...(parsed.tags.psd === null ? {} : { psd: parsed.tags.psd }),
    ...(observedLegacyPct === null ? {} : { pct: observedLegacyPct }),
    unknownTags: Object.freeze(unknownTags),
  };

  return Object.freeze({
    draft: Object.freeze(draft),
    observedLegacyPct,
    observedErrors: Object.freeze([...parsed.errors, ...extraErrors]),
    observedWarnings: Object.freeze([...parsed.warnings]),
    hasObservedRecord: true,
  });
}

export function toggleLegacySamplingRemoval(
  draft: DmarcEditorDraft,
  remove: boolean,
  observedLegacyPct: number | null,
): DmarcEditorDraft {
  if (remove || observedLegacyPct === null) {
    const { pct: _removed, ...rest } = draft;
    return Object.freeze(rest);
  }
  return Object.freeze({ ...draft, pct: observedLegacyPct });
}

export function toggleFailureOption(
  current: readonly DmarcFailureOption[],
  option: DmarcFailureOption,
  checked: boolean,
): readonly DmarcFailureOption[] {
  const next = new Set<DmarcFailureOption>(current);
  if (checked) {
    next.add(option);
    if (option === "0") next.delete("1");
    if (option === "1") next.delete("0");
  } else {
    next.delete(option);
  }
  return Object.freeze(FAILURE_OPTION_ORDER.filter((candidate) => next.has(candidate)));
}

function hasControlOrWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/u.test(value);
}

function parseReportingUriInput(
  raw: string,
  tagName: "rua" | "ruf",
): { readonly uris: readonly string[] | undefined; readonly error: string | null } {
  if (raw.trim() === "") {
    return { uris: undefined, error: null };
  }
  const parts = raw.split(",").map((part) => part.trim());
  if (parts.some((part) => part === "")) {
    return { uris: undefined, error: `Tag ${tagName} contains an empty URI.` };
  }
  for (const part of parts) {
    if (part.includes(";")) {
      return {
        uris: undefined,
        error: `Tag ${tagName} cannot contain an unescaped semicolon (;); encode it as %3B.`,
      };
    }
    if (hasControlOrWhitespace(part)) {
      return {
        uris: undefined,
        error: `Tag ${tagName} cannot contain whitespace or control characters.`,
      };
    }
  }
  return { uris: parts, error: null };
}

function insertPctTag(record: string, pct: number): string {
  const parts = record.split("; ");
  const pIndex = parts.findIndex((part) => part.startsWith("p="));
  const insertAt = pIndex === -1 ? parts.length : pIndex + 1;
  parts.splice(insertAt, 0, `pct=${String(pct)}`);
  return parts.join("; ");
}

function invalidPreview(error: string): DmarcPreviewResult {
  // The codec prefixes reporting URI diagnostics with the tag, even when the writer
  // wraps a parser diagnostic. Keep that translation here, out of the form markup.
  const tag = /^(?:DMARC record configuration is invalid: )?Tag (rua|ruf)\b/u.exec(error)?.[1];
  return Object.freeze({
    valid: false,
    value: null,
    error,
    errorField: tag === "rua" || tag === "ruf" ? tag : undefined,
    warnings: Object.freeze([]),
  });
}

export function buildDmarcPreview(draft: DmarcEditorDraft): DmarcPreviewResult {
  if (
    draft.pct !== undefined &&
    (!Number.isInteger(draft.pct) || draft.pct < 0 || draft.pct > 100)
  ) {
    return invalidPreview("Tag pct must be an integer between 0 and 100.");
  }
  const rua = parseReportingUriInput(draft.rua, "rua");
  if (rua.error !== null) return invalidPreview(rua.error);
  const ruf = parseReportingUriInput(draft.ruf, "ruf");
  if (ruf.error !== null) return invalidPreview(ruf.error);

  const input: WritableDmarcRecord = {
    p: draft.p,
    ...(draft.sp === "" ? {} : { sp: draft.sp }),
    ...(draft.np === "" ? {} : { np: draft.np }),
    ...(draft.adkim === "" ? {} : { adkim: draft.adkim }),
    ...(draft.aspf === "" ? {} : { aspf: draft.aspf }),
    ...(rua.uris === undefined ? {} : { rua: rua.uris }),
    ...(ruf.uris === undefined ? {} : { ruf: ruf.uris }),
    ...(draft.fo.length === 0 ? {} : { fo: draft.fo }),
    ...(draft.t === "" ? {} : { t: draft.t }),
    ...(draft.psd === undefined ? {} : { psd: draft.psd }),
    ...(draft.unknownTags.length === 0 ? {} : { unknownTags: draft.unknownTags }),
  };

  try {
    const baseValue = writeDmarcRecord(input);
    const value = draft.pct === undefined ? baseValue : insertPctTag(baseValue, draft.pct);
    const reparsed = parseDmarcRecord(value);
    if (!reparsed.valid) {
      return invalidPreview(reparsed.errors.join(" "));
    }
    return Object.freeze({
      valid: true,
      value,
      error: null,
      warnings: Object.freeze([...reparsed.warnings]),
    });
  } catch (error) {
    return invalidPreview(
      error instanceof Error ? error.message : "DMARC record configuration is invalid.",
    );
  }
}

export function dmarcDraftsEqual(left: DmarcEditorDraft, right: DmarcEditorDraft): boolean {
  return (
    left.p === right.p &&
    left.sp === right.sp &&
    left.np === right.np &&
    left.adkim === right.adkim &&
    left.aspf === right.aspf &&
    left.rua === right.rua &&
    left.ruf === right.ruf &&
    left.t === right.t &&
    left.psd === right.psd &&
    left.pct === right.pct &&
    left.fo.length === right.fo.length &&
    left.fo.every((value, index) => value === right.fo[index]) &&
    left.unknownTags.length === right.unknownTags.length &&
    left.unknownTags.every(
      (tag, index) =>
        tag.name === right.unknownTags[index]?.name &&
        tag.value === right.unknownTags[index]?.value,
    )
  );
}

export function extractObservedDmarcRecord(
  verification:
    | {
        readonly records?: readonly {
          readonly kind?: string;
          readonly name?: string;
          readonly observed?: readonly string[];
        }[];
      }
    | null
    | undefined,
  domain: string,
): ObservedDmarcExtraction {
  const expectedName = `_dmarc.${domain}`.toLowerCase();
  const entry = verification?.records?.find(
    (record) => record.kind === "dmarc-policy" || record.name?.toLowerCase() === expectedName,
  );
  const candidates = (entry?.observed ?? []).filter((value) =>
    /^\s*[vV]\s*=\s*DMARC1\s*(?:;|$)/u.test(value),
  );
  return Object.freeze({
    observedRecord: candidates[0] ?? null,
    multipleObserved: candidates.length > 1,
  });
}
