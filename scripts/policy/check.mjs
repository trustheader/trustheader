#!/usr/bin/env node
/* global console */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  parseAst,
  propertyKeyName,
  stringLiteralValue,
  unwrapExpression,
  walkAst,
} from "../shared/estree.mjs";
import { parseJsonc } from "../shared/jsonc.mjs";
import { validateAlertUids } from "./alert-uids.mjs";
import { validateApiRouteAccounting } from "./api-route-accounting.mjs";
import { validateCapabilityStatus } from "./capability-status.mjs";
import { validateConfigurationDocumentation } from "./config-docs.mjs";
import { validateDatasetLicences } from "./dataset-licences.mjs";
import { validateDocsNavigation } from "./docs-nav.mjs";
import { validateProductionDeployInvocations } from "./production-deploy.mjs";
import { validateProtectedConfigLogging } from "./protected-config-logging.mjs";
import {
  formatIdentifierFinding,
  scanRepository as scanPublicIdentifiers,
} from "./public-identifiers.mjs";
import { validateUnusedBindings } from "./unused-bindings.mjs";

const root = path.resolve(process.argv[2] ?? process.cwd());
const sourceRoot = path.join(root, "src");
const migrationRoot = path.join(root, "migrations");
const wranglerPath = path.join(root, "wrangler.jsonc");
const workerNames = [
  "smtp_probe",
  "ingest",
  "processor",
  "report_auth_dns",
  "app",
  "mcp",
  "public",
];
const workflowRoot = path.join(root, ".github/workflows");
// Anyone can open a pull request here, and its workflow code runs on the runner it
// names. A self-hosted runner would run that code inside somebody's network, so only
// the standard GitHub-hosted Linux labels are accepted.
const hostedRunnerLabels = new Set([
  "ubuntu-latest",
  "ubuntu-24.04",
  "ubuntu-24.04-arm",
  "ubuntu-26.04",
  "ubuntu-26.04-arm",
]);
const REVIEW_CONCERNS = [
  "Design rule 1: review whether data-feed checks assert freshness rather than transport liveness.",
  "Design rule 5: review ingest paths for full-body buffering where incremental streaming is required.",
  "Design rule 10: review each failure mode for the correct fail-open (enrichment) or fail-closed (security) policy.",
];

async function fileExists(candidate) {
  try {
    await stat(candidate);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

async function filesBelow(directory, extension, requireMatch = true) {
  if (!(await fileExists(directory))) {
    throw new Error(`required input is missing: ${path.relative(root, directory)}/`);
  }

  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await filesBelow(candidate, extension, false)));
    } else if (entry.isFile() && candidate.endsWith(extension)) {
      result.push(candidate);
    }
  }
  if (requireMatch && result.length === 0) {
    throw new Error(
      `required input is missing: no ${extension} files below ${path.relative(root, directory)}/`,
    );
  }
  return result;
}

async function workflowFiles() {
  const byExtension = await Promise.all(
    [".yml", ".yaml"].map((extension) => filesBelow(workflowRoot, extension, false)),
  );
  return byExtension.flat();
}

function checkObservability(config, failures) {
  for (const workerName of workerNames) {
    const worker = config.env?.[workerName];
    if (!worker) {
      failures.push(`Design rule 11: missing configuration for ${workerName}.`);
      continue;
    }

    // Logs use Cloudflare's native export. Traces are exported in code, so the
    // native trace export must stay explicitly off (it creates services with no
    // deployment.environment.name).
    for (const [signal, destination, expectEnabled] of [
      ["logs", "grafana-logs", true],
      ["traces", "grafana-traces", false],
    ]) {
      const signalConfig = worker.observability?.[signal];
      const prefix = `Design rule 11: ${workerName} observability.${signal}`;
      if (!signalConfig || signalConfig.enabled !== expectEnabled) {
        failures.push(`${prefix}.enabled must be explicitly ${expectEnabled}.`);
      }
      if (
        !Array.isArray(signalConfig?.destinations) ||
        signalConfig.destinations.length !== 1 ||
        signalConfig.destinations[0] !== destination
      ) {
        failures.push(`${prefix}.destinations must be exactly ["${destination}"].`);
      }
      if (
        typeof signalConfig?.head_sampling_rate !== "number" ||
        signalConfig.head_sampling_rate < 0 ||
        signalConfig.head_sampling_rate > 1
      ) {
        failures.push(`${prefix}.head_sampling_rate must be an explicit number from 0 through 1.`);
      }
      if (typeof signalConfig?.persist !== "boolean") {
        failures.push(`${prefix}.persist must be explicitly true or false.`);
      }
    }
  }
}

