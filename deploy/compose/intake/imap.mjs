// Self-contained RFC 3501 / RFC 9051 IMAP4 mailbox poller for self-hosted TrustHeader.
// Enforces message, line and command response limits, and persists
// UIDVALIDITY + UID + content digest checkpoints so each report is ingested once across restarts.

import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import {
  deliverToIntake,
  extractEnvelopeFromHeaders,
  isDeferrableIntakeRejection,
  MAX_INTAKE_BYTES,
  sha256Hex,
} from "./client.mjs";

const MAX_IMAP_LINE_BYTES = 64 * 1024;
const MAX_IMAP_RESPONSE_ENTRIES = 1024;
const MAX_UID_SEARCH_WINDOW = 1000;
const MIN_UID_SEARCH_WINDOW = 256;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MESSAGES_PER_POLL = 50;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const LITERAL_SUFFIX_PATTERN = /\{(\d+)\}$/u;
// Only log known 422 reasons, never arbitrary text from the response body.
const SAFE_INTAKE_REJECTION_REASONS = new Set([
  "recipient is outside the reporting domain",
  "report recipient identity is invalid",
  "report recipient is not active",
]);

export class ImapLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ImapLimitError";
    this.code = code;
  }
}

function responseByteLimitError() {
  return new ImapLimitError("response-too-large", "IMAP response exceeded its byte limit");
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
  #onReadable;
  #onError;
  #onClose;
  #onTimeout;

  constructor(socket, { timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS } = {}) {
    this.#socket = socket;
    socket.setTimeout(timeoutMs);

    this.#onReadable = () => this.#notify();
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

    socket.on("readable", this.#onReadable);
    socket.on("error", this.#onError);
    socket.on("close", this.#onClose);
    socket.on("timeout", this.#onTimeout);
  }

  hasBufferedData() {
    return this.#totalBytes > 0 || this.#socket.readableLength > 0;
  }

  detach() {
    this.#socket.off("readable", this.#onReadable);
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

  async #waitForData() {
    // Pull only on parser demand. Between commands the socket's high-water mark
    // applies backpressure while intake processes the previous message.
    for (;;) {
      if (this.#closedError !== null) throw this.#closedError;
      const chunk = this.#socket.read();
      if (chunk !== null) {
        this.#chunks.push(chunk);
        this.#totalBytes += chunk.byteLength;
        return;
      }
      await new Promise((resolve, reject) => {
        this.#waiter = { resolve, reject };
      });
    }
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

  #findCrlf(maxWireBytes) {
    const scanLimit = Math.min(this.#totalBytes, maxWireBytes);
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

  async readLine(budget) {
    const lineWireLimit = MAX_IMAP_LINE_BYTES + 2;
    const maxWireBytes = Math.min(lineWireLimit, budget.remainingBytes);
    if (maxWireBytes < 2) throw responseByteLimitError();
    for (;;) {
      const crIndex = this.#findCrlf(maxWireBytes);
      if (crIndex >= 0) {
        budget.remainingBytes -= crIndex + 2;
        const line = this.#consume(crIndex).toString("utf8");
        this.#consume(2);
        return line;
      }
      if (this.#totalBytes >= maxWireBytes) {
        if (maxWireBytes < lineWireLimit) throw responseByteLimitError();
        throw new ImapLimitError(
          "line-too-long",
          `IMAP response line exceeded ${String(MAX_IMAP_LINE_BYTES)} bytes`,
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
  #responseLimits;
  #socket = null;
  #reader = null;
  #tagCounter = 0;

  constructor({
    host,
    port,
    tlsMode = "implicit",
    tlsOptions = {},
    timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
    responseLimits = {},
  }) {
    this.#host = host;
    this.#port = port;
    this.#tlsMode = tlsMode;
    this.#tlsOptions = tlsOptions;
    this.#timeoutMs = timeoutMs;
    this.#responseLimits = responseLimits;
  }

  #nextTag() {
    this.#tagCounter += 1;
    return `A${String(this.#tagCounter).padStart(4, "0")}`;
  }

  #awaitSocketReady(socket, readyEvent, timeoutMessage, extraDestroySocket = null) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        socket.off("error", onError);
        socket.off("close", onClose);
        socket.off(readyEvent, onReady);
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        // Prevent unhandled error events emitted while tearing down a pending socket.
        socket.on("error", () => {});
        socket.destroy();
        if (extraDestroySocket !== null && !extraDestroySocket.destroyed) {
          extraDestroySocket.on("error", () => {});
          extraDestroySocket.destroy();
        }
        reject(error);
      };

      const onError = (error) => fail(error);
      const onClose = () =>
        fail(new ImapProtocolError("connection-closed", "IMAP connection closed unexpectedly"));
      const onReady = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(socket);
      };

      if (Number.isFinite(this.#timeoutMs) && this.#timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(new ImapProtocolError("timeout", timeoutMessage));
        }, this.#timeoutMs);
        timer.unref?.();
      }

      socket.once("error", onError);
      socket.once("close", onClose);
      socket.once(readyEvent, onReady);
    });
  }

  async #openSocket() {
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
    const timeoutMessage =
      this.#tlsMode === "implicit"
        ? "IMAP TLS connection timed out"
        : "IMAP TCP connection timed out";
    return this.#awaitSocketReady(socket, readyEvent, timeoutMessage);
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
    this.#reader = null;
    plainSocket.setTimeout(0);
    const sni = net.isIP(this.#host) ? {} : { servername: this.#host };
    const upgraded = tls.connect({
      socket: plainSocket,
      ...sni,
      rejectUnauthorized: true,
      ...this.#tlsOptions,
    });
    let tlsSocket;
    try {
      tlsSocket = await this.#awaitSocketReady(
        upgraded,
        "secureConnect",
        "IMAP STARTTLS negotiation timed out",
        plainSocket,
      );
    } catch (error) {
      this.#socket = null;
      throw error;
    }
    this.#socket = tlsSocket;
    this.#reader = new ImapStreamReader(tlsSocket, { timeoutMs: this.#timeoutMs });
  }

  #responseBudget(maxLiteralBytes) {
    // Leave room for one full literal plus framing, or a complete UID SEARCH window.
    const byteLimit = maxLiteralBytes + MAX_IMAP_LINE_BYTES;
    return {
      remainingBytes: Math.min(this.#responseLimits.bytes ?? byteLimit, byteLimit),
      remainingEntries: Math.min(
        this.#responseLimits.entries ?? MAX_IMAP_RESPONSE_ENTRIES,
        MAX_IMAP_RESPONSE_ENTRIES,
      ),
    };
  }

  #takeResponseEntry(budget) {
    if (budget.remainingEntries <= 0) {
      throw new ImapLimitError(
        "too-many-response-entries",
        "IMAP response exceeded its entry limit",
      );
    }
    budget.remainingEntries -= 1;
  }

  async #readLogicalResponse(maxLiteralBytes, budget) {
    try {
      // Each logical response (including the tagged completion) and each literal uses an entry.
      this.#takeResponseEntry(budget);
      let line = await this.#reader.readLine(budget);
      const lines = [line];
      const literals = [];
      for (;;) {
        const match = LITERAL_SUFFIX_PATTERN.exec(line);
        if (match === null) break;
        this.#takeResponseEntry(budget);
        const literalSize = Number(match[1]);
        if (!Number.isSafeInteger(literalSize) || literalSize < 0) {
          this.destroy();
          throw new ImapProtocolError(
            "invalid-literal",
            "IMAP server sent an invalid literal size",
          );
        }
        if (literalSize > maxLiteralBytes) {
          throw new ImapLimitError(
            "oversized-literal",
            `IMAP literal size ${String(literalSize)} exceeds maximum ${String(maxLiteralBytes)} bytes`,
          );
        }
        if (literalSize > budget.remainingBytes) throw responseByteLimitError();
        budget.remainingBytes -= literalSize;
        literals.push(await this.#reader.readExact(literalSize));
        line = await this.#reader.readLine(budget);
        lines.push(line);
      }
      return { line: lines.join(" "), literals };
    } catch (error) {
      if (error instanceof ImapLimitError) this.destroy();
      throw error;
    }
  }

  async #command(commandText, { maxLiteralBytes = MAX_IMAP_LINE_BYTES } = {}) {
    const budget = this.#responseBudget(maxLiteralBytes);
    const tag = this.#nextTag();
    await new Promise((resolve, reject) => {
      this.#socket.write(`${tag} ${commandText}\r\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });

    const untagged = [];
    for (;;) {
      const entry = await this.#readLogicalResponse(maxLiteralBytes, budget);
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
    const greeting = await this.#readLogicalResponse(
      MAX_IMAP_LINE_BYTES,
      this.#responseBudget(MAX_IMAP_LINE_BYTES),
    );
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
    let uidvalidity = null;
    let uidnext = null;
    let exists = null;
    for (const entry of response.untagged) {
      const uidvalidityMatch = /^\*\s+OK\s+\[UIDVALIDITY\s+(\d+)\]/iu.exec(entry.line);
      if (uidvalidityMatch !== null) {
        const parsed = Number(uidvalidityMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          uidvalidity = parsed;
        }
      }
      const uidnextMatch = /^\*\s+OK\s+\[UIDNEXT\s+(\d+)\]/iu.exec(entry.line);
      if (uidnextMatch !== null) {
        const parsed = Number(uidnextMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          uidnext = parsed;
        }
      }
      const existsMatch = /^\*\s+(\d+)\s+EXISTS\b/iu.exec(entry.line);
      if (existsMatch !== null) {
        const parsed = Number(existsMatch[1]);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          exists = parsed;
        }
      }
    }
    if (uidvalidity === null) {
      throw new ImapProtocolError(
        "missing-uidvalidity",
        "IMAP server did not report a valid UIDVALIDITY on mailbox selection",
      );
    }
    return { uidvalidity, uidnext, exists };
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

  async fetchHighestUid() {
    const response = await this.#command("UID FETCH * (UID)");
    let highest = null;
    for (const entry of response.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(entry.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/iu.exec(entry.line);
      if (uidMatch !== null) {
        const uid = Number(uidMatch[1]);
        if (Number.isSafeInteger(uid) && uid > 0 && (highest === null || uid > highest)) {
          highest = uid;
        }
      }
    }
    return highest;
  }

  async fetchUidAtSequence(seq) {
    const response = await this.#command(`FETCH ${String(seq)} (UID)`);
    for (const entry of response.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(entry.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/iu.exec(entry.line);
      if (uidMatch !== null) {
        const uid = Number(uidMatch[1]);
        if (Number.isSafeInteger(uid) && uid > 0) return uid;
      }
    }
    return null;
  }

  async #findFirstUidAtOrAbove(minUid, exists) {
    let lo = 1;
    let hi = exists;
    let found = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const uid = await this.fetchUidAtSequence(mid);
      if (uid === null) return null;
      if (uid >= minUid) {
        found = uid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return found;
  }

  async searchCandidateUids({ minUid = 1, uidnext = null, exists = null, limit }) {
    if (limit <= 0 || exists === 0) return [];
    if (uidnext !== null && minUid >= uidnext) return [];

    // A mailbox holding at most one bounded window of messages cannot overflow MAX_IMAP_LINE_BYTES
    // in a single SEARCH response, even if its UIDs are arbitrarily sparse.
    if (exists !== null && exists <= MAX_UID_SEARCH_WINDOW) {
      const criteria =
        uidnext !== null
          ? `UID ${String(minUid)}:${String(uidnext - 1)}`
          : `UID ${String(minUid)}:*`;
      const uids = await this.searchUids(criteria);
      return uids.filter((uid) => uid >= minUid).slice(0, limit);
    }

    let maxUid = uidnext !== null ? uidnext - 1 : null;
    if (maxUid === null) {
      try {
        maxUid = await this.fetchHighestUid();
      } catch (error) {
        if (
          error instanceof ImapProtocolError &&
          error.code === "command-failed" &&
          exists !== null &&
          exists > 0
        ) {
          maxUid = await this.fetchUidAtSequence(exists);
        } else {
          throw error;
        }
      }
    }
    if (maxUid === null || maxUid < minUid) return [];

    const collected = [];
    let rangeStart = minUid;
    let windowSize = Math.min(MAX_UID_SEARCH_WINDOW, Math.max(limit * 4, MIN_UID_SEARCH_WINDOW));
    let jumpedEmptyStreak = false;

    while (rangeStart <= maxUid && collected.length < limit) {
      const rangeEnd = Math.min(maxUid, rangeStart + windowSize - 1);
      const uids = await this.searchUids(`UID ${String(rangeStart)}:${String(rangeEnd)}`);
      for (const uid of uids) {
        if (uid >= rangeStart && uid <= rangeEnd) {
          collected.push(uid);
          if (collected.length >= limit) break;
        }
      }
      rangeStart = rangeEnd + 1;
      if (uids.length > 0) {
        jumpedEmptyStreak = false;
      } else {
        if (
          !jumpedEmptyStreak &&
          windowSize >= MAX_UID_SEARCH_WINDOW &&
          exists !== null &&
          exists > 0 &&
          maxUid - rangeStart > MAX_UID_SEARCH_WINDOW * 4
        ) {
          jumpedEmptyStreak = true;
          try {
            const nextUid = await this.#findFirstUidAtOrAbove(rangeStart, exists);
            if (nextUid !== null && nextUid > rangeStart) {
              rangeStart = nextUid;
            }
          } catch (error) {
            if (!(error instanceof ImapProtocolError && error.code === "command-failed")) {
              throw error;
            }
          }
        }
        windowSize = Math.min(MAX_UID_SEARCH_WINDOW, windowSize * 2);
      }
    }

    return collected;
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
    if (this.#socket === null || this.#socket.destroyed || this.#reader === null) {
      this.destroy();
      return;
    }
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
  responseLimits,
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
    responseLimits,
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
    const { uidvalidity, uidnext, exists } = await client.selectMailbox(mailbox, {
      readOnly: !markSeen,
    });
    summary.uidvalidity = uidvalidity;

    const saved = checkpointStore.getCheckpoint(mailboxKey);
    const sameUidValidity = saved !== null && saved.uidvalidity === uidvalidity;
    const minUid = sameUidValidity ? saved.lastUid + 1 : 1;
    const candidateUids = await client.searchCandidateUids({
      minUid,
      uidnext,
      exists,
      limit: maxMessagesPerPoll,
    });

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
        log({ event: "imap-message-rejected", uid, reason: "empty-message" });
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
        log({ event: "imap-message-rejected", uid, reason: "empty-message" });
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

      if (
        outcome.status === "retry" ||
        (outcome.status === "rejected" && isDeferrableIntakeRejection(outcome.reason))
      ) {
        summary.retried += 1;
        log({
          event: "imap-delivery-retry",
          uid,
          httpStatus: outcome.httpStatus ?? 422,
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
      if (outcome.status === "accepted") {
        summary.accepted += 1;
      } else {
        if (outcome.status === "oversized") summary.oversized += 1;
        else summary.rejected += 1;
        log({
          event: "imap-message-rejected",
          uid,
          httpStatus: outcome.httpStatus,
          reason:
            outcome.httpStatus === 422 && !SAFE_INTAKE_REJECTION_REASONS.has(outcome.reason)
              ? "message rejected by intake"
              : outcome.reason,
        });
      }
    }

    return summary;
  } finally {
    await client.logout();
  }
}

/**
 * Starts a continuous IMAP polling loop that drains full batches immediately and
 * uses capped, jittered exponential backoff on transient transport or intake errors.
 */
export function startImapPoller({
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxMessagesPerPoll = DEFAULT_MAX_MESSAGES_PER_POLL,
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
        const result = await pollMailboxOnce({ ...pollOptions, maxMessagesPerPoll, log });
        failed = result.retried > 0;
        if (!failed) {
          consecutiveFailures = 0;
          if (result.examined > 0 && result.examined === maxMessagesPerPoll) continue;
        }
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
