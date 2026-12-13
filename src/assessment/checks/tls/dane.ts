import type { Check, Finding } from "../../../shared/types";
import type { CachedResolver } from "../../cache";
import { narrowAssessmentContext } from "../../context";
import {
  runSmtpProbeCheck,
  SmtpProbeUnavailableError,
  SMTP_PROBE_CONTRACT_VERSION,
  type SmtpProbeRequestV1,
  type SmtpProbeResultV1,
} from "../../prober";
import { defineCheck } from "../../registry";
import { SmtpProbeStaleTargetError } from "../../smtp-probe-client";

import { jsonQuery, parseMxRecords, records } from "../mx/dns";

interface TlsaRecord {
  readonly usage: number;
  readonly selector: number;
  readonly matchingType: number;
  readonly associationData: string;
}

const MAX_DANE_MX_HOSTS = 16;

const check: Check = {
  id: "tls-dane",
  category: "tls",
  severity: "critical",
  title: "SMTP DANE TLSA structure",
  rationale:
    "DANE is usable only when every MX route has DNSSEC-validated TLSA records with sound certificate associations.",
  remediation:
    "Publish DNSSEC-validated TLSA records for every MX host, preferably DANE-EE(3) SPKI(1) SHA2-256(1).",
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    const policyDomain = context.domain.toLowerCase().replace(/\.$/u, "");
    const clientHelloName = (context.reportingDomain ?? policyDomain)
      .toLowerCase()
      .replace(/\.$/u, "");
    if (!isProbeHostname(clientHelloName)) {
      return result(
        "skipped",
        "The SMTP probe client hello name is invalid; live certificate matching was not attempted.",
      );
    }
    const mxResponse = await jsonQuery(context, policyDomain, "MX", true);
    if (mxResponse.Status !== 0) {
      return result(
        "skipped",
        "MX DNS response is not assessable for DANE. Live certificate matching cannot be performed from this runtime.",
      );
    }
    const mxHosts = parseMxRecords(mxResponse)
      .map((record) => record.host)
      .filter((host) => host !== "");
    if (mxHosts.some((host) => !isProbeHostname(host))) {
      return result(
        "skipped",
        "The MX response contains an invalid hostname; live certificate matching was not attempted.",
      );
    }
    if (mxHosts.length === 0) {
      return result(
        "skipped",
        "No ordinary MX host is available for SMTP TLSA lookup. Live certificate matching cannot be performed from this runtime.",
      );
    }
    if (mxHosts.length > MAX_DANE_MX_HOSTS) {
      return result("skipped", "The MX RRset exceeds the bounded live-probe cardinality.");
    }
    const findings: string[] = [];
    const recordsByHost = new Map<string, readonly TlsaRecord[]>();
    let tlsaHosts = 0;
    let hasUnsignedTlsa = false;
    let invalid = false;
    let nonRecommended = false;
    for (const host of mxHosts) {
      if (context.abortSignal?.aborted === true) {
        return result(
          "skipped",
          "The live SMTP probe was cancelled before all MX hosts completed.",
        );
      }
      const response = await jsonQuery(context, `_25._tcp.${host}`, "TLSA", true);
      if (response.Status === 3) {
        recordsByHost.set(host, []);
        continue;
      }
      if (response.Status !== 0) {
        return result(
          "skipped",
          `TLSA lookup for ${host} was not assessable. Live certificate matching cannot be performed from this runtime.`,
        );
      }
      const rawTlsa = records(response, 52);
      const tlsa = rawTlsa
        .map((record) => parseTlsa(record.data))
        .filter((record): record is TlsaRecord => record !== null);
      recordsByHost.set(host, tlsa);
      if (rawTlsa.length === 0) {
        continue;
      }
      tlsaHosts += 1;
      if (tlsa.length !== rawTlsa.length) {
        invalid = true;
      }
      if (response.AD !== true || mxResponse.AD !== true) {
        hasUnsignedTlsa = true;
      }
      for (const record of tlsa) {
        if (
          record.usage < 0 ||
          record.usage > 3 ||
          record.selector < 0 ||
          record.selector > 1 ||
          record.matchingType < 0 ||
          record.matchingType > 2 ||
          record.associationData === "" ||
          !/^[0-9a-f]+$/i.test(record.associationData) ||
          record.associationData.length > 16 * 1024 ||
          (record.matchingType === 1 && record.associationData.length !== 64) ||
          (record.matchingType === 2 && record.associationData.length !== 128)
        ) {
          invalid = true;
        }
        if (record.usage !== 3 || record.selector !== 1 || record.matchingType !== 1) {
          nonRecommended = true;
        }
      }
    }
    if (tlsaHosts === 0) {
      return result(
        "warn",
        "No TLSA records were found; DANE is not deployed. Live certificate matching cannot be performed from this runtime.",
      );
    }
    if (hasUnsignedTlsa) {
      return result(
        "fail",
        "TLSA records are present without DNSSEC validation of the MX/TLSA chain, so they are decorative. Live certificate matching cannot be performed from this runtime.",
      );
    }
    if (invalid) {
      return result(
        "fail",
        "At least one TLSA record has an invalid usage, selector, matching type, or certificate association. Live certificate matching cannot be performed from this runtime.",
      );
    }
    const hasPartialCoverage = tlsaHosts !== mxHosts.length;
    if (
      context.tenantId === undefined ||
      context.smtpProber === undefined ||
      context.smtpProbeAuthorizer === undefined
    ) {
      if (hasPartialCoverage) {
        return result(
          "warn",
          "TLSA coverage is partial across MX hosts. Live certificate matching cannot be performed from this runtime.",
        );
      }
      if (nonRecommended) {
        return result(
          "warn",
          "TLSA is deployed but not all records use recommended DANE-EE(3) SPKI(1) SHA2-256(1). Live certificate matching cannot be performed from this runtime.",
        );
      }
      findings.push("All MX hosts have recommended, DNSSEC-validated TLSA records.");
      findings.push("Live certificate matching cannot be performed from this runtime.");
      return result("skipped", findings.join(" "));
    }

    let unavailable = false;
    for (const host of mxHosts) {
      if (context.abortSignal?.aborted === true) {
        return result(
          "skipped",
          "The live SMTP probe was cancelled before all MX hosts completed.",
        );
      }
      if ((recordsByHost.get(host)?.length ?? 0) === 0) continue;
      const request: SmtpProbeRequestV1 = {
        version: SMTP_PROBE_CONTRACT_VERSION,
        requestId: crypto.randomUUID(),
        target: { policyDomain, mxHost: host, port: 25 },
        clientHelloName,
        tlsaRecords: (recordsByHost.get(host) ?? []).map((record) => ({
          usage: record.usage as 0 | 1 | 2 | 3,
          selector: record.selector as 0 | 1,
          matchingType: record.matchingType as 0 | 1 | 2,
          associationData: record.associationData.toLowerCase(),
        })),
      };
      let probeFinding: Finding;
      try {
        probeFinding = await runSmtpProbeCheck({
          checkId: "tls-dane",
          client: context.smtpProber,
          tenantId: context.tenantId,
          authorizer: context.smtpProbeAuthorizer,
          request,
          evaluate: evaluateProbe,
        });
      } catch (error) {
        if (error instanceof SmtpProbeStaleTargetError) {
          const freshTlsa = await freshValidatedTlsaRecords(context.resolver, policyDomain, host);
          if (freshTlsa !== null && freshTlsa.length > 0) {
            try {
              probeFinding = await runSmtpProbeCheck({
                checkId: "tls-dane",
                client: context.smtpProber,
                tenantId: context.tenantId,
                authorizer: context.smtpProbeAuthorizer,
                request: {
                  ...request,
                  requestId: crypto.randomUUID(),
                  tlsaRecords: freshTlsa,
                },
                evaluate: evaluateProbe,
              });
            } catch (retryError) {
              if (!(retryError instanceof SmtpProbeUnavailableError)) throw retryError;
              unavailable = true;
              continue;
            }
          } else {
            unavailable = true;
            continue;
          }
        } else {
          if (!(error instanceof SmtpProbeUnavailableError)) throw error;
          unavailable = true;
          continue;
        }
      }
      if (probeFinding.status === "fail") return probeFinding;
      if (probeFinding.status !== "pass") unavailable = true;
    }
    if (unavailable) {
      if (hasPartialCoverage) {
        return result(
          "warn",
          "TLSA coverage is partial across MX hosts, and at least one live TLSA match could not complete.",
        );
      }
      if (nonRecommended) {
        return result(
          "warn",
          "Not all TLSA records use recommended DANE-EE(3) SPKI(1) SHA2-256(1), and at least one live TLSA match could not complete.",
        );
      }
      return result(
        "skipped",
        "At least one MX host could not complete a verified live TLSA match; DANE was not counted as passing.",
      );
    }
    if (hasPartialCoverage) {
      return result(
        "warn",
        "Live TLSA matches succeeded, but TLSA coverage is partial across MX hosts.",
      );
    }
    if (nonRecommended) {
      return result(
        "warn",
        "Live TLSA matches succeeded, but not all records use recommended DANE-EE(3) SPKI(1) SHA2-256(1).",
      );
    }
    return result("pass", "Every MX host completed a DNSSEC-validated live TLSA match.");
  },
};

