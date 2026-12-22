import type { SaxesTagNS } from "saxes";
import { SaxesParser } from "saxes";
import { pushBenignParseWarning, ReceiptIngestBudget, ReceiptIngestBudgetError } from "../budget";
import { MAX_XML_DEPTH } from "../decode/hardening";
import { extractBimiReporting } from "./bimi-reporting";

import type {
  AggregateParseResult,
  ParsedAggregateExtension,
  ParsedAggregateRecord,
  ParsedAggregateReport,
  ParsedAuthResults,
  ParsedDkimAuthResult,
  ParsedPolicyEvaluated,
  ParsedPolicyPublished,
  ParsedPolicyReason,
  ParsedReportMetadata,
  ParsedSpfAuthResult,
  ParseWarning,
  SchemaGeneration,
} from "./types";

/**
 * This parser stays SAX-style and non-validating so report input is consumed in bounded chunks.
 * The minimal parser avoids the DOM-oriented parser family with repeated entity-expansion CVE
 * history.
 * Only the five predefined XML entities are allowed; no DTD entity table is installed, and a
 * doctype event is a hard parse error.
 */
export type {
  AggregateParseResult,
  ParsedAggregateRecord,
  ParsedAggregateReport,
} from "./types";

export const DMARC_CURRENT_NAMESPACE = "urn:ietf:params:xml:ns:dmarc-2.0";

const MAX_TEXT_LENGTH = 1_048_576;
const MAX_CHUNK_LENGTH = 16_384;
const MAX_METADATA_ERRORS = 64;
const MAX_METADATA_ERROR_LENGTH = 512;
const MIN_PERIOD_SECONDS = 0;
const MAX_PERIOD_SECONDS = 4_102_444_800;
const SAFE_XML_ENTITIES: Record<string, string> = Object.freeze({
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
});
export const KNOWN_POLICY_REASON_TYPES = [
  "local_policy",
  "mailing_list",
  "other",
  "policy_test_mode",
  "trusted_forwarder",
  "forwarded",
  "sampled_out",
] as const;
const KNOWN_REASON_TYPES = new Set<string>(KNOWN_POLICY_REASON_TYPES);
const EMPTY_LEAF_NAMES = new Set([
  "org_name",
  "email",
  "extra_contact_info",
  "report_id",
  "generator",
  "error",
  "begin",
  "end",
  "domain",
  "p",
  "sp",
  "np",
  "psd",
  "adkim",
  "aspf",
  "discovery_method",
  "fo",
  "testing",
  "pct",
  "source_ip",
  "count",
  "disposition",
  "dkim",
  "spf",
  "type",
  "comment",
  "header_from",
  "envelope_from",
  "envelope_to",
  "selector",
  "result",
  "scope",
  "human_result",
]);

interface Frame {
  local: string;
  uri: string;
  path: string;
  attributes: Record<string, string>;
  text: string;
  extension: ParsedAggregateExtension | null;
}

interface MutableState {
  ingestBudget: ReceiptIngestBudget;
  warnings: ParseWarning[];
  parserError: string | null;
  rootSeen: boolean;
  rootClosed: boolean;
  rootUri: string | null;
  currentSchemaCue: boolean;
  depthExceeded: boolean;
  textLimitExceeded: boolean;
  version: string | null;
  metadata: ParsedReportMetadata;
  policy: ParsedPolicyPublished;
  extensions: ParsedAggregateExtension[];
  records: ParsedAggregateRecord[];
  currentRecord: ParsedAggregateRecord | null;
  currentPolicyEvaluated: ParsedPolicyEvaluated | null;
  currentAuthResults: ParsedAuthResults | null;
  currentDkim: ParsedDkimAuthResult | null;
  currentSpf: ParsedSpfAuthResult | null;
  currentReason: ParsedPolicyReason | null;
  stack: Frame[];
}

function createMetadata(): ParsedReportMetadata {
  return {
    orgName: null,
    email: null,
    extraContactInfo: null,
    reportId: null,
    dateRange: { begin: null, end: null },
    errors: [],
    generator: null,
  };
}

function createPolicy(): ParsedPolicyPublished {
  return {
    domain: null,
    discoveryMethod: null,
    p: null,
    sp: null,
    np: null,
    psd: null,
    fo: null,
    adkim: null,
    aspf: null,
    testing: null,
    pct: null,
  };
}

