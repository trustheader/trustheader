import { describe, expect, it } from "vitest";

import { createDelegationExitBundle } from "../../src/onboarding/delegation-exit";

describe("delegation exit bundle", () => {
  it("exports equivalent direct mail-security records and retained portability data", () => {
    expect(
      createDelegationExitBundle({
        domain: "customer.example.invalid",
        dmarcRecord: "v=DMARC1; p=reject; rua=mailto:aggregate@customer.example.invalid",
        mtaStsPolicy: {
          id: "Policy2026A",
          mode: "enforce",
          maxAgeSeconds: 86400,
          mxPatterns: ["mx1.customer.example.invalid"],
          publishedAt: "2026-08-20T20:00:00.000Z",
        },
        tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
        changeHistory: [
          {
            at: "2026-08-19T20:00:00.000Z",
            kind: "mta-sts-policy",
            action: "updated",
            summary: "Synthetic policy update.",
          },
        ],
      }),
    ).toEqual({
      domain: "customer.example.invalid",
      directRecords: [
        {
          kind: "dmarc",
          name: "_dmarc.customer.example.invalid",
          type: "TXT",
          value: "v=DMARC1; p=reject; rua=mailto:aggregate@customer.example.invalid",
        },
        {
          kind: "mta-sts",
          name: "_mta-sts.customer.example.invalid",
          type: "TXT",
          value: "v=STSv1; id=Policy2026A",
        },
        {
          kind: "tls-rpt",
          name: "_smtp._tls.customer.example.invalid",
          type: "TXT",
          value: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
        },
      ],
      retainedData: {
        mtaStsPolicy: {
          id: "Policy2026A",
          mode: "enforce",
          maxAgeSeconds: 86400,
          mxPatterns: ["mx1.customer.example.invalid"],
          publishedAt: "2026-08-20T20:00:00.000Z",
          policyUrl: "https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt",
          policyBody:
            "version: STSv1\r\nmode: enforce\r\nmx: mx1.customer.example.invalid\r\nmax_age: 86400\r\n",
          policyIdRecord: {
            kind: "mta-sts",
            name: "_mta-sts.customer.example.invalid",
            type: "TXT",
            value: "v=STSv1; id=Policy2026A",
          },
          certificateHostname: "mta-sts.customer.example.invalid",
          trustedCertificateRequired: true,
        },
        changeHistory: [
          {
            at: "2026-08-19T20:00:00.000Z",
            kind: "mta-sts-policy",
            action: "updated",
            summary: "Synthetic policy update.",
          },
        ],
      },
      procedure: [
        {
          order: 1,
          action: "download-exit-bundle",
          detail: "Save the records, MTA-STS policy, and change history outside the service.",
        },
        {
          order: 2,
          action: "prepare-direct-mta-sts-endpoint",
          detail:
            "Serve the exported policy at https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt before changing DNS.",
        },
        {
          order: 3,
          action: "publish-direct-records",
          detail: "Publish every exported TXT record in the customer-controlled DNS zone.",
        },
        {
          order: 4,
          action: "verify-direct-control",
          detail: "Read back the exact TXT records and fetch the direct MTA-STS policy endpoint.",
        },
        {
          order: 5,
          action: "remove-delegation",
          detail:
            "Remove the prior delegation only after direct records and policy serving verify.",
        },
      ],
      navigation: {
        id: "delegation-exit",
        label: "Exit and portability",
        route: "/domains/customer.example.invalid/exit",
        summary: "Download direct DNS records, policy, and change history.",
      },
      requiresPlatformCooperation: false,
    });
  });

  it("exports the complete direct MTA-STS HTTPS configuration", () => {
    const bundle = createDelegationExitBundle({
      domain: "customer.example.invalid",
      dmarcRecord: "v=DMARC1; p=none",
      mtaStsPolicy: {
        id: "Policy2026A",
        mode: "enforce",
        maxAgeSeconds: 86400,
        mxPatterns: ["mx1.customer.example.invalid"],
        publishedAt: "2026-08-20T20:00:00.000Z",
      },
      tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
      changeHistory: [],
    });

    expect(bundle).toMatchObject({
      directRecords: [
        {},
        {
          kind: "mta-sts",
          name: "_mta-sts.customer.example.invalid",
          type: "TXT",
          value: "v=STSv1; id=Policy2026A",
        },
        {},
      ],
      retainedData: {
        mtaStsPolicy: {
          id: "Policy2026A",
          policyUrl: "https://mta-sts.customer.example.invalid/.well-known/mta-sts.txt",
          policyBody:
            "version: STSv1\r\nmode: enforce\r\nmx: mx1.customer.example.invalid\r\nmax_age: 86400\r\n",
          policyIdRecord: {
            kind: "mta-sts",
            name: "_mta-sts.customer.example.invalid",
            type: "TXT",
            value: "v=STSv1; id=Policy2026A",
          },
          certificateHostname: "mta-sts.customer.example.invalid",
          trustedCertificateRequired: true,
        },
      },
    });
  });

  it("includes hosted BIMI's direct record and downloadable HTTPS locations in portability data", () => {
    const bundle = createDelegationExitBundle({
      domain: "customer.example.invalid",
      dmarcRecord: "v=DMARC1; p=reject",
      mtaStsPolicy: {
        id: "Version2",
        mode: "enforce",
        maxAgeSeconds: 86400,
        mxPatterns: ["mx.customer.example.invalid"],
        publishedAt: "2026-08-25T00:00:00.000Z",
      },
      tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@example.invalid",
      changeHistory: [],
      hostedBimi: {
        record:
          "v=BIMI1; l=https://public.example.invalid/bimi/customer.example.invalid/logo.svg; a=https://public.example.invalid/bimi/customer.example.invalid/certificate.pem",
        logoUrl: "https://public.example.invalid/bimi/customer.example.invalid/logo.svg",
        certificateUrl:
          "https://public.example.invalid/bimi/customer.example.invalid/certificate.pem",
      },
    });

    expect(bundle.directRecords).toContainEqual(
      expect.objectContaining({ kind: "bimi", name: "default._bimi.customer.example.invalid" }),
    );
    expect(bundle.retainedData.hostedBimi?.certificateUrl).toContain("certificate.pem");
    expect(bundle.procedure[0]?.detail).toContain("both hosted BIMI assets");
  });

  it("rejects an MTA-STS policy identifier that cannot form a direct record", () => {
    expect(() =>
      createDelegationExitBundle({
        domain: "customer.example.invalid",
        dmarcRecord: "v=DMARC1; p=none",
        mtaStsPolicy: {
          id: "not-a-valid-id",
          mode: "none",
          maxAgeSeconds: 86400,
          mxPatterns: [],
          publishedAt: "2026-08-20T20:00:00.000Z",
        },
        tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
        changeHistory: [],
      }),
    ).toThrow("MTA-STS policy id is invalid");
  });

  it("rejects a customer domain that cannot form direct TXT owner names", () => {
    expect(() =>
      createDelegationExitBundle({
        domain: "not a domain",
        dmarcRecord: "v=DMARC1; p=none",
        mtaStsPolicy: {
          id: "Policy2026A",
          mode: "none",
          maxAgeSeconds: 86400,
          mxPatterns: [],
          publishedAt: "2026-08-20T20:00:00.000Z",
        },
        tlsRptRecord: "v=TLSRPTv1; rua=mailto:tls@customer.example.invalid",
        changeHistory: [],
      }),
    ).toThrow("Customer domain is invalid");
  });
});
