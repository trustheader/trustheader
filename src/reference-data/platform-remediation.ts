export interface PlatformRemediationSource {
  readonly title: string;
  readonly url: string;
  readonly verifiedAt: "2026-08-25";
}

export interface PlatformRemediationSection {
  readonly summary: string;
  readonly steps: readonly string[];
}

export interface PlatformRemediation {
  readonly key: string;
  readonly name: string;
  readonly spf: PlatformRemediationSection;
  readonly dkim: PlatformRemediationSection;
  readonly alignment: string;
  readonly sources: readonly PlatformRemediationSource[];
}

export type PlatformRemediationResolution =
  | ({ readonly kind: "known"; readonly platformKey: string } & PlatformRemediation)
  | {
      readonly kind: "unknown" | "unavailable";
      readonly platformKey: null;
      readonly name: string | null;
      readonly reason: string;
    };

type SourceEntityReference = {
  readonly key: string;
  readonly name: string;
  readonly attribution: string;
  readonly weak: boolean;
};

const VERIFIED_AT = "2026-08-25" as const;

const remediationEntries: readonly PlatformRemediation[] = Object.freeze([
  remediation({
    key: "google-workspace",
    name: "Google Workspace",
    spf: {
      summary:
        "Authorise Google Workspace in the domain's one existing SPF record with include:_spf.google.com.",
      steps: [
        "Inventory every service that sends with this domain before changing SPF.",
        "At the DNS host, add include:_spf.google.com to the existing SPF TXT record; do not publish a second SPF record.",
        "Verify the published record and then confirm new aggregate-report rows show the expected SPF result.",
      ],
    },
    dkim: {
      summary: "Generate and activate a domain DKIM key in the Google Admin console.",
      steps: [
        "Open Apps > Google Workspace > Gmail > Authenticate email, select the sending domain, and generate a new record.",
        "Publish the generated selector and public key as the DNS TXT record shown by the Admin console.",
        "After DNS resolves, start authentication in the Admin console and verify a new message carries the aligned signature.",
      ],
    },
    alignment:
      "DKIM can provide DMARC alignment when the signing domain matches the visible From domain. SPF authorisation alone does not prove SPF alignment because alignment also depends on the envelope sender. Verify the result in new aggregate-report evidence.",
    sources: [
      source(
        "Google Workspace: Set up SPF",
        "https://knowledge.workspace.google.com/admin/security/set-up-spf",
      ),
      source(
        "Google Workspace: Set up DKIM",
        "https://knowledge.workspace.google.com/admin/security/set-up-dkim",
      ),
    ],
  }),
  remediation({
    key: "microsoft-365",
    name: "Microsoft 365",
    spf: {
      summary:
        "Authorise Microsoft 365 in the domain's one existing SPF record with include:spf.protection.outlook.com.",
      steps: [
        "Inventory every service that sends with this domain before changing SPF.",
        "At the DNS host, add include:spf.protection.outlook.com to the existing SPF TXT record; do not publish a second SPF record.",
        "Verify the published record and confirm new aggregate-report rows come from the expected Microsoft 365 source entity.",
      ],
    },
    dkim: {
      summary:
        "Publish both Microsoft-provided selector CNAMEs, then enable DKIM for the custom domain.",
      steps: [
        "In the Microsoft 365 admin center, open Settings > Domains, select the domain, then open DNS records > Manage DNS and expand the DKIM CNAME records.",
        "Publish selector1._domainkey and selector2._domainkey as CNAMEs to the exact targets displayed for this tenant.",
        "After both CNAMEs resolve, enable DKIM signing for the domain and verify a newly sent message uses the custom domain in its DKIM signature.",
      ],
    },
    alignment:
      "DKIM can provide DMARC alignment when Microsoft 365 signs with the visible From domain. SPF can align only when the evaluated envelope sender also aligns. Verify both identifiers in new aggregate-report evidence.",
    sources: [
      source(
        "Microsoft Learn: Set up SPF to identify valid email sources",
        "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-spf-configure",
      ),
      source(
        "Microsoft Learn: Configure DKIM for custom domains",
        "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure",
      ),
    ],
  }),
  remediation({
    key: "postmark",
    name: "Postmark",
    spf: {
      summary:
        "Do not add Postmark to the visible From domain's SPF record. Configure a Custom Return-Path so Postmark's envelope sender can align.",
      steps: [
        "Open the sending domain in Postmark and add a Custom Return-Path subdomain.",
        "Publish the exact CNAME shown for that Return-Path; Postmark documents pm.mtasv.net as the expected target.",
        "Verify the Return-Path in Postmark and confirm new reports show SPF evaluated against the aligned subdomain.",
      ],
    },
    dkim: {
      summary: "Publish and verify the DKIM record generated for the sending domain in Postmark.",
      steps: [
        "Open Sender Signatures, select the sending domain, and copy the DKIM hostname and value shown by Postmark.",
        "Publish that exact DNS TXT record without reusing a selector from another sender.",
        "Verify DKIM in Postmark and confirm a newly sent message is signed with the visible From domain.",
      ],
    },
    alignment:
      "Verified DKIM provides DMARC alignment through the signing domain. A verified Custom Return-Path can provide SPF alignment through the envelope sender. Verify which mechanism passes in new aggregate-report evidence.",
    sources: [
      source(
        "Postmark: Set up DKIM",
        "https://postmarkapp.com/support/article/1091-how-do-i-set-up-dkim-for-postmark",
      ),
      source(
        "Postmark: Add a Custom Return-Path",
        "https://postmarkapp.com/support/article/910-how-do-i-add-a-custom-return-path",
      ),
      source(
        "Postmark: Why no SPF include is required",
        "https://postmarkapp.com/support/article/1102-why-is-it-not-required-to-include-postmark-in-our-own-custom-spf-record",
      ),
    ],
  }),
  remediation({
    key: "mimecast",
    name: "Mimecast",
    spf: {
      summary:
        "Authorise the account's actual outbound region with its xx._netblocks.mimecast.com include; use the global include only when the account genuinely sends across those regions.",
      steps: [
        "Confirm the account's outbound Mimecast region before choosing an include.",
        "Add the documented regional include to the domain's one existing SPF TXT record; do not publish a second SPF record or copy an unrelated region.",
        "Verify the published record and confirm new aggregate-report rows map to the expected Mimecast source entity.",
      ],
    },
    dkim: {
      summary: "Create an outbound DNS Authentication signing definition for each internal domain.",
      steps: [
        "In the Mimecast Administration Console, open Policies > Gateway Policies > Definitions > DNS Authentication - Outbound Signing.",
        "Enable Sign Outbound Messages with DKIM, select the internal domain, generate the key, and publish the displayed selector._domainkey hostname and public key as a DNS TXT record.",
        "Run Check DNS, save the definition after validation, attach the outbound policy, and verify a newly sent message is signed.",
      ],
    },
    alignment:
      "DKIM can provide DMARC alignment when the outbound signing definition uses the visible From domain. SPF can align only when the Mimecast envelope sender aligns. Verify both identifiers in new aggregate-report evidence.",
    sources: [
      source(
        "Mimecast: Implementing SPF for outbound email",
        "https://mimecastsupport.zendesk.com/hc/en-us/articles/34000792642963-Connect-Application-Implementing-SPF-for-Outbound-Email",
      ),
      source(
        "Mimecast: Configuring DNS Authentication definitions",
        "https://mimecastsupport.zendesk.com/hc/en-us/articles/34000340541587-Policies-Configuring-DNS-Authentication-Definition",
      ),
    ],
  }),
]);