function createPolicyEvaluated(): ParsedPolicyEvaluated {
  return { disposition: null, dkim: null, spf: null, reasons: [] };
}

function createAuthResults(): ParsedAuthResults {
  return { dkim: [], spf: [] };
}

function createRecord(): ParsedAggregateRecord {
  return {
    row: {
      sourceIp: null,
      count: null,
      policyEvaluated: createPolicyEvaluated(),
    },
    identifiers: {
      headerFrom: null,
      envelopeFrom: null,
      envelopeTo: null,
    },
    authResults: createAuthResults(),
  };
}

function createState(ingestBudget: ReceiptIngestBudget): MutableState {
  return {
    ingestBudget,
    warnings: [],
    parserError: null,
    rootSeen: false,
    rootClosed: false,
    rootUri: null,
    currentSchemaCue: false,
    depthExceeded: false,
    textLimitExceeded: false,
    version: null,
    metadata: createMetadata(),
    policy: createPolicy(),
    extensions: [],
    records: [],
    currentRecord: null,
    currentPolicyEvaluated: null,
    currentAuthResults: null,
    currentDkim: null,
    currentSpf: null,
    currentReason: null,
    stack: [],
  };
}

function warning(state: MutableState, code: string, message: string, path: string | null): void {
  pushBenignParseWarning(state.ingestBudget, state.warnings, { code, message, path });
}

function pathOf(stack: Frame[]): string {
  return stack.map((frame) => frame.local).join("/");
}

function frameValue(frame: Frame): string | null {
  const value = frame.text.trim();
  return value.length > 0 ? value : null;
}

function attributesOf(tag: {
  attributes: Record<
    string,
    | string
    | {
        value: string;
      }
  >;
}): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [name, attribute] of Object.entries(tag.attributes)) {
    attributes[name] = typeof attribute === "string" ? attribute : attribute.value;
  }
  return attributes;
}

function normaliseEnum(state: MutableState, value: string | null, path: string): string | null {
  if (value === null) return null;
  const normalised = value.toLowerCase();
  if (normalised !== value)
    warning(state, "mixed-case-enum", "Enum values are normalised to lowercase.", path);
  return normalised;
}

function integerValue(state: MutableState, value: string | null, path: string): number | null {
  if (value === null) return null;
  if (!/^[+-]?\d+$/.test(value)) {
    warning(state, "invalid-integer", "Expected an integer value.", path);
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    warning(state, "integer-out-of-range", "Integer value is out of range.", path);
    return null;
  }
  return parsed;
}

function canonicaliseIpv6(value: string): string {
  const input = value.trim().toLowerCase();
  if (!input.includes(":")) return input;

  const [withoutZone] = input.split("%", 1);
  const address = withoutZone ?? input;
  const doubleColon = address.indexOf("::");
  const hasCompression = doubleColon >= 0;
  const leftText = hasCompression ? address.slice(0, doubleColon) : address;
  const rightText = hasCompression ? address.slice(doubleColon + 2) : "";
  const left = leftText.length > 0 ? leftText.split(":") : [];
  const right = rightText.length > 0 ? rightText.split(":") : [];
  const groups = [...left, ...right];

  if (groups.some((group) => group.length === 0)) return input;
  const last = groups.at(-1);
  if (last?.includes(".")) {
    const octets = last.split(".");
    if (
      octets.length !== 4 ||
      octets.some((octet) => !/^\d+$/.test(octet) || Number(octet) < 0 || Number(octet) > 255)
    )
      return input;
    groups.splice(
      groups.length - 1,
      1,
      ((Number(octets[0]) << 8) | Number(octets[1])).toString(16),
      ((Number(octets[2]) << 8) | Number(octets[3])).toString(16),
    );
  }

  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return input;
  const numericGroups = groups.map((group) => Number.parseInt(group, 16));
  if (hasCompression) {
    const missing = 8 - numericGroups.length;
    if (missing < 1) return input;
    numericGroups.splice(left.length, 0, ...Array.from({ length: missing }, () => 0));
  }
  if (numericGroups.length !== 8) return input;

  if (numericGroups.slice(0, 5).every((group) => group === 0) && numericGroups[5] === 0xffff) {
    const high = numericGroups[6];
    const low = numericGroups[7];
    if (high === undefined || low === undefined) return input;
    const mappedIpv4 = [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]
      .map((octet) => String(octet))
      .join(".");
    return `::ffff:${mappedIpv4}`;
  }

  const normalisedGroups = numericGroups.map((group) => group.toString(16));
  let bestStart = -1;
  let bestLength = 1;
  let runStart = -1;
  for (let index = 0; index <= normalisedGroups.length; index++) {
    if (index < normalisedGroups.length && numericGroups[index] === 0) {
      if (runStart < 0) runStart = index;
    } else if (runStart >= 0) {
      const length = index - runStart;
      if (length > bestLength) {
        bestStart = runStart;
        bestLength = length;
      }
      runStart = -1;
    }
  }
  if (bestStart < 0) return normalisedGroups.join(":");

  const before = normalisedGroups.slice(0, bestStart).join(":");
  const after = normalisedGroups.slice(bestStart + bestLength).join(":");
  if (before.length === 0 && after.length === 0) return "::";
  if (before.length === 0) return `::${after}`;
  if (after.length === 0) return `${before}::`;
  return `${before}::${after}`;
}

