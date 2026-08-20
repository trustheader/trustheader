import type { PlatformSeed } from './sending-platforms';

/**
 * Contributed starting points, not attribution truth. Each SPF hostname is
 * resolved at refresh time; this module deliberately bundles no provider IP
 * range data. The factual metadata is project-authored and AGPL-licensed.
 * General infrastructure range catalogues are excluded by schema: a range
 * source may only be an explicitly email-egress-scoped publication.
 */
export const PLATFORM_SEEDS: readonly PlatformSeed[] = Object.freeze([
  Object.freeze({
    key: 'google-workspace',
    name: 'Google Workspace',
    category: 'originating-platform',
    spfInclude: '_spf.google.com',
    guidanceUrl:
      'https://knowledge.workspace.google.com/admin/security/set-up-dkim',
    confidence: 'candidate',
    publishedRangeSource: null,
    generalInfrastructureRanges: 'excluded',
    sourceMetadata: Object.freeze({
      licence: 'AGPL-3.0-only',
      licenceCompatible: true,
      note: 'Project-authored factual seed; runtime DNS expansion verifies SPF. Official authentication guidance verified at https://knowledge.workspace.google.com/admin/security/set-up-dkim.',
    }),
  }),
  Object.freeze({
    key: 'microsoft-365',
    name: 'Microsoft 365',
    category: 'originating-platform',
    spfInclude: 'spf.protection.outlook.com',
    guidanceUrl:
      'https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure',
    confidence: 'candidate',
    publishedRangeSource: null,
    generalInfrastructureRanges: 'excluded',
    sourceMetadata: Object.freeze({
      licence: 'AGPL-3.0-only',
      licenceCompatible: true,
      note: 'Project-authored factual seed; runtime DNS expansion verifies SPF. Official authentication guidance verified at https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure.',
    }),
  }),
  Object.freeze({
    key: 'postmark',
    name: 'Postmark',
    category: 'originating-platform',
    spfInclude: null,
    guidanceUrl: null,
    confidence: 'candidate',
    publishedRangeSource: null,
    generalInfrastructureRanges: 'excluded',
    sourceMetadata: Object.freeze({
      licence: 'AGPL-3.0-only',
      licenceCompatible: true,
      note: 'Provider-owned bounce domains need no customer SPF include; DKIM remains the alignment signal.',
    }),
  }),
  Object.freeze({
    key: 'mimecast',
    name: 'Mimecast',
    category: 'security-gateway',
    spfInclude: '_netblocks.mimecast.com',
    guidanceUrl: null,
    confidence: 'candidate',
    publishedRangeSource: null,
    generalInfrastructureRanges: 'excluded',
    sourceMetadata: Object.freeze({
      licence: 'AGPL-3.0-only',
      licenceCompatible: true,
      note: 'Security gateways are classified separately because their source addresses can represent forwarded traffic.',
    }),
  }),
]);