export default defineCheck(check, ["mx-hygiene"]);

async function freshValidatedTlsaRecords(
  resolver: ReturnType<typeof narrowAssessmentContext>["resolver"],
  policyDomain: string,
  host: string,
): Promise<readonly SmtpProbeRequestV1["tlsaRecords"][number][] | null> {
  if (!hasFreshQuery(resolver)) return null;
  try {
    const mxResponse = await resolver.queryFresh(policyDomain, "MX", { dnssec: true });
    if (
      mxResponse.transport !== "json" ||
      mxResponse.message.Status !== 0 ||
      mxResponse.message.AD !== true ||
      !parseMxRecords(mxResponse.message).some((record) => record.host === host)
    ) {
      return null;
    }
    const tlsaResponse = await resolver.queryFresh(`_25._tcp.${host}`, "TLSA", { dnssec: true });
    if (
      tlsaResponse.transport !== "json" ||
      tlsaResponse.message.Status !== 0 ||
      tlsaResponse.message.AD !== true
    ) {
      return null;
    }
    const raw = records(tlsaResponse.message, 52);
    const parsed = raw
      .map((record) => parseTlsa(record.data))
      .filter((record): record is TlsaRecord => record !== null);
    if (parsed.length === 0 || parsed.length !== raw.length) return null;
    const valid = parsed.every(
      (record) =>
        record.usage >= 0 &&
        record.usage <= 3 &&
        record.selector >= 0 &&
        record.selector <= 1 &&
        record.matchingType >= 0 &&
        record.matchingType <= 2 &&
        record.associationData !== "" &&
        /^[0-9a-f]+$/i.test(record.associationData) &&
        record.associationData.length <= 16 * 1024 &&
        (record.matchingType !== 1 || record.associationData.length === 64) &&
        (record.matchingType !== 2 || record.associationData.length === 128),
    );
    if (!valid) return null;
    return parsed.map((record) => ({
      usage: record.usage as 0 | 1 | 2 | 3,
      selector: record.selector as 0 | 1,
      matchingType: record.matchingType as 0 | 1 | 2,
      associationData: record.associationData.toLowerCase(),
    }));
  } catch {
    return null;
  }
}

