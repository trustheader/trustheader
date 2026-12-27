// Self-contained RFC 3501 / RFC 9051 IMAP4 mailbox poller for self-hosted TrustHeader.
// Enforces raw byte and line limits before downloading or buffering messages, and persists
// UIDVALIDITY + UID + content digest checkpoints so each report is ingested once across restarts.

import net from "node:net";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import {
  deliverToIntake,
  extractEnvelopeFromHeaders,
  MAX_INTAKE_BYTES,
  sha256Hex,
} from "./client.mjs";

const MAX_IMAP_LINE_BYTES = 64 * 1024;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MESSAGES_PER_POLL = 50;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const LITERAL_SUFFIX_PATTERN = /\{(\d+)\}$/u;

export class ImapLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ImapLimitError";
    this.code = code;
  }
}

export class ImapProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ImapProtocolError";
    this.code = code;
  }
}

function quoteImapString(value, label) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(`${label} must not contain control characters.`);
  }
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

/**
 * Byte-exact buffered socket reader for IMAP lines and `{N}` binary literals.
 * Keeps O(N) memory by storing incoming chunks in a queue rather than repeatedly
 * concatenating on every TCP segment.
 */
class ImapStreamReader {
  #socket;
  #chunks = [];
  #headOffset = 0;
  #totalBytes = 0;
  #closedError = null;
  #waiter = null;
  #onData;
  #onError;
  #onClose;
  #onTimeout;

