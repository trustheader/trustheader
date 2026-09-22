#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";

const OPERATION_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;
const HOSTED_TARGET_PATTERN = /^h-[0-9a-f]{24}\._spf\.[a-z0-9.-]+$/u;
const CONFIRMATION = "RUN_HOSTED_SPF_FIXTURE_LIFECYCLE";

/**
 * Reads a deliberately narrow live-proof configuration. The runner never discovers a DNS name,
 * accepts a caller-selected production name, or emits its Access JWT. The fixture parent is
 * exact-configured; its server-random hosted target is read from the authenticated control-plane
 * projection and is never a proof-authority input.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} environment
 */
export function readHostedSpfProofConfiguration(environment) {
  const baseUrl = requiredUrl(environment, "HOSTED_SPF_PROOF_API_BASE_URL");
  const apiHostSuffix = requiredDomain(environment, "HOSTED_SPF_PROOF_API_HOST_SUFFIX");
  if (baseUrl.protocol !== "https:" || !hostWithin(baseUrl.hostname, apiHostSuffix)) {
    throw new Error(
      "Hosted SPF proof API must be an HTTPS host inside HOSTED_SPF_PROOF_API_HOST_SUFFIX.",
    );
  }
  const policyDomain = requiredDomain(environment, "HOSTED_SPF_PROOF_POLICY_DOMAIN");
  const reportingDomain = requiredDomain(environment, "HOSTED_SPF_PROOF_REPORTING_DOMAIN");
  const parentAllowlist = requiredNameList(environment, "HOSTED_SPF_PROOF_PARENT_ALLOWLIST");
  if (!isFixtureParent(policyDomain) || !parentAllowlist.includes(policyDomain)) {
    throw new Error("Hosted SPF proof policy domain must be an allowlisted fixture parent.");
  }
  const parentSpfBefore = required(environment, "HOSTED_SPF_PROOF_PARENT_SPF");
  if (parentSpfBefore !== "v=spf1 -all") {
    throw new Error(
      "Hosted SPF fixture parent must start as exactly v=spf1 -all for a safe direct rollback.",
    );
  }
  const initialCidrs = requiredCsv(environment, "HOSTED_SPF_PROOF_INITIAL_CIDRS");
  const updateCidrs = requiredCsv(environment, "HOSTED_SPF_PROOF_UPDATE_CIDRS");
  if (sameValueSet(initialCidrs, updateCidrs)) {
    throw new Error("Hosted SPF proof update must use a different approved source set.");
  }
  const initialOperationId = requiredOperationId(
    environment,
    "HOSTED_SPF_PROOF_INITIAL_OPERATION_ID",
  );
  const updateOperationId = requiredOperationId(
    environment,
    "HOSTED_SPF_PROOF_UPDATE_OPERATION_ID",
  );
  if (initialOperationId === updateOperationId) {
    throw new Error("Hosted SPF proof operation ids must be distinct.");
  }
  return Object.freeze({
    baseUrl,
    accessAuthentication: readAccessAuthentication(environment),
    policyDomain,
    reportingDomain,
    parentSpfBefore,
    initialCidrs,
    updateCidrs,
    initialOperationId,
    updateOperationId,
    resolverUrls: resolverUrls(environment),
  });
}

