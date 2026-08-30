import { BLOCKLIST_DELISTING_GUIDANCE } from "../../../reference-data/blocklist-delisting";
import { parseIpv4 } from "../../../shared/ip";
import type { Finding } from "../../../shared/types";
import { narrowAssessmentContext } from "../../context";
import { defineCheck } from "../../registry";
import {
  createDohBlocklistResolver,
  createSharedBlocklistResolver,
  dqsQueryName,
  normaliseBlocklistIp,
} from "./dns";
import type {
  BlocklistAddressResult,
  BlocklistCheckOptions,
  BlocklistDnsResponse,
  BlocklistListing,
  BlocklistReputation,
  BlocklistUnavailableReason,
} from "./types";

const CHECK_CONCURRENCY = 4;
const MAX_CONCURRENCY = 6;

/**
 * These source decisions are intentionally executable documentation. The
 * retired source is absent, and allocation-wide reputation is informational;
 * neither can become a single-sender malicious finding by accident.
 */
export const BLOCKLIST_SOURCE_DECISIONS = Object.freeze({
  retiredSource: "not-implemented: the legacy source retired and no longer resolves",
  allocationWideSource:
    "not-malicious: allocation-wide and ASN-wide reputation is too broad for a single sender",
});

export const BLOCKLIST_REPUTATION_CODES: Readonly<Record<string, BlocklistReputation>> =
  Object.freeze({
    "127.0.0.2": "sbl",
    "127.0.0.3": "css",
    "127.0.0.4": "xbl",
    "127.0.0.9": "drop",
    "127.0.0.10": "dynamic-range",
    "127.0.0.11": "dynamic-range",
  });

const SENTINEL_REASONS: Readonly<Record<string, BlocklistUnavailableReason>> = Object.freeze({
  "127.255.255.252": "provider-sentinel",
  "127.255.255.254": "public-resolver",
  "127.255.255.255": "rate-limited",
});

export interface BlocklistAssessmentResult {
  readonly status: "complete" | "unavailable";
  readonly findings: readonly BlocklistAddressResult[];
  readonly reason: BlocklistUnavailableReason | null;
}

/**
 * The registry and catalogue use this deployment-shape predicate before they
 * advertise the opt-in check. It intentionally receives binding presence,
 * rather than the provider key, so configuration can be decided without
 * exposing secret material to a product surface.
 */
export function isBlocklistCheckConfigured(configuration: {
  readonly enabled: boolean | undefined;
  readonly hasKeyBinding: boolean;
}): boolean {
  return configuration.enabled === true && configuration.hasKeyBinding === true;
}

export function classifyBlocklistResponse(
  ip: string,
  response: BlocklistDnsResponse,
): BlocklistAddressResult {
  const safeIp = normaliseBlocklistIp(ip);
  if (safeIp === null) {
    return unavailable(ip, "invalid-ip", "The observed address is invalid.");
  }
  if (response.transport !== "json") {
    return unavailable(
      safeIp,
      "invalid-response",
      "The blocklist response used an unsupported transport.",
    );
  }
  const { Status, Answer } = response.message;
  if (Status === 3) return unlisted(safeIp);
  if (Status !== 0) {
    return unavailable(safeIp, "dns-error", "The blocklist DNS response was inconclusive.");
  }

  const records = (Answer ?? []).filter(({ type }) => type === 1);
  if (records.length === 0) return unlisted(safeIp);
  const listings: BlocklistListing[] = [];
  for (const record of records) {
    const code = parseIpv4(record.data);
    if (code === null) {
      return unavailable(
        safeIp,
        "invalid-response",
        "The blocklist DNS response contained an invalid address.",
      );
    }
    const codeText = code.join(".");
    const sentinelReason = SENTINEL_REASONS[codeText];
    if (sentinelReason !== undefined) {
      return unavailable(safeIp, sentinelReason, "The provider returned a non-listing sentinel.");
    }
    const reputation = BLOCKLIST_REPUTATION_CODES[codeText];
    if (reputation === undefined) {
      return unavailable(
        safeIp,
        "unknown-provider-code",
        "The provider returned an unrecognised code.",
      );
    }
    listings.push({
      code: codeText,
      reputation,
      informational: reputation === "dynamic-range",
    });
  }

  const immutableListings = Object.freeze(listings);
  return {
    ip: safeIp,
    status: immutableListings.some(({ informational }) => !informational)
      ? "listed"
      : "informational",
    listings: immutableListings,
    reason: null,
    detail: immutableListings.some(({ informational }) => informational)
      ? "The provider returned a dynamic-range policy signal; it is informational and not a malicious classification."
      : null,
  };
}

