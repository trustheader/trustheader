export const AUTHENTICATION_EVALUATED_BY_LABEL =
  "evaluated-by-the-receiving-infrastructure" as const;
export const AUTHENTICATION_UNVERIFIED_PROVENANCE = "unverified-channel" as const;

export type AuthenticationDialect = "rfc8601" | "microsoft-365-provisional" | "google-provisional";

export type AuthenticationSourceHeader =
  "authentication-results" | "arc-authentication-results" | "received-spf";

export type AuthenticationDialectDeviation =
  | "missing-authserv-id"
  | "interleaved-authserv-id"
  | "bare-action-property"
  | "receiver-extension-method"
  | "receiver-extension-result";

export interface AuthenticationObservation {
  readonly sourceHeader: AuthenticationSourceHeader;
  readonly method: string;
  readonly result: string;
  readonly resultClass: "registered" | "receiver-extension" | "unregistered-extension";
  readonly dialect: AuthenticationDialect | "rfc7208";
  readonly evaluatedBy: {
    readonly label: typeof AUTHENTICATION_EVALUATED_BY_LABEL;
    readonly identifier: string;
  };
  readonly provenance: typeof AUTHENTICATION_UNVERIFIED_PROVENANCE;
  readonly identityProperties: readonly AuthenticationIdentityProperty[];
  /** Compatibility projection of the last valid identity property. */
  readonly identityDomain: string | null;
  readonly action: string | null;
  readonly reasonCode: string | null;
  readonly deviations: readonly AuthenticationDialectDeviation[];
}

export interface AuthenticationIdentityProperty {
  readonly ptype: "header" | "smtp";
  readonly property: "from" | "d" | "i" | "mailfrom" | "helo";
  readonly identityDomain: string | null;
}

export interface ArcFailureExplanation {
  readonly kind: "advisory-failure-explanation";
  readonly sealingDomain: string;
  readonly instance: number;
  readonly provenance: typeof AUTHENTICATION_UNVERIFIED_PROVENANCE;
  /** ARC observations explain a failure; they never rescue or upgrade a verdict. */
  readonly trustEffect: "none";
}

export interface ParsedAuthenticationEvidence {
  readonly observations: readonly AuthenticationObservation[];
  readonly arcExplanation: ArcFailureExplanation | null;
}

/**
 * An internal attestation produced only after RFC 8617 signature validation
 * and local trust-anchor policy. Header fields cannot create this value.
 */
export interface ArcValidationAttestation {
  readonly status: "pass" | "fail";
  readonly cryptographicallyVerified: true;
  readonly trustAnchor: string;
}

export interface AuthenticationEvidenceInput {
  readonly authenticationResults: readonly string[];
  readonly receivedSpf?: readonly string[];
  readonly arcAuthenticationResults?: readonly string[];
  readonly arcSeals?: readonly string[];
  readonly arcValidation?: ArcValidationAttestation;
}

export interface AuthenticationHeaderLimits {
  readonly headerCount: number;
  readonly headerBytes: number;
  readonly resultCount: number;
  readonly commentDepth: number;
}

export const DEFAULT_AUTHENTICATION_HEADER_LIMITS: AuthenticationHeaderLimits = Object.freeze({
  headerCount: 64,
  headerBytes: 256 * 1024,
  resultCount: 128,
  commentDepth: 8,
});

export class AuthenticationHeaderError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AuthenticationHeaderError";
  }
}

// IANA Email Authentication Result Names, checked 2026-08-30 against the
// registry updated 2026-05-22. Deprecated entries remain registered entries;
// callers may decide separately whether they are useful.
const registeredResults: ReadonlyMap<string, ReadonlySet<string>> = new Map<
  string,
  ReadonlySet<string>