function normaliseIp(state: MutableState, value: string | null, path: string): string | null {
  if (value === null) return null;
  const normalised = canonicaliseIpv6(value);
  if (normalised !== value.trim() && value.includes(":"))
    warning(state, "ipv6-normalized", "IPv6 addresses are stored in canonical form.", path);
  return normalised;
}

function parseAttributesAndLang(state: MutableState, frame: Frame): void {
  if (frame.attributes.lang !== undefined || frame.attributes["xml:lang"] !== undefined)
    warning(
      state,
      "lang-attribute-unwrapped",
      "Language-attributed text is stored as its plain string value.",
      frame.path,
    );
}

function parseReasonType(state: MutableState, value: string | null, path: string): string | null {
  const normalised = normaliseEnum(state, value, path);
  if (normalised !== null && !KNOWN_REASON_TYPES.has(normalised))
    warning(
      state,
      "unknown-reason-type",
      "Unknown policy override reason types are retained as open strings.",
      path,
    );
  return normalised;
}

function parentOf(state: MutableState): Frame | undefined {
  return state.stack.at(-2);
}

function isAuthChild(state: MutableState): boolean {
  return state.stack.at(-2)?.local === "auth_results";
}

function onOpenTag(state: MutableState, tag: SaxesTagNS): void {
  const local = tag.local;
  const uri = tag.uri;
  const parent = state.stack.at(-1);
  const grandparent = state.stack.at(-2);
  const parentExtension = parent?.extension ?? null;
  const isFileExtension =
    parent?.local === "extension" &&
    grandparent?.local === "feedback" &&
    uri !== "" &&
    uri !== DMARC_CURRENT_NAMESPACE;
  const isRecordExtension =
    parent?.local === "record" && uri !== "" && uri !== DMARC_CURRENT_NAMESPACE;
  const extensionRoot = isFileExtension || isRecordExtension;
  const extension = extensionRoot
    ? {
        local,
        namespace: uri,
        attributes: attributesOf(tag),
        text: null,
        children: [],
      }
    : parentExtension;
  const frame: Frame = {
    local,
    uri,
    path: pathOf([
      ...state.stack,
      { local, uri, path: "", attributes: {}, text: "", extension: null },
    ]),
    attributes: attributesOf(tag),
    text: "",
    extension,
  };
  state.stack.push(frame);

  if (extensionRoot) {
    state.ingestBudget.charge("parsedChildren");
    if (isFileExtension) state.extensions.push(extension as ParsedAggregateExtension);
    else if (state.currentRecord) {
      state.currentRecord.extensions ??= [];
      state.currentRecord.extensions.push(extension as ParsedAggregateExtension);
    }
  } else if (parentExtension !== null) {
    state.ingestBudget.charge("parsedChildren");
    parentExtension.children.push({
      local,
      namespace: uri,
      attributes: attributesOf(tag),
      text: null,
      children: [],
    });
    frame.extension = parentExtension.children.at(-1) ?? null;
  }

  if (state.stack.length > MAX_XML_DEPTH) {
    state.parserError ??= "XML nesting exceeds the parser depth ceiling.";
    if (!state.depthExceeded)
      warning(
        state,
        "xml-depth-exceeded",
        "XML nesting exceeds the parser depth ceiling.",
        frame.path,
      );
    state.depthExceeded = true;
  }
  if (state.stack.length === 1 && local === "feedback") {
    if (uri !== "" && uri !== DMARC_CURRENT_NAMESPACE) {
      state.parserError ??= "The feedback root namespace is not supported.";
      warning(
        state,
        "xml-root-namespace",
        "The feedback root namespace is not a supported DMARC schema.",
        frame.path,
      );
      return;
    }
    state.rootSeen = true;
    state.rootUri = uri;
    if (uri === DMARC_CURRENT_NAMESPACE) state.currentSchemaCue = true;
  }

  // Extension content is opaque to the DMARC schema parser.  Its local
  // element names may coincide with normal DMARC fields, so parsing it as
  // schema data would let a sender overwrite the enclosing record.
  if (frame.extension !== null) return;

  parseAttributesAndLang(state, frame);

  const parentLocal = parentOf(state)?.local;
  if (local === "record" && parentLocal === "feedback") {
    state.ingestBudget.charge("aggregateRecords");
    state.currentRecord = createRecord();
  }
  if (local === "policy_evaluated" && state.currentRecord)
    state.currentPolicyEvaluated = state.currentRecord.row.policyEvaluated;
  if (local === "auth_results" && state.currentRecord)
    state.currentAuthResults = state.currentRecord.authResults;
  if (local === "dkim" && parentLocal === "auth_results" && state.currentAuthResults) {
    state.ingestBudget.charge("parsedChildren");
    state.currentDkim = {
      domain: null,
      selector: null,
      result: null,
      humanResult: null,
    };
  }
  if (local === "spf" && parentLocal === "auth_results" && state.currentAuthResults) {
    state.ingestBudget.charge("parsedChildren");
    state.currentSpf = {
      domain: null,
      scope: null,
      result: null,
      humanResult: null,
    };
  }
  if (local === "reason" && state.currentPolicyEvaluated) {
    state.ingestBudget.charge("parsedChildren");
    state.currentReason = { type: null, comment: null };
  }
}