function checkAppAssetAuthentication(config, failures) {
  if (config.env?.app?.assets?.run_worker_first !== true) {
    failures.push(
      "Domain contract §6: app assets must set run_worker_first to true so every dashboard request traverses Worker authentication.",
    );
  }
}

function checkWorkersDevExposure(config, failures) {
  if (
    (config.main !== undefined ||
      config.assets !== undefined ||
      config.workers_dev !== undefined) &&
    config.workers_dev !== false
  ) {
    failures.push("workers.dev exposure: top-level Worker must set workers_dev to false.");
  }
  if (config.env?.mcp?.workers_dev !== true) {
    failures.push("workers.dev exposure: mcp must set workers_dev to true.");
  }
  // Check every environment, not only the known production Worker names.
  for (const [name, worker] of Object.entries(config.env ?? {})) {
    if (name !== "mcp" && worker?.workers_dev !== false) {
      failures.push(`workers.dev exposure: ${name} must set workers_dev to false.`);
    }
  }
}

function checkUnboundedIo(relativePath, source, failures) {
  const promiseAllWithMap = /Promise\.all\s*\(\s*[\s\S]{0,500}?\.map\s*\(/g;
  if (promiseAllWithMap.test(source)) {
    failures.push(
      `Design rule 3: ${relativePath} uses Promise.all() over a mapped collection. Use the shared bounded concurrency pool for I/O.`,
    );
  }
}

function checkDetachedGlobalFetch(relativePath, source, failures) {
  if (relativePath.endsWith("src/shared/fetcher.ts")) return;
  // The global fetch loses its receiver when it is stored, destructured or
  // called through a parenthesised expression, and workerd then rejects the
  // call with "Illegal invocation". Tests never catch it because they inject
  // their own fetcher, so this has to be caught statically.
  const detached = /(\?\?|\|\|)\s*fetch\b(?!\s*\()/g;
  if (detached.test(source)) {
    failures.push(
      `Design rule 14: ${relativePath} falls back to the bare global fetch. Import defaultFetch from shared/fetcher; a detached fetch throws Illegal invocation at runtime.`,
    );
  }
  const program = parseAst(relativePath, source);
  let stored = false;
  const bindsFetch = (pattern) => {
    if (pattern === null || pattern === undefined) return false;
    if (pattern.type === "Identifier") return pattern.name === "fetch";
    if (pattern.type === "AssignmentPattern") return bindsFetch(pattern.left);
    if (pattern.type === "RestElement") return bindsFetch(pattern.argument);
    if (pattern.type === "ObjectPattern") {
      return pattern.properties.some((property) =>
        property.type === "RestElement"
          ? bindsFetch(property.argument)
          : bindsFetch(property.value),
      );
    }
    if (pattern.type === "ArrayPattern") {
      return pattern.elements.some((element) => element !== null && bindsFetch(element));
    }
    return false;
  };
  const isGlobalFetch = (ancestors) => {
    for (let index = ancestors.length - 1; index >= 0; index -= 1) {
      const scope = ancestors[index];
      if (
        (scope.type === "FunctionDeclaration" ||
          scope.type === "FunctionExpression" ||
          scope.type === "ArrowFunctionExpression") &&
        scope.params.some((parameter) => bindsFetch(parameter))
      ) {
        return false;
      }
      if (scope.type === "CatchClause" && scope.param !== null && bindsFetch(scope.param)) {
        return false;
      }
      if (scope.type === "BlockStatement" || scope.type === "Program") {
        for (const rawStatement of scope.body) {
          const statement =
            rawStatement.type === "ExportNamedDeclaration" && rawStatement.declaration !== null
              ? rawStatement.declaration
              : rawStatement;
          if (
            statement.type === "VariableDeclaration" &&
            statement.declarations.some((declaration) => bindsFetch(declaration.id))
          ) {
            return false;
          }
          if (statement.type === "FunctionDeclaration" && statement.id?.name === "fetch") {
            return false;
          }
          if (
            scope.type === "Program" &&
            statement.type === "ImportDeclaration" &&
            statement.specifiers.some((specifier) => specifier.local?.name === "fetch")
          ) {
            return false;
          }
        }
      }
    }
    return true;
  };
  const isBareFetch = (node, ancestors) => {
    if (node === null || node === undefined) return false;
    const candidate = unwrapExpression(node);
    return (
      candidate?.type === "Identifier" && candidate.name === "fetch" && isGlobalFetch(ancestors)
    );
  };
  walkAst(program, (node, ancestors) => {
    if (stored) return false;
    if (
      (node.type === "AssignmentPattern" && isBareFetch(node.right, ancestors)) ||
      (node.type === "VariableDeclarator" && isBareFetch(node.init, ancestors)) ||
      (node.type === "PropertyDefinition" && isBareFetch(node.value, ancestors)) ||
      (node.type === "Property" && node.kind === "init" && isBareFetch(node.value, ancestors)) ||
      (node.type === "AssignmentExpression" &&
        node.operator === "=" &&
        isBareFetch(node.right, ancestors))
    ) {
      stored = true;
      return false;
    }
  });
  if (stored) {
    failures.push(
      `Design rule 14: ${relativePath} stores the bare global fetch. Import defaultFetch from shared/fetcher instead.`,
    );
  }
}

function isResolverUrl(value) {
  return /^https?:\/\/[^\s"']*(?:dns-query|\/resolve)(?:[/?#]|$)/i.test(value);
}

function resolverVariableName(expression) {
  const candidate = unwrapExpression(expression);
  if (candidate?.type === "MemberExpression") {
    if (!candidate.computed && candidate.property?.type === "Identifier") {
      return candidate.property.name.startsWith("DNS_RESOLVER_");
    }
    if (candidate.computed) {
      const key = stringLiteralValue(candidate.property);
      return key !== null && key.startsWith("DNS_RESOLVER_");
    }
  }
  return false;
}

function isResolverExpression(expression, aliases) {
  const candidate = unwrapExpression(expression);
  if (candidate === null || candidate === undefined) return false;
  const literal = stringLiteralValue(candidate);
  if (
    resolverVariableName(candidate) ||
    (literal !== null && isResolverUrl(literal)) ||
    (candidate.type === "Identifier" && aliases.has(candidate.name))
  ) {
    return true;
  }
  if (candidate.type === "NewExpression") {
    return candidate.arguments.some((argument) => isResolverExpression(argument, aliases));
  }
  if (candidate.type === "TemplateLiteral") {
    return (
      candidate.quasis.some((quasi) => isResolverUrl(quasi.value.cooked ?? "")) ||
      candidate.expressions.some((item) => isResolverExpression(item, aliases))
    );
  }
  if (candidate.type === "BinaryExpression") {
    return (
      isResolverExpression(candidate.left, aliases) ||
      isResolverExpression(candidate.right, aliases)
    );
  }
  return false;
}

function resolverAliases(program) {
  const aliases = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    walkAst(program, (node) => {
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        node.init !== null &&
        isResolverExpression(node.init, aliases) &&
        !aliases.has(node.id.name)
      ) {
        aliases.add(node.id.name);
        changed = true;
      }
    });
  }
  return aliases;
}

function isFetchCall(node) {
  return node.callee?.type === "Identifier" && node.callee.name === "fetch";
}

function checkResolverBypass(relativePath, source, failures) {
  if (relativePath === "src/shared/resolver.ts" || relativePath.startsWith("src/shared/resolver/"))
    return;
  const program = parseAst(relativePath, source);
  const aliases = resolverAliases(program);
  let bypassed = false;
  walkAst(program, (node) => {
    if (
      node.type === "CallExpression" &&
      isFetchCall(node) &&
      node.arguments[0] !== undefined &&
      isResolverExpression(node.arguments[0], aliases)
    ) {
      bypassed = true;
      return false;
    }
  });
  if (!bypassed) return;
  failures.push(
    `Domain contract §4.2 / design rule 3: ${relativePath} fetches a DNS resolver outside src/shared/resolver.ts. Route all DNS through the resolver module.`,
  );
}

const wholeBodyReads = new Set(["arrayBuffer", "blob", "bytes", "formData", "json", "text"]);

function checkUnboundedRequestBody(relativePath, source, failures) {
  if (!relativePath.startsWith("src/api/")) return;
  let unbounded = false;
  walkAst(parseAst(relativePath, source), (node) => {
    if (node.type !== "CallExpression" || node.arguments.length !== 0) return;
    const callee = unwrapExpression(node.callee);
    if (
      callee?.type !== "MemberExpression" ||
      !wholeBodyReads.has(propertyKeyName(callee.property, callee.computed))
    )
      return;
    // A request can go by any name, so only the name used for an upstream answer is let through.
    const target = unwrapExpression(callee.object);
    if (target?.type === "Identifier" && target.name === "response") return;
    unbounded = true;
    return false;
  });
  if (!unbounded) return;
  failures.push(
    `Request body policy: ${relativePath} reads a whole body with no size limit. Use readJsonBody in src/api/request-body.ts with a limit chosen for the route.`,
  );
}

function checkTenantScoping(relativePath, source, failures) {
  const createTable =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([\s\S]*?)\)\s*(WITHOUT\s+ROWID\s*)?(STRICT\s*)?;/gi;
  for (const match of source.matchAll(createTable)) {
    if (/^migration_/i.test(match[1])) continue;
    if (match[1] === "pre_resolution_ingest_archive") {
      const columns = match[2];
      const definitions = splitTopLevelSqlList(columns);
      const validException =
        definitions.length === 5 &&
        /^r2_key\s+TEXT\s+PRIMARY\s+KEY$/iu.test(definitions[0] ?? "") &&
        /^received_at\s+TEXT\s+NOT\s+NULL$/iu.test(definitions[1] ?? "") &&
        /^resolution_outcome\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*resolution_outcome\s+IN\s*\(\s*'unknown'\s*,\s*'inactive'\s*,\s*'removed'\s*,\s*'ambiguous'\s*\)\s*\)$/iu.test(
          definitions[2] ?? "",
        ) &&
        /^first_observed_at\s+TEXT\s+NOT\s+NULL$/iu.test(definitions[3] ?? "") &&
        /^raw_deleted_at\s+TEXT$/iu.test(definitions[4] ?? "");
      if (!validException) {
        failures.push(
          `Domain contract §2.2.1: ${relativePath} table pre_resolution_ingest_archive does not match the sole global pre-resolution lifecycle exception.`,
        );
      }
      continue;
    }
    if (match[1] === "pre_resolution_processing_lease") {
      const definitions = splitTopLevelSqlList(match[2]);
      const validException =
        definitions.length === 10 &&
        /^r2_key\s+TEXT\s+PRIMARY\s+KEY$/iu.test(definitions[0] ?? "") &&
        /^claim_token\s+TEXT\s+NOT\s+NULL$/iu.test(definitions[1] ?? "") &&
        /^claim_kind\s+TEXT\s+NOT\s+NULL$/iu.test(definitions[2] ?? "") &&
        /^claimed_at\s+INTEGER\s+NOT\s+NULL$/iu.test(definitions[3] ?? "") &&
        /^expires_at\s+INTEGER\s+NOT\s+NULL$/iu.test(definitions[4] ?? "") &&
        /^FOREIGN\s+KEY\s*\(\s*r2_key\s*\)\s+REFERENCES\s+pre_resolution_ingest_archive\s*\(\s*r2_key\s*\)\s+ON\s+DELETE\s+CASCADE$/iu.test(
          definitions[5] ?? "",
        ) &&
        /^CHECK\s*\(\s*length\s*\(\s*claim_token\s*\)\s+BETWEEN\s+1\s+AND\s+128\s*\)$/iu.test(
          definitions[6] ?? "",
        ) &&
        /^CHECK\s*\(\s*claim_kind\s+IN\s*\(\s*'processing'\s*,\s*'retention'\s*(?:,\s*'replay'\s*)?\)\s*\)$/iu.test(
          definitions[7] ?? "",
        ) &&
        /^CHECK\s*\(\s*claimed_at\s*>=\s*0\s*\)$/iu.test(definitions[8] ?? "") &&
        /^CHECK\s*\(\s*expires_at\s*>\s*claimed_at\s*\)$/iu.test(definitions[9] ?? "");
      if (!validException) {
        failures.push(
          `Domain contract §2.2.1: ${relativePath} table pre_resolution_processing_lease does not match the named global pre-resolution lease exception.`,
        );
      }
      continue;
    }
    if (match[1].toLowerCase() === "release_ingest_proof") {
      const expected = [
        "proof_id text primary key not null",
        "deployment_run_id text not null unique",
        "release_sha text not null check (length(release_sha) = 40)",
        "body_sha256 text not null check (length(body_sha256) = 64)",
        "permit_sha256 text not null check (length(permit_sha256) = 64)",
        "expires_at integer not null check (expires_at > 0)",
        "processed_at integer",
        "parsed_report_id text",
        "parsed_policy_count integer",
        "parsed_success_count integer",
        "parsed_failure_count integer",
        "check (processed_at is null or processed_at < expires_at)",
      ];
      const definitions = splitTopLevelSqlList(match[2]);
      if (
        path.basename(relativePath) !== "0099_release_ingest_proof.sql" ||
        match[4] === undefined ||
        definitions.length !== expected.length ||
        definitions.some(
          (column, index) => column.replace(/\s+/gu, " ").toLowerCase() !== expected[index],
        )
      ) {
        failures.push(
          `Domain contract §3.7: ${relativePath} must preserve the exact isolated release proof table.`,
        );
      }
      continue;
    }
    const hasExplicitTenantNotNull = /\btenant_id\s+(?:TEXT\s+)?NOT\s+NULL\b/iu.test(match[2]);
    const hasWithoutRowidTenantPrimaryKey =
      match[3] !== undefined && /\btenant_id\s+TEXT\s+PRIMARY\s+KEY\b/iu.test(match[2]);
    if (!hasExplicitTenantNotNull && !hasWithoutRowidTenantPrimaryKey) {
      failures.push(
        `Domain contract §2.2: ${relativePath} table ${match[1]} omits tenant_id TEXT NOT NULL.`,
      );
    }
  }

  // Historical CREATE remains the five-column shape; only this closed addition is authorized.
  const [replayBudgetAddition] = sqlStatements(
    "ALTER TABLE pre_resolution_ingest_archive ADD replay_attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8);",
  );
  for (const statement of sqlStatements(source)) {
    // Keywords must be bare. SQLite accepts all four quote forms as a table name,
    // including single-quoted strings in this identifier position.
    if (!sqlWord(statement[0], "alter") || !sqlWord(statement[1], "table")) continue;
    let target = statement[2];
    if (sqlName(target) && statement[3]?.value === ".") target = statement[4];
    if (sqlName(target)?.toLowerCase() === "release_ingest_proof") {
      failures.push(
        `Domain contract §3.7: ${relativePath} alters the exact isolated release proof table.`,
      );
    }
    if (sqlName(target)?.toLowerCase() !== "pre_resolution_ingest_archive") continue;

    const addition = statement.filter((token, index) => !(index === 4 && sqlWord(token, "column")));
    // Compare token kinds as well as values: quoted keywords, split words, extra
    // constraints, numeric spellings and case-sensitive string values cannot pass.
    if (
      addition.length === replayBudgetAddition.length &&
      addition.every((token, index) => {
        const expected = replayBudgetAddition[index];
        return (
          token.kind === expected.kind &&
          (token.kind === "word"
            ? token.value.toLowerCase() === expected.value.toLowerCase()
            : token.value === expected.value)
        );
      })
    )
      continue;
    failures.push(
      `Domain contract §2.2.1: ${relativePath} alters the exact global pre-resolution lifecycle shape.`,
    );
  }
}

