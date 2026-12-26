import { parseTlsRptRecord } from "../assessment/checks/tlsrpt/record";
import { TLSRPT_HTTPS_PATH } from "../ingest/tlsrpt-http";
import type { DomainDnsSnapshot } from "./snapshot";
import {
  summarizeVerification,
  verifyRecord,
  type DomainVerification,
  type RequiredDnsRecord,
  type RecordStatus,
  type VerificationStatus,
} from "./records";
import type { TlsReportingVerification } from "./tls-reporting-types";

export type ExternalAuthorizationHealth =
  | { readonly required: false; readonly status: "not-required" }
  | { readonly required: true; readonly status: RecordStatus };

export interface DomainHealth {
  readonly status: VerificationStatus;
  readonly observedAt: string;
  readonly isStale: boolean;
  readonly staleAfterHours: 36;
  readonly actionNeededCount: number;
  readonly uncheckedCount: number;
  readonly externalAuthorization: ExternalAuthorizationHealth;
}

export interface TlsReportingVerificationOptions {
  readonly domain?: string;
  readonly reportAddress: string;
  readonly publicOrigin?: string | null;
}

export function verificationFromSnapshot(
  required: readonly RequiredDnsRecord[],
  snapshot: DomainDnsSnapshot | null,
  tlsOptions?: TlsReportingVerificationOptions,
): DomainVerification | null {
  if (snapshot === null) return null;
  const results = [];
  for (const record of required) {
    const kind = record.kind === "dmarc-policy" ? "dmarc" : "external-authorization";
    const rows = snapshot.records.filter(
      (item) => item.recordKind === kind && item.lookupName === record.name,
    );
    const unresolved =
      rows.length === 0 ||
      rows.some(
        (item) => item.state === "unresolved" || (item.state === "present" && item.value === null),
      );
    const observed = rows.flatMap(({ state, value }) =>
      state === "present" && value !== null ? [value] : [],
    );
    results.push(
      verifyRecord(record, {
        name: record.name,
        records: observed,
        unresolved,
      }),
    );
  }
  const summary = summarizeVerification(required, results, snapshot.observedAt);
  if (tlsOptions === undefined) return summary;
  const tlsReporting = tlsReportingStatusFromSnapshot(
    tlsOptions.domain ?? snapshot.domain,
    snapshot,
    tlsOptions,
  );
  return Object.freeze({ ...summary, tlsReporting });
}

/**
 * Evaluates optional `_smtp._tls.<domain>` DNS status from a stored snapshot.
 * Missing, mismatched, or malformed TLS-RPT records never turn required DMARC
 * verification incomplete.
 */