function isPolicyField(path: string): boolean {
  return path.startsWith("feedback/policy_published/");
}

function onCloseTag(state: MutableState, tagName: string): void {
  const frame = state.stack.pop();
  if (!frame) return;
  const parent = state.stack.at(-1);
  const value = frameValue(frame);
  const path = frame.path;
  const closingLocal = tagName.split(":").at(-1) ?? tagName;
  if (frame.local !== closingLocal && closingLocal.length > 0)
    warning(state, "xml-tag-mismatch", "XML closing tag did not match its opener.", path);

  if (frame.extension !== null) frame.extension.text = value;

  // Preserve the opaque subtree but never interpret its local names as
  // standard DMARC fields.
  if (frame.extension !== null) return;

  if (frame.local === "feedback" && state.stack.length === 0) {
    state.rootClosed = true;
    return;
  }

  if (frame.local === "version" && path === "feedback/version") state.version = value;

  if (path === "feedback/report_metadata/org_name") {
    state.metadata.orgName = value;
    if (value !== null && !/^[a-z0-9.-]+$/i.test(value))
      warning(
        state,
        "non-domain-org-name",
        "Reporter organisation names are retained as free text.",
        path,
      );
  } else if (path === "feedback/report_metadata/email") state.metadata.email = value;
  else if (path === "feedback/report_metadata/extra_contact_info")
    state.metadata.extraContactInfo = value;
  else if (path === "feedback/report_metadata/report_id") state.metadata.reportId = value;
  else if (path === "feedback/report_metadata/generator") state.metadata.generator = value;
  else if (path === "feedback/report_metadata/error" && value !== null) {
    if (state.metadata.errors.length >= MAX_METADATA_ERRORS) {
      warning(
        state,
        "metadata-errors-truncated",
        "Additional report metadata error entries were omitted after reaching the parser ceiling.",
        path,
      );
    } else {
      const bounded =
        value.length > MAX_METADATA_ERROR_LENGTH
          ? value.slice(0, MAX_METADATA_ERROR_LENGTH)
          : value;
      if (bounded.length < value.length) {
        warning(
          state,
          "metadata-error-truncated",
          "A report metadata error entry was truncated to the parser length ceiling.",
          path,
        );
      }
      state.metadata.errors.push(bounded);
    }
  } else if (path === "feedback/report_metadata/date_range/begin")
    state.metadata.dateRange.begin = integerValue(state, value, path);
  else if (path === "feedback/report_metadata/date_range/end")
    state.metadata.dateRange.end = integerValue(state, value, path);

  if (isPolicyField(path)) {
    const field = frame.local;
    if (field === "domain") state.policy.domain = value;
    else if (field === "p") {
      state.policy.p = normaliseEnum(state, value, path);
    } else if (field === "sp") state.policy.sp = normaliseEnum(state, value, path);
    else if (field === "np") {
      state.policy.np = normaliseEnum(state, value, path);
      state.currentSchemaCue = true;
    } else if (field === "psd") {
      state.policy.psd = normaliseEnum(state, value, path);
      state.currentSchemaCue = true;
    } else if (field === "adkim") state.policy.adkim = normaliseEnum(state, value, path);
    else if (field === "aspf") state.policy.aspf = normaliseEnum(state, value, path);
    else if (field === "discovery_method") {
      state.policy.discoveryMethod = normaliseEnum(state, value, path);
      state.currentSchemaCue = true;
    } else if (field === "testing") {
      state.policy.testing = normaliseEnum(state, value, path);
      state.currentSchemaCue = true;
    } else if (field === "fo") state.policy.fo = value;
    else if (field === "pct") state.policy.pct = integerValue(state, value, path);
  }

  if (parent?.local === "row" && state.currentRecord) {
    if (frame.local === "source_ip")
      state.currentRecord.row.sourceIp = normaliseIp(state, value, path);
    else if (frame.local === "count") {
      const parsedCount = integerValue(state, value, path);
      state.currentRecord.row.count = parsedCount;
      if (parsedCount !== null && parsedCount < 0) {
        warning(state, "invalid-count", "Record count must be a non-negative integer.", path);
      }
    }
  }

  if (parent?.local === "policy_evaluated" && state.currentPolicyEvaluated) {
    if (frame.local === "disposition")
      state.currentPolicyEvaluated.disposition = normaliseEnum(state, value, path);
    else if (frame.local === "dkim")
      state.currentPolicyEvaluated.dkim = normaliseEnum(state, value, path);
    else if (frame.local === "spf")
      state.currentPolicyEvaluated.spf = normaliseEnum(state, value, path);
  }

  if (parent?.local === "identifiers" && state.currentRecord) {
    if (frame.local === "header_from") state.currentRecord.identifiers.headerFrom = value;
    else if (frame.local === "envelope_from") state.currentRecord.identifiers.envelopeFrom = value;
    else if (frame.local === "envelope_to") state.currentRecord.identifiers.envelopeTo = value;
  }

  if (parent?.local === "dkim" && state.currentDkim && isAuthChild(state)) {
    if (frame.local === "domain") state.currentDkim.domain = value;
    else if (frame.local === "selector") state.currentDkim.selector = value;
    else if (frame.local === "result") state.currentDkim.result = normaliseEnum(state, value, path);
    else if (frame.local === "human_result") state.currentDkim.humanResult = value;
  }
  if (parent?.local === "spf" && state.currentSpf && isAuthChild(state)) {
    if (frame.local === "domain") state.currentSpf.domain = value;
    else if (frame.local === "scope") state.currentSpf.scope = normaliseEnum(state, value, path);
    else if (frame.local === "result") state.currentSpf.result = normaliseEnum(state, value, path);
    else if (frame.local === "human_result") state.currentSpf.humanResult = value;
  }
  if (parent?.local === "reason" && state.currentReason) {
    if (frame.local === "type") state.currentReason.type = parseReasonType(state, value, path);
    else if (frame.local === "comment") state.currentReason.comment = value;
  }

  if (frame.local === "dkim" && parent?.local === "auth_results" && state.currentAuthResults) {
    if (state.currentDkim?.selector === null)
      warning(state, "missing-selector", "DKIM authentication results have no selector.", path);
    state.currentAuthResults.dkim.push(
      state.currentDkim ?? {
        domain: null,
        selector: null,
        result: null,
        humanResult: null,
      },
    );
    state.currentDkim = null;
  }
  if (frame.local === "spf" && parent?.local === "auth_results" && state.currentAuthResults) {
    state.currentAuthResults.spf.push(
      state.currentSpf ?? {
        domain: null,
        scope: null,
        result: null,
        humanResult: null,
      },
    );
    if (state.currentAuthResults.spf.length > 1)
      warning(
        state,
        "repeated-spf-result",
        "Repeated SPF authentication results are retained.",
        path,
      );
    state.currentSpf = null;
  }
  if (
    frame.local === "reason" &&
    parent?.local === "policy_evaluated" &&
    state.currentPolicyEvaluated
  ) {
    state.currentPolicyEvaluated.reasons.push(state.currentReason ?? { type: null, comment: null });
    state.currentReason = null;
  }
  if (frame.local === "auth_results" && state.currentAuthResults) {
    if (state.currentAuthResults.dkim.length === 0 && state.currentAuthResults.spf.length === 0)
      warning(state, "empty-auth-results", "The auth_results block has no child results.", path);
    state.currentAuthResults = null;
  }
  if (frame.local === "record" && parent?.local === "feedback" && state.currentRecord) {
    state.records.push(state.currentRecord);
    state.currentRecord = null;
    state.currentPolicyEvaluated = null;
  }

  const isAuthContainer =
    (frame.local === "dkim" || frame.local === "spf") && parent?.local === "auth_results";
  const isReasonContainer = frame.local === "reason" && parent?.local === "policy_evaluated";
  if (value === null && EMPTY_LEAF_NAMES.has(frame.local) && !isAuthContainer && !isReasonContainer)
    warning(state, "empty-element", "An empty element is treated as absent.", path);
}

