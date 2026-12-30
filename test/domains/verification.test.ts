import { describe, expect, it } from "vitest";

import { requiredRecordsFor } from "../../src/domains/records";
import type { DomainDnsSnapshot } from "../../src/domains/snapshot";
import {
  domainHealthFromSnapshot,
  tlsReportingStatusFromSnapshot,
} from "../../src/domains/verification";

const REPORTING_DOMAIN = "reports.example.invalid";
const REPORT_TOKEN = "a".repeat(48);

const required = requiredRecordsFor(
  "policy.example.invalid",
  "central",
  REPORT_TOKEN,
  REPORTING_DOMAIN,
);

function snapshot(external: DomainDnsSnapshot["records"][number]): DomainDnsSnapshot {
  const policy = required[0];
  if (policy === undefined) throw new Error("policy record fixture missing");

  return {
    id: "snapshot-1",
    tenantId: "tenant-a",
    domain: "policy.example.invalid",
    observedAt: "2026-08-20T00:00:00.000Z",
    trigger: "scheduled",
    records: [
      {
        recordKind: "dmarc",
        lookupName: policy.name,
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: policy.value,
        preference: null,
        errorCode: null,
      },
      external,
    ],
  };
}

describe("persisted domain health projection", () => {
  it("marks external authorisation as not required when routing stays in the domain namespace", () => {
    const perZoneRequired = requiredRecordsFor(
      "policy.example.invalid",
      "per-zone",
      REPORT_TOKEN,
      REPORTING_DOMAIN,
    );
    const policy = perZoneRequired[0];
    if (policy === undefined) throw new Error("policy record fixture missing");

    const health = domainHealthFromSnapshot(
      perZoneRequired,
      {
        id: "snapshot-1",
        tenantId: "tenant-a",
        domain: "policy.example.invalid",
        observedAt: "2026-08-20T00:00:00.000Z",
        trigger: "scheduled",
        records: [
          {
            recordKind: "dmarc",
            lookupName: policy.name,
            recordType: "TXT",
            selectorKey: "",
            answerIndex: 0,
            state: "present",
            value: policy.value,
            preference: null,
            errorCode: null,
          },
        ],
      },
      new Date("2026-08-20T12:00:00.000Z"),
    );

    expect(health?.externalAuthorization).toEqual({
      required: false,
      status: "not-required",
    });
  });

  it("exposes a missing required external authorisation separately from aggregate health", () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error("external authorisation fixture missing");
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: "external-authorization",
        lookupName: authorization.name,
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "absent",
        value: null,
        preference: null,
        errorCode: null,
      }),
      new Date("2026-08-20T12:00:00.000Z"),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: "missing",
    });
    expect(health?.actionNeededCount).toBe(1);
  });

  it("classifies a definitive wrong external authorisation value as a mismatch", () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error("external authorisation fixture missing");
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: "external-authorization",
        lookupName: authorization.name,
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "present",
        value: '"v=spf1 -all"',
        preference: null,
        errorCode: null,
      }),
      new Date("2026-08-20T12:00:00.000Z"),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: "mismatch",
    });
    expect(health?.actionNeededCount).toBe(1);
  });

  it("keeps an unresolved external authorisation out of action-needed counts", () => {
    const authorization = required[1];
    if (authorization === undefined) {
      throw new Error("external authorisation fixture missing");
    }

    const health = domainHealthFromSnapshot(
      required,
      snapshot({
        recordKind: "external-authorization",
        lookupName: authorization.name,
        recordType: "TXT",
        selectorKey: "",
        answerIndex: 0,
        state: "unresolved",
        value: null,
        preference: null,
        errorCode: "dns-error",
      }),
      new Date("2026-08-20T12:00:00.000Z"),
    );

    expect(health?.externalAuthorization).toEqual({
      required: true,
      status: "unverifiable",
    });
    expect(health?.actionNeededCount).toBe(0);
    expect(health?.uncheckedCount).toBe(1);
  });
});