function hasFreshQuery(
  resolver: ReturnType<typeof narrowAssessmentContext>["resolver"],
): resolver is CachedResolver {
  return (
    "queryFresh" in resolver &&
    typeof (resolver as { queryFresh?: unknown }).queryFresh === "function"
  );
}

function parseTlsa(value: string): TlsaRecord | null {
  const match = /^(\d+)\s+(\d+)\s+(\d+)\s+([0-9a-f]+)$/i.exec(value.trim());
  if (match === null) {
    return null;
  }
  const usage = Number(match[1]);
  const selector = Number(match[2]);
  const matchingType = Number(match[3]);
  const associationData = match[4];
  if (
    !Number.isSafeInteger(usage) ||
    !Number.isSafeInteger(selector) ||
    !Number.isSafeInteger(matchingType) ||
    associationData === undefined
  ) {
    return null;
  }
  return { usage, selector, matchingType, associationData };
}

function isProbeHostname(value: string): boolean {
  return (
    value.length > 0 && value.length <= 253 && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(value)
  );
}

function result(status: Finding["status"], detail: string): Finding {
  return {
    checkId: "tls-dane",
    status,
    observed: null,
    expected: null,
    detail,
  };
}

async function evaluateProbe(probe: SmtpProbeResultV1): Promise<Finding> {
  if (probe.status !== "completed" || probe.tlsa.status === "not-evaluated") {
    return result("skipped", "The live SMTP probe did not complete TLSA evaluation.");
  }
  if (probe.tlsa.status === "not-matched") {
    return result(
      "fail",
      `The certificate presented by ${probe.target.mxHost} did not match TLSA.`,
    );
  }
  if (!probe.tlsa.dnssecValidated) {
    return result("skipped", "The live SMTP probe did not return DNSSEC-validated TLSA evidence.");
  }
  return result("pass", `The certificate presented by ${probe.target.mxHost} matched TLSA.`);
}