  constructor(socket, { timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS } = {}) {
    this.#socket = socket;
    socket.setTimeout(timeoutMs);

    this.#onData = (chunk) => {
      if (chunk.byteLength === 0) return;
      this.#chunks.push(chunk);
      this.#totalBytes += chunk.byteLength;
      this.#notify();
    };
    this.#onError = (error) => {
      this.#fail(error);
    };
    this.#onClose = () => {
      this.#fail(new ImapProtocolError("connection-closed", "IMAP connection closed unexpectedly"));
    };
    this.#onTimeout = () => {
      this.#fail(new ImapProtocolError("timeout", "IMAP socket timed out"));
      socket.destroy();
    };

    socket.on("data", this.#onData);
    socket.on("error", this.#onError);
    socket.on("close", this.#onClose);
    socket.on("timeout", this.#onTimeout);
  }

  hasBufferedData() {
    return this.#totalBytes > 0;
  }

  detach() {
    this.#socket.off("data", this.#onData);
    this.#socket.off("error", this.#onError);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("timeout", this.#onTimeout);
    this.#waiter = null;
  }

  #fail(error) {
    if (this.#closedError === null) {
      this.#closedError = error;
    }
    if (this.#waiter !== null) {
      const { reject } = this.#waiter;
      this.#waiter = null;
      reject(this.#closedError);
    }
  }

  #notify() {
    if (this.#waiter !== null) {
      const { resolve } = this.#waiter;
      this.#waiter = null;
      resolve();
    }
  }

  #waitForData() {
    if (this.#closedError !== null) {
      return Promise.reject(this.#closedError);
    }
    return new Promise((resolve, reject) => {
      this.#waiter = { resolve, reject };
    });
  }

  #byteAt(position) {
    let remaining = position;
    for (let index = 0; index < this.#chunks.length; index += 1) {
      const chunk = this.#chunks[index];
      const start = index === 0 ? this.#headOffset : 0;
      const available = chunk.byteLength - start;
      if (remaining < available) {
        return chunk[start + remaining];
      }
      remaining -= available;
    }
    return -1;
  }

  #findCrlf(maxLineBytes) {
    const scanLimit = Math.min(this.#totalBytes, maxLineBytes + 2);
    for (let index = 0; index + 1 < scanLimit; index += 1) {
      if (this.#byteAt(index) === 0x0d && this.#byteAt(index + 1) === 0x0a) {
        return index;
      }
    }
    return -1;
  }

  #consume(byteLength) {
    if (byteLength === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(byteLength);
    let written = 0;
    while (written < byteLength) {
      const chunk = this.#chunks[0];
      const available = chunk.byteLength - this.#headOffset;
      const take = Math.min(available, byteLength - written);
      chunk.copy(out, written, this.#headOffset, this.#headOffset + take);
      written += take;
      this.#headOffset += take;
      this.#totalBytes -= take;
      if (this.#headOffset >= chunk.byteLength) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
    return out;
  }

  async readLine(maxLineBytes = MAX_IMAP_LINE_BYTES) {
    for (;;) {
      const crIndex = this.#findCrlf(maxLineBytes);
      if (crIndex >= 0) {
        const line = this.#consume(crIndex).toString("utf8");
        this.#consume(2);
        return line;
      }
      if (this.#totalBytes > maxLineBytes + 2) {
        this.#socket.destroy();
        throw new ImapLimitError(
          "line-too-long",
          `IMAP response line exceeded ${String(maxLineBytes)} bytes`,
        );
      }
      await this.#waitForData();
    }
  }

  async readExact(byteLength) {
    while (this.#totalBytes < byteLength) {
      await this.#waitForData();
    }
    return this.#consume(byteLength);
  }
}

export class ImapClient {
  #host;
  #port;
  #tlsMode;
  #tlsOptions;
  #timeoutMs;
  #socket = null;
  #reader = null;
  #tagCounter = 0;

  constructor({
    host,
    port,
    tlsMode = "implicit",
    tlsOptions = {},
    timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  }) {
    this.#host = host;
    this.#port = port;
    this.#tlsMode = tlsMode;
    this.#tlsOptions = tlsOptions;
    this.#timeoutMs = timeoutMs;
  }

  #nextTag() {
    this.#tagCounter += 1;
    return `A${String(this.#tagCounter).padStart(4, "0")}`;
  }

  async #openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const onError = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const sni = net.isIP(this.#host) ? {} : { servername: this.#host };
      const socket =
        this.#tlsMode === "implicit"
          ? tls.connect({
              host: this.#host,
              port: this.#port,
              ...sni,
              rejectUnauthorized: true,
              ...this.#tlsOptions,
            })
          : net.connect({ host: this.#host, port: this.#port });

      const readyEvent = this.#tlsMode === "implicit" ? "secureConnect" : "connect";
      socket.once("error", onError);
      socket.once(readyEvent, () => {
        if (settled) return;
        settled = true;
        socket.off("error", onError);
        resolve(socket);
      });
    });
  }

  async #upgradeStartTls() {
    if (this.#reader.hasBufferedData()) {
      this.destroy();
      throw new ImapProtocolError(
        "starttls-buffered-data",
        "IMAP server sent unexpected plaintext bytes after STARTTLS",
      );
    }
    const plainSocket = this.#socket;
    this.#reader.detach();
    plainSocket.setTimeout(0);
    const sni = net.isIP(this.#host) ? {} : { servername: this.#host };
    const tlsSocket = await new Promise((resolve, reject) => {
      let settled = false;
      const upgraded = tls.connect({
        socket: plainSocket,
        ...sni,
        rejectUnauthorized: true,
        ...this.#tlsOptions,
      });
      upgraded.once("error", (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      upgraded.once("secureConnect", () => {
        if (settled) return;
        settled = true;
        resolve(upgraded);
      });
    });
    this.#socket = tlsSocket;
    this.#reader = new ImapStreamReader(tlsSocket, { timeoutMs: this.#timeoutMs });
  }

  async #readLogicalResponse(maxLiteralBytes) {
    let line = await this.#reader.readLine(MAX_IMAP_LINE_BYTES);
    const literals = [];
    for (;;) {
      const match = LITERAL_SUFFIX_PATTERN.exec(line);
      if (match === null) break;
      const literalSize = Number(match[1]);
      if (!Number.isSafeInteger(literalSize) || literalSize < 0) {
        this.destroy();
        throw new ImapProtocolError("invalid-literal", "IMAP server sent an invalid literal size");
      }
      if (literalSize > maxLiteralBytes) {
        this.destroy();
        throw new ImapLimitError(
          "oversized-literal",
          `IMAP literal size ${String(literalSize)} exceeds maximum ${String(maxLiteralBytes)} bytes`,
        );
      }
      const literal = await this.#reader.readExact(literalSize);
      literals.push(literal);
      const continuation = await this.#reader.readLine(MAX_IMAP_LINE_BYTES);
      line = `${line} ${continuation}`;
    }
    return { line, literals };
  }

  async #command(commandText, { maxLiteralBytes = MAX_IMAP_LINE_BYTES } = {}) {
    const tag = this.#nextTag();
    await new Promise((resolve, reject) => {
      this.#socket.write(`${tag} ${commandText}\r\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    const untagged = [];
    for (;;) {
      const entry = await this.#readLogicalResponse(maxLiteralBytes);
      if (entry.line.startsWith(`${tag} `)) {
        const rest = entry.line.slice(tag.length + 1);
        const status = rest.split(" ", 1)[0]?.toUpperCase();
        if (status !== "OK") {
          throw new ImapProtocolError(
            "command-failed",
            `IMAP command failed with status ${status ?? "UNKNOWN"}`,
          );
        }
        return { untagged, tagged: entry.line };
      }
      untagged.push(entry);
    }
  }

  async connect({ user, password }) {
    this.#socket = await this.#openSocket();
    this.#reader = new ImapStreamReader(this.#socket, { timeoutMs: this.#timeoutMs });
    const greeting = await this.#readLogicalResponse(MAX_IMAP_LINE_BYTES);
    if (!/^\*\s+(?:OK|PREAUTH)\b/iu.test(greeting.line)) {
      this.destroy();
      throw new ImapProtocolError("greeting-rejected", "IMAP server rejected connection greeting");
    }
    const preauth = /^\*\s+PREAUTH\b/iu.test(greeting.line);
    if (this.#tlsMode === "starttls") {
      await this.#command("STARTTLS");
      await this.#upgradeStartTls();
    }
    if (!preauth) {
      await this.#command(
        `LOGIN ${quoteImapString(user, "IMAP_USER")} ${quoteImapString(password, "IMAP_PASSWORD")}`,
      );
    }
  }

  async selectMailbox(mailbox, { readOnly = true } = {}) {
    const verb = readOnly ? "EXAMINE" : "SELECT";
    const response = await this.#command(`${verb} ${quoteImapString(mailbox, "IMAP_MAILBOX")}`);
    for (const entry of response.untagged) {
      const match = /^\*\s+OK\s+\[UIDVALIDITY\s+(\d+)\]/iu.exec(entry.line);
      if (match !== null) {
        const uidvalidity = Number(match[1]);
        if (Number.isSafeInteger(uidvalidity) && uidvalidity > 0) {
          return { uidvalidity };
        }
      }
    }
    throw new ImapProtocolError(
      "missing-uidvalidity",
      "IMAP server did not report a valid UIDVALIDITY on mailbox selection",
    );
  }

  async searchUids(criteria) {
    const response = await this.#command(`UID SEARCH ${criteria}`);
    const uids = new Set();
    for (const entry of response.untagged) {
      if (!/^\*\s+SEARCH\b/iu.test(entry.line)) continue;
      const tokens = entry.line
        .replace(/^\*\s+SEARCH\b/iu, "")
        .trim()
        .split(/\s+/u);
      for (const token of tokens) {
        if (/^[1-9]\d*$/u.test(token)) {
          const parsed = Number(token);
          if (Number.isSafeInteger(parsed)) uids.add(parsed);
        }
      }
    }
    return [...uids].sort((a, b) => a - b);
  }

  async fetchSize(uid) {
    const response = await this.#command(`UID FETCH ${String(uid)} (UID RFC822.SIZE)`);
    for (const entry of response.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(entry.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/iu.exec(entry.line);
      if (uidMatch !== null && Number(uidMatch[1]) !== uid) continue;
      const sizeMatch = /\bRFC822\.SIZE\s+(\d+)\b/iu.exec(entry.line);
      if (sizeMatch !== null) {
        const size = Number(sizeMatch[1]);
        if (Number.isSafeInteger(size) && size >= 0) return size;
      }
    }
    return null;
  }

  async fetchRawMessage(uid, maxBytes) {
    const response = await this.#command(`UID FETCH ${String(uid)} (UID BODY.PEEK[])`, {
      maxLiteralBytes: maxBytes,
    });
    for (const entry of response.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(entry.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/iu.exec(entry.line);
      if (uidMatch !== null && Number(uidMatch[1]) !== uid) continue;
      if (entry.literals.length > 0) {
        return entry.literals[0];
      }
      if (/\bBODY\[\]\s+NIL\b/iu.test(entry.line)) {
        return Buffer.alloc(0);
      }
      const quoted = /\bBODY\[\]\s+"((?:\\.|[^"\\])*)"/iu.exec(entry.line);
      if (quoted !== null) {
        return Buffer.from(quoted[1].replace(/\\(["\\])/gu, "$1"), "latin1");
      }
    }
    return null;
  }

  async markSeen(uid) {
    await this.#command(`UID STORE ${String(uid)} +FLAGS.SILENT (\\Seen)`);
  }

  async logout() {
    if (this.#socket === null || this.#socket.destroyed) return;
    try {
      await this.#command("LOGOUT");
    } catch {
      // Closing a timed-out or already-terminated connection is best effort.
    } finally {
      this.destroy();
    }
  }

  destroy() {
    if (this.#reader !== null) {
      this.#reader.detach();
      this.#reader = null;
    }
    if (this.#socket !== null) {
      this.#socket.destroy();
      this.#socket = null;
    }
  }
}

export function buildMailboxKey({ host, port, user, mailbox }) {
  return `${host.trim().toLowerCase()}:${String(port)}:${user.trim().toLowerCase()}:${mailbox}`;
}

/**
 * Executes one bounded IMAP poll cycle against the configured mailbox.
 * Commits each message's checkpoint atomically only after a terminal intake outcome.
 */
export async function pollMailboxOnce({
  host,
  port = 993,
  tlsMode = "implicit",
  tlsOptions = {},
  user,
  password,
  mailbox = "INBOX",
  markSeen = false,
  reportingDomain,
  envelopeTo,
  intakeUrl,
  intakeToken,
  checkpointStore,
  maxBytes = MAX_INTAKE_BYTES,
  maxMessagesPerPoll = DEFAULT_MAX_MESSAGES_PER_POLL,
  socketTimeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  intakeTimeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  log = () => {},
}) {
  const mailboxKey = buildMailboxKey({ host, port, user, mailbox });
  const client = new ImapClient({
    host,
    port,
    tlsMode,
    tlsOptions,
    timeoutMs: socketTimeoutMs,
  });
  const summary = {
    uidvalidity: 0,
    examined: 0,
    accepted: 0,
    deduplicated: 0,
    rejected: 0,
    oversized: 0,
    retried: 0,
  };

  try {
    await client.connect({ user, password });
    const { uidvalidity } = await client.selectMailbox(mailbox, { readOnly: !markSeen });
    summary.uidvalidity = uidvalidity;

    const saved = checkpointStore.getCheckpoint(mailboxKey);
    const sameUidValidity = saved !== null && saved.uidvalidity === uidvalidity;
    const rawUids = sameUidValidity
      ? await client.searchUids(`UID ${String(saved.lastUid + 1)}:*`)
      : await client.searchUids("ALL");
    const candidateUids = (
      sameUidValidity ? rawUids.filter((uid) => uid > saved.lastUid) : rawUids
    ).slice(0, maxMessagesPerPoll);

    if (candidateUids.length === 0) {
      if (!sameUidValidity) {
        checkpointStore.recordUidValidity(mailboxKey, uidvalidity, now().toISOString());
      }
      return summary;
    }

    for (const uid of candidateUids) {
      summary.examined += 1;
      if (checkpointStore.isUidProcessed(mailboxKey, uidvalidity, uid)) {
        summary.deduplicated += 1;
        continue;
      }

      const declaredSize = await client.fetchSize(uid);
      if (declaredSize !== null && declaredSize > maxBytes) {
        checkpointStore.recordProcessed({
          mailboxKey,
          uidvalidity,
          uid,
          contentSha256: null,
          outcome: "oversized",
          processedAt: now().toISOString(),
        });
        summary.oversized += 1;
        log({ event: "imap-message-oversized", uid, declaredSize, maxBytes });
        continue;
      }
      if (declaredSize === 0) {
        checkpointStore.recordProcessed({
          mailboxKey,
          uidvalidity,
          uid,
          contentSha256: null,
          outcome: "rejected",
          processedAt: now().toISOString(),
        });
        summary.rejected += 1;
        continue;
      }

      let rawBytes;
      try {
        rawBytes = await client.fetchRawMessage(uid, maxBytes);
      } catch (error) {
        if (error instanceof ImapLimitError && error.code === "oversized-literal") {
          checkpointStore.recordProcessed({
            mailboxKey,
            uidvalidity,
            uid,
            contentSha256: null,
            outcome: "oversized",
            processedAt: now().toISOString(),
          });
          summary.oversized += 1;
          log({ event: "imap-literal-oversized", uid, maxBytes });
          break;
        }
        throw error;
      }

      if (rawBytes === null || rawBytes.byteLength === 0) {
        checkpointStore.recordProcessed({
          mailboxKey,
          uidvalidity,
          uid,
          contentSha256: null,
          outcome: "rejected",
          processedAt: now().toISOString(),
        });
        summary.rejected += 1;
        continue;
      }

      const digest = sha256Hex(rawBytes);
      if (checkpointStore.hasAcceptedDigest(mailboxKey, digest)) {
        checkpointStore.recordProcessed({
          mailboxKey,
          uidvalidity,
          uid,
          contentSha256: digest,
          outcome: "accepted",
          processedAt: now().toISOString(),
        });
        summary.deduplicated += 1;
        continue;
      }

      const envelope = extractEnvelopeFromHeaders(rawBytes, {
        reportingDomain,
        fallbackRecipient: envelopeTo,
        fallbackUser: user,
      });
      if (!envelope.to) {
        checkpointStore.recordProcessed({
          mailboxKey,
          uidvalidity,
          uid,
          contentSha256: digest,
          outcome: "rejected",
          processedAt: now().toISOString(),
        });
        summary.rejected += 1;
        log({ event: "imap-message-rejected", uid, reason: "missing-envelope-recipient" });
        continue;
      }

      const outcome = await deliverToIntake({
        intakeUrl,
        intakeToken,
        from: envelope.from,
        to: envelope.to,
        rawBytes,
        maxBytes,
        fetchImpl,
        timeoutMs: intakeTimeoutMs,
      });

      if (outcome.status === "retry") {
        summary.retried += 1;
        log({
          event: "imap-delivery-retry",
          uid,
          httpStatus: outcome.httpStatus,
          reason: outcome.reason,
        });
        break;
      }

      if (outcome.status === "accepted" && markSeen) {
        try {
          await client.markSeen(uid);
        } catch {
          // SQLite checkpoint is authoritative; a read-only mailbox still deduplicates safely.
        }
      }

      checkpointStore.recordProcessed({
        mailboxKey,
        uidvalidity,
        uid,
        contentSha256: digest,
        outcome: outcome.status,
        processedAt: now().toISOString(),
      });
      if (outcome.status === "accepted") summary.accepted += 1;
      else if (outcome.status === "oversized") summary.oversized += 1;
      else summary.rejected += 1;
    }

    return summary;
  } finally {
    await client.logout();
  }
}

/**
 * Starts a continuous IMAP polling loop with capped, jittered exponential backoff
 * on transient transport or intake errors.
 */
export function startImapPoller({
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  random = Math.random,
  log = () => {},
  ...pollOptions
}) {
  const controller = new AbortController();
  let consecutiveFailures = 0;

  const loop = (async () => {
    while (!controller.signal.aborted) {
      let failed = false;
      try {
        const result = await pollMailboxOnce({ ...pollOptions, log });
        failed = result.retried > 0;
        if (!failed) consecutiveFailures = 0;
      } catch (error) {
        failed = true;
        log({
          event: "imap-poll-failed",
          reason: error instanceof Error ? error.message : String(error),
        });
      }

      if (controller.signal.aborted) break;
      let waitMs = pollIntervalMs;
      if (failed) {
        consecutiveFailures += 1;
        const base = Math.min(pollIntervalMs * 2 ** (consecutiveFailures - 1), maxBackoffMs);
        const jitter = Math.floor(base * 0.25 * random());
        waitMs = Math.min(base + jitter, maxBackoffMs);
      }
      try {
        await delay(waitMs, undefined, { signal: controller.signal });
      } catch {
        break;
      }
    }
  })();

  return {
    async stop() {
      controller.abort();
      await loop;
    },
  };
}
