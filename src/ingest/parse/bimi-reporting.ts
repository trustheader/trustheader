import type { ParsedAggregateExtension } from "./types";

export const BIMI_REPORTING_DRAFT_VERSION = "draft-adams-bimi-reporting-11" as const;

export type ParsedBimiReportingStatus = "available" | "malformed";
export type ParsedBimiErrorCategory = "assertion" | "evidence" | "indicator" | "undefined";
export type ParsedBimiErrorClass = "temp" | "perm";

export interface ParsedBimiReportingError {
  readonly category: ParsedBimiErrorCategory;
  readonly class: ParsedBimiErrorClass | null;
  readonly type: string | null;
  readonly description: string | null;
  readonly count: number | null;
}

export interface ParsedBimiReportingEvidenceDocument {
  readonly date: string | null;
  readonly issuer: string | null;
  readonly type: string | null;
  readonly url: string | null;
}

export interface ParsedBimiReportingAssertion {
  readonly selector: string | null;
  readonly logo: string | null;
  readonly authorityEvidence: string | null;
  readonly evidence: ParsedBimiReportingEvidenceDocument | null;
  readonly errors: readonly ParsedBimiReportingError[];
}

export interface ParsedBimiReportingDomain {
  readonly alignedDomain: string | null;
  readonly assertionDomain: string | null;
  readonly assertions: readonly ParsedBimiReportingAssertion[];
}

export interface ParsedBimiReporting {
  readonly status: ParsedBimiReportingStatus;
  readonly draftVersion: typeof BIMI_REPORTING_DRAFT_VERSION;
  readonly namespace: string;
  readonly issues: readonly string[];
  readonly domains: readonly ParsedBimiReportingDomain[];
}

const ERROR_TYPES: Readonly<Record<ParsedBimiErrorCategory, ReadonlySet<string> | null>> = {
  assertion: new Set(["retrieval", "parsing"]),
  evidence: new Set(["retrieval", "parsing", "validation", "expired", "revoked", "policy"]),
  indicator: new Set(["retrieval", "parsing", "validation"]),
  undefined: null,
};

/**
 * Projects the BIMI reporting draft from RFC 9990's already-bounded extension
 * tree. The draft does not publish an XML namespace, so recognition is by the
 * `bimi` local name only after the generic parser has admitted a namespaced
 * file-level extension. Raw XML is never reparsed here.
 */
export function extractBimiReporting(
  extensions: readonly ParsedAggregateExtension[],
): ParsedBimiReporting | undefined {
  const roots = extensions.filter((extension) => extension.local === "bimi");
  if (roots.length === 0) return undefined;

  const root = roots[0];
  if (root === undefined) return undefined;
  const issues: string[] = [];
  if (roots.length > 1) issues.push("The report contains more than one BIMI reporting root.");
  if (root.namespace.trim() === "") {
    issues.push("The BIMI reporting root is not carried in a namespaced RFC 9990 extension.");
  }
  checkOnlyChildren(root, new Set(["domain"]), "bimi", issues);

  const domains = childrenNamed(root, "domain").map((domain, index) =>
    parseDomain(domain, index, issues),
  );
  if (domains.length === 0) issues.push("The BIMI reporting root has no domain elements.");

  const domainTuples = new Set<string>();
  for (const domain of domains) {
    if (domain.alignedDomain === null || domain.assertionDomain === null) continue;
    const tuple = `${domain.alignedDomain}\u0000${domain.assertionDomain}`;
    if (domainTuples.has(tuple))
      issues.push("A BIMI aligned/assertion domain tuple is duplicated.");
    domainTuples.add(tuple);
  }

  return {
    status: issues.length === 0 ? "available" : "malformed",
    draftVersion: BIMI_REPORTING_DRAFT_VERSION,
    namespace: root.namespace,
    issues,
    domains,
  };
}

function parseDomain(
  node: ParsedAggregateExtension,
  domainIndex: number,
  issues: string[],
): ParsedBimiReportingDomain {
  const path = `bimi/domain[${domainIndex}]`;
  checkOnlyAttributes(node, new Set(["aligned", "assertion"]), path, issues);
  checkOnlyChildren(node, new Set(["assertion"]), path, issues);
  const alignedDomain = requiredAttribute(node, "aligned", `${path} domain aligned`, issues);
  const assertionDomain = requiredAttribute(node, "assertion", `${path} domain assertion`, issues);
  const assertionNodes = childrenNamed(node, "assertion");
  if (assertionNodes.length === 0) issues.push(`${path} has no assertion elements.`);
  const assertions = assertionNodes.map((assertion, index) =>
    parseAssertion(assertion, `${path}/assertion[${index}]`, issues),
  );

  const assertionTuples = new Set<string>();
  for (const assertion of assertions) {
    if (
      assertion.selector === null ||
      assertion.logo === null ||
      assertion.authorityEvidence === null
    )
      continue;
    const tuple = `${assertion.selector}\u0000${assertion.logo}\u0000${assertion.authorityEvidence}`;
    if (assertionTuples.has(tuple)) issues.push(`${path} contains a duplicated assertion tuple.`);
    assertionTuples.add(tuple);
  }

  return { alignedDomain, assertionDomain, assertions };
}

