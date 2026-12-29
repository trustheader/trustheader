import type { PlatformCategory, PlatformSeed } from "../enrichment/sending-platforms";
import {
  SENDING_PLATFORM_CATALOGUE_FORMAT,
  SENDING_PLATFORM_CATALOGUE_PREFIX,
  type SendingPlatformCatalogueAccessor,
  type SendingPlatformCatalogueRecord,
  type SendingPlatformCatalogueSnapshot,
  sendingPlatformCatalogueVersionKey,
  sendingPlatformEntityKey,
} from "./sending-platform-catalogue-contract";
import {
  VersionedDatasetCache,
  type VersionedDatasetPromotion,
  type VersionedR2Bucket,
  VersionedR2Dataset,
} from "./versioned-r2";

export { SENDING_PLATFORM_CATALOGUE_PREFIX } from "./sending-platform-catalogue-contract";

const PROJECT_AUTHORED_SOURCE = Object.freeze({
  licence: "AGPL-3.0-only",
  redistribution: "project-authored-metadata" as const,
  verifiedAt: "2026-08-28",
});
const EXPANSION_VERIFIED_AT = "2026-12-29";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const moduleCache = new VersionedDatasetCache<SendingPlatformCatalogueSnapshot>();

/**
 * These are project-authored factual seeds only. Provider IP ranges and
 * configuration responses are intentionally absent: DNS and provider
 * documentation are fetched at refresh/use time instead of redistributed.
 */