>([
  ["arc", new Set(["none", "pass", "fail"])],
  ["auth", new Set(["none", "pass", "fail", "temperror", "permerror"])],
  ["dkim", new Set(["none", "pass", "fail", "policy", "neutral", "temperror", "permerror"])],
  [
    "dkim-adsp",
    new Set(["discard", "fail", "none", "nxdomain", "pass", "permerror", "temperror", "unknown"]),
  ],
  ["dkim-atps", new Set(["fail", "none", "pass", "permerror", "temperror"])],
  ["dmarc", new Set(["none", "pass", "fail", "temperror", "permerror"])],
  ["dnswl", new Set(["none", "pass", "permerror", "temperror"])],
  ["domainkeys", new Set(["neutral", "none", "pass", "permerror", "policy", "temperror"])],
  ["iprev", new Set(["pass", "fail", "temperror", "permerror"])],
  ["rrvs", new Set(["fail", "none", "pass", "permerror", "temperror", "unknown"])],
  [
    "sender-id",
    new Set([
      "fail",
      "hardfail",
      "neutral",
      "none",
      "pass",
      "permerror",
      "policy",
      "softfail",
      "temperror",
    ]),
  ],
  ["smime", new Set(["fail", "neutral", "none", "pass", "permerror", "policy", "temperror"])],
  [
    "spf",
    new Set([
      "none",
      "neutral",
      "pass",
      "fail",
      "hardfail",
      "softfail",
      "policy",
      "temperror",
      "permerror",
    ]),
  ],
  ["vbr", new Set(["fail", "none", "pass", "permerror", "temperror"])],
]);

interface ParsedProperties {
  readonly identityProperties: readonly AuthenticationIdentityProperty[];
  readonly identityDomain: string | null;
  readonly action: string | null;
  readonly reasonCode: string | null;
  readonly bareAction: boolean;
}

interface MutableBudget {
  results: number;
}

export function parseAuthenticationEvidence(
  input: AuthenticationEvidenceInput,
  options: {
    readonly dialect: AuthenticationDialect;
    /** The caller's trusted route/config policy; message headers never select it. */
    readonly arcAuthenticationResults?: "disabled" | "rfc8617" | "rfc8617-microsoft-365";
    readonly limits?: Partial<AuthenticationHeaderLimits>;
  },
): ParsedAuthenticationEvidence {
  const limits = resolveLimits(options.limits);
  const authenticationResults = input.authenticationResults;
  const receivedSpf = input.receivedSpf ?? [];
  const arcAuthenticationResults = input.arcAuthenticationResults ?? [];
  const arcSeals = input.arcSeals ?? [];
  const allHeaders = [
    ...authenticationResults,
    ...receivedSpf,
    ...arcAuthenticationResults,
    ...arcSeals,
  ];
  enforceHeaderBudget(allHeaders, limits);
  const budget: MutableBudget = { results: 0 };
  const observations: AuthenticationObservation[] = [];

  for (const value of authenticationResults) {
    observations.push(
      ...parseAuthenticationResultsValue(
        value,
        options.dialect,
        "authentication-results",
        limits,
        budget,
      ),
    );
  }
  for (const value of receivedSpf) {
    observations.push(parseReceivedSpfValue(value, limits, budget));
  }
  for (const value of arcAuthenticationResults) {
    if (
      options.arcAuthenticationResults !== "rfc8617" &&
      options.arcAuthenticationResults !== "rfc8617-microsoft-365"
    ) {
      throw new AuthenticationHeaderError("arc-authentication-results-disabled");
    }
    const payload = parseArcAuthenticationResultsPayload(value, limits);
    observations.push(
      ...parseAuthenticationResultsValue(
        payload,
        // RFC 8617 defines AAR as an instance tag followed by an RFC 8601
        // authres-payload. It is not a provider dialect, so an attacker
        // cannot select relaxed provider parsing by choosing ARC syntax.
        "rfc8601",
        "arc-authentication-results",
        limits,
        budget,
        // This provider can carry a bare action property inside an otherwise
        // RFC 8601-shaped AAR. The trusted route policy enables only this
        // bounded deviation; the dialect remains fixed to RFC 8601.
        options.arcAuthenticationResults === "rfc8617-microsoft-365",
      ),
    );
  }

  return {
    observations,
    arcExplanation: parseArcExplanation(arcSeals, input.arcValidation, limits),
  };
}