function appendText(state: MutableState, text: string): void {
  const frame = state.stack.at(-1);
  if (!frame || frame.text.length >= MAX_TEXT_LENGTH) return;
  const remaining = MAX_TEXT_LENGTH - frame.text.length;
  frame.text += text.slice(0, remaining);
  if (text.length > remaining) {
    state.parserError ??= "An XML text node exceeded the parser text ceiling.";
    if (!state.textLimitExceeded)
      warning(
        state,
        "xml-text-limit",
        "A single XML text node exceeded the parser text ceiling.",
        frame.path,
      );
    state.textLimitExceeded = true;
  }
}

function createSession(ingestBudget: ReceiptIngestBudget): {
  write(chunk: string): boolean;
  close(): AggregateParseResult;
  abort(error: unknown): AggregateParseResult;
} {
  const state = createState(ingestBudget);
  const parser = new SaxesParser({ xmlns: true, position: true });
  parser.ENTITIES = SAFE_XML_ENTITIES;
  parser.on("error", (error) => {
    state.parserError ??= error.message.slice(0, 240);
    warning(state, "xml-parse-error", error.message.slice(0, 240), null);
  });
  parser.on("doctype", () => {
    parser.fail("DOCTYPE and entity processing are disabled.");
  });
  parser.on("opentag", (tag) => {
    onOpenTag(state, tag);
  });
  parser.on("text", (text) => {
    appendText(state, text);
  });
  parser.on("cdata", (text) => {
    appendText(state, text);
  });
  parser.on("closetag", (tag) => {
    onCloseTag(state, tag.name);
  });

  return {
    write(chunk: string): boolean {
      parser.write(chunk);
      return state.parserError === null;
    },
    close(): AggregateParseResult {
      try {
        parser.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state.parserError ??= message.slice(0, 240);
        warning(state, "xml-parse-error", message.slice(0, 240), null);
      }
      return finish(state);
    },
    abort(error: unknown): AggregateParseResult {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        schemaGeneration: schemaGenerationFor(state),
        data: null,
        warnings: [
          ...state.warnings,
          {
            code: "xml-parse-error",
            message: message.slice(0, 240),
            path: null,
          },
        ],
        error: message.slice(0, 240),
      };
    },
  };
}

