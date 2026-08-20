export interface LookalikeDismissalIdentity {
  readonly tenantId: string;
  readonly candidate: string;
  readonly issuanceId: string;
}

export interface LookalikeDismissal extends LookalikeDismissalIdentity {
  readonly reason: string;
  readonly dismissedAt: string;
}

export interface LookalikeDismissalStore {
  isDismissed(identity: LookalikeDismissalIdentity): Promise<boolean>;
  dismiss(record: LookalikeDismissal): Promise<void>;
}

export interface DismissalKvNamespace {
  get<T>(key: string, type: 'json'): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
}

const KEY_PREFIX = 'lookalike:dismissal:v1';

/** Durable dismissal implementation over the existing CACHE KV binding. */
export class KvLookalikeDismissalStore implements LookalikeDismissalStore {
  readonly #kv: DismissalKvNamespace;

  constructor(kv: DismissalKvNamespace) {
    this.#kv = kv;
  }

  async isDismissed(identity: LookalikeDismissalIdentity): Promise<boolean> {
    const record = await this.#kv.get<LookalikeDismissal>(
      keyFor(identity),
      'json',
    );
    return isDismissal(record, identity);
  }

  async dismiss(record: LookalikeDismissal): Promise<void> {
    validateDismissal(record);
    await this.#kv.put(keyFor(record), JSON.stringify(record));
  }
}

export function dismissalKey(identity: LookalikeDismissalIdentity): string {
  return keyFor(identity);
}

function keyFor(identity: LookalikeDismissalIdentity): string {
  return [
    KEY_PREFIX,
    encodeURIComponent(identity.tenantId),
    encodeURIComponent(identity.candidate.toLowerCase()),
    encodeURIComponent(identity.issuanceId),
  ].join(':');
}

function isDismissal(
  value: LookalikeDismissal | null,
  identity: LookalikeDismissalIdentity,
): boolean {
  return (
    value !== null &&
    typeof value.tenantId === 'string' &&
    value.tenantId === identity.tenantId &&
    typeof value.candidate === 'string' &&
    value.candidate.toLowerCase() === identity.candidate.toLowerCase() &&
    typeof value.issuanceId === 'string' &&
    value.issuanceId === identity.issuanceId &&
    typeof value.reason === 'string' &&
    typeof value.dismissedAt === 'string'
  );
}

function validateDismissal(value: LookalikeDismissal): void {
  if (
    value.tenantId.length === 0 ||
    value.candidate.length === 0 ||
    value.issuanceId.length === 0 ||
    value.reason.length === 0 ||
    value.dismissedAt.length === 0
  ) {
    throw new Error('Lookalike dismissal is incomplete.');
  }
}