const MICROSOFT_365_AUTHSERV_ID = "mx.microsoft.com";

/**
 * Selects the grammar for one plain Authentication-Results value. The header
 * is sender-controlled, so the trusted route policy alone never relaxes it:
 * only a header that leads with the Microsoft 365 receiving infrastructure's
 * own authserv-id, arriving on the Microsoft journal route, is read in that
 * receiver's dialect. Anything else stays strict RFC 8601, so a header that
 * omits or substitutes the authserv-id gains no relaxed parsing.
 */
export function plainAuthenticationResultsDialect(
  value: string,
  routePolicy: "rfc8601-only" | "rfc8617-arc" | "rfc8617-arc-microsoft-365" | undefined,
): AuthenticationDialect {
  if (routePolicy !== "rfc8617-arc-microsoft-365") return "rfc8601";
  let first: string | undefined;
  try {
    [first] = splitStructured(value, DEFAULT_AUTHENTICATION_HEADER_LIMITS.commentDepth);
  } catch (error: unknown) {
    // Selection never throws: the strict parse that follows reports the defect.
    if (error instanceof AuthenticationHeaderError) return "rfc8601";
    throw error;
  }
  const tokens = (first ?? "").trim().split(/\s+/);
  return tokens[0]?.toLowerCase() === MICROSOFT_365_AUTHSERV_ID &&
    tokens.length <= 2 &&
    (tokens[1] === undefined || tokens[1] === "1")
    ? "microsoft-365-provisional"
    : "rfc8601";
}

/** RFC 8617 section 4.1.1: `instance [CFWS] ";" authres-payload`. */
function parseArcAuthenticationResultsPayload(
  value: string,
  limits: AuthenticationHeaderLimits,
): string {
  const segments = splitStructured(value, limits.commentDepth);
  const instance = /^i\s*=\s*([0-9]{1,2})$/i.exec(segments[0] ?? "");
  if (
    instance === null ||
    Number(instance[1]) < 1 ||
    Number(instance[1]) > 50 ||
    segments.length < 2 ||
    segments.some((segment) => segment === "")
  ) {
    throw new AuthenticationHeaderError("malformed-arc-authentication-results");
  }
  return segments.slice(1).join(";");
}

function parseAuthenticationResultsValue(
  value: string,
  dialect: AuthenticationDialect,
  sourceHeader: "authentication-results" | "arc-authentication-results",
  limits: AuthenticationHeaderLimits,
  budget: MutableBudget,
  allowArcBareAction = false,
): AuthenticationObservation[] {
  const segments = splitStructured(value, limits.commentDepth);
  if (segments.length === 0) throw new AuthenticationHeaderError("malformed-header");
  if (segments.some((segment) => segment === "")) {
    throw new AuthenticationHeaderError("malformed-header");
  }
  const microsoft = dialect === "microsoft-365-provisional";
  let index = 0;
  let evaluatedBy = "not-supplied";
  const activeDeviations: AuthenticationDialectDeviation[] = [];

  if (looksLikeMethodResult(segments[0] ?? "")) {
    if (!microsoft) throw new AuthenticationHeaderError("missing-authserv-id");
    activeDeviations.push("missing-authserv-id");
  } else {
    evaluatedBy = parseAuthservId(segments[0] ?? "");
    index = 1;
  }

  const observations: AuthenticationObservation[] = [];
  for (; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    if (segment.toLowerCase() === "none") continue;
    const resultMatch =
      /^([a-z][a-z0-9_-]*)(?:\s*\/\s*[0-9]+)?\s*=\s*([a-z][a-z0-9_-]*)([\s\S]*)$/i.exec(segment);
    if (resultMatch === null) {
      if (!microsoft) throw new AuthenticationHeaderError("malformed-header");
      evaluatedBy = parseAuthservId(segment);
      if (!activeDeviations.includes("interleaved-authserv-id")) {
        activeDeviations.push("interleaved-authserv-id");
      }
      continue;
    }
    chargeResult(budget, limits);
    const method = boundedToken(resultMatch[1]?.toLowerCase() ?? "", "malformed-method");
    const result = boundedToken(resultMatch[2]?.toLowerCase() ?? "", "malformed-result");
    const properties = parseProperties(
      resultMatch[3] ?? "",
      method,
      microsoft,
      allowArcBareAction && sourceHeader === "arc-authentication-results",
    );
    const deviations = [...activeDeviations];
    const resultClass = classifyResult(method, result, dialect, deviations);
    if (properties.bareAction) deviations.push("bare-action-property");
    observations.push({
      sourceHeader,
      method,
      result,
      resultClass,
      dialect,
      evaluatedBy: { label: AUTHENTICATION_EVALUATED_BY_LABEL, identifier: evaluatedBy },
      provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
      identityProperties: properties.identityProperties,
      identityDomain: properties.identityDomain,
      action: properties.action,
      reasonCode: properties.reasonCode,
      deviations,
    });
  }
  if (observations.length === 0 && !segments.some((segment) => segment.toLowerCase() === "none")) {
    throw new AuthenticationHeaderError("malformed-header");
  }
  return observations;
}