function schemaGenerationFor(state: MutableState): SchemaGeneration {
  return state.currentSchemaCue ? "rfc9990" : "rfc7489";
}

function finish(state: MutableState): AggregateParseResult {
  if (!state.rootSeen)
    warning(state, "empty-document", "The XML body does not contain a feedback root.", null);
  if (!state.rootClosed && state.rootSeen)
    warning(state, "missing-root-close", "The feedback root was not closed.", "feedback");
  if (state.records.length === 0)
    warning(
      state,
      "zero-record-report",
      "The report contains no record elements.",
      "feedback/record",
    );

  const begin = state.metadata.dateRange.begin;
  const end = state.metadata.dateRange.end;
  if (
    begin === null ||
    end === null ||
    begin < MIN_PERIOD_SECONDS ||
    end < MIN_PERIOD_SECONDS ||
    begin > MAX_PERIOD_SECONDS ||
    end > MAX_PERIOD_SECONDS ||
    begin > end
  )
    warning(
      state,
      "invalid-period",
      "The reporting period must be bounded and begin no later than end.",
      "feedback/report_metadata/date_range",
    );

  const schemaGeneration = schemaGenerationFor(state);
  if (schemaGeneration === "rfc9990" && state.policy.pct !== null)
    warning(
      state,
      "obsolete-pct",
      "The pct field is retained for compatibility but is obsolete in RFC 9990.",
      "feedback/policy_published/pct",
    );

  const data: ParsedAggregateReport = {
    version: state.version,
    reportMetadata: state.metadata,
    policyPublished: state.policy,
    records: state.records,
  };
  if (state.extensions.length > 0) data.extensions = state.extensions;
  const error = state.parserError ?? (state.rootSeen ? null : "empty document");
  if (error === null) {
    const bimiReporting = extractBimiReporting(state.extensions);
    if (bimiReporting !== undefined) data.bimiReporting = bimiReporting;
  }
  return {
    ok: state.rootSeen && state.rootClosed && state.parserError === null,
    schemaGeneration,
    data: state.rootSeen ? data : null,
    warnings: state.warnings,
    error,
  };
}