describe("optional _smtp._tls verification", () => {
  const reportAddress = `${REPORT_TOKEN}@${REPORTING_DOMAIN}`;

  function tlsSnapshot(
    records: readonly DomainDnsSnapshot["records"][number][],
  ): DomainDnsSnapshot {
    return {
      id: "snapshot-tls",
      tenantId: "tenant-a",
      domain: "policy.example.invalid",
      observedAt: "2026-08-20T00:00:00.000Z",
      trigger: "on-demand",
      records,
    };
  }

  it("returns unchecked when no snapshot or no tls-rpt lookup exists", () => {
    expect(
      tlsReportingStatusFromSnapshot("policy.example.invalid", null, { reportAddress }),
    ).toMatchObject({
      status: "unchecked",
      checkedAt: null,
      required: false,
    });
    expect(
      tlsReportingStatusFromSnapshot("policy.example.invalid", tlsSnapshot([]), { reportAddress }),
    ).toMatchObject({
      status: "unchecked",
      checkedAt: "2026-08-20T00:00:00.000Z",
      required: false,
    });
  });

  it("returns unverifiable when the _smtp._tls lookup did not complete", () => {
    const result = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot([
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "unresolved",
          value: null,
          preference: null,
          errorCode: "dns-error",
        },
      ]),
      { reportAddress },
    );
    expect(result.status).toBe("unverifiable");
  });

  const rua = `; rua=mailto:${reportAddress}`;
  it.each([
    [[`v=TLSRPTv1 \t${rua}`], "published", null],
    [[`v=TLSRPTv1\n${rua}`], "malformed", "none start"],
    [[` v=TLSRPTv1${rua}`], "malformed", "none start"],
    [["v=TLSRPTv1"], "malformed", "required rua"],
    [[`v=TLSRPTv1 ${rua}`, `v=TLSRPTv1${rua}`], "published", null],
  ] as const)("verifies version boundaries in %j as %s", (records, status, detail) => {
    const result = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot(
        records.map((value, answerIndex) => ({
          recordKind: "tls-rpt" as const,
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT" as const,
          selectorKey: "",
          answerIndex,
          state: "present" as const,
          value,
          preference: null,
          errorCode: null,
        })),
      ),
      { reportAddress },
    );
    expect(result.status).toBe(status);
    if (detail) expect(result.detail).toContain(detail);
  });

  it("accepts case-insensitive mailto and comma-separated rua destinations", () => {
    const result = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot([
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "present",
          value: `v=TLSRPTv1; rua=mailto:other@policy.example.invalid,MAILTO:${REPORT_TOKEN.toUpperCase()}@${REPORTING_DOMAIN.toUpperCase()}`,
          preference: null,
          errorCode: null,
        },
      ]),
      { reportAddress },
    );
    expect(result.status).toBe("published");
  });

  it("matches exact configured HTTPS rua destinations and rejects query, fragment, or userinfo suffixes", () => {
    const publicOrigin = "https://public.example.invalid";

    const exact = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot([
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "present",
          value: "v=TLSRPTv1; rua=https://public.example.invalid/v1/tls",
          preference: null,
          errorCode: null,
        },
      ]),
      { reportAddress, publicOrigin },
    );
    expect(exact.status).toBe("published");

    for (const invalidRua of [
      "https://public.example.invalid/v1/tls?token=obsolete",
      "https://public.example.invalid/v1/tls?",
      "https://public.example.invalid/v1/tls?release-proof=1",
      "https://public.example.invalid/v1/tls#fragment",
      "https://public.example.invalid/v1/tls#",
      "https://user@public.example.invalid/v1/tls",
    ]) {
      const result = tlsReportingStatusFromSnapshot(
        "policy.example.invalid",
        tlsSnapshot([
          {
            recordKind: "tls-rpt",
            lookupName: "_smtp._tls.policy.example.invalid",
            recordType: "TXT",
            selectorKey: "",
            answerIndex: 0,
            state: "present",
            value: `v=TLSRPTv1; rua=${invalidRua}`,
            preference: null,
            errorCode: null,
          },
        ]),
        { reportAddress, publicOrigin },
      );
      expect(result.status, invalidRua).toBe("mismatch");
    }
  });

  it("flags multiple v=TLSRPTv1 records and non-TLSRPT TXT values as malformed", () => {
    const multiple = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot([
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "present",
          value: `v=TLSRPTv1; rua=mailto:${reportAddress}`,
          preference: null,
          errorCode: null,
        },
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 1,
          state: "present",
          value: "v=TLSRPTv1; rua=https://mta-sts.example.invalid/v1/tls",
          preference: null,
          errorCode: null,
        },
      ]),
      { reportAddress },
    );
    expect(multiple.status).toBe("malformed");

    const nonTlsRpt = tlsReportingStatusFromSnapshot(
      "policy.example.invalid",
      tlsSnapshot([
        {
          recordKind: "tls-rpt",
          lookupName: "_smtp._tls.policy.example.invalid",
          recordType: "TXT",
          selectorKey: "",
          answerIndex: 0,
          state: "present",
          value: "v=spf1 -all",
          preference: null,
          errorCode: null,
        },
      ]),
      { reportAddress },
    );
    expect(nonTlsRpt.status).toBe("malformed");
  });
});
