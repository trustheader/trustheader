// Optional RFC 5321 SMTP listener for self-hosted TrustHeader.
// Enforces message-size, line-length, recipient, connection, and strict CRLF DATA-termination
// limits at the SMTP edge, then delivers every message through the same POST /intake handler.

import net from "node:net";
import tls from "node:tls";
import {
  deliverToIntake,
  isValidEnvelopeAddress,
  MAX_INTAKE_BYTES,
  sanitizeReason,
} from "./client.mjs";

const CRLF = Buffer.from("\r\n");
const DATA_BLOCK_BYTES = 64 * 1024;
const MAX_SMTP_COMMAND_LINE_BYTES = 2048;
const OVERSIZED_DRAIN_CEILING = 64 * 1024;
const DEFAULT_MAX_RECIPIENTS = 16;
const DEFAULT_MAX_CONNECTIONS = 32;
const DEFAULT_MAX_COMMANDS_PER_CONNECTION = 100;
const DEFAULT_MAX_ERRORS_PER_CONNECTION = 5;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 1_000;
const DEFAULT_INTAKE_TIMEOUT_MS = 30_000;

/**
 * Accumulates SMTP DATA bytes into fixed-size 64 KiB blocks so retained memory stays
 * proportional to wire bytes even for dense empty-line streams.
 */
class ChunkedByteAccumulator {
  #blockSize;
  #blocks = [];
  #currentBlock = null;
  #currentOffset = 0;
  #byteLength = 0;

  constructor(blockSize = DATA_BLOCK_BYTES) {
    this.#blockSize = blockSize;
  }

  get byteLength() {
    return this.#byteLength;
  }