export async function checkBlocklistIps(
  addresses: readonly string[],
  options: BlocklistCheckOptions = {},
): Promise<readonly BlocklistAddressResult[]> {
  const unique = uniqueNormalisedIps(addresses);
  if (options.enabled !== true) {
    return unique.map((ip) => unavailable(ip, "disabled", "Blocklist checking is disabled."));
  }
  if (options.key === undefined || options.key === "") {
    return unique.map((ip) =>
      unavailable(
        ip,
        "unconfigured",
        "Blocklist checking is unavailable until this deployment supplies its own provider key.",
      ),
    );
  }
  if (!isKey(options.key)) {
    return unique.map((ip) =>
      unavailable(ip, "invalid-key", "The deployment provider key is invalid."),
    );
  }
  const resolver =
    options.resolver ??
    (options.dohEndpoint === undefined
      ? null
      : createDohBlocklistResolver(
          options.dohEndpoint,
          options.fetcher === undefined ? {} : { fetcher: options.fetcher },
        ));
  if (resolver === null) {
    return unique.map((ip) =>
      unavailable(ip, "resolver-unconfigured", "Blocklist checking has no DNS resolver adapter."),
    );
  }
  if (unique.length === 0) return [];

  const concurrency = boundedConcurrency(options.concurrency);
  return mapBounded(unique, concurrency, async (ip) => {
    const queryName = dqsQueryName(ip, options.key ?? "", options.zone);
    if (queryName === null) {
      return unavailable(ip, "invalid-ip", "The observed address is invalid.");
    }
    try {
      return classifyBlocklistResponse(ip, await resolver.query(queryName));
    } catch {
      return unavailable(ip, "dns-error", "The blocklist DNS lookup failed.");
    }
  });
}

export async function assessBlocklist(
  addresses: readonly string[],
  options: BlocklistCheckOptions = {},
): Promise<BlocklistAssessmentResult> {
  if (addresses.length === 0) {
    return {
      status: "unavailable",
      findings: Object.freeze([]),
      reason: "no-observed-sources",
    };
  }
  const findings = await checkBlocklistIps(addresses, options);
  const reason = findings.find(({ reason: value }) => value !== null)?.reason ?? null;
  return {
    status: findings.some(({ status }) => status !== "unavailable") ? "complete" : "unavailable",
    findings,
    reason,
  };
}

export const runBlocklistCheck = assessBlocklist;

const blocklistCheck = defineCheck({
  id: "hygiene-blocklist",
  category: "hygiene",
  severity: "warn",
  title: "Observed sender blocklist status",
  rationale:
    "A sender address on a reputation list can indicate abuse or a compromised mail path, but public-resolver sentinels and unavailable providers must never be presented as listings.",
  remediation:
    "Investigate each listed sender address and resolve provider or deployment configuration issues before treating an unavailable result as a clean result.",
  async run(value): Promise<Finding> {
    const context = narrowAssessmentContext(value);
    if (context.observedSourceIpsComplete === false) {
      return blocklistFinding({
        status: "unavailable",
        findings: Object.freeze([]),
        reason: "source-bound-exceeded",
      });
    }
    const result = await assessBlocklist(context.observedSourceIps ?? [], {
      ...(context.blocklistEnabled === undefined ? {} : { enabled: context.blocklistEnabled }),
      ...(context.blocklistKey === undefined ? {} : { key: context.blocklistKey }),
      resolver: createSharedBlocklistResolver(context.resolver),
    });
    return blocklistFinding(result);
  },
});

export default blocklistCheck;