/** @param {ReturnType<typeof readHostedSpfProofConfiguration>} config */
export async function runFixtureSetupProof(config, runtime = {}) {
  await writeFixtureParent(config, config.parentSpfBefore, runtime);
  const parentReadBack = await assertDualResolverExactTxt(
    {
      targetName: config.policyDomain,
      expectedValue: config.parentSpfBefore,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );
  return Object.freeze({
    policyDomain: config.policyDomain,
    parentSpfBefore: config.parentSpfBefore,
    parentReadBack,
  });
}

/** @param {ReturnType<typeof readHostedSpfProofConfiguration>} config */
export async function runPublicationProof(config, runtime = {}) {
  const initial = await publish(
    config,
    {
      operationId: config.initialOperationId,
      sourceCidrs: config.initialCidrs,
      parentSpfRecords: [config.parentSpfBefore],
      graphNodes: [{ domain: config.policyDomain, records: [config.parentSpfBefore] }],
    },
    runtime,
  );
  const initialView = activeView(initial, config.initialOperationId);
  const targetName = derivedTarget(config, initialView.targetName);
  const targetReadBack = await assertDualResolverExactTxt(
    {
      targetName,
      expectedValue: initialView.txtValue,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );
  const adoptedParent = requiredString(
    initialView.parentSpfAfter,
    "Hosted SPF publication did not return a parent adoption proposal.",
  );
  if (adoptedParent !== `v=spf1 include:${targetName} -all`) {
    throw new Error("Hosted SPF publication returned an unsafe fixture parent proposal.");
  }
  await writeFixtureParent(config, adoptedParent, runtime);
  const parentReadBack = await assertDualResolverExactTxt(
    {
      targetName: config.policyDomain,
      expectedValue: adoptedParent,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );

  const replay = await publish(
    config,
    {
      operationId: config.initialOperationId,
      sourceCidrs: config.initialCidrs,
      parentSpfRecords: [config.parentSpfBefore],
      graphNodes: [{ domain: config.policyDomain, records: [config.parentSpfBefore] }],
    },
    runtime,
  );
  const replayView = activeView(replay, config.initialOperationId);
  if (!sameActiveView(initialView, replayView)) {
    throw new Error(
      "Identical hosted SPF replay did not name the existing active revision unchanged.",
    );
  }
  const replayProjection = activeView(await loadView(config, runtime), config.initialOperationId);
  if (!sameActiveView(initialView, replayProjection)) {
    throw new Error("Hosted SPF projection read-back changed after an identical replay.");
  }
  const divergent = await publishRaw(
    config,
    {
      operationId: config.initialOperationId,
      sourceCidrs: config.updateCidrs,
      parentSpfRecords: [adoptedParent],
      graphNodes: [
        { domain: config.policyDomain, records: [adoptedParent] },
        { domain: targetName, records: [initialView.txtValue] },
      ],
    },
    runtime,
  );
  if (divergent.response.status !== 409 || divergent.body?.status !== "error") {
    throw new Error("Divergent hosted SPF replay was not refused with a conflict.");
  }
  const divergentProjection = activeView(
    await loadView(config, runtime),
    config.initialOperationId,
  );
  if (!sameActiveView(initialView, divergentProjection)) {
    throw new Error("Divergent hosted SPF replay changed the active projection.");
  }

  return Object.freeze({
    targetName,
    adoptedParent,
    activeRevisionId: config.initialOperationId,
    initialTxtValue: initialView.txtValue,
    targetReadBack,
    activation: transcriptView(initialView),
    identicalReplay: transcriptView(replayView),
    projectionReadBack: transcriptView(replayProjection),
    divergentConflict: { status: divergent.response.status },
    divergentProjection: transcriptView(divergentProjection),
    parentReadBack,
  });
}

/** @param {ReturnType<typeof readHostedSpfProofConfiguration>} config */
export async function runUpdateAndStageExitProof(config, runtime = {}) {
  const initial = updateCheckpoint(await loadView(config, runtime), config);
  const targetName = derivedTarget(config, initial.targetName);
  const adoptedParent = requiredString(
    initial.parentSpfAfter,
    "Hosted SPF update requires adoption.",
  );
  const parentReadBack = await assertDualResolverExactTxt(
    {
      targetName: config.policyDomain,
      expectedValue: adoptedParent,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );
  const update = activeView(
    await publish(
      config,
      {
        operationId: config.updateOperationId,
        sourceCidrs: config.updateCidrs,
        parentSpfRecords: [adoptedParent],
        graphNodes: [
          { domain: config.policyDomain, records: [adoptedParent] },
          { domain: targetName, records: [initial.txtValue] },
        ],
      },
      runtime,
    ),
    config.updateOperationId,
  );
  if (update.targetName !== targetName || update.parentSpfAfter !== adoptedParent) {
    throw new Error("Approved-source update changed the authorised fixture parent or target.");
  }
  const retained = activeView(await loadView(config, runtime), config.updateOperationId);
  if (!sameActiveView(update, retained)) {
    throw new Error("Approved-source update did not retain its active verified projection.");
  }
  const targetReadBack = await assertDualResolverExactTxt(
    {
      targetName,
      expectedValue: update.txtValue,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );
  const replay = activeView(
    await publish(
      config,
      {
        operationId: config.updateOperationId,
        sourceCidrs: config.updateCidrs,
        parentSpfRecords: [adoptedParent],
        graphNodes: [
          { domain: config.policyDomain, records: [adoptedParent] },
          { domain: targetName, records: [update.txtValue] },
        ],
      },
      runtime,
    ),
    config.updateOperationId,
  );
  if (!sameActiveView(update, replay)) {
    throw new Error("Identical approved-source update replay changed the active projection.");
  }
  const replayProjection = activeView(await loadView(config, runtime), config.updateOperationId);
  if (!sameActiveView(update, replayProjection)) {
    throw new Error("Hosted SPF projection changed after identical approved-source update replay.");
  }
  const exit = await requestApi(
    config,
    "/api/v1/domains/" + encodeURIComponent(config.policyDomain) + "/hosted-spf",
    "DELETE",
    undefined,
    runtime,
  );
  if (exit.response.status !== 200 || exit.body?.status !== "ok") {
    throw new Error("Hosted SPF portability staging did not succeed.");
  }
  const portableRecord = requiredString(
    exit.body.data?.portableRecord,
    "Hosted SPF exit returned no portable record.",
  );
  const cleanupAfter = requiredString(
    exit.body.data?.cleanupAfter,
    "Hosted SPF exit returned no cleanup time.",
  );
  if (portableRecord !== update.txtValue) {
    throw new Error("Hosted SPF exit portable record does not equal the active record.");
  }
  await writeFixtureParent(config, portableRecord, runtime);
  const portableParentReadBack = await assertDualResolverExactTxt(
    {
      targetName: config.policyDomain,
      expectedValue: portableRecord,
      resolverUrls: config.resolverUrls,
    },
    runtime,
  );
  return Object.freeze({
    targetName,
    activeRevisionId: config.updateOperationId,
    portableRecord,
    rollbackParent: portableRecord,
    cleanupAfter,
    parentReadBack,
    targetReadBack,
    identicalReplay: transcriptView(replay),
    replayProjection: transcriptView(replayProjection),
    portableParentReadBack,
  });
}

/** @param {ReturnType<typeof readHostedSpfProofConfiguration>} config */
export async function runFixtureTeardownProof(config, runtime = {}) {
  const before = activeView(await loadView(config, runtime), config.updateOperationId);
  const targetName = derivedTarget(config, before.targetName);
  const result = await requestApi(
    config,
    "/api/v1/proof-dns/hosted-spf-fixture-teardown",
    "POST",
    { policyDomain: config.policyDomain },
    runtime,
  );
  const teardownStatus = result.body?.data?.result?.status;
  if (
    result.response.status !== 200 ||
    !["verified", "already-verified"].includes(teardownStatus)
  ) {
    throw new Error("Hosted SPF fixture teardown did not verify.");
  }
  return Object.freeze({ targetName, teardownStatus });
}

/** @param {ReturnType<typeof readHostedSpfProofConfiguration>} config */
export async function runFixtureParentTeardownProof(config, runtime = {}) {
  const result = await requestApi(
    config,
    "/api/v1/proof-dns/teardown",
    "POST",
    { name: config.policyDomain, type: "TXT" },
    runtime,
  );
  const teardownStatus = result.body?.data?.result?.status;
  if (
    result.response.status !== 200 ||
    !["verified", "already-verified"].includes(teardownStatus)
  ) {
    throw new Error("Hosted SPF fixture parent teardown did not verify.");
  }
  return Object.freeze({ policyDomain: config.policyDomain, teardownStatus });
}

export async function assertDualResolverAbsence(input, runtime = {}) {
  const fetcher = runtime.fetch ?? fetch;
  for (const resolverUrl of input.resolverUrls) {
    const url = new URL(resolverUrl);
    url.searchParams.set("name", input.targetName);
    url.searchParams.set("type", "TXT");
    url.searchParams.set("do", "1");
    const response = await fetcher(url, { headers: { accept: "application/dns-json" } });
    if (!response.ok) throw new Error("DNS absence resolver returned an unsuccessful HTTP status.");
    const message = await response.json();
    if (!message || ![0, 3].includes(message.Status) || hasTxtAnswer(message.Answer)) {
      throw new Error("DNS absence resolver still reports a TXT answer for the fixture target.");
    }
  }
  return Object.freeze({ targetName: input.targetName, resolverCount: input.resolverUrls.length });
}

export async function assertFixtureAbsence(config, targetName, runtime = {}) {
  const hostedTargetName = derivedTarget(config, targetName);
  return Object.freeze({
    hostedTarget: await assertDualResolverAbsence(
      { targetName: hostedTargetName, resolverUrls: config.resolverUrls },
      runtime,
    ),
    fixtureParent: await assertDualResolverAbsence(
      { targetName: config.policyDomain, resolverUrls: config.resolverUrls },
      runtime,
    ),
  });
}

async function writeFixtureParent(config, value, runtime) {
  const result = await requestApi(
    config,
    "/api/v1/proof-dns/scratch",
    "POST",
    { name: config.policyDomain, type: "TXT", value },
    runtime,
  );
  const status = result.body?.data?.result?.status;
  if (result.response.status !== 200 || !["verified", "already-verified"].includes(status)) {
    throw new Error("Hosted SPF fixture parent write did not verify.");
  }
}

export async function assertDualResolverExactTxt(input, runtime = {}) {
  const fetcher = runtime.fetch ?? fetch;
  for (const resolverUrl of input.resolverUrls) {
    const url = new URL(resolverUrl);
    url.searchParams.set("name", input.targetName);
    url.searchParams.set("type", "TXT");
    url.searchParams.set("do", "1");
    const response = await fetcher(url, { headers: { accept: "application/dns-json" } });
    if (!response.ok) throw new Error("DNS parent resolver returned an unsuccessful HTTP status.");
    const message = await response.json();
    if (
      !message ||
      message.Status !== 0 ||
      !hasExactTxtAnswer(message.Answer, input.expectedValue)
    ) {
      throw new Error("DNS parent resolver did not return the exact adopted fixture record.");
    }
  }
  return Object.freeze({ targetName: input.targetName, resolverCount: input.resolverUrls.length });
}

async function publish(config, body, runtime) {
  const result = await publishRaw(config, body, runtime);
  if (result.response.status !== 200 || result.body?.status !== "ok") {
    throw new Error("Hosted SPF publication did not succeed.");
  }
  return result.body.data;
}

async function publishRaw(config, body, runtime) {
  return requestApi(
    config,
    "/api/v1/domains/" + encodeURIComponent(config.policyDomain) + "/hosted-spf",
    "PUT",
    body,
    runtime,
  );
}

async function loadView(config, runtime) {
  const result = await requestApi(
    config,
    "/api/v1/domains/" + encodeURIComponent(config.policyDomain) + "/hosted-spf",
    "GET",
    undefined,
    runtime,
  );
  if (result.response.status !== 200 || result.body?.status !== "ok") {
    throw new Error("Hosted SPF projection read-back did not succeed.");
  }
  return result.body.data;
}

async function requestApi(config, pathName, method, body, runtime) {
  const fetcher = runtime.fetch ?? fetch;
  const url = new URL(pathName, config.baseUrl);
  const response = await fetcher(url, {
    method,
    headers: {
      ...accessHeaders(config.accessAuthentication),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    // The status check at the call site deliberately converts a malformed response into failure.
  }
  return { response, body: parsed };
}

// A failed read-back can leave the previously verified revision attached to a pending target.
// Resume only this fixture's initial or update revision; the publish response below must still
// establish an active, verified update before portability or teardown is allowed.
function updateCheckpoint(value, config) {
  const initialRevision = value?.activeRevisionId === config.initialOperationId;
  const updateRevision = value?.activeRevisionId === config.updateOperationId;
  const verified = value?.status === "active" && value.failureCode === null;
  const retryable =
    initialRevision &&
    value?.status === "pending" &&
    ["unavailable", "read-back-unavailable"].includes(value.failureCode);
  if (
    (!initialRevision && !updateRevision) ||
    (!verified && !retryable) ||
    typeof value.targetName !== "string" ||
    typeof value.txtValue !== "string" ||
    typeof value.parentSpfAfter !== "string" ||
    typeof value.lastVerifiedAt !== "string"
  ) {
    throw new Error("Hosted SPF update has no resumable fixture revision.");
  }
  return value;
}

function activeView(value, revisionId) {
  if (
    !value ||
    value.status !== "active" ||
    value.failureCode !== null ||
    value.activeRevisionId !== revisionId ||
    typeof value.targetName !== "string" ||
    typeof value.txtValue !== "string" ||
    typeof value.parentSpfAfter !== "string" ||
    typeof value.lastVerifiedAt !== "string"
  ) {
    throw new Error("Hosted SPF response is not an active, verified revision.");
  }
  return value;
}

function sameActiveView(left, right) {
  return (
    left.targetName === right.targetName &&
    left.activeRevisionId === right.activeRevisionId &&
    left.txtValue === right.txtValue &&
    left.parentSpfAfter === right.parentSpfAfter &&
    left.status === right.status &&
    left.failureCode === right.failureCode &&
    left.lastVerifiedAt === right.lastVerifiedAt
  );
}

function derivedTarget(config, targetName) {
  const normalized = optionalTargetName(targetName);
  if (
    normalized === null ||
    !HOSTED_TARGET_PATTERN.test(normalized) ||
    !normalized.endsWith(`._spf.${config.reportingDomain}`)
  ) {
    throw new Error("Hosted SPF response target is not the configured reporting-domain target.");
  }
  return normalized;
}

function hasTxtAnswer(answers) {
  return Array.isArray(answers) && answers.some((answer) => answer?.type === 16);
}

function hasExactTxtAnswer(answers, expectedValue) {
  const txtAnswers = Array.isArray(answers) ? answers.filter((answer) => answer?.type === 16) : [];
  return (
    txtAnswers.length === 1 &&
    (txtAnswers[0]?.data === expectedValue || txtAnswers[0]?.data === JSON.stringify(expectedValue))
  );
}

function required(environment, name) {
  const value = environment[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} is required.`);
  return value;
}

function optional(environment, name) {
  const value = environment[name]?.trim();
  return value === undefined || value === "" ? null : value;
}

function readAccessAuthentication(environment) {
  const jwt = optional(environment, "HOSTED_SPF_PROOF_ACCESS_JWT");
  const clientId = optional(environment, "HOSTED_SPF_PROOF_ACCESS_CLIENT_ID");
  const clientSecret = optional(environment, "HOSTED_SPF_PROOF_ACCESS_CLIENT_SECRET");
  if (jwt !== null && (clientId !== null || clientSecret !== null)) {
    throw new Error("Hosted SPF proof must use exactly one Access authentication method.");
  }
  if (jwt !== null) return Object.freeze({ kind: "jwt", jwt });
  if (clientId !== null && clientSecret !== null) {
    return Object.freeze({ kind: "service-token", clientId, clientSecret });
  }
  throw new Error(
    "Hosted SPF proof Access authentication requires either a JWT or both service-token values.",
  );
}

function accessHeaders(authentication) {
  return authentication.kind === "jwt"
    ? { "cf-access-jwt-assertion": authentication.jwt }
    : {
        "cf-access-client-id": authentication.clientId,
        "cf-access-client-secret": authentication.clientSecret,
      };
}

function requiredDomain(environment, name) {
  const value = optionalDomain(required(environment, name));
  if (value === null) throw new Error(`${name} is required.`);
  return value;
}

function optionalDomain(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    normalized === "" ||
    normalized.length > 253 ||
    !normalized.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  ) {
    return null;
  }
  return normalized;
}

function requiredNameList(environment, name, normalize = optionalDomain) {
  const values = required(environment, name)
    .split(",")
    .map((value) => normalize(value))
    .filter((value) => value !== null);
  if (values.length === 0 || new Set(values).size !== values.length) {
    throw new Error(`${name} must contain one or more distinct DNS names.`);
  }
  return Object.freeze(values);
}

function optionalTargetName(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  return HOSTED_TARGET_PATTERN.test(normalized) ? normalized : null;
}

function requiredCsv(environment, name) {
  const values = required(environment, name)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.length === 0 || new Set(values).size !== values.length) {
    throw new Error(`${name} must contain one or more distinct CIDRs.`);
  }
  return Object.freeze(values);
}

function requiredOperationId(environment, name) {
  const value = required(environment, name);
  if (!OPERATION_ID_PATTERN.test(value)) throw new Error(`${name} must be a ULID operation id.`);
  return value;
}

function requiredUrl(environment, name) {
  let value;
  try {
    value = new URL(required(environment, name));
  } catch {
    throw new Error(`${name} must be an absolute URL.`);
  }
  if (value.username !== "" || value.password !== "" || value.hash !== "") {
    throw new Error(`${name} must not contain credentials or a fragment.`);
  }
  return value;
}

function resolverUrls(environment) {
  const primary = requiredUrl(environment, "HOSTED_SPF_PROOF_RESOLVER_PRIMARY_URL");
  const secondary = requiredUrl(environment, "HOSTED_SPF_PROOF_RESOLVER_SECONDARY_URL");
  if (primary.protocol !== "https:" || secondary.protocol !== "https:") {
    throw new Error("Hosted SPF proof resolvers must use HTTPS.");
  }
  if (primary.hostname === secondary.hostname) {
    throw new Error("Hosted SPF proof resolvers must use distinct hosts.");
  }
  return Object.freeze([primary, secondary]);
}

function isFixtureParent(value) {
  return value.split(".").includes("fixture");
}

function hostWithin(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function sameValueSet(left, right) {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function requiredString(value, message) {
  if (typeof value !== "string" || value === "") throw new Error(message);
  return value;
}

function transcriptView(value) {
  return Object.freeze({
    status: value.status,
    activeRevisionId: value.activeRevisionId,
    failureCode: value.failureCode,
    lastVerifiedAt: value.lastVerifiedAt,
  });
}

function phaseFromArguments(argv) {
  if (
    argv.length !== 2 ||
    argv[0] !== "--phase" ||
    ![
      "setup",
      "publication",
      "update-stage-exit",
      "teardown",
      "parent-teardown",
      "absence",
    ].includes(argv[1])
  ) {
    throw new Error(
      "Usage: prove-hosted-spf-lifecycle.mjs --phase setup|publication|update-stage-exit|teardown|parent-teardown|absence",
    );
  }
  return argv[1];
}

async function main() {
  const phase = phaseFromArguments(process.argv.slice(2));
  if (process.env.HOSTED_SPF_PROOF_CONFIRM !== CONFIRMATION) {
    throw new Error(
      "Set HOSTED_SPF_PROOF_CONFIRM=RUN_HOSTED_SPF_FIXTURE_LIFECYCLE to permit a live proof request.",
    );
  }
  const config = readHostedSpfProofConfiguration(process.env);
  const result =
    phase === "setup"
      ? await runFixtureSetupProof(config)
      : phase === "publication"
        ? await runPublicationProof(config)
        : phase === "update-stage-exit"
          ? await runUpdateAndStageExitProof(config)
          : phase === "teardown"
            ? await runFixtureTeardownProof(config)
            : phase === "parent-teardown"
              ? await runFixtureParentTeardownProof(config)
              : await runAbsenceWithRetries(config);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// Every other phase threads the caller's runtime so a test can inject a fetcher and so the live
// run shares one. This one did not, and `requestApi` reads `runtime.fetch` unguarded, so the
// absence phase died on an undefined runtime before it ever issued a DNS query.
export async function runAbsenceWithRetries(config, runtime = {}) {
  const view = activeView(await loadView(config, runtime), config.updateOperationId);
  const targetName = derivedTarget(config, view.targetName);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await assertFixtureAbsence(config, targetName, runtime);
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
  throw lastError;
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