export function* stringChunks(value: string): Iterable<string> {
  for (let offset = 0; offset < value.length; ) {
    let end = Math.min(offset + MAX_CHUNK_LENGTH, value.length);
    if (
      end < value.length &&
      isHighSurrogate(value.charCodeAt(end - 1)) &&
      isLowSurrogate(value.charCodeAt(end))
    ) {
      end -= 1;
    }
    yield value.slice(offset, end);
    offset = end;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function* decodedChunks(chunks: Iterable<string | Uint8Array>): Iterable<string> {
  const decoder = new TextDecoder();
  for (const chunk of chunks) {
    if (typeof chunk === "string") yield* stringChunks(chunk);
    else {
      const text = decoder.decode(chunk, { stream: true });
      if (text.length > 0) yield* stringChunks(text);
    }
  }
  const tail = decoder.decode();
  if (tail.length > 0) yield* stringChunks(tail);
}

export function parseAggregateReport(
  input: string | Uint8Array | Iterable<string | Uint8Array>,
  ingestBudget = new ReceiptIngestBudget(),
): AggregateParseResult {
  const chunks =
    typeof input === "string"
      ? stringChunks(input)
      : input instanceof Uint8Array
        ? decodedChunks([input])
        : decodedChunks(input);
  const session = createSession(ingestBudget);
  try {
    for (const chunk of chunks) {
      if (!session.write(chunk)) break;
    }
  } catch (error) {
    if (error instanceof ReceiptIngestBudgetError) throw error;
    return session.abort(error);
  }
  return session.close();
}

export async function parseAggregateReportStream(
  input: AsyncIterable<string | Uint8Array>,
  ingestBudget = new ReceiptIngestBudget(),
): Promise<AggregateParseResult> {
  const session = createSession(ingestBudget);
  const decoder = new TextDecoder();
  try {
    for await (const chunk of input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      for (const piece of stringChunks(text)) {
        if (!session.write(piece)) return session.close();
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0) session.write(tail);
  } catch (error) {
    if (error instanceof ReceiptIngestBudgetError) throw error;
    return session.abort(error);
  }
  return session.close();
}
