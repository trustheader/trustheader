import type { PlatformSeed } from "./sending-platforms";

/**
 * Contributed starting points, not attribution truth. Each SPF hostname is
 * resolved at refresh time; this module deliberately bundles no provider IP
 * range data. The factual metadata is project-authored and AGPL-licensed.
 * General infrastructure range catalogues are excluded by schema: a range
 * source may only be an explicitly email-egress-scoped publication.
 */
export const PLATFORM_SEEDS: readonly PlatformSeed[] = Object.freeze([
  Object.freeze({
    key: "google-workspace",
    name: "Google Workspace",
    category: "originating-platform",
    spfInclude: "_spf.google.com",
    guidanceUrl: "https://knowledge.workspace.google.com/admin/security/set-up-dkim",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Project-authored factual seed; runtime DNS expansion verifies SPF. Official authentication guidance verified at https://knowledge.workspace.google.com/admin/security/set-up-dkim.",
    }),
  }),
  Object.freeze({
    key: "microsoft-365",
    name: "Microsoft 365",
    category: "originating-platform",
    spfInclude: "spf.protection.outlook.com",
    guidanceUrl:
      "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Project-authored factual seed; runtime DNS expansion verifies SPF. Official authentication guidance verified at https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure.",
    }),
  }),
  Object.freeze({
    key: "postmark",
    name: "Postmark",
    category: "originating-platform",
    spfInclude: null,
    guidanceUrl: null,
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Provider-owned bounce domains need no customer SPF include; DKIM remains the alignment signal.",
    }),
  }),
  Object.freeze({
    key: "mimecast",
    name: "Mimecast",
    category: "security-gateway",
    spfInclude: "_netblocks.mimecast.com",
    guidanceUrl:
      "https://mimecastsupport.zendesk.com/hc/en-us/articles/34000340541587-Policies-Configuring-DNS-Authentication-Definition",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Security gateways can represent forwarded traffic. Official authentication guidance: https://mimecastsupport.zendesk.com/hc/en-us/articles/34000340541587-Policies-Configuring-DNS-Authentication-Definition.",
    }),
  }),
  Object.freeze({
    key: "amazon-ses",
    name: "Amazon SES",
    category: "originating-platform",
    spfInclude: "amazonses.com",
    guidanceUrl: "https://docs.aws.amazon.com/ses/latest/dg/mail-from.html",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Official custom MAIL FROM guidance: https://docs.aws.amazon.com/ses/latest/dg/mail-from.html.",
    }),
  }),
  Object.freeze({
    key: "sendgrid",
    name: "Twilio SendGrid",
    category: "originating-platform",
    spfInclude: "sendgrid.net",
    guidanceUrl:
      "https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Official domain authentication guidance: https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication.",
    }),
  }),
  Object.freeze({
    key: "mailgun",
    name: "Mailgun",
    category: "originating-platform",
    spfInclude: "mailgun.org",
    guidanceUrl:
      "https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Official domain verification guidance: https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify.",
    }),
  }),
  Object.freeze({
    key: "mailchimp",
    name: "Mailchimp",
    category: "originating-platform",
    spfInclude: "servers.mcsv.net",
    guidanceUrl: "https://mailchimp.com/help/set-up-email-domain-authentication/",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "The SPF root identifies campaign delivery infrastructure, not an SPF setup step. Official guidance: https://mailchimp.com/help/set-up-email-domain-authentication/.",
    }),
  }),
  Object.freeze({
    key: "mailerlite",
    name: "MailerLite",
    category: "originating-platform",
    spfInclude: "_spf.mlsend.com",
    guidanceUrl: "https://www.mailerlite.com/help/how-to-verify-and-authenticate-your-domain",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Official domain authentication guidance: https://www.mailerlite.com/help/how-to-verify-and-authenticate-your-domain.",
    }),
  }),
  Object.freeze({
    key: "brevo",
    name: "Brevo",
    category: "originating-platform",
    spfInclude: "spf.brevo.com",
    guidanceUrl:
      "https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC",
    confidence: "candidate",
    publishedRangeSource: null,
    generalInfrastructureRanges: "excluded",
    sourceMetadata: Object.freeze({
      licence: "AGPL-3.0-only",
      licenceCompatible: true,
      note: "Official domain authentication guidance: https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC.",
    }),
  }),
]);
