export interface PlatformRemediationSource {
  readonly title: string;
  readonly url: string;
  readonly verifiedAt: string;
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

const VERIFIED_AT = "2026-08-25";
const EXPANSION_VERIFIED_AT = "2026-12-29";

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
  remediation({
    key: "amazon-ses",
    name: "Amazon SES",
    spf: {
      summary:
        "Use a custom MAIL FROM subdomain if SPF needs to align with your visible From domain.",
      steps: [
        "Select the verified SES domain identity in the sending region and configure a dedicated MAIL FROM subdomain.",
        "Publish the region-specific MX record and the SPF TXT record containing include:amazonses.com at that subdomain, not at the parent domain.",
        "Check that the custom MAIL FROM status is successful. If you allow fallback to the default Amazon MAIL FROM domain, SPF alignment may be lost when the custom MX fails.",
      ],
    },
    dkim: {
      summary:
        "Use Easy DKIM on the SES domain identity and publish the three generated CNAME records.",
      steps: [
        "In the SES region that sends your mail, select the domain identity and use Easy DKIM.",
        "Publish the exact CNAME records from the identity's DNS settings and wait for SES to verify them. Follow the SES transition guidance if changing an existing DKIM configuration.",
      ],
    },
    alignment:
      "The default Amazon MAIL FROM domain can pass SPF without aligning. A custom MAIL FROM subdomain can align under relaxed SPF alignment. Verify that SES signs with an aligned domain and check the evaluated results in new aggregate reports.",
    sources: [
      source(
        "Amazon SES: Use a custom MAIL FROM domain",
        "https://docs.aws.amazon.com/ses/latest/dg/mail-from.html",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Amazon SES: Create and verify a domain identity",
        "https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Amazon SES: Configure Easy DKIM",
        "https://docs.aws.amazon.com/ses/latest/dg/send-email-authentication-dkim-easy.html",
        EXPANSION_VERIFIED_AT,
      ),
    ],
  }),
  remediation({
    key: "sendgrid",
    name: "Twilio SendGrid",
    spf: {
      summary: "Set up domain authentication so SendGrid uses a branded return-path subdomain.",
      steps: [
        "Open Settings > Sender Authentication and start Domain Authentication for the domain you send from.",
        "With Automated Security on, publish the CNAME for the return-path subdomain. With it off, use the exact MX and SPF TXT records shown for that subdomain, not a second SPF record on the visible From domain.",
        "Verify the records in SendGrid and confirm the return-path uses the intended subdomain.",
      ],
    },
    dkim: {
      summary: "Publish the DKIM records that Domain Authentication generates for your settings.",
      steps: [
        "With Automated Security on, publish both DKIM selector CNAMEs. With it off, publish the specified DKIM TXT record instead.",
        "Verify the DNS records in SendGrid and check the signing domain in new aggregate reports.",
      ],
    },
    alignment:
      "A branded return-path subdomain can align under relaxed SPF alignment. Verify that the DKIM signing domain also aligns with the visible From domain.",
    sources: [
      source(
        "Twilio SendGrid: Configure domain authentication",
        "https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Twilio SendGrid: DKIM records",
        "https://www.twilio.com/docs/sendgrid/ui/account-and-settings/dkim-records",
        EXPANSION_VERIFIED_AT,
      ),
    ],
  }),
  remediation({
    key: "mailgun",
    name: "Mailgun",
    spf: {
      summary: "Authorise Mailgun in the SPF TXT record for the configured Mailgun sending domain.",
      steps: [
        "Open Domain Verification & DNS for the sending domain and check the exact DNS hostname Mailgun gives you.",
        "Use include:mailgun.org in the SPF TXT record at that hostname. If a record already exists there, merge the include rather than publishing another SPF record.",
      ],
    },
    dkim: {
      summary: "Publish the DKIM records shown for the Mailgun sending domain.",
      steps: [
        "Use the given DKIM TXT record for manual key management, or both selector CNAMEs if using Automatic Sender Security.",
        "In Domain Settings, run Verify DNS settings and check that the required DKIM records verify.",
      ],
    },
    alignment:
      "If Mailgun uses a sending subdomain, it can align with a parent From domain under relaxed alignment. Verify the actual envelope and DKIM signing domains in new aggregate reports.",
    sources: [
      source(
        "Mailgun: Verify a sending domain",
        "https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Mailgun: DKIM key management",
        "https://documentation.mailgun.com/docs/mailgun/user-manual/domains/dkim_security",
        EXPANSION_VERIFIED_AT,
      ),
    ],
  }),
  remediation({
    key: "mailchimp",
    name: "Mailchimp",
    spf: {
      summary:
        "Mailchimp's campaign domain authentication does not require an SPF include on the visible From domain.",
      steps: [
        "Leave the visible From domain's SPF record unchanged when following Mailchimp's campaign domain authentication steps.",
        "If SPF authenticates a Mailchimp-owned envelope sender, that result does not align with your visible From domain. Use aligned DKIM for your campaigns.",
      ],
    },
    dkim: {
      summary:
        "Authenticate the verified sending domain with the two DKIM CNAMEs Mailchimp supplies.",
      steps: [
        "In Account & billing > Domains, select Start authentication next to the sending domain and choose manual authentication to see the records.",
        "Publish both DKIM CNAMEs exactly as shown, follow the DMARC step without creating a second DMARC record, and wait for the domain to show Authenticated.",
      ],
    },
    alignment:
      "Verify that the DKIM signing domain aligns with the visible From domain in new aggregate reports. These steps are for campaigns, not Mailchimp Transactional.",
    sources: [
      source(
        "Mailchimp: Set up email domain authentication",
        "https://mailchimp.com/help/set-up-email-domain-authentication/",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Mailchimp: About email domain authentication",
        "https://mailchimp.com/help/about-email-authentication/",
        EXPANSION_VERIFIED_AT,
      ),
    ],
  }),
  remediation({
    key: "mailerlite",
    name: "MailerLite",
    spf: {
      summary: "Use the SPF TXT value from MailerLite's sending-domain setup.",
      steps: [
        "In Account settings > Domains, add the sending domain and choose Authenticate manually if you manage DNS yourself.",
        "Follow the displayed SPF TXT instructions. Where SPF already exists at that hostname, merge the MailerLite include (normally include:_spf.mlsend.com) into that record rather than adding a second one.",
      ],
    },
    dkim: {
      summary: "Publish the DKIM CNAME and verification TXT record shown in MailerLite.",
      steps: [
        "In manual authentication, copy the exact DKIM CNAME and verification TXT name and value to your DNS host.",
        "In the Domains tab, select Check DNS records and confirm the domain becomes Authenticated.",
      ],
    },
    alignment:
      "The SPF include authorises sending infrastructure but does not itself align the envelope sender. Verify which mechanism aligns with your visible From domain in new aggregate reports.",
    sources: [
      source(
        "MailerLite: Authenticate a sending domain",
        "https://www.mailerlite.com/help/how-to-verify-and-authenticate-your-domain",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "MailerLite: Merge SPF records",
        "https://www.mailerlite.com/help/how-to-merge-spf-records",
        EXPANSION_VERIFIED_AT,
      ),
    ],
  }),
  remediation({
    key: "brevo",
    name: "Brevo",
    spf: {
      summary: "Distinguish shared sending from dedicated IP setup before changing SPF.",
      steps: [
        "For shared sending, use Brevo's domain authentication. It does not ask you to add an SPF TXT record at the visible From domain.",
        "If you send from a dedicated IP, use the exact SPF TXT and other records from the dedicated IP setup for its sending subdomain. Do not copy the shared SPF hostname as a substitute.",
      ],
    },
    dkim: {
      summary: "Use the DKIM record type and values Brevo displays for your sending domain.",
      steps: [
        "Open domain authentication in Brevo. Publish the indicated DKIM TXT record or both DKIM CNAMEs, depending on what Brevo supplies.",
        "Complete the Brevo code and DMARC steps without creating a second DMARC record. Verify the domain in Brevo.",
      ],
    },
    alignment:
      "Use aligned DKIM for shared sending. A dedicated return-path subdomain can also provide relaxed SPF alignment. Verify the evaluated results in new aggregate reports.",
    sources: [
      source(
        "Brevo: Authenticate your domain",
        "https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC",
        EXPANSION_VERIFIED_AT,
      ),
      source(
        "Brevo: Set up a dedicated IP",
        "https://help.brevo.com/hc/en-us/articles/115000240344-Set-up-your-dedicated-IP-in-Brevo",
        EXPANSION_VERIFIED_AT,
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

function source(title: string, url: string, verifiedAt = VERIFIED_AT): PlatformRemediationSource {
  return Object.freeze({ title, url, verifiedAt });
}