function blocklistFinding(result: BlocklistAssessmentResult): Finding {
  if (result.reason === "source-bound-exceeded") {
    return {
      checkId: "hygiene-blocklist",
      status: "skipped",
      observed: "The observed sender-address set exceeded the bounded assessment window.",
      expected: "A complete bounded sender-address set for blocklist checking",
      detail:
        "Blocklist checking was skipped because a truncated address set cannot prove a clean result.",
    };
  }
  if (result.reason === "no-observed-sources") {
    return {
      checkId: "hygiene-blocklist",
      status: "skipped",
      observed: "No observed sender addresses were available.",
      expected: "Observed sender addresses available for blocklist checking",
      detail:
        "Blocklist checking was skipped because this domain has no observed sender addresses yet.",
    };
  }

  const listed = result.findings.filter(({ status }) => status === "listed");
  const informational = result.findings.filter(({ status }) => status === "informational");
  const unavailable = result.findings.filter(({ status }) => status === "unavailable");

  if (listed.length > 0) {
    const classes = uniqueReputations(
      listed.flatMap(({ listings }) =>
        listings
          .filter(({ informational: isInformational }) => !isInformational)
          .map(({ reputation }) => reputation),
      ),
    );
    return {
      checkId: "hygiene-blocklist",
      status: "fail",
      observed: `${String(listed.length)} observed sender address(es) listed`,
      expected: "No observed sender address listed by the configured provider",
      detail: `Reputation classes: ${classes.join(", ")}.${
        unavailable.length > 0
          ? ` ${String(unavailable.length)} address(es) could not be checked and remain unavailable.`
          : ""
      } ${formatDelistingGuidance(classes)}`,
    };
  }

  if (informational.length > 0 && unavailable.length === 0) {
    return {
      checkId: "hygiene-blocklist",
      status: "info",
      observed: `${String(informational.length)} dynamic-range policy signal(s)`,
      expected: "No malicious reputation listing",
      detail: `The provider returned a dynamic-range policy signal. It is informational and is not treated as a malicious listing. ${formatDelistingGuidance(["dynamic-range"])}`,
    };
  }

  if (unavailable.length > 0) {
    const reasons = uniqueReasons(
      unavailable
        .map(({ reason }) => reason)
        .filter((reason): reason is BlocklistUnavailableReason => reason !== null),
    );
    return {
      checkId: "hygiene-blocklist",
      status: "skipped",
      observed: `${String(unavailable.length)} observed sender address(es) unavailable`,
      expected: "A definitive blocklist result for each observed sender address",
      detail: `Blocklist checking did not produce a complete result (${reasons.join(", ")}). Unavailable is not a clean result.${formatDelistingGuidance(
        uniqueReputations(
          informational.flatMap(({ listings }) => listings.map(({ reputation }) => reputation)),
        ),
      )}`,
    };
  }

  return {
    checkId: "hygiene-blocklist",
    status: "pass",
    observed: "No observed sender address was listed.",
    expected: "No observed sender address listed by the configured provider",
    detail: "Every observed sender address returned a definitive unlisted result.",
  };
}

function formatDelistingGuidance(classes: readonly BlocklistReputation[]): string {
  if (classes.length === 0) return "";
  return ` Delisting guidance: ${classes
    .map((reputation) => {
      const guidance = BLOCKLIST_DELISTING_GUIDANCE[reputation];
      return `${guidance.listName} (${guidance.provider}) — ${guidance.processUrl}. ${guidance.evidence}`;
    })
    .join(" ")}`;
}

function uniqueReputations(values: readonly BlocklistReputation[]): readonly BlocklistReputation[] {
  return [...new Set(values)];
}

function uniqueReasons(
  values: readonly BlocklistUnavailableReason[],
): readonly BlocklistUnavailableReason[] {
  return [...new Set(values)];
}

function uniqueNormalisedIps(addresses: readonly string[]): readonly string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const address of addresses) {
    const normalised = normaliseBlocklistIp(address);
    const key = normalised ?? address;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique;
}

function unavailable(
  ip: string,
  reason: BlocklistUnavailableReason,
  detail: string,
): BlocklistAddressResult {
  return {
    ip,
    status: "unavailable",
    listings: Object.freeze([]),
    reason,
    detail,
  };
}

function unlisted(ip: string): BlocklistAddressResult {
  return {
    ip,
    status: "unlisted",
    listings: Object.freeze([]),
    reason: null,
    detail: null,
  };
}

function isKey(value: string): boolean {
  return value.length <= 63 && /^[A-Za-z0-9-]+$/u.test(value);
}

function boundedConcurrency(value: number | undefined): number {
  const selected = value ?? CHECK_CONCURRENCY;
  if (!Number.isSafeInteger(selected) || selected < 1) return CHECK_CONCURRENCY;
  return Math.min(selected, MAX_CONCURRENCY);
}

async function mapBounded<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>,
): Promise<readonly R[]> {
  const output: R[] = Array<R>(values.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      const value = values[index];
      if (value === undefined) return;
      output[index] = await operation(value);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, () => worker());
  await Promise.all(workers);
  return Object.freeze(output);
}
