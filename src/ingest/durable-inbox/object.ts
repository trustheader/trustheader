import { DurableObject } from "cloudflare:workers";

import { decodeArchiveMetadata } from "../../storage/archive";
import {
  createD1PreResolutionArchiveDatabase,
  recordPreResolutionArchive,
} from "../../storage/pre-resolution-retention";
import { isIngestMessage } from "../../storage/queue-consumer";
import { createD1DurableInboxAuthorityDirectory } from "./authority-directory";
import {
  createDurableInboxStateMachine,
  createEmptyDurableInboxState,
  type DurableInboxLimits,
  type DurableInboxState,
  type DurableInboxStateStore,
} from "./state-machine";

const MAX_ACTIONS_PER_ALARM = 64;
const CLAIM_LEASE_MS = 60_000;
const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE_CAPACITY = 2_000;
const AUTHORITY_RETRY = { maxAttempts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 };
const PUBLICATION_RETRY = { maxAttempts: 8, baseDelayMs: 5_000, maxDelayMs: 300_000 };

interface DurableInboxEnvironment extends Cloudflare.IngestEnv {
  DURABLE_INBOX_BYTE_CAPACITY: string;
  DURABLE_INBOX_OBJECT_CAPACITY: string;
  DURABLE_INBOX_ACTIVE_IDENTITY_CAPACITY: string;
}

type StateRow = Record<string, SqlStorageValue> & { state_json: string };
type DurableInboxMachine = ReturnType<typeof createDurableInboxStateMachine>;
type PublicationClaim = Extract<
  ReturnType<DurableInboxMachine["claimNextPublication"]>,
  { status: "publication-claimed" }
>;
type DeletionClaim = Extract<
  ReturnType<DurableInboxMachine["claimExpiredDeletion"]>,
  { status: "deletion-claimed" }
>;

export type DurableInboxSignal =
  | {
      readonly level: "info";
      readonly event: "durable-inbox-queue-enqueued";
      readonly r2Key: string;
      readonly attempt: number;
    }
  | {
      readonly level: "warn";
      readonly event: "durable-inbox-publication-retry";
      readonly r2Key: string;
      readonly attempt: number;
      readonly retryAt: number;
    }
  | {
      readonly level: "error";
      readonly event: "durable-inbox-publication-abandoned";
      readonly r2Key: string;
      readonly attempt: number;
    }
  | {
      readonly level: "error";
      readonly event: "durable-inbox-capacity-shed";
      readonly reason: "byte-capacity" | "object-capacity" | "active-identity-capacity";
      readonly metric: string;
    };

export interface DurableInboxSignalSink {
  emit(signal: DurableInboxSignal): void;
}

const consoleSignalSink: DurableInboxSignalSink = {
  emit(signal) {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      worker: "ingest",
      ...signal,
    });
    if (signal.level === "error") console.error(line);
    else if (signal.level === "warn") console.warn(line);
    else console.log(line);
  },
};

export class PreQueueDurableInbox extends DurableObject<DurableInboxEnvironment> {
  readonly #store: DurableInboxStateStore;