export const PLATFORM_REMEDIATIONS: Readonly<Record<string, PlatformRemediation>> = Object.freeze(
  Object.fromEntries(remediationEntries.map((entry) => [entry.key, entry])),
);

export function platformRemediationForEntity(
  entity: SourceEntityReference | null,
  entityEvidenceAvailable = true,
): PlatformRemediationResolution {
  if (!entityEvidenceAvailable) {
    return Object.freeze({
      kind: "unavailable",
      platformKey: null,
      name: null,
      reason:
        "Source attribution evidence is unavailable, so no platform-specific DNS change can be recommended safely.",
    });
  }
  if (entity === null || entity.attribution !== "catalogue" || entity.weak) {
    return Object.freeze({
      kind: "unknown",
      platformKey: null,
      name: entity?.name ?? null,
      reason:
        "No known sending platform is strongly attributed to this source. PTR and network ownership are investigation clues, not authority to change DNS.",
    });
  }
  const prefix = "catalogue:";
  const platformKey = entity.key.startsWith(prefix) ? entity.key.slice(prefix.length) : "";
  const match = PLATFORM_REMEDIATIONS[platformKey];
  if (match === undefined) {
    return Object.freeze({
      kind: "unknown",
      platformKey: null,
      name: entity.name,
      reason:
        "This catalogue attribution has no currently verified remediation instructions. Use the service's current administrator documentation before changing DNS.",
    });
  }
  return Object.freeze({ kind: "known", platformKey, ...match });
}

function remediation(value: PlatformRemediation): PlatformRemediation {
  return Object.freeze({
    ...value,
    spf: section(value.spf),
    dkim: section(value.dkim),
    sources: Object.freeze(value.sources.map((entry) => Object.freeze(entry))),
  });
}

function section(value: PlatformRemediationSection): PlatformRemediationSection {
  return Object.freeze({ ...value, steps: Object.freeze([...value.steps]) });
}

function source(title: string, url: string): PlatformRemediationSource {
  return Object.freeze({ title, url, verifiedAt: VERIFIED_AT });
}