export const SENDING_PLATFORM_CATALOGUE_RECORDS: readonly SendingPlatformCatalogueRecord[] =
  Object.freeze([
    record({
      providerKey: "google-workspace",
      displayName: "Google Workspace",
      category: "originating-platform",
      spfInclude: "_spf.google.com",
      guidanceUrl: "https://knowledge.workspace.google.com/admin/security/set-up-dkim",
      sourceUrl: "https://knowledge.workspace.google.com/admin/security/set-up-dkim",
    }),
    record({
      providerKey: "microsoft-365",
      displayName: "Microsoft 365",
      category: "originating-platform",
      spfInclude: "spf.protection.outlook.com",
      guidanceUrl:
        "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure",
      sourceUrl:
        "https://learn.microsoft.com/en-us/defender-office-365/email-authentication-dkim-configure",
    }),
    record({
      providerKey: "mimecast",
      displayName: "Mimecast",
      category: "security-gateway",
      spfInclude: "_netblocks.mimecast.com",
      guidanceUrl:
        "https://mimecastsupport.zendesk.com/hc/en-us/articles/34000340541587-Policies-Configuring-DNS-Authentication-Definition",
      sourceUrl:
        "https://mimecastsupport.zendesk.com/hc/en-us/articles/34000340541587-Policies-Configuring-DNS-Authentication-Definition",
    }),
    record({
      providerKey: "postmark",
      displayName: "Postmark",
      category: "originating-platform",
      spfInclude: null,
      guidanceUrl: null,
      sourceUrl: "https://postmarkapp.com/support/article/1091-how-do-i-set-up-dkim-for-postmark",
    }),
    record({
      providerKey: "amazon-ses",
      displayName: "Amazon SES",
      category: "originating-platform",
      spfInclude: "amazonses.com",
      guidanceUrl: "https://docs.aws.amazon.com/ses/latest/dg/mail-from.html",
      sourceUrl: "https://docs.aws.amazon.com/ses/latest/dg/mail-from.html",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
    record({
      providerKey: "sendgrid",
      displayName: "Twilio SendGrid",
      category: "originating-platform",
      spfInclude: "sendgrid.net",
      guidanceUrl:
        "https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication",
      sourceUrl:
        "https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
    record({
      providerKey: "mailgun",
      displayName: "Mailgun",
      category: "originating-platform",
      spfInclude: "mailgun.org",
      guidanceUrl:
        "https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify",
      sourceUrl:
        "https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-verify",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
    record({
      providerKey: "mailchimp",
      displayName: "Mailchimp",
      category: "originating-platform",
      // Mailchimp's documented campaign delivery ranges cover this public SPF tree.
      // This is an attribution input, not a record to add to the visible From domain.
      spfInclude: "servers.mcsv.net",
      guidanceUrl: "https://mailchimp.com/help/set-up-email-domain-authentication/",
      sourceUrl: "https://mailchimp.com/about/ips/",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
    record({
      providerKey: "mailerlite",
      displayName: "MailerLite",
      category: "originating-platform",
      spfInclude: "_spf.mlsend.com",
      guidanceUrl: "https://www.mailerlite.com/help/how-to-verify-and-authenticate-your-domain",
      sourceUrl: "https://www.mailerlite.com/help/how-to-merge-spf-records",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
    record({
      providerKey: "brevo",
      displayName: "Brevo",
      category: "originating-platform",
      spfInclude: "spf.brevo.com",
      guidanceUrl:
        "https://help.brevo.com/hc/en-us/articles/12163873383186-Authenticate-your-domain-with-Brevo-Brevo-code-DKIM-DMARC",
      sourceUrl:
        "https://help.brevo.com/hc/en-us/articles/4414335084434-Merge-multiple-SPF-records",
      verifiedAt: EXPANSION_VERIFIED_AT,
    }),
  ]);

export interface SendingPlatformCatalogueAccessorOptions {
  readonly bucket: VersionedR2Bucket;
  readonly cache?: VersionedDatasetCache<SendingPlatformCatalogueSnapshot>;
}

export interface SendingPlatformCataloguePromotionOptions
  extends SendingPlatformCatalogueAccessorOptions {
  readonly records?: readonly SendingPlatformCatalogueRecord[];
  readonly refreshedAt: string;
}

export interface SendingPlatformCataloguePromotion {
  readonly status: VersionedDatasetPromotion<SendingPlatformCatalogueSnapshot>["status"];
  readonly snapshot: SendingPlatformCatalogueSnapshot;
}

/**
 * The only runtime read surface. It encapsulates the R2 current/previous keys
 * and reports unavailable data as null so enrichment can remain fail-open.
 */
export function createSendingPlatformCatalogueAccessor(
  options: SendingPlatformCatalogueAccessorOptions,
): SendingPlatformCatalogueAccessor {
  const store = dataset(options);
  return Object.freeze({
    async load(): Promise<SendingPlatformCatalogueSnapshot | null> {
      try {
        const current = await store.load();
        if (await hasMatchingContentVersion(current)) return current;
        return await loadVerifiedPrevious(options.bucket, store.previousKey);
      } catch {
        return null;
      }
    },
  });
}

/** A local, immutable seed accessor used until root wires the promoted store. */
export function createSeededSendingPlatformCatalogueAccessor(): SendingPlatformCatalogueAccessor {
  return Object.freeze({
    load: () =>
      createSendingPlatformCatalogueSnapshot(
        SENDING_PLATFORM_CATALOGUE_RECORDS,
        `${EXPANSION_VERIFIED_AT}T00:00:00.000Z`,
      ),
  });
}

export async function promoteSendingPlatformCatalogue(
  options: SendingPlatformCataloguePromotionOptions,
): Promise<SendingPlatformCataloguePromotion> {
  const snapshot = await createSendingPlatformCatalogueSnapshot(
    options.records ?? SENDING_PLATFORM_CATALOGUE_RECORDS,
    options.refreshedAt,
  );
  const store = dataset(options);
  await rejectMismatchedCurrentVersion(options.bucket, store.currentKey);
  const promotion = await store.promote(encodeSendingPlatformCatalogue(snapshot));
  return Object.freeze({ status: promotion.status, snapshot: promotion.value });
}

async function loadVerifiedPrevious(
  bucket: VersionedR2Bucket,
  previousKey: string,
): Promise<SendingPlatformCatalogueSnapshot | null> {
  const previous = await bucket.get(previousKey);
  if (previous === null) return null;
  const snapshot = decodeSendingPlatformCatalogue(await previous.bytes());
  return (await hasMatchingContentVersion(snapshot)) ? snapshot : null;
}

async function rejectMismatchedCurrentVersion(
  bucket: VersionedR2Bucket,
  currentKey: string,
): Promise<void> {
  const current = await bucket.get(currentKey);
  if (current === null) return;
  try {
    const snapshot = decodeSendingPlatformCatalogue(await current.bytes());
    if (!(await hasMatchingContentVersion(snapshot))) {
      throw new Error("The current sending-platform catalogue content version does not match.");
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("content version")) throw error;
    // VersionedR2Dataset handles a structurally invalid current object by
    // promoting the validated candidate without retaining it as N-1.
  }
}

async function hasMatchingContentVersion(
  snapshot: SendingPlatformCatalogueSnapshot,
): Promise<boolean> {
  return (
    snapshot.versionKey ===
    (await sendingPlatformCatalogueVersionKey(
      canonicalSendingPlatformCataloguePayload(snapshot.records),
    ))
  );
}

export async function createSendingPlatformCatalogueSnapshot(
  records: readonly SendingPlatformCatalogueRecord[],
  refreshedAt: string,
): Promise<SendingPlatformCatalogueSnapshot> {
  if (!isTimestamp(refreshedAt)) {
    throw new Error("The sending-platform catalogue refresh timestamp is invalid.");
  }
  const normalizedRecords = normalizeRecords(records);
  const versionKey = await sendingPlatformCatalogueVersionKey(
    canonicalSendingPlatformCataloguePayload(normalizedRecords),
  );
  return freezeSnapshot({
    format: SENDING_PLATFORM_CATALOGUE_FORMAT,
    versionKey,
    refreshedAt,
    records: normalizedRecords,
  });
}

/** Deterministic UTF-8 bytes for the content-addressed version key. */
export function canonicalSendingPlatformCataloguePayload(
  records: readonly SendingPlatformCatalogueRecord[],
): Uint8Array {
  const normalizedRecords = normalizeRecords(records);
  return encoder.encode(
    JSON.stringify({
      format: SENDING_PLATFORM_CATALOGUE_FORMAT,
      records: normalizedRecords.map(canonicalRecord),
    }),
  );
}

export function encodeSendingPlatformCatalogue(
  value: SendingPlatformCatalogueSnapshot,
): Uint8Array {
  validateSnapshot(value);
  return encoder.encode(
    JSON.stringify({
      format: value.format,
      versionKey: value.versionKey,
      refreshedAt: value.refreshedAt,
      records: value.records.map(canonicalRecord),
    }),
  );
}

export function decodeSendingPlatformCatalogue(
  bytes: Uint8Array,
): SendingPlatformCatalogueSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    throw new Error("The sending-platform catalogue is not valid JSON.");
  }
  if (
    !isRecord(parsed) ||
    !hasOnlyKeys(parsed, ["format", "versionKey", "refreshedAt", "records"])
  ) {
    throw new Error("The sending-platform catalogue shape is invalid.");
  }
  if (
    parsed.format !== SENDING_PLATFORM_CATALOGUE_FORMAT ||
    typeof parsed.versionKey !== "string" ||
    typeof parsed.refreshedAt !== "string" ||
    !Array.isArray(parsed.records)
  ) {
    throw new Error("The sending-platform catalogue fields are invalid.");
  }
  return freezeSnapshot({
    format: parsed.format,
    versionKey: parsed.versionKey as SendingPlatformCatalogueSnapshot["versionKey"],
    refreshedAt: parsed.refreshedAt,
    records: parsed.records.map(parseRecord),
  });
}

/** Converts validated catalogue metadata to the existing DNS-refresh input. */
export function platformSeedsFromCatalogue(
  snapshot: SendingPlatformCatalogueSnapshot,
): readonly PlatformSeed[] {
  validateSnapshot(snapshot);
  return Object.freeze(
    snapshot.records.map((entry) =>
      Object.freeze({
        key: entry.providerKey,
        name: entry.displayName,
        category: entry.category,
        spfInclude: entry.spfInclude,
        guidanceUrl: entry.guidanceUrl,
        confidence: "candidate" as const,
        publishedRangeSource: null,
        generalInfrastructureRanges: "excluded" as const,
        sourceMetadata: Object.freeze({
          licence: entry.source.licence,
          licenceCompatible: entry.source.redistribution === "project-authored-metadata",
          note: "Project-authored factual seed; provider DNS and configuration data are fetched at runtime.",
        }),
      }),
    ),
  );
}

function dataset(
  options: SendingPlatformCatalogueAccessorOptions,
): VersionedR2Dataset<SendingPlatformCatalogueSnapshot> {
  return new VersionedR2Dataset({
    bucket: options.bucket,
    prefix: SENDING_PLATFORM_CATALOGUE_PREFIX,
    decode: decodeSendingPlatformCatalogue,
    cache: options.cache ?? moduleCache,
  });
}

function record(input: {
  readonly providerKey: string;
  readonly displayName: string;
  readonly category: PlatformCategory;
  readonly spfInclude: string | null;
  readonly guidanceUrl: string | null;
  readonly sourceUrl: string;
  readonly verifiedAt?: string;
}): SendingPlatformCatalogueRecord {
  return freezeRecord({
    entityKey: sendingPlatformEntityKey(input.providerKey),
    providerKey: input.providerKey,
    displayName: input.displayName,
    category: input.category,
    spfInclude: input.spfInclude,
    guidanceUrl: input.guidanceUrl,
    source: Object.freeze({
      url: input.sourceUrl,
      ...PROJECT_AUTHORED_SOURCE,
      verifiedAt: input.verifiedAt ?? PROJECT_AUTHORED_SOURCE.verifiedAt,
    }),
  });
}

function parseRecord(value: unknown): SendingPlatformCatalogueRecord {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "entityKey",
      "providerKey",
      "displayName",
      "category",
      "spfInclude",
      "guidanceUrl",
      "source",
    ]) ||
    typeof value.entityKey !== "string" ||
    typeof value.providerKey !== "string" ||
    typeof value.displayName !== "string" ||
    !isCategory(value.category) ||
    (value.spfInclude !== null && typeof value.spfInclude !== "string") ||
    (value.guidanceUrl !== null && typeof value.guidanceUrl !== "string") ||
    !isRecord(value.source) ||
    !hasOnlyKeys(value.source, ["url", "licence", "redistribution", "verifiedAt"]) ||
    typeof value.source.url !== "string" ||
    typeof value.source.licence !== "string" ||
    (value.source.redistribution !== "project-authored-metadata" &&
      value.source.redistribution !== "fetch-at-runtime") ||
    typeof value.source.verifiedAt !== "string"
  ) {
    throw new Error("The sending-platform catalogue record shape is invalid.");
  }
  return freezeRecord({
    entityKey: value.entityKey as SendingPlatformCatalogueRecord["entityKey"],
    providerKey: value.providerKey,
    displayName: value.displayName,
    category: value.category,
    spfInclude: value.spfInclude,
    guidanceUrl: value.guidanceUrl,
    source: Object.freeze({
      url: value.source.url,
      licence: value.source.licence,
      redistribution: value.source.redistribution,
      verifiedAt: value.source.verifiedAt,
    }),
  });
}

function normalizeRecords(
  records: readonly SendingPlatformCatalogueRecord[],
): readonly SendingPlatformCatalogueRecord[] {
  if (records.length === 0) throw new Error("The sending-platform catalogue cannot be empty.");
  const normalized = records.map((entry) => parseRecord(entry));
  normalized.sort((left, right) => left.providerKey.localeCompare(right.providerKey));
  const keys = new Set<string>();
  for (const entry of normalized) {
    if (keys.has(entry.providerKey)) {
      throw new Error("The sending-platform catalogue contains duplicate provider keys.");
    }
    keys.add(entry.providerKey);
    validateRecord(entry);
  }
  return Object.freeze(normalized);
}

function validateSnapshot(value: SendingPlatformCatalogueSnapshot): void {
  if (
    value.format !== SENDING_PLATFORM_CATALOGUE_FORMAT ||
    !/^sha256-v1:[0-9a-f]{64}$/u.test(value.versionKey) ||
    !isTimestamp(value.refreshedAt)
  ) {
    throw new Error("The sending-platform catalogue snapshot is invalid.");
  }
  const records = normalizeRecords(value.records);
  if (records.some((entry, index) => entry.providerKey !== value.records[index]?.providerKey)) {
    throw new Error("The sending-platform catalogue records are not canonical.");
  }
}

function validateRecord(entry: SendingPlatformCatalogueRecord): void {
  if (entry.entityKey !== sendingPlatformEntityKey(entry.providerKey)) {
    throw new Error("The sending-platform catalogue entity key is invalid.");
  }
  if (
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(entry.providerKey) ||
    entry.displayName.trim() === "" ||
    !isCategory(entry.category) ||
    (entry.spfInclude !== null && !isDomain(entry.spfInclude)) ||
    (entry.guidanceUrl !== null && !isCanonicalHttpsUrl(entry.guidanceUrl)) ||
    !isCanonicalHttpsUrl(entry.source.url) ||
    entry.source.licence.trim() === "" ||
    !isTimestampDate(entry.source.verifiedAt)
  ) {
    throw new Error("The sending-platform catalogue record is invalid.");
  }
}

function freezeSnapshot(value: SendingPlatformCatalogueSnapshot): SendingPlatformCatalogueSnapshot {
  validateSnapshot(value);
  return Object.freeze({
    ...value,
    records: Object.freeze(value.records.map(freezeRecord)),
  });
}

function freezeRecord(value: SendingPlatformCatalogueRecord): SendingPlatformCatalogueRecord {
  return Object.freeze({
    ...value,
    source: Object.freeze({ ...value.source }),
  });
}

function canonicalRecord(value: SendingPlatformCatalogueRecord): SendingPlatformCatalogueRecord {
  return {
    entityKey: value.entityKey,
    providerKey: value.providerKey,
    displayName: value.displayName,
    category: value.category,
    spfInclude: value.spfInclude,
    guidanceUrl: value.guidanceUrl,
    source: {
      url: value.source.url,
      licence: value.source.licence,
      redistribution: value.source.redistribution,
      verifiedAt: value.source.verifiedAt,
    },
  };
}

function isCategory(value: unknown): value is PlatformCategory {
  return value === "originating-platform" || value === "security-gateway";
}

function isDomain(value: string): boolean {
  const normalized = value.trim().replace(/\.$/u, "").toLowerCase();
  return (
    normalized !== "" &&
    normalized.length <= 253 &&
    !normalized.includes("..") &&
    normalized
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/u.test(label),
      )
  );
}

function isCanonicalHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === "" &&
      parsed.hostname !== "" &&
      parsed.toString() === value
    );
  } catch {
    return false;
  }
}

function isTimestamp(value: string): boolean {
  try {
    return new Date(value).toISOString() === value;
  } catch {
    return false;
  }
}

function isTimestampDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}