export function tlsReportingStatusFromSnapshot(
  domain: string,
  snapshot: DomainDnsSnapshot | null,
  options: Omit<TlsReportingVerificationOptions, "domain">,
): TlsReportingVerification {
  const name = `_smtp._tls.${domain}`;
  const mailtoDestination = `mailto:${options.reportAddress.trim().toLowerCase()}`;
  const httpsDestination = normalizeHttpsTlsDestination(options.publicOrigin);
  const expectedDestinations = Object.freeze(
    httpsDestination === null ? [mailtoDestination] : [mailtoDestination, httpsDestination],
  );
  const expected = `v=TLSRPTv1; rua=${mailtoDestination}`;
  const base = {
    kind: "tls-reporting" as const,
    required: false as const,
    name,
    expected,
    expectedDestinations,
  };

  if (snapshot === null) {
    return Object.freeze({
      ...base,
      observed: Object.freeze([]),
      status: "unchecked" as const,
      checkedAt: null,
      detail:
        "No DNS snapshot has been captured yet. TLS reporting is optional and does not affect DMARC verification.",
    });
  }

  const rows = snapshot.records.filter(
    (item) => item.recordKind === "tls-rpt" && item.lookupName === name,
  );
  const observed = Object.freeze(
    rows.flatMap(({ state, value }) => (state === "present" && value !== null ? [value] : [])),
  );

  if (rows.length === 0) {
    return Object.freeze({
      ...base,
      observed,
      status: "unchecked" as const,
      checkedAt: snapshot.observedAt,
      detail: `The latest DNS snapshot did not check ${name}. Run DNS verification again to inspect it. TLS reporting is optional.`,
    });
  }

  if (
    rows.some(
      (item) => item.state === "unresolved" || (item.state === "present" && item.value === null),
    )
  ) {
    return Object.freeze({
      ...base,
      observed,
      status: "unverifiable" as const,
      checkedAt: snapshot.observedAt,
      detail: `The DNS lookup for ${name} did not complete, so optional TLS reporting status could not be confirmed.`,
    });
  }

  if (observed.length === 0) {
    return Object.freeze({
      ...base,
      observed,
      status: "missing" as const,
      checkedAt: snapshot.observedAt,
      detail: `No TXT record exists at ${name}. TLS reporting is optional; publish this record if you want mail senders to submit TLS delivery reports.`,
    });
  }

  const candidates = observed.filter((record) => /^\s*v=TLSRPTv1(?:\s*;|$)/u.test(record));
  if (candidates.length === 0) {
    return Object.freeze({
      ...base,
      observed,
      status: "malformed" as const,
      checkedAt: snapshot.observedAt,
      detail: `TXT records exist at ${name}, but none start with v=TLSRPTv1;.`,
    });
  }

  if (candidates.length > 1) {
    return Object.freeze({
      ...base,
      observed,
      status: "malformed" as const,
      checkedAt: snapshot.observedAt,
      detail: `More than one v=TLSRPTv1 TXT record is published at ${name}. RFC 8460 requires a single valid record.`,
    });
  }

  const parsed = parseTlsRptRecord(candidates[0] ?? "");
  if (!parsed.valid) {
    return Object.freeze({
      ...base,
      observed,
      status: "malformed" as const,
      checkedAt: snapshot.observedAt,
      detail: `The TLS reporting record at ${name} is invalid: ${parsed.errors.join(" ")}`,
    });
  }

  const matchesExpected = parsed.destinations.some((destination) => {
    if (destination.scheme === "mailto") {
      return normalizeMailtoDestination(destination.raw) === mailtoDestination;
    }
    return (
      httpsDestination !== null && normalizeHttpsDestination(destination.raw) === httpsDestination
    );
  });

  if (!matchesExpected) {
    return Object.freeze({
      ...base,
      observed,
      status: "mismatch" as const,
      checkedAt: snapshot.observedAt,
      detail: `A valid TLS reporting record is published at ${name}, but its rua does not include TrustHeader's reporting address.`,
    });
  }

  return Object.freeze({
    ...base,
    observed,
    status: "published" as const,
    checkedAt: snapshot.observedAt,
    detail: `A valid optional TLS reporting record at ${name} points to this platform.`,
  });
}

function normalizeHttpsTlsDestination(publicOrigin: string | null | undefined): string | null {
  if (publicOrigin === undefined || publicOrigin === null) return null;
  const trimmed = publicOrigin.trim();
  if (trimmed === "") return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.hostname === "") return null;
    return `${url.origin}${TLSRPT_HTTPS_PATH}`;
  } catch {
    return null;
  }
}

function normalizeMailtoDestination(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "mailto:") return null;
    return `mailto:${url.pathname.trim().toLowerCase()}`;
  } catch {
    return null;
  }
}

function normalizeHttpsDestination(raw: string): string | null {
  if (raw.includes("?") || raw.includes("#")) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return null;
    }
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

export function domainHealthFromSnapshot(
  required: readonly RequiredDnsRecord[],
  snapshot: DomainDnsSnapshot | null,
  now: Date,
): DomainHealth | null {
  if (snapshot === null) return null;
  const verification = verificationFromSnapshot(required, snapshot);
  if (verification === null) return null;
  return {
    status: verification.status,
    observedAt: snapshot.observedAt,
    isStale: now.getTime() - new Date(snapshot.observedAt).getTime() > 36 * 60 * 60 * 1_000,
    staleAfterHours: 36,
    actionNeededCount: verification.records.filter(
      (record) => record.status === "missing" || record.status === "mismatch",
    ).length,
    uncheckedCount: verification.records.filter((record) => record.status === "unverifiable")
      .length,
    externalAuthorization: externalAuthorizationHealth(required, verification),
  };
}

function externalAuthorizationHealth(
  required: readonly RequiredDnsRecord[],
  verification: DomainVerification,
): ExternalAuthorizationHealth {
  const record = required.find((candidate) => candidate.kind === "external-authorization");
  if (record === undefined) {
    return { required: false, status: "not-required" };
  }
  const result = verification.records.find(
    (candidate) => candidate.kind === "external-authorization" && candidate.name === record.name,
  );
  return {
    required: true,
    status: result?.status ?? "unverifiable",
  };
}