function parseAssertion(
  node: ParsedAggregateExtension,
  path: string,
  issues: string[],
): ParsedBimiReportingAssertion {
  checkOnlyAttributes(node, new Set(["selector", "l", "a"]), path, issues);
  checkOnlyChildren(node, new Set(["evidence", "errors"]), path, issues);
  const selector = requiredAttribute(node, "selector", `${path} selector`, issues);
  const logo = requiredAttribute(node, "l", `${path} logo l`, issues);
  const authorityEvidence = requiredAttribute(
    node,
    "a",
    `${path} authority evidence a`,
    issues,
    true,
  );
  const evidenceNodes = childrenNamed(node, "evidence");
  if (evidenceNodes.length > 1) issues.push(`${path} contains more than one evidence element.`);
  const evidence = evidenceNodes[0]
    ? parseEvidence(evidenceNodes[0], `${path}/evidence`, issues)
    : null;
  if ((authorityEvidence ?? "") !== "" && (evidence === null || evidence.url === null)) {
    issues.push(`${path}/evidence requires evidence-url when assertion a is populated.`);
  }
  const errorsNodes = childrenNamed(node, "errors");
  if (errorsNodes.length > 1) issues.push(`${path} contains more than one errors element.`);
  const errors = errorsNodes[0] ? parseErrors(errorsNodes[0], `${path}/errors`, issues) : [];
  return { selector, logo, authorityEvidence, evidence, errors };
}

function parseEvidence(
  node: ParsedAggregateExtension,
  path: string,
  issues: string[],
): ParsedBimiReportingEvidenceDocument {
  checkOnlyAttributes(
    node,
    new Set(["evidence-date", "evidence-issuer", "evidence-type", "evidence-url"]),
    path,
    issues,
  );
  checkOnlyChildren(node, new Set(), path, issues);
  if (node.text !== null) issues.push(`${path} must be an empty element.`);
  return {
    date: optionalAttribute(node, "evidence-date"),
    issuer: optionalAttribute(node, "evidence-issuer"),
    type: optionalAttribute(node, "evidence-type"),
    url: optionalAttribute(node, "evidence-url"),
  };
}

function parseErrors(
  node: ParsedAggregateExtension,
  path: string,
  issues: string[],
): ParsedBimiReportingError[] {
  checkOnlyAttributes(node, new Set(), path, issues);
  checkOnlyChildren(node, new Set(Object.keys(ERROR_TYPES)), path, issues);
  const errors: ParsedBimiReportingError[] = [];
  const tuples = new Set<string>();
  for (const [index, child] of node.children.entries()) {
    if (!isErrorCategory(child.local)) continue;
    const errorPath = `${path}/${child.local}[${index}]`;
    const error = parseError(child, child.local, errorPath, issues);
    const tuple = `${error.category}\u0000${error.class ?? ""}\u0000${error.type ?? ""}`;
    if (tuples.has(tuple)) issues.push(`${path} contains a duplicated BIMI error tuple.`);
    tuples.add(tuple);
    errors.push(error);
  }
  if (errors.length === 0) issues.push(`${path} has no error elements and must be omitted.`);
  return errors;
}

function parseError(
  node: ParsedAggregateExtension,
  category: ParsedBimiErrorCategory,
  path: string,
  issues: string[],
): ParsedBimiReportingError {
  const allowedAttributes =
    category === "undefined"
      ? new Set(["class", "description"])
      : new Set(["class", "type", "description"]);
  checkOnlyAttributes(node, allowedAttributes, path, issues);
  checkOnlyChildren(node, new Set(), path, issues);

  const classValue = requiredAttribute(node, "class", `${path} error class`, issues);
  const errorClass = classValue === "temp" || classValue === "perm" ? classValue : null;
  if (classValue !== null && errorClass === null) {
    issues.push(`${path} error class must be temp or perm.`);
  }

  const typeValue = optionalAttribute(node, "type");
  const allowedTypes = ERROR_TYPES[category];
  if (allowedTypes !== null && (typeValue === null || !allowedTypes.has(typeValue))) {
    issues.push(`${path} error type is missing or unsupported for ${category}.`);
  }
  const description = optionalAttribute(node, "description");
  if (description !== null && description.length > 256) {
    issues.push(`${path} error description exceeds 256 characters.`);
  }
  const count = positiveInteger(node.text);
  if (count === null) issues.push(`${path} error count must be a positive integer.`);

  return {
    category,
    class: errorClass,
    type: category === "undefined" ? null : typeValue,
    description,
    count,
  };
}

function requiredAttribute(
  node: ParsedAggregateExtension,
  name: string,
  label: string,
  issues: string[],
  allowEmpty = false,
): string | null {
  if (!(name in node.attributes)) {
    issues.push(`${label} attribute is required.`);
    return null;
  }
  const value = node.attributes[name]?.trim() ?? "";
  if (!allowEmpty && value === "") {
    issues.push(`${label} attribute must not be empty.`);
    return null;
  }
  return value;
}

function optionalAttribute(node: ParsedAggregateExtension, name: string): string | null {
  const value = node.attributes[name]?.trim();
  return value === undefined || value === "" ? null : value;
}

function childrenNamed(node: ParsedAggregateExtension, local: string): ParsedAggregateExtension[] {
  return node.children.filter((child) => child.local === local);
}

function checkOnlyAttributes(
  node: ParsedAggregateExtension,
  allowed: ReadonlySet<string>,
  path: string,
  issues: string[],
): void {
  for (const name of Object.keys(node.attributes)) {
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    if (!allowed.has(name)) issues.push(`${path} contains unsupported attribute ${name}.`);
  }
}

function checkOnlyChildren(
  node: ParsedAggregateExtension,
  allowed: ReadonlySet<string>,
  path: string,
  issues: string[],
): void {
  for (const child of node.children) {
    if (!allowed.has(child.local))
      issues.push(`${path} contains unsupported element ${child.local}.`);
  }
}

function isErrorCategory(value: string): value is ParsedBimiErrorCategory {
  return (
    value === "assertion" || value === "evidence" || value === "indicator" || value === "undefined"
  );
}

function positiveInteger(value: string | null): number | null {
  if (value === null || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