  constructor(ctx: DurableObjectState, env: DurableInboxEnvironment) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS durable_inbox_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        state_json TEXT NOT NULL
      );
    `);
    this.#store = createSqlStateStore(ctx.storage);
  }

  async reserve(input: {
    readonly r2Key: string;
    readonly rawBytes: number;
    readonly lookup: Parameters<
      ReturnType<typeof createDurableInboxStateMachine>["reserve"]
    >[0]["lookup"];
  }) {
    const now = Date.now();
    const result = this.#machine().reserve({ ...input, now });
    emitCapacityShed(result, consoleSignalSink);
    await this.#schedule(now);
    return result;
  }

  async commitArchive(r2Key: string) {
    const now = Date.now();
    const machine = this.#machine();
    const object = await this.env.ARCHIVE.head(r2Key);
    const metadata = decodeArchiveMetadata(object?.customMetadata);
    if (metadata === null) throw new Error("durable inbox archive metadata is unavailable");
    const committed = machine.commitArchive({ r2Key, now });
    const result =
      committed.status === "archive-committed"
        ? await machine.resolveAuthority(r2Key, now)
        : committed;
    emitCapacityShed(result, consoleSignalSink);
    if (result.status === "authority-rejected" || result.status === "shed") {
      const deletion = machine.claimDeletionFor(r2Key, now);
      if (deletion.status === "deletion-claimed") {
        try {
          await finalizeExpiredDurableInboxDeletion({
            machine,
            deletion,
            archive: this.env.ARCHIVE,
            database: createD1PreResolutionArchiveDatabase(this.env.DB),
            now,
          });
        } catch {
          // Capacity is already released; the scheduled alarm retries R2 deletion if transient.
        }
      }
    }
    await this.#schedule(now);
    return result;
  }

  async cancelReservation(r2Key: string) {
    const now = Date.now();
    const result = this.#machine().cancelReservation({ r2Key, now });
    await this.#schedule(now);
    return result;
  }

  observe() {
    return Promise.resolve(this.#machine().observe());
  }

  async alarm(): Promise<void> {
    const machine = this.#machine();
    await runDurableInboxAlarmActions({
      machine,
      archive: this.env.ARCHIVE,
      queue: this.env.INGEST_QUEUE,
      database: createD1PreResolutionArchiveDatabase(this.env.DB),
      signalSink: consoleSignalSink,
    });
    await this.#schedule(Date.now());
  }

  #machine() {
    return createDurableInboxStateMachine(
      this.#store,
      durableInboxLimits(this.env),
      createD1DurableInboxAuthorityDirectory(this.env.DB),
    );
  }

  async #schedule(now: number): Promise<void> {
    const next = this.#machine().nextActionAt(now);
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }
}

export async function runDurableInboxAlarmActions(input: {
  readonly machine: DurableInboxMachine;
  readonly archive: Pick<R2Bucket, "head" | "delete">;
  readonly queue: Pick<Queue, "send">;
  readonly database: ReturnType<typeof createD1PreResolutionArchiveDatabase>;
  readonly signalSink: DurableInboxSignalSink;
  readonly clock?: () => number;
  readonly maxActions?: number;
}): Promise<void> {
  const clock = input.clock ?? Date.now;
  const maximum = input.maxActions ?? MAX_ACTIONS_PER_ALARM;
  let now = clock();
  input.machine.recover(now);
  for (let index = 0; index < maximum; index += 1) {
    // Publication gets the first opportunity on every turn. Resolving an
    // unbounded hostile authority backlog ahead of already-ready work would
    // consume the whole alarm budget without making Queue progress.
    const publication = input.machine.claimNextPublication(now);
    if (publication.status === "publication-claimed") {
      await publishDurableInboxClaim({
        machine: input.machine,
        publication,
        archive: input.archive,
        queue: input.queue,
        signalSink: input.signalSink,
        now,
        clock,
      });
      now = clock();
      continue;
    }

    const authority = await input.machine.resolveNextAuthority(now);
    if (authority.status !== "empty") {
      now = clock();
      // A first exact lookup stamps authority but deliberately does not make it
      // publication-current. Revalidate that same record immediately instead
      // of letting the next hostile lookup consume another alarm turn.
      if (authority.status === "authorised") {
        await input.machine.resolveAuthority(authority.r2Key, now);
        now = clock();
      }
      continue;
    }

    const deletion = input.machine.claimExpiredDeletion(now);
    if (deletion.status === "deletion-claimed") {
      try {
        await finalizeExpiredDurableInboxDeletion({
          machine: input.machine,
          deletion,
          archive: input.archive,
          database: input.database,
          now: clock(),
        });
      } catch {
        // The claim lease makes the reference eligible for a later alarm;
        // keep ownership until deletion or transfer to replay succeeds.
      }
      now = clock();
      continue;
    }
    break;
  }
}

export async function finalizeExpiredDurableInboxDeletion(input: {
  readonly machine: DurableInboxMachine;
  readonly deletion: DeletionClaim;
  readonly archive: Pick<R2Bucket, "delete">;
  readonly database: ReturnType<typeof createD1PreResolutionArchiveDatabase>;
  readonly now: number;
}): Promise<void> {
  if (!input.deletion.archiveCommitted || input.deletion.authorityRejected) {
    await input.archive.delete(input.deletion.r2Key);
  } else {
    // Authority or publication retries were exhausted after SMTP acceptance.
    // The terminal claim prevents further DO publication. Only release it after
    // the idempotent D1 insert gives scheduled replay ownership of the raw object.
    await recordPreResolutionArchive(input.database, {
      r2Key: input.deletion.r2Key,
      receivedAt: new Date(input.deletion.reservedAt).toISOString(),
      observedAt: new Date(input.now).toISOString(),
      outcome: "unknown",
    });
  }
  input.machine.finalizeDeletion({ ...input.deletion, now: input.now });
}

export async function publishDurableInboxClaim(input: {
  readonly machine: DurableInboxMachine;
  readonly publication: PublicationClaim;
  readonly archive: Pick<R2Bucket, "head">;
  readonly queue: Pick<Queue, "send">;
  readonly signalSink: DurableInboxSignalSink;
  readonly now: number;
  readonly clock?: () => number;
}): Promise<void> {
  const clock = input.clock ?? Date.now;
  input.machine.recordPublicationAttempt({
    r2Key: input.publication.r2Key,
    claimId: input.publication.claimId,
    now: input.now,
  });
  try {
    const object = await input.archive.head(input.publication.r2Key);
    const metadata = decodeArchiveMetadata(object?.customMetadata);
    if (metadata === null || metadata.rawSize !== input.publication.entry.rawBytes) {
      throw new Error("durable inbox archive metadata is unavailable or inconsistent");
    }
    const message = {
      tenantId: input.publication.entry.authority.tenantId,
      r2Key: input.publication.r2Key,
      reportTypeHint: "unknown" as const,
      ...metadata,
      recipientIdentity: input.publication.entry.lookup,
      admissionAuthority: input.publication.entry.authority,
    };
    if (!isIngestMessage(message)) throw new Error("durable inbox produced an invalid pointer");
    await input.queue.send(message);
    const success = input.machine.recordPublicationSuccess({
      r2Key: input.publication.r2Key,
      claimId: input.publication.claimId,
      now: clock(),
    });
    if (success.status === "published") {
      safeEmit(input.signalSink, {
        level: "info",
        event: "durable-inbox-queue-enqueued",
        r2Key: input.publication.r2Key,
        attempt: input.publication.attempt,
      });
    }
  } catch {
    const failure = input.machine.recordPublicationFailure({
      r2Key: input.publication.r2Key,
      claimId: input.publication.claimId,
      now: clock(),
    });
    if (failure.status === "publication-deferred") {
      safeEmit(input.signalSink, {
        level: "warn",
        event: "durable-inbox-publication-retry",
        r2Key: input.publication.r2Key,
        attempt: input.publication.attempt,
        retryAt: failure.retryAt,
      });
    } else if (failure.status === "publication-abandoned") {
      safeEmit(input.signalSink, {
        level: "error",
        event: "durable-inbox-publication-abandoned",
        r2Key: input.publication.r2Key,
        attempt: input.publication.attempt,
      });
    }
  }
}

export function emitCapacityShed(result: unknown, signalSink: DurableInboxSignalSink): void {
  if (
    typeof result !== "object" ||
    result === null ||
    !("status" in result) ||
    result.status !== "shed" ||
    !("reason" in result) ||
    !("metric" in result) ||
    (result.reason !== "byte-capacity" &&
      result.reason !== "object-capacity" &&
      result.reason !== "active-identity-capacity") ||
    typeof result.metric !== "string"
  ) {
    return;
  }
  safeEmit(signalSink, {
    level: "error",
    event: "durable-inbox-capacity-shed",
    reason: result.reason,
    metric: result.metric,
  });
}

function safeEmit(signalSink: DurableInboxSignalSink, signal: DurableInboxSignal): void {
  try {
    signalSink.emit(signal);
  } catch {
    // Observability must never change durable state transitions or SMTP admission.
  }
}

export function durableInboxLimits(env: {
  readonly DURABLE_INBOX_BYTE_CAPACITY?: string;
  readonly DURABLE_INBOX_OBJECT_CAPACITY?: string;
  readonly DURABLE_INBOX_ACTIVE_IDENTITY_CAPACITY?: string;
}): DurableInboxLimits {
  return {
    byteCapacity: positiveInteger(env.DURABLE_INBOX_BYTE_CAPACITY, "byte capacity"),
    objectCapacity: positiveInteger(env.DURABLE_INBOX_OBJECT_CAPACITY, "object capacity"),
    activeIdentityCapacity: positiveInteger(
      env.DURABLE_INBOX_ACTIVE_IDENTITY_CAPACITY,
      "active identity capacity",
    ),
    claimLeaseMs: CLAIM_LEASE_MS,
    authorityRetry: AUTHORITY_RETRY,
    publicationRetry: PUBLICATION_RETRY,
    tombstoneTtlMs: TOMBSTONE_TTL_MS,
    tombstoneCapacity: TOMBSTONE_CAPACITY,
  };
}

function createSqlStateStore(storage: DurableObjectStorage): DurableInboxStateStore {
  return {
    transaction<T>(operation: (state: DurableInboxState) => T): T {
      return storage.transactionSync(() => {
        const row = storage.sql
          .exec<StateRow>("SELECT state_json FROM durable_inbox_state WHERE singleton = 1")
          .toArray()[0];
        const state =
          row === undefined
            ? createEmptyDurableInboxState()
            : (JSON.parse(row.state_json) as DurableInboxState);
        const result = operation(state);
        storage.sql.exec(
          `INSERT INTO durable_inbox_state (singleton, state_json) VALUES (1, ?)
           ON CONFLICT (singleton) DO UPDATE SET state_json = excluded.state_json`,
          JSON.stringify(state),
        );
        return result;
      });
    },
  };
}

function positiveInteger(value: string | undefined, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`DURABLE_INBOX ${label} must be a positive safe integer`);
  }
  return parsed;
}
