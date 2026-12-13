import { monotonicFactory } from "ulid";

import type { IngestMessage, ReportType } from "../shared/types";

type IngestOrigin = NonNullable<IngestMessage["ingestOrigin"]>;

/**
 * Objects under raw/ are immutable system-of-record data. Aggregate, TLS and
 * unknown objects are permanent; failure-sensitive message objects are the
 * explicit exception and expire through the raw-first retention path.
 */

export interface ArchiveKeyInput {
  reportType: ReportType;
  receivedAt: string;
  extension: "gz" | "zip" | "xml" | "json" | "eml";
}

export interface ArchiveMetadataInput {
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string | null;
  receivedAt: string;
  rawSize: number;
  sha256: string;
  ingestOrigin?: IngestOrigin;
}

export type ArchivedIngestMetadata = Pick<
  IngestMessage,
  "envelopeFrom" | "envelopeTo" | "messageId" | "receivedAt" | "rawSize" | "sha256" | "ingestOrigin"
>;

export interface ArchiveBucket {
  put(
    key: string,
    value: ReadableStream<Uint8Array>,
    options?: {
      customMetadata?: Record<string, string>;
      onlyIf?: { etagDoesNotMatch: string };
    },
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream<Uint8Array>;
    customMetadata?: Record<string, string>;
  } | null>;
  delete(key: string): Promise<void>;
}

export interface ArchiveRawInput extends Omit<ArchiveKeyInput, "extension"> {
  bucket: ArchiveBucket;
  raw: ReadableStream<Uint8Array>;
  extension: ArchiveKeyInput["extension"];
  envelopeFrom: string;
  envelopeTo: string;
  messageId: string | null;
  rawSize: number;
  ingestOrigin?: IngestOrigin;
  keyGenerator: (input: ArchiveKeyInput) => string;
  stagingKey?: string;
  fixedLengthStreamFactory?: FixedLengthStreamFactory;
}

export interface FixedLengthStreamPair {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export type FixedLengthStreamFactory = (expectedLength: number) => FixedLengthStreamPair;

export interface ArchivedRaw {
  r2Key: string;
  sha256: string;
}

export class ArchiveSizeMismatchError extends Error {
  constructor(options?: ErrorOptions) {
    super("raw stream size did not match message metadata", options);
    this.name = "ArchiveSizeMismatchError";
  }
}

export function createArchiveKeyGenerator(): (input: ArchiveKeyInput) => string {
  const nextId = monotonicFactory();

  return ({ reportType, receivedAt, extension }: ArchiveKeyInput): string => {
    const receivedDate = receivedAt.slice(0, 10);
    return `raw/${reportType}/${receivedDate}/${nextId()}.${extension}`;
  };
}

export function createArchiveMetadata({
  envelopeFrom,
  envelopeTo,
  messageId,
  receivedAt,
  rawSize,
  sha256,
  ingestOrigin = "smtp",
}: ArchiveMetadataInput): Record<string, string> {
  return {
    "envelope-from": envelopeFrom,
    "envelope-to": envelopeTo,
    "ingest-origin": ingestOrigin,
    "message-id": messageId ?? "",
    "received-at": receivedAt,
    "raw-size": String(rawSize),
    sha256,
  };
}

export function decodeArchiveMetadata(
  metadata: Record<string, string> | undefined,
): ArchivedIngestMetadata | null {
  const rawSize = Number(metadata?.["raw-size"]);
  const receivedAt = metadata?.["received-at"];
  const sha256 = metadata?.sha256;
  const envelopeFrom = metadata?.["envelope-from"];
  const envelopeTo = metadata?.["envelope-to"];
  if (
    !Number.isSafeInteger(rawSize) ||
    rawSize < 0 ||
    receivedAt === undefined ||
    !Number.isFinite(Date.parse(receivedAt)) ||
    sha256 === undefined ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    envelopeFrom === undefined ||
    envelopeTo === undefined
  ) {
    return null;
  }
  const messageId = metadata?.["message-id"];
  const rawOrigin = metadata?.["ingest-origin"];
  const ingestOrigin: IngestOrigin =
    rawOrigin === "operator-upload" || rawOrigin === "http-tlsrpt" ? rawOrigin : "smtp";
  return {
    envelopeFrom,
    envelopeTo,
    messageId: messageId === undefined || messageId === "" ? null : messageId,
    receivedAt,
    rawSize,
    sha256,
    ingestOrigin,
  };
}

export async function archiveRaw({
  bucket,
  raw,
  reportType,
  receivedAt,
  extension,
  envelopeFrom,
  envelopeTo,
  messageId,
  rawSize,
  ingestOrigin = "smtp",
  keyGenerator,
  stagingKey: isolatedStagingKey,
  fixedLengthStreamFactory = createRuntimeFixedLengthStream,
}: ArchiveRawInput): Promise<ArchivedRaw> {
  const r2Key = keyGenerator({ reportType, receivedAt, extension });
  const filename = r2Key.split("/").at(-1);
  if (filename === undefined) {
    throw new Error("archive key must contain a filename");
  }
  const stagingKey = isolatedStagingKey ?? `staging/${filename}`;
  const hashingStream = createHashingStream(raw);
  const fixedLengthStream = fixedLengthStreamFactory(rawSize);

  try {
    try {
      await Promise.all([
        bucket.put(stagingKey, fixedLengthStream.readable),
        hashingStream.stream.pipeTo(fixedLengthStream.writable),
      ]);
    } catch (error) {
      if (hashingStream.size !== rawSize) {
        throw new ArchiveSizeMismatchError({ cause: error });
      }
      throw error;
    }

    const sha256 = hashingStream.digest.hex();
    if (hashingStream.size !== rawSize) {
      throw new ArchiveSizeMismatchError();
    }
    const staged = await bucket.get(stagingKey);
    if (staged === null) {
      throw new Error("staged archive object was not available");
    }

    const result = await bucket.put(r2Key, staged.body, {
      customMetadata: createArchiveMetadata({
        envelopeFrom,
        envelopeTo,
        messageId,
        receivedAt,
        rawSize,
        sha256,
        ingestOrigin,
      }),
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (result === null) {
      throw new Error("archive key collision");
    }

    return { r2Key, sha256 };
  } finally {
    try {
      await bucket.delete(stagingKey);
    } catch {
      // A stale staging object is safe to clean up later; the immutable archive is already written.
    }
  }
}

function createRuntimeFixedLengthStream(expectedLength: number): FixedLengthStreamPair {
  return new FixedLengthStream(expectedLength);
}

function createHashingStream(raw: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  digest: Sha256;
  readonly size: number;
} {
  const digest = new Sha256();
  let size = 0;
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      digest.update(chunk);
      size += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });

  return {
    stream: raw.pipeThrough(transform),
    digest,
    get size(): number {
      return size;
    },
  };
}

export class Sha256 {
  readonly #hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  readonly #buffer = new Uint8Array(64);
  readonly #words = new Uint32Array(64);
  #bufferLength = 0;
  #bytesHashed = 0;