function sqlWord(token, value) {
  return token?.kind === "word" && token.value.toLowerCase() === value;
}

function sqlName(token) {
  return token && ["word", "identifier", "string"].includes(token.kind) ? token.value : null;
}

/**
 * Lex only; never execute repository SQL. Comments separate tokens, and only
 * unquoted semicolons end statements. SQLite quote escaping is doubling the
 * delimiter, except bracket identifiers, which end at the first closing bracket.
 */
function* sqlStatements(source) {
  let statement = [];
  let index = 0;
  const wordStart = (character) => /[A-Za-z_\u0080-\uFFFF]/u.test(character ?? "");
  const wordPart = (character) => /[A-Za-z_0-9$\u0080-\uFFFF]/u.test(character ?? "");
  while (index < source.length) {
    const character = source[index];
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (source.startsWith("--", index)) {
      const end = source.indexOf("\n", index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (["'", '"', "`", "["].includes(character)) {
      const closing = character === "[" ? "]" : character;
      let value = "";
      let closed = false;
      index += 1;
      while (index < source.length) {
        const current = source[index++];
        if (current === closing) {
          if (character !== "[" && source[index] === closing) {
            value += closing;
            index += 1;
          } else {
            closed = true;
            break;
          }
        } else {
          value += current;
        }
      }
      statement.push({
        kind: closed ? (character === "'" ? "string" : "identifier") : "invalid",
        value,
      });
      continue;
    }
    if (wordStart(character) || /[0-9]/u.test(character)) {
      const start = index++;
      const kind = wordStart(character) ? "word" : "number";
      while (
        index < source.length &&
        (kind === "word" ? wordPart(source[index]) : /[0-9]/u.test(source[index]))
      )
        index += 1;
      statement.push({ kind, value: source.slice(start, index) });
      continue;
    }
    statement.push({ kind: "symbol", value: character });
    index += 1;
    if (character === ";") {
      yield statement;
      statement = [];
    }
  }
  if (statement.length > 0) yield statement;
}

function splitTopLevelSqlList(source) {
  const result = [];
  let start = 0;
  let depth = 0;
  let quote = null;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== null) {
      if (character === quote) {
        if (source[index + 1] === quote) index += 1;
        else quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "(") {
      depth += 1;
    } else if (character === ")") {
      depth -= 1;
    } else if (character === "," && depth === 0) {
      result.push(source.slice(start, index).trim().replace(/\s+/gu, " "));
      start = index + 1;
    }
  }
  result.push(source.slice(start).trim().replace(/\s+/gu, " "));
  return result;
}

function checkWorkflowRunners(relativePath, source, failures) {
  for (const [index, line] of source.split("\n").entries()) {
    // A list, a group, an expression or a value on the next line cannot be read as one
    // hosted label, so each is refused as well.
    const declared = /^\s*(?:-\s+)?["']?runs-on["']?\s*:(.*)$/u.exec(line)?.[1];
    if (declared === undefined) continue;
    const label = declared
      .replace(/\s#.*$/u, "")
      .trim()
      .replace(/^(["'])(.*)\1$/u, "$2");
    if (hostedRunnerLabels.has(label)) continue;
    failures.push(
      `${relativePath}:${index + 1}: runs-on must be a GitHub-hosted label (${[...hostedRunnerLabels].join(", ")}), not ${label === "" ? "a nested value" : label}.`,
    );
  }
}

async function main() {
  const failures = [];

  failures.push(...(await validateDatasetLicences(root)));
  try {
    failures.push(...(await validateProductionDeployInvocations(root)));
  } catch (error) {
    failures.push(`Production deploy policy: ${error.message}`);
  }
  try {
    failures.push(...(await validateProtectedConfigLogging(root)));
  } catch (error) {
    failures.push(`Protected configuration logging policy: ${error.message}`);
  }
  try {
    failures.push(...(await validateAlertUids(root)));
  } catch (error) {
    failures.push(`Alert UID policy: ${error.message}`);
  }
  try {
    failures.push(...(await validateApiRouteAccounting(root)).failures);
  } catch (error) {
    failures.push(`API route accounting: ${error.message}`);
  }
  try {
    failures.push(...(await validateCapabilityStatus(root)));
  } catch (error) {
    failures.push(`Capability status policy: ${error.message}`);
  }
  try {
    failures.push(...(await validateConfigurationDocumentation(root)));
  } catch (error) {
    failures.push(`Configuration documentation: ${error.message}`);
  }
  try {
    failures.push(...(await validateDocsNavigation(root)));
  } catch (error) {
    failures.push(`Documentation navigation: ${error.message}`);
  }
  try {
    const identifierResult = await scanPublicIdentifiers(root);
    for (const finding of identifierResult.findings) {
      failures.push(`Public identifier policy: ${formatIdentifierFinding(finding)}.`);
    }
  } catch (error) {
    failures.push(`Public identifier policy: ${error.message}`);
  }
  let config;
  try {
    config = parseJsonc(await readFile(wranglerPath, "utf8"), "wrangler.jsonc");
  } catch (error) {
    failures.push(`Design rule 11: unable to read required wrangler.jsonc: ${error.message}`);
  }
  if (config) {
    checkObservability(config, failures);
    checkAppAssetAuthentication(config, failures);
    checkWorkersDevExposure(config, failures);
    try {
      failures.push(...(await validateUnusedBindings(root, config)));
    } catch (error) {
      failures.push(`Unused bindings: ${error.message}`);
    }
  }

  try {
    for (const sourcePath of await filesBelow(sourceRoot, ".ts")) {
      const source = await readFile(sourcePath, "utf8");
      const relativePath = path.relative(root, sourcePath);
      checkUnboundedIo(relativePath, source, failures);
      checkDetachedGlobalFetch(relativePath, source, failures);
      checkResolverBypass(relativePath, source, failures);
      checkUnboundedRequestBody(relativePath, source, failures);
    }
  } catch (error) {
    failures.push(error.message);
  }

  try {
    for (const workflowPath of await workflowFiles()) {
      checkWorkflowRunners(
        path.relative(root, workflowPath),
        await readFile(workflowPath, "utf8"),
        failures,
      );
    }
  } catch (error) {
    failures.push(error.message);
  }

  try {
    for (const migrationPath of await filesBelow(migrationRoot, ".sql")) {
      checkTenantScoping(
        path.relative(root, migrationPath),
        await readFile(migrationPath, "utf8"),
        failures,
      );
    }
  } catch (error) {
    failures.push(error.message);
  }

  if (failures.length > 0) {
    console.error("Workers policy check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("Workers policy check passed.");
  console.log("Review concerns not automated:");
  for (const concern of REVIEW_CONCERNS) console.log(`- ${concern}`);
}

await main();