function parseReceivedSpfValue(
  value: string,
  limits: AuthenticationHeaderLimits,
  budget: MutableBudget,
): AuthenticationObservation {
  const segments = splitStructured(value, limits.commentDepth);
  const result = /^([a-z][a-z0-9_-]*)\b/i.exec(segments[0] ?? "")?.[1]?.toLowerCase();
  if (result === undefined || !registeredResults.get("spf")?.has(result)) {
    throw new AuthenticationHeaderError("malformed-received-spf");
  }
  chargeResult(budget, limits);
  let receiver = "not-supplied";
  for (const segment of segments.slice(1)) {
    const match = /^receiver\s*=\s*(?:"([^"]+)"|([^\s]+))$/i.exec(segment);
    if (match === null) continue;
    receiver = requiredDomain(match[1] ?? match[2] ?? "", "malformed-received-spf");
  }
  return {
    sourceHeader: "received-spf",
    method: "spf",
    result,
    resultClass: "registered",
    dialect: "rfc7208",
    evaluatedBy: { label: AUTHENTICATION_EVALUATED_BY_LABEL, identifier: receiver },
    provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
    identityProperties: [],
    identityDomain: null,
    action: null,
    reasonCode: null,
    deviations: [],
  };
}

function parseProperties(
  rest: string,
  method: string,
  microsoft: boolean,
  allowArcBareAction: boolean,
): ParsedProperties {
  const identityProperties: AuthenticationIdentityProperty[] = [];
  let identityDomain: string | null = null;
  let action: string | null = null;
  let reasonCode: string | null = null;
  let bareAction = false;
  const propertyPattern =
    /(?:^|\s)([a-z][a-z0-9-]*(?:\s*\.\s*[a-z][a-z0-9-]*)?)\s*=\s*("(?:\\[\s\S]|[^"\\])*"|[^\s]+)/gi;
  for (const match of rest.matchAll(propertyPattern)) {
    const name = (match[1] ?? "").replace(/\s+/g, "").toLowerCase();
    const value = unquote(match[2] ?? "");
    if (name === "action") {
      if (!microsoft && (!allowArcBareAction || value.toLowerCase() !== "none")) {
        throw new AuthenticationHeaderError("malformed-property");
      }
      action = boundedToken(value, "malformed-property");
      bareAction = true;
    } else if (name === "reason" && method === "compauth") {
      if (!/^[0-9]{3}$/.test(value))
        throw new AuthenticationHeaderError("malformed-compauth-reason");
      reasonCode = value;
    } else if (isIdentityPropertyName(name)) {
      const domain = domainFromIdentity(value);
      const [ptype, property] = name.split(".") as [
        AuthenticationIdentityProperty["ptype"],
        AuthenticationIdentityProperty["property"],
      ];
      identityProperties.push({ ptype, property, identityDomain: domain });
      if (domain !== null) identityDomain = domain;
    }
  }
  return { identityProperties, identityDomain, action, reasonCode, bareAction };
}