  update(input: Uint8Array): void {
    this.#bytesHashed += input.byteLength;
    let offset = 0;

    if (this.#bufferLength > 0) {
      const needed = 64 - this.#bufferLength;
      const taken = Math.min(needed, input.byteLength);
      this.#buffer.set(input.subarray(0, taken), this.#bufferLength);
      this.#bufferLength += taken;
      offset += taken;
      if (this.#bufferLength === 64) {
        this.#processBlock(this.#buffer);
        this.#bufferLength = 0;
      }
    }

    while (offset + 64 <= input.byteLength) {
      this.#processBlock(input.subarray(offset, offset + 64));
      offset += 64;
    }

    if (offset < input.byteLength) {
      this.#buffer.set(input.subarray(offset));
      this.#bufferLength = input.byteLength - offset;
    }
  }

  hex(): string {
    const bitLength = this.#bytesHashed * 8;
    this.update(new Uint8Array([0x80]));
    while (this.#bufferLength !== 56) {
      this.update(new Uint8Array([0]));
    }

    const length = new Uint8Array(8);
    const high = Math.floor(bitLength / 2 ** 32);
    const low = bitLength >>> 0;
    length[0] = high >>> 24;
    length[1] = high >>> 16;
    length[2] = high >>> 8;
    length[3] = high;
    length[4] = low >>> 24;
    length[5] = low >>> 16;
    length[6] = low >>> 8;
    length[7] = low;
    this.update(length);

    return Array.from(this.#hash, (word) => word.toString(16).padStart(8, "0")).join("");
  }

  #processBlock(block: Uint8Array): void {
    const words = this.#words;
    for (let index = 0; index < 16; index += 1) {
      const offset = index * 4;
      words[index] =
        (wordAt(block, offset) << 24) |
        (wordAt(block, offset + 1) << 16) |
        (wordAt(block, offset + 2) << 8) |
        wordAt(block, offset + 3);
    }
    for (let index = 16; index < 64; index += 1) {
      const first = wordAt(words, index - 15);
      const second = wordAt(words, index - 2);
      words[index] =
        (rightRotate(first, 7) ^ rightRotate(first, 18) ^ (first >>> 3)) +
        wordAt(words, index - 16) +
        (rightRotate(second, 17) ^ rightRotate(second, 19) ^ (second >>> 10)) +
        wordAt(words, index - 7);
    }

    let a = wordAt(this.#hash, 0);
    let b = wordAt(this.#hash, 1);
    let c = wordAt(this.#hash, 2);
    let d = wordAt(this.#hash, 3);
    let e = wordAt(this.#hash, 4);
    let f = wordAt(this.#hash, 5);
    let g = wordAt(this.#hash, 6);
    let h = wordAt(this.#hash, 7);
    for (let index = 0; index < 64; index += 1) {
      const s1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 =
        (h + s1 + choice + wordAt(SHA256_CONSTANTS, index) + wordAt(words, index)) >>> 0;
      const s0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.#hash[0] = (wordAt(this.#hash, 0) + a) >>> 0;
    this.#hash[1] = (wordAt(this.#hash, 1) + b) >>> 0;
    this.#hash[2] = (wordAt(this.#hash, 2) + c) >>> 0;
    this.#hash[3] = (wordAt(this.#hash, 3) + d) >>> 0;
    this.#hash[4] = (wordAt(this.#hash, 4) + e) >>> 0;
    this.#hash[5] = (wordAt(this.#hash, 5) + f) >>> 0;
    this.#hash[6] = (wordAt(this.#hash, 6) + g) >>> 0;
    this.#hash[7] = (wordAt(this.#hash, 7) + h) >>> 0;
  }
}

function rightRotate(value: number, amount: number): number {
  return (value >>> amount) | (value << (32 - amount));
}

function wordAt(values: Uint8Array | Uint32Array, index: number): number {
  return values[index] ?? 0;
}

const SHA256_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
