#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const PLACEHOLDER_PREFIX = "__WAVE31_";
const REPORT_RECEIVER = "example.invalid";
const REPORT_BEGIN = "1786924800";
const REPORT_END = "1787011200";
const TEMPLATES = Object.freeze({
  forwarded: "wave31-forwarded-population.eml.tmpl",
  "platform-remediation": "wave31-platform-remediation-population.eml.tmpl",
});
const executeFile = promisify(execFile);
const RFC9990_SCHEMA = new URL("rfc9990-aggregate.xsd", import.meta.url);

/**
 * Render a controlled aggregate report for the Wave 31 live proof. Runtime-only values are supplied
 * by the root operator; the checked-in templates contain no live domain or source address. The
 * resulting population is operator-included after an audited override, never authentically included.
 *
 * @param {{ kind: "forwarded" | "platform-remediation", domain: string, sourceIp: string, reportId: string }} options
 * @returns {Promise<string>}
 */
export async function renderWave31Population(options) {
  const kind = validateKind(options?.kind);
  const domain = validateFixtureDomain(options?.domain);
  const sourceIp = validateSourceIp(options?.sourceIp);
  const reportId = validateReportId(options?.reportId);
  const attachmentFilename = `${REPORT_RECEIVER}!${domain}!${REPORT_BEGIN}!${REPORT_END}!${reportId}.xml`;
  const subject = `Report Domain: ${domain} Submitter: ${REPORT_RECEIVER} Report-ID: <${reportId}>`;
  const template = await readFile(new URL(TEMPLATES[kind], import.meta.url), "utf8");
  const rendered = template
    .replaceAll("__WAVE31_FIXTURE_DOMAIN__", escapeXml(domain))
    .replaceAll("__WAVE31_SOURCE_IP__", escapeXml(sourceIp))
    .replaceAll("__WAVE31_REPORT_ID__", escapeXml(reportId))
    .replaceAll("__WAVE31_ATTACHMENT_FILENAME__", attachmentFilename)
    .replaceAll("__WAVE31_REPORT_SUBJECT__", subject)
    .replace(/\r?\n/gu, "\r\n");
  if (rendered.includes(PLACEHOLDER_PREFIX)) {
    throw new Error("Wave 31 population template has an unreplaced placeholder.");
  }
  await validateRfc9990AggregateXml(extractXmlAttachment(rendered));
  return rendered;
}

/**
 * Validate an aggregate XML document using the schema published in RFC 9990 Appendix A.
 * The controlled population renderer is a local operator tool, so it fails closed when the
 * platform XSD validator is unavailable instead of emitting a report that would be dead-lettered.
 *
 * @param {Uint8Array | string} xml
 * @returns {Promise<void>}
 */
export async function validateRfc9990AggregateXml(xml) {
  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "dmarc-reporties-rfc9990-"));
  const documentPath = path.join(temporaryDirectory, "aggregate.xml");
  try {
    await writeFile(documentPath, xml);
    await executeFile("xmllint", [
      "--noout",
      "--schema",
      fileURLToPath(RFC9990_SCHEMA),
      documentPath,
    ]);
  } catch (error) {
    throw new Error("RFC 9990 schema validation failed for the controlled aggregate report.", {
      cause: error,
    });
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function extractXmlAttachment(message) {
  const start = message.indexOf("<?xml");
  const end = message.indexOf("\r\n--", start);
  if (start < 0 || end < 0) {
    throw new Error("Wave 31 population template is missing its aggregate XML attachment.");
  }
  return message.slice(start, end);
}

function validateKind(value) {
  if (typeof value !== "string" || !Object.hasOwn(TEMPLATES, value)) {
    throw new Error("Wave 31 population kind must be forwarded or platform-remediation.");
  }
  return /** @type {"forwarded" | "platform-remediation"} */ (value);
}

export function validateFixtureDomain(value) {
  if (typeof value !== "string") throw new Error("Wave 31 fixture domain is required.");
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    !domain.includes(".") ||
    !domain
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  ) {
    throw new Error("Wave 31 fixture domain must be a valid DNS name.");
  }
  return domain;
}

export function validateSourceIp(value) {
  if (typeof value !== "string" || isIP(value.trim()) === 0) {
    throw new Error("Wave 31 source IP must be a valid IPv4 or IPv6 address.");
  }
  return value.trim();
}

export function validateReportId(value) {
  if (typeof value !== "string" || !/^wave31[A-Za-z0-9]{1,119}$/u.test(value.trim())) {
    throw new Error(
      "Wave 31 report ID must start with wave31 and contain only alphanumeric characters.",
    );
  }
  return value.trim();
}

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function argumentsMap(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for ${argument}`);
    values.set(argument.slice(2), value);
    index += 1;
  }
  return values;
}

function required(values, name) {
  const value = values.get(name);
  if (value === undefined || value.trim() === "") throw new Error(`--${name} is required.`);
  return value;
}

async function main() {
  const values = argumentsMap(process.argv.slice(2));
  const rendered = await renderWave31Population({
    kind: required(values, "kind"),
    domain: required(values, "domain"),
    sourceIp: required(values, "source-ip"),
    reportId: required(values, "report-id"),
  });
  process.stdout.write(rendered);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