function isIdentityPropertyName(
  name: string,
): name is "header.from" | "header.d" | "header.i" | "smtp.mailfrom" | "smtp.helo" {
  // header.i is the RFC 6376 agent or user identifier; some receivers report
  // the DKIM signer only through it (`header.i=@domain`).
  return ["header.from", "header.d", "header.i", "smtp.mailfrom", "smtp.helo"].includes(name);
}

function classifyResult(
  method: string,
  result: string,
  dialect: AuthenticationDialect,
  deviations: AuthenticationDialectDeviation[],
): AuthenticationObservation["resultClass"] {
  if (registeredResults.get(method)?.has(result) === true) return "registered";
  if (dialect === "microsoft-365-provisional") {
    if (method === "compauth" && ["none", "pass", "fail", "softpass"].includes(result)) {
      deviations.push("receiver-extension-method");
      return "receiver-extension";
    }
    if (method === "dmarc" && result === "bestguesspass") {
      deviations.push("receiver-extension-result");
      return "receiver-extension";
    }
  }
  return "unregistered-extension";
}

function parseArcExplanation(
  values: readonly string[],
  validation: ArcValidationAttestation | undefined,
  limits: AuthenticationHeaderLimits,
): ArcFailureExplanation | null {
  if (values.length === 0) return null;
  if (values.length > 50) throw new AuthenticationHeaderError("arc-set-count-exceeded");
  const allowedTags = new Set(["i", "a", "b", "d", "s", "t", "cv"]);
  const requiredTags = ["i", "a", "b", "d", "s", "cv"] as const;
  const seals = values.map((value) => {
    const tags = new Map<string, string>();
    for (const segment of splitStructured(value, limits.commentDepth)) {
      const match = /^([a-z][a-z0-9-]*)\s*=\s*(.+)$/i.exec(segment);
      const name = match?.[1]?.toLowerCase();
      if (match === null || name === undefined || !allowedTags.has(name) || tags.has(name)) {
        throw new AuthenticationHeaderError("malformed-arc-seal");
      }
      tags.set(name, unquote(match[2]?.trim() ?? ""));
    }
    if (requiredTags.some((name) => !tags.has(name))) {
      throw new AuthenticationHeaderError("malformed-arc-seal");
    }
    const instance = Number(tags.get("i"));
    const cv = tags.get("cv")?.toLowerCase();
    const domain = requiredDomain(tags.get("d") ?? "", "malformed-arc-seal");
    if (
      !Number.isSafeInteger(instance) ||
      instance < 1 ||
      instance > 50 ||
      !["none", "pass", "fail"].includes(cv ?? "")
    ) {
      throw new AuthenticationHeaderError("malformed-arc-seal");
    }
    return { instance, cv: cv as "none" | "pass" | "fail", domain };
  });
  // RFC 8617 section 5.2: a failed chain is handled as no ARC chain.
  if (seals.some((seal) => seal.cv === "fail")) return null;
  seals.sort((left, right) => left.instance - right.instance);
  for (let index = 0; index < seals.length; index += 1) {
    if (seals[index]?.instance !== index + 1)
      throw new AuthenticationHeaderError("malformed-arc-chain");
    const expectedCv = index === 0 ? "none" : "pass";
    if (seals[index]?.cv !== expectedCv) throw new AuthenticationHeaderError("malformed-arc-chain");
  }
  if (validation === undefined || validation.status === "fail") return null;
  const highest = seals.at(-1);
  if (highest === undefined) return null;
  const trustAnchor = requiredDomain(validation.trustAnchor, "malformed-arc-trust-anchor");
  if (trustAnchor !== highest.domain) {
    throw new AuthenticationHeaderError("arc-trust-anchor-mismatch");
  }
  return {
    kind: "advisory-failure-explanation",
    sealingDomain: highest.domain,
    instance: highest.instance,
    provenance: AUTHENTICATION_UNVERIFIED_PROVENANCE,
    trustEffect: "none",
  };
}