  appendSlice(source, start, end) {
    let cursor = start;
    while (cursor < end) {
      if (this.#currentBlock === null || this.#currentOffset === this.#blockSize) {
        if (this.#currentBlock !== null) {
          this.#blocks.push(this.#currentBlock);
        }
        this.#currentBlock = Buffer.allocUnsafe(this.#blockSize);
        this.#currentOffset = 0;
      }
      const writable = Math.min(end - cursor, this.#blockSize - this.#currentOffset);
      source.copy(this.#currentBlock, this.#currentOffset, cursor, cursor + writable);
      this.#currentOffset += writable;
      this.#byteLength += writable;
      cursor += writable;
    }
  }

  appendCrlf() {
    if (this.#currentBlock !== null && this.#currentOffset + 2 <= this.#blockSize) {
      this.#currentBlock[this.#currentOffset] = 0x0d;
      this.#currentBlock[this.#currentOffset + 1] = 0x0a;
      this.#currentOffset += 2;
      this.#byteLength += 2;
      return;
    }
    this.appendSlice(CRLF, 0, 2);
  }

  toBuffer() {
    if (this.#byteLength === 0) {
      return Buffer.alloc(0);
    }
    if (this.#blocks.length === 0 && this.#currentBlock !== null) {
      return Buffer.from(this.#currentBlock.subarray(0, this.#currentOffset));
    }
    const result = Buffer.allocUnsafe(this.#byteLength);
    let offset = 0;
    for (const block of this.#blocks) {
      block.copy(result, offset);
      offset += block.byteLength;
    }
    if (this.#currentBlock !== null && this.#currentOffset > 0) {
      this.#currentBlock.copy(result, offset, 0, this.#currentOffset);
    }
    return result;
  }

  reset() {
    this.#blocks = [];
    this.#currentBlock = null;
    this.#currentOffset = 0;
    this.#byteLength = 0;
  }
}

function forceDestroyTcpSocket(target, underlyingTcpSocket = target) {
  if (target !== underlyingTcpSocket && !target.destroyed) {
    target.destroy();
  }
  if (!underlyingTcpSocket.destroyed) {
    if (typeof underlyingTcpSocket.resetAndDestroy === "function") {
      try {
        underlyingTcpSocket.resetAndDestroy();
      } catch {
        underlyingTcpSocket.destroy();
      }
    } else {
      underlyingTcpSocket.destroy();
    }
  }
}

function sanitizeHostname(value) {
  const cleaned = String(value ?? "localhost")
    .trim()
    .replace(/[^A-Za-z0-9.-]/gu, "");
  return cleaned === "" ? "localhost" : cleaned;
}

function parseMailFrom(args) {
  const match = /^FROM:\s*<([^<>]*)>(.*)$/iu.exec(args.trim());
  if (match === null) return { ok: false, reply: "501 5.1.7 Invalid MAIL FROM syntax" };
  const rawAddress = match[1].trim();
  if (rawAddress !== "" && !isValidEnvelopeAddress(rawAddress)) {
    return { ok: false, reply: "501 5.1.7 Invalid sender address" };
  }
  let declaredSize = null;
  const params = match[2].trim();
  if (params !== "") {
    for (const token of params.split(/\s+/u)) {
      const [rawKey, rawValue] = token.split("=", 2);
      const key = rawKey.toUpperCase();
      if (key === "SIZE") {
        if (!rawValue || !/^\d+$/u.test(rawValue)) {
          return { ok: false, reply: "501 5.5.4 Invalid SIZE parameter" };
        }
        const parsed = Number(rawValue);
        if (!Number.isSafeInteger(parsed)) {
          return { ok: false, reply: "552 5.3.4 Message size exceeds fixed maximum message size" };
        }
        declaredSize = parsed;
      }
    }
  }
  return { ok: true, address: rawAddress, declaredSize };
}

function parseRcptTo(args) {
  const match = /^TO:\s*<([^<>]+)>(?:\s+.*)?$/iu.exec(args.trim());
  if (match === null) return { ok: false, reply: "501 5.1.3 Invalid RCPT TO syntax" };
  const rawAddress = match[1].trim();
  if (!isValidEnvelopeAddress(rawAddress)) {
    return { ok: false, reply: "501 5.1.3 Invalid recipient address" };
  }
  return { ok: true, address: rawAddress };
}

/**
 * Creates a bounded RFC 5321 SMTP listener forwarding received messages to POST /intake.
 */
export function createSmtpListener({
  host = "127.0.0.1",
  port = 2525,
  hostname = "localhost",
  intakeUrl,
  intakeToken,
  maxBytes = MAX_INTAKE_BYTES,
  maxRecipients = DEFAULT_MAX_RECIPIENTS,
  maxConnections = DEFAULT_MAX_CONNECTIONS,
  maxCommandsPerConnection = DEFAULT_MAX_COMMANDS_PER_CONNECTION,
  maxErrorsPerConnection = DEFAULT_MAX_ERRORS_PER_CONNECTION,
  socketTimeoutMs = DEFAULT_SOCKET_TIMEOUT_MS,
  closeGraceMs,
  intakeTimeoutMs = DEFAULT_INTAKE_TIMEOUT_MS,
  tls: tlsConfig = null,
  requireTls = false,
  fetchImpl = globalThis.fetch,
  log = () => {},
}) {
  if (requireTls && (!tlsConfig?.cert || !tlsConfig?.key)) {
    throw new Error("SMTP_REQUIRE_TLS requires TLS certificate and key.");
  }
  const safeHostname = sanitizeHostname(hostname);
  const resolvedCloseGraceMs =
    Number.isFinite(closeGraceMs) && closeGraceMs > 0
      ? closeGraceMs
      : Number.isFinite(socketTimeoutMs) && socketTimeoutMs > 0
        ? Math.min(socketTimeoutMs, DEFAULT_CLOSE_GRACE_MS)
        : DEFAULT_CLOSE_GRACE_MS;
  const activeSockets = new Set();
  const closingSockets = new Set();

  const endRejectedSocket = (rejectedSocket, reply) => {
    closingSockets.add(rejectedSocket);
    rejectedSocket.on("error", () => {});
    const timer = setTimeout(() => {
      closingSockets.delete(rejectedSocket);
      forceDestroyTcpSocket(rejectedSocket);
    }, resolvedCloseGraceMs);
    timer.unref?.();
    rejectedSocket.once("close", () => {
      clearTimeout(timer);
      closingSockets.delete(rejectedSocket);
    });
    rejectedSocket.end(`${reply}\r\n`);
    rejectedSocket.resume();
  };

  const server = net.createServer((initialSocket) => {
    if (activeSockets.size >= maxConnections) {
      endRejectedSocket(initialSocket, "421 4.7.0 Too many connections");
      return;
    }

    let socket = initialSocket;
    let isTls = false;
    let closed = false;
    let closeTimer = null;
    let mode = "command";
    let buffer = Buffer.alloc(0);
    let processing = false;
    let commandCount = 0;
    let errorCount = 0;
    let mailFrom = null;
    let rcptTo = [];
    const dataAccumulator = new ChunkedByteAccumulator();
    let dataOversized = false;
    let oversizedDrained = 0;

    activeSockets.add(socket);

    const clearCloseTimer = () => {
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
    };

    const destroySocket = (target) => {
      clearCloseTimer();
      activeSockets.delete(target);
      if (target !== initialSocket) {
        activeSockets.delete(initialSocket);
      }
      forceDestroyTcpSocket(target, initialSocket);
    };

    const writeReply = (line) =>
      new Promise((resolve) => {
        if (closed || socket.destroyed) {
          resolve();
          return;
        }
        socket.write(`${line}\r\n`, () => resolve());
      });

    const closeSession = (finalReply) => {
      if (closed) return;
      closed = true;
      dataAccumulator.reset();
      buffer = Buffer.alloc(0);
      const target = socket;
      target.setTimeout(0);
      target.off("data", onSocketData);
      target.off("timeout", onSocketTimeout);
      if (finalReply && !target.destroyed) {
        closeTimer = setTimeout(() => {
          destroySocket(target);
        }, resolvedCloseGraceMs);
        closeTimer.unref?.();
        target.end(`${finalReply}\r\n`);
        target.resume();
      } else {
        destroySocket(target);
      }
    };

    const resetTransaction = () => {
      mailFrom = null;
      rcptTo = [];
      dataAccumulator.reset();
      dataOversized = false;
      oversizedDrained = 0;
    };

    const onSocketData = (chunk) => {
      if (closed || chunk.byteLength === 0) return;
      buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (!processing) {
        void drain();
      }
    };

    const onSocketTimeout = () => {
      closeSession("421 4.4.2 Connection timeout");
    };

    const onSocketError = () => {
      closed = true;
      clearCloseTimer();
      dataAccumulator.reset();
      buffer = Buffer.alloc(0);
    };

    const onSocketClose = (target) => {
      activeSockets.delete(target);
      if (target === socket) {
        clearCloseTimer();
        closed = true;
        dataAccumulator.reset();
        buffer = Buffer.alloc(0);
      }
    };

    const attachSocket = (target) => {
      target.setTimeout(socketTimeoutMs);
      target.on("data", onSocketData);
      target.on("timeout", onSocketTimeout);
      target.on("error", onSocketError);
      target.once("close", () => onSocketClose(target));
    };

    const detachSocket = (target) => {
      target.off("data", onSocketData);
      target.off("timeout", onSocketTimeout);
      target.off("error", onSocketError);
    };

    const upgradeToTls = async () => {
      if (buffer.byteLength > 0) {
        // Reject pipelined plaintext bytes after STARTTLS (RFC 3207 security rule).
        closeSession("500 5.5.1 Pipelining is not permitted after STARTTLS");
        return;
      }
      await writeReply("220 2.0.0 Ready to start TLS");
      if (closed || socket.destroyed) {
        return;
      }
      const plainSocket = socket;
      detachSocket(plainSocket);
      plainSocket.setTimeout(0);
      const tlsSocket = new tls.TLSSocket(plainSocket, {
        isServer: true,
        cert: tlsConfig.cert,
        key: tlsConfig.key,
      });
      activeSockets.delete(plainSocket);
      activeSockets.add(tlsSocket);
      tlsSocket.once("close", () => onSocketClose(tlsSocket));
      tlsSocket.on("error", onSocketError);
      socket = tlsSocket;
      isTls = true;
      resetTransaction();
      await new Promise((resolve, reject) => {
        let settled = false;
        let handshakeTimer = null;

        const cleanup = () => {
          if (handshakeTimer !== null) {
            clearTimeout(handshakeTimer);
            handshakeTimer = null;
          }
          tlsSocket.off("secure", onSecure);
          tlsSocket.off("error", onHandshakeError);
          tlsSocket.off("close", onHandshakeClose);
        };

        const fail = (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          activeSockets.delete(tlsSocket);
          tlsSocket.destroy();
          if (!plainSocket.destroyed) {
            plainSocket.destroy();
          }
          reject(error);
        };

        const onHandshakeError = (error) => fail(error);
        const onHandshakeClose = () => fail(new Error("TLS handshake closed before completion"));
        const onSecure = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };

        if (Number.isFinite(socketTimeoutMs) && socketTimeoutMs > 0) {
          handshakeTimer = setTimeout(() => {
            fail(new Error("TLS handshake timed out"));
          }, socketTimeoutMs);
          handshakeTimer.unref?.();
        }

        tlsSocket.once("error", onHandshakeError);
        tlsSocket.once("close", onHandshakeClose);
        tlsSocket.once("secure", onSecure);
        plainSocket.resume();
      });
      if (closed || tlsSocket.destroyed) {
        return;
      }
      tlsSocket.setTimeout(socketTimeoutMs);
      tlsSocket.on("data", onSocketData);
      tlsSocket.on("timeout", onSocketTimeout);
    };

    const deliverMessage = async (rawBytes) => {
      if (rawBytes.byteLength === 0) {
        await writeReply("554 5.6.0 Empty message");
        return;
      }
      const outcomes = [];
      for (const recipient of rcptTo) {
        const outcome = await deliverToIntake({
          intakeUrl,
          intakeToken,
          from: mailFrom ?? "",
          to: recipient,
          rawBytes,
          maxBytes,
          fetchImpl,
          timeoutMs: intakeTimeoutMs,
        });
        outcomes.push(outcome);
      }

      if (outcomes.some((outcome) => outcome.status === "retry")) {
        log({ event: "smtp-delivery-retry", recipients: rcptTo.length });
        await writeReply("451 4.3.0 Temporary ingest failure; try again later");
        return;
      }
      if (outcomes.every((outcome) => outcome.status === "accepted")) {
        log({
          event: "smtp-message-accepted",
          recipients: rcptTo.length,
          bytes: rawBytes.byteLength,
        });
        await writeReply("250 2.0.0 OK accepted");
        return;
      }
      if (outcomes.some((outcome) => outcome.status === "oversized")) {
        log({ event: "smtp-message-oversized", bytes: rawBytes.byteLength });
        await writeReply("552 5.3.4 Message size exceeds fixed maximum message size");
        return;
      }
      if (outcomes.some((outcome) => outcome.status === "accepted")) {
        await writeReply("250 2.0.0 OK accepted");
        return;
      }
      const firstReason = sanitizeReason(outcomes[0]?.reason, "Message rejected");
      log({ event: "smtp-message-rejected", reason: firstReason });
      await writeReply(`550 5.7.1 ${firstReason}`);
    };

    const handleCommand = async (rawLine) => {
      const space = rawLine.indexOf(" ");
      const verb = (space < 0 ? rawLine : rawLine.slice(0, space)).toUpperCase();
      const args = space < 0 ? "" : rawLine.slice(space + 1);

      if (verb === "EHLO") {
        resetTransaction();
        const extensions = [
          `250-${safeHostname}`,
          `250-SIZE ${String(maxBytes)}`,
          "250-8BITMIME",
          ...(tlsConfig && !isTls ? ["250-STARTTLS"] : []),
          "250 SMTPUTF8",
        ];
        await writeReply(extensions.join("\r\n"));
        return;
      }
      if (verb === "HELO") {
        resetTransaction();
        await writeReply(`250 ${safeHostname}`);
        return;
      }
      if (verb === "STARTTLS") {
        if (!tlsConfig) {
          await writeReply("454 4.7.0 TLS not available");
          return;
        }
        if (isTls) {
          await writeReply("503 5.5.1 TLS already active");
          return;
        }
        try {
          await upgradeToTls();
        } catch {
          closeSession();
        }
        return;
      }
      if (verb === "RSET") {
        resetTransaction();
        await writeReply("250 2.0.0 OK");
        return;
      }
      if (verb === "NOOP") {
        await writeReply("250 2.0.0 OK");
        return;
      }
      if (verb === "QUIT") {
        closeSession("221 2.0.0 Bye");
        return;
      }
      if (verb === "MAIL") {
        if (requireTls && !isTls) {
          await writeReply("530 5.7.0 Must issue a STARTTLS command first");
          return;
        }
        if (mailFrom !== null) {
          await writeReply("503 5.5.1 MAIL already specified");
          return;
        }
        const parsed = parseMailFrom(args);
        if (!parsed.ok) {
          await writeReply(parsed.reply);
          return;
        }
        if (parsed.declaredSize !== null && parsed.declaredSize > maxBytes) {
          log({
            event: "smtp-declared-size-rejected",
            declaredSize: parsed.declaredSize,
            maxBytes,
          });
          await writeReply("552 5.3.4 Message size exceeds fixed maximum message size");
          return;
        }
        mailFrom = parsed.address;
        rcptTo = [];
        await writeReply("250 2.1.0 OK");
        return;
      }
      if (verb === "RCPT") {
        if (mailFrom === null) {
          await writeReply("503 5.5.1 Need MAIL command");
          return;
        }
        if (rcptTo.length >= maxRecipients) {
          await writeReply("452 4.5.3 Too many recipients");
          return;
        }
        const parsed = parseRcptTo(args);
        if (!parsed.ok) {
          await writeReply(parsed.reply);
          return;
        }
        rcptTo.push(parsed.address);
        await writeReply("250 2.1.5 OK");
        return;
      }
      if (verb === "DATA") {
        if (mailFrom === null || rcptTo.length === 0) {
          await writeReply("503 5.5.1 Need MAIL and RCPT commands");
          return;
        }
        mode = "data";
        dataAccumulator.reset();
        dataOversized = false;
        oversizedDrained = 0;
        await writeReply("354 End data with <CR><LF>.<CR><LF>");
        return;
      }

      errorCount += 1;
      if (errorCount >= maxErrorsPerConnection) {
        closeSession("421 4.7.0 Too many errors");
        return;
      }
      await writeReply("502 5.5.2 Command not recognized");
    };

    const drain = async () => {
      processing = true;
      socket.pause();
      try {
        while (!closed) {
          if (mode === "command") {
            const crlfIndex = buffer.indexOf(CRLF);
            if (crlfIndex < 0) {
              if (buffer.byteLength > MAX_SMTP_COMMAND_LINE_BYTES) {
                closeSession("500 5.5.2 Command line too long");
                return;
              }
              break;
            }
            if (crlfIndex > MAX_SMTP_COMMAND_LINE_BYTES) {
              closeSession("500 5.5.2 Command line too long");
              return;
            }
            const rawLine = buffer.subarray(0, crlfIndex).toString("latin1");
            buffer = buffer.subarray(crlfIndex + 2);
            commandCount += 1;
            if (commandCount > maxCommandsPerConnection) {
              closeSession("421 4.7.0 Too many commands");
              return;
            }
            await handleCommand(rawLine);
          } else {
            let needMoreData = false;
            let offset = 0;
            while (!closed && mode === "data") {
              const crlfIndex = buffer.indexOf(CRLF, offset);
              if (crlfIndex < 0) {
                if (offset > 0) {
                  buffer = offset === buffer.byteLength ? Buffer.alloc(0) : buffer.subarray(offset);
                  offset = 0;
                }
                if (!dataOversized && dataAccumulator.byteLength + buffer.byteLength > maxBytes) {
                  dataOversized = true;
                  dataAccumulator.reset();
                  oversizedDrained = buffer.byteLength;
                  buffer = buffer.subarray(Math.max(0, buffer.byteLength - 4));
                  if (oversizedDrained > OVERSIZED_DRAIN_CEILING) {
                    closeSession("552 5.3.4 Message size exceeds fixed maximum message size");
                    return;
                  }
                } else if (dataOversized && buffer.byteLength > 4) {
                  oversizedDrained += buffer.byteLength - 4;
                  buffer = buffer.subarray(buffer.byteLength - 4);
                  if (oversizedDrained > OVERSIZED_DRAIN_CEILING) {
                    closeSession("552 5.3.4 Message size exceeds fixed maximum message size");
                    return;
                  }
                }
                needMoreData = true;
                break;
              }

              const lineStart = offset;
              const lineLen = crlfIndex - lineStart;
              offset = crlfIndex + 2;

              if (lineLen === 1 && buffer[lineStart] === 0x2e) {
                buffer = offset === buffer.byteLength ? Buffer.alloc(0) : buffer.subarray(offset);
                offset = 0;
                mode = "command";
                if (dataOversized) {
                  log({ event: "smtp-stream-size-rejected", maxBytes });
                  await writeReply("552 5.3.4 Message size exceeds fixed maximum message size");
                } else {
                  const rawBytes = dataAccumulator.toBuffer();
                  dataAccumulator.reset();
                  await deliverMessage(rawBytes);
                }
                resetTransaction();
                break;
              }

              const unstuffedStart =
                lineLen > 0 && buffer[lineStart] === 0x2e ? lineStart + 1 : lineStart;
              const unstuffedLen = crlfIndex - unstuffedStart;
              const lineBytes = unstuffedLen + 2;
              if (dataOversized) {
                oversizedDrained += lineBytes;
                if (oversizedDrained > OVERSIZED_DRAIN_CEILING) {
                  closeSession("552 5.3.4 Message size exceeds fixed maximum message size");
                  return;
                }
              } else if (dataAccumulator.byteLength + lineBytes > maxBytes) {
                dataOversized = true;
                dataAccumulator.reset();
                oversizedDrained = lineBytes;
                if (oversizedDrained > OVERSIZED_DRAIN_CEILING) {
                  closeSession("552 5.3.4 Message size exceeds fixed maximum message size");
                  return;
                }
              } else {
                if (unstuffedLen > 0) {
                  dataAccumulator.appendSlice(buffer, unstuffedStart, crlfIndex);
                }
                dataAccumulator.appendCrlf();
              }
            }
            if (needMoreData) break;
          }
        }
      } finally {
        processing = false;
        if (!closed && !socket.destroyed) {
          socket.resume();
        }
      }
    };

    attachSocket(socket);
    void writeReply(`220 ${safeHostname} ESMTP TrustHeader`);
  });

  return {
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      return {
        host: typeof address === "object" && address ? address.address : host,
        port: typeof address === "object" && address ? address.port : port,
      };
    },
    async close() {
      for (const active of activeSockets) {
        active.destroy();
      }
      activeSockets.clear();
      for (const closing of closingSockets) {
        closing.destroy();
      }
      closingSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
