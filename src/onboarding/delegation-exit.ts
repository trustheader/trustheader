import { serializeMtaStsPolicy } from "../mta-sts/serving";

export interface DelegationExitBundleInput {
  readonly domain: string;
  readonly dmarcRecord: string;
  readonly mtaStsPolicy: {
    readonly id: string;
    readonly mode: "enforce" | "testing" | "none";
    readonly maxAgeSeconds: number;
    readonly mxPatterns: readonly string[];
    readonly publishedAt: string;
  };
  readonly tlsRptRecord: string;
  /** Hosted BIMI is exported as direct HTTPS locations; DNS is never published by this service. */
  readonly hostedBimi?: {
    readonly record: string;
    readonly logoUrl: string;
    readonly certificateUrl: string;
  };
  readonly changeHistory: readonly {
    readonly at: string;
    readonly kind: "dmarc" | "mta-sts-policy" | "tls-rpt";
    readonly action: "published" | "updated" | "withdrawn";
    readonly summary: string;
  }[];
}

export interface DirectDnsRecord {
  readonly kind: "dmarc" | "mta-sts" | "tls-rpt" | "bimi";
  readonly name: string;
  readonly type: "TXT";
  readonly value: string;
}

export type ExportedMtaStsPolicy = DelegationExitBundleInput["mtaStsPolicy"] & {
  readonly policyUrl: string;
  readonly policyBody: string;
  readonly policyIdRecord: DirectDnsRecord;
  readonly certificateHostname: string;
  readonly trustedCertificateRequired: true;
};

export interface DelegationExitProcedureStep {
  readonly order: 1 | 2 | 3 | 4 | 5;
  readonly action:
    | "download-exit-bundle"
    | "prepare-direct-mta-sts-endpoint"
    | "publish-direct-records"
    | "verify-direct-control"
    | "remove-delegation";
  readonly detail: string;
}

export interface DelegationExitBundle {
  readonly domain: string;
  readonly directRecords: readonly DirectDnsRecord[];
  readonly retainedData: {
    readonly mtaStsPolicy: ExportedMtaStsPolicy;
    readonly hostedBimi?: DelegationExitBundleInput["hostedBimi"];
    readonly changeHistory: DelegationExitBundleInput["changeHistory"];
  };
  readonly procedure: readonly DelegationExitProcedureStep[];
  readonly navigation: {
    readonly id: "delegation-exit";
    readonly label: "Exit and portability";
    readonly route: string;
    readonly summary: string;
  };
  readonly requiresPlatformCooperation: false;
}

export function createDelegationExitBundle(input: DelegationExitBundleInput): DelegationExitBundle {
  const domain = normalizeDomain(input.domain);
  assertMtaStsPolicyId(input.mtaStsPolicy.id);
  const certificateHostname = `mta-sts.${domain}`;
  const policyIdRecord: DirectDnsRecord = {
    kind: "mta-sts",
    name: `_mta-sts.${domain}`,
    type: "TXT",
    value: `v=STSv1; id=${input.mtaStsPolicy.id}`,
  };
  return {
    domain,
    directRecords: [
      {
        kind: "dmarc",
        name: `_dmarc.${domain}`,
        type: "TXT",
        value: input.dmarcRecord,
      },
      policyIdRecord,
      {
        kind: "tls-rpt",
        name: `_smtp._tls.${domain}`,
        type: "TXT",
        value: input.tlsRptRecord,
      },
      ...(input.hostedBimi === undefined
        ? []
        : [
            {
              kind: "bimi" as const,
              name: `default._bimi.${domain}`,
              type: "TXT" as const,
              value: input.hostedBimi.record,
            },
          ]),
    ],
    retainedData: {
      mtaStsPolicy: {
        ...input.mtaStsPolicy,
        policyUrl: `https://${certificateHostname}/.well-known/mta-sts.txt`,
        policyBody: serializeMtaStsPolicy({
          domain,
          policyId: input.mtaStsPolicy.id,
          mode: input.mtaStsPolicy.mode,
          maxAge: input.mtaStsPolicy.maxAgeSeconds,
          mxPatterns: input.mtaStsPolicy.mxPatterns,
        }),
        policyIdRecord,
        certificateHostname,
        trustedCertificateRequired: true,
      },
      ...(input.hostedBimi === undefined ? {} : { hostedBimi: input.hostedBimi }),
      changeHistory: input.changeHistory,
    },
    procedure: [
      {
        order: 1,
        action: "download-exit-bundle",
        detail:
          input.hostedBimi === undefined
            ? "Save the records, MTA-STS policy, and change history outside the service."
            : "Save the records, MTA-STS policy, change history, and both hosted BIMI assets outside the service before removing delegation.",
      },
      {
        order: 2,
        action: "prepare-direct-mta-sts-endpoint",
        detail: `Serve the exported policy at https://mta-sts.${domain}/.well-known/mta-sts.txt before changing DNS.`,
      },
      {
        order: 3,
        action: "publish-direct-records",
        detail: "Publish the three exported TXT records in the customer-controlled DNS zone.",
      },
      {
        order: 4,
        action: "verify-direct-control",
        detail: "Read back the exact TXT records and fetch the direct MTA-STS policy endpoint.",
      },
      {
        order: 5,
        action: "remove-delegation",
        detail: "Remove the prior delegation only after direct records and policy serving verify.",
      },
    ],
    navigation: {
      id: "delegation-exit",
      label: "Exit and portability",
      route: `/domains/${domain}/exit`,
      summary: "Download direct DNS records, policy, and change history.",
    },
    requiresPlatformCooperation: false,
  };
}

function normalizeDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  if (
    domain.length === 0 ||
    domain.length > 253 ||
    domain.split(".").some((label) => !isDnsLabel(label))
  ) {
    throw new Error("Customer domain is invalid");
  }
  return domain;
}

function assertMtaStsPolicyId(value: string): void {
  if (!/^[A-Za-z0-9]{1,32}$/u.test(value)) {
    throw new Error("MTA-STS policy id is invalid");
  }
}

function isDnsLabel(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value);
}