function splitStructured(value: string, maximumCommentDepth: number): string[] {
  const segments: string[] = [];
  let current = "";
  let commentDepth = 0;
  let quoted = false;
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      if (commentDepth === 0) current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && (quoted || commentDepth > 0)) {
      if (quoted && commentDepth === 0) current += character;
      escaped = true;
      continue;
    }
    if (quoted) {
      current += character;
      if (character === '"') quoted = false;
      continue;
    }
    if (commentDepth > 0) {
      if (character === "(") {
        commentDepth += 1;
        if (commentDepth > maximumCommentDepth) {
          throw new AuthenticationHeaderError("comment-depth-exceeded");
        }
      } else if (character === ")") {
        commentDepth -= 1;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
      current += character;
    } else if (character === "(") {
      commentDepth = 1;
    } else if (character === ")") {
      throw new AuthenticationHeaderError("malformed-header");
    } else if (character === ";") {
      segments.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  if (quoted || escaped || commentDepth !== 0)
    throw new AuthenticationHeaderError("malformed-header");
  segments.push(current.trim());
  return segments;
}

function parseAuthservId(value: string): string {
  const tokens = value.trim().split(/\s+/);
  const identifier = tokens[0]?.toLowerCase() ?? "";
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?$/.test(identifier)) {
    throw new AuthenticationHeaderError("malformed-authserv-id");
  }
  const version = tokens[1];
  if (tokens.length > 2 || (version !== undefined && version !== "1")) {
    throw new AuthenticationHeaderError("unsupported-authres-version");
  }
  return identifier;
}

function looksLikeMethodResult(value: string): boolean {
  return /^[a-z][a-z0-9_-]*(?:\s*\/\s*[0-9]+)?\s*=/i.test(value);
}

function enforceHeaderBudget(values: readonly string[], limits: AuthenticationHeaderLimits): void {
  if (values.length > limits.headerCount)
    throw new AuthenticationHeaderError("header-count-exceeded");
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const value of values) {
    bytes += encoder.encode(value).byteLength;
    if (bytes > limits.headerBytes) throw new AuthenticationHeaderError("header-bytes-exceeded");
  }
}

function chargeResult(budget: MutableBudget, limits: AuthenticationHeaderLimits): void {
  budget.results += 1;
  if (budget.results > limits.resultCount)
    throw new AuthenticationHeaderError("result-count-exceeded");
}

function resolveLimits(
  overrides: Partial<AuthenticationHeaderLimits> | undefined,
): AuthenticationHeaderLimits {
  const limits = {
    headerCount: overrides?.headerCount ?? DEFAULT_AUTHENTICATION_HEADER_LIMITS.headerCount,
    headerBytes: overrides?.headerBytes ?? DEFAULT_AUTHENTICATION_HEADER_LIMITS.headerBytes,
    resultCount: overrides?.resultCount ?? DEFAULT_AUTHENTICATION_HEADER_LIMITS.resultCount,
    commentDepth: overrides?.commentDepth ?? DEFAULT_AUTHENTICATION_HEADER_LIMITS.commentDepth,
  };
  if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value < 1)) {
    throw new AuthenticationHeaderError("invalid-limits");
  }
  return limits;
}

function domainFromIdentity(value: string): string | null {
  const candidate = value.includes("@") ? value.slice(value.lastIndexOf("@") + 1) : value;
  const normalized = candidate.replace(/^<|>$/g, "").toLowerCase();
  // A sender identity is a multi-label domain. Receivers fill the property
  // with a placeholder such as `header.d=none` for an unsigned message, and a
  // single label must not surface as the identity of a signer or sender.
  return normalized.includes(".") && isDomain(normalized) ? normalized : null;
}

function requiredDomain(value: string, code: string): string {
  const normalized = value.toLowerCase();
  if (!isDomain(normalized)) throw new AuthenticationHeaderError(code);
  return normalized;
}

function isDomain(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

function boundedToken(value: string, code: string): string {
  const normalized = value.toLowerCase();
  if (!/^[a-z][a-z0-9._-]{0,31}$/.test(normalized)) throw new AuthenticationHeaderError(code);
  return normalized;
}

function unquote(value: string): string {
  return value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1).replace(/\\([\s\S])/g, "$1")
    : value;
}
