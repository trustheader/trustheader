import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:http";
import { connect as connectTcp } from "node:net";
import { checkServerIdentity, connect as connectTls } from "node:tls";
import { pathToFileURL } from "node:url";

import { evaluateTlsaRecords, parseSmtpReply, smtpCommandSequence } from "./protocol.mjs";

const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_SMTP_LINE_BYTES = 4096;
const MAX_QUEUED_SMTP_LINES = 65;
const MAX_QUEUED_SMTP_BYTES = 64 * 1024;

export function validateContainerInput(value) {
  if (
    !exact(value, ["request", "pinnedAddress", "maximumSeconds"]) ||
    value.maximumSeconds !== 30 ||
    !isIp(value.pinnedAddress) ||
    !validRequest(value.request)
  )
    throw new Error("Container probe input is invalid");
  return value;
}

export async function performSmtpDialogue(inputValue, channel) {
  const input = validateContainerInput(inputValue);
  const commands = smtpCommandSequence(input.request.clientHelloName);
  const greeting = await channel.readReply();
  if (greeting?.code !== 220) throw new Error("SMTP greeting was not accepted");
  channel.write(commands[0]);
  const ehlo = await channel.readReply();
  if (ehlo?.code !== 250) throw new Error("SMTP EHLO was not accepted");
  const advertised = ehlo.lines.some((line) => /^STARTTLS(?:\s|$)/iu.test(line));
  if (!advertised)
    return {
      advertised: false,
      negotiated: false,
      replyCode: ehlo.code,
      tls: null,
      tlsa: { status: "not-evaluated", matchedRecordIndexes: [] },
    };
  channel.write(commands[1]);
  const starttls = await channel.readReply();
  if (starttls?.code !== 220)
    return {
      advertised: true,
      negotiated: false,
      replyCode: starttls?.code ?? null,
      tls: null,
      tlsa: { status: "not-evaluated", matchedRecordIndexes: [] },
    };
  const tls = await channel.startTls(input.request.target.mxHost);
  return {
    advertised: true,
    negotiated: true,
    replyCode: starttls.code,
    tls,
    tlsa: evaluateTlsaRecords(input.request.tlsaRecords, tls.certificates, tls.hostnameMatched),
  };
}

export async function runProbe(inputValue) {
  const input = validateContainerInput(inputValue);
  const startedAtMilliseconds = Date.now();
  const startedAt = new Date(startedAtMilliseconds).toISOString();
  let socket;
  let deadline;
  try {
    socket = await openSocket(
      input.pinnedAddress,
      input.request.target.port,
      input.maximumSeconds * 1000,
    );
    const reader = createLineReader(socket);
    const remainingMilliseconds = Math.max(
      1,
      startedAtMilliseconds + input.maximumSeconds * 1000 - Date.now(),
    );
    deadline = setTimeout(
      () => socket?.destroy(new Error("SMTP probe total timeout")),
      remainingMilliseconds,
    );
    const channel = {
      readReply: () => readReply(reader),
      write: (value) => socket.write(value, "ascii"),
      startTls: async (hostname) => {
        reader.detach();
        const tlsSocket = await upgradeTls(socket, hostname, 10_000);
        socket = tlsSocket;
        return tlsEvidence(tlsSocket, hostname);
      },
    };
    const dialogue = await performSmtpDialogue(input, channel);
    const completedAt = new Date().toISOString();
    if (!dialogue.negotiated || dialogue.tls === null) {
      return failedResult(
        input.request,
        startedAt,
        completedAt,
        dialogue.advertised,
        dialogue.replyCode,
        dialogue.advertised ? "starttls-rejected" : "starttls-not-advertised",
      );
    }
    return {
      version: "smtp-probe.v1",
      requestId: input.request.requestId,
      target: input.request.target,
      status: "completed",
      startedAt,
      completedAt,
      starttls: {
        advertised: true,
        negotiated: true,
        replyCode: dialogue.replyCode,
        failure: null,
      },
      tls: publicTlsEvidence(dialogue.tls),
      tlsa: { ...dialogue.tlsa, dnssecValidated: true, detail: null },
      error: null,
    };
  } catch (error) {
    return failedResult(
      input.request,
      startedAt,
      new Date().toISOString(),
      false,
      null,
      error instanceof Error && /timeout/iu.test(error.message) ? "probe-timeout" : "probe-failed",
    );
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    socket?.destroy();
  }
}

export function createLineReader(socket) {
  let buffer = Buffer.alloc(0);
  const lines = [];
  let queuedBytes = 0;
  const waiters = [];
  let failure;
  const fail = (error) => {
    socket.off("data", onData);
    buffer = Buffer.alloc(0);
    lines.length = 0;
    queuedBytes = 0;
    socket.destroy();
    rejectAll(error);
  };
  const flush = () => {
    for (let index = buffer.indexOf("\r\n"); index >= 0; index = buffer.indexOf("\r\n")) {
      if (index > MAX_SMTP_LINE_BYTES) {
        fail(new Error("SMTP reply is too large"));
        return;
      }
      const line = buffer.subarray(0, index).toString("utf8");
      buffer = buffer.subarray(index + 2);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
      else {
        const bytes = index + 2;
        if (lines.length >= MAX_QUEUED_SMTP_LINES || queuedBytes + bytes > MAX_QUEUED_SMTP_BYTES) {
          fail(new Error("SMTP reply is too large"));
          return;
        }
        lines.push({ line, bytes });
        queuedBytes += bytes;
      }
    }
    if (buffer.byteLength > MAX_SMTP_LINE_BYTES) fail(new Error("SMTP reply is too large"));
  };
  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    flush();
  };
  const rejectAll = (error) => {
    if (failure !== undefined) return;
    failure = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  };
  const onError = (error) => rejectAll(error);
  const onClose = () => rejectAll(new Error("SMTP connection closed"));
  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);
  return {
    nextLine() {
      const queued = lines.shift();
      if (queued !== undefined) {
        queuedBytes -= queued.bytes;
        return Promise.resolve(queued.line);
      }
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    detach() {
      if (buffer.byteLength !== 0 || lines.length !== 0) {
        const error = new Error("SMTP STARTTLS reply has unexpected plaintext");
        fail(error);
        throw error;
      }
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    },
  };
}

async function readReply(reader) {
  const lines = [];
  for (let index = 0; index < 65; index += 1) {
    const line = await reader.nextLine();
    lines.push(line);
    if (/^\d{3} /u.test(line)) return parseSmtpReply(lines);
  }
  throw new Error("SMTP reply has too many lines");
}

function openSocket(host, port, timeout) {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host, port });
    socket.setTimeout(timeout, () => socket.destroy(new Error("SMTP probe timeout")));
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function upgradeTls(socket, hostname, timeout) {
  return new Promise((resolve, reject) => {
    const secured = connectTls({ socket, servername: hostname, rejectUnauthorized: false });
    secured.setTimeout(timeout, () => secured.destroy(new Error("SMTP TLS timeout")));
    secured.once("secureConnect", () => resolve(secured));
    secured.once("error", reject);
  });
}

function tlsEvidence(socket, hostname) {
  const certificates = [];
  let current = socket.getPeerCertificate(true);
  const seen = new Set();
  while (current?.raw && certificates.length < 16) {
    const fingerprint = current.raw.toString("hex");
    if (seen.has(fingerprint)) break;
    seen.add(fingerprint);
    const x509 = new X509Certificate(current.raw);
    certificates.push({
      raw: current.raw,
      spki: Buffer.from(x509.publicKey.export({ type: "spki", format: "der" })),
      subject: x509.subject,
      issuer: x509.issuer,
      serialNumber: x509.serialNumber,
      notBefore: new Date(x509.validFrom).toISOString(),
      notAfter: new Date(x509.validTo).toISOString(),
      sha256Fingerprint: x509.fingerprint256.replaceAll(":", "").toLowerCase(),
    });
    if (current.issuerCertificate === current) break;
    current = current.issuerCertificate;
  }
  const peer = socket.getPeerCertificate();
  for (let index = 0; index < certificates.length; index += 1) {
    certificates[index].chainToHereValidated = validateChainTo(certificates, index);
  }
  return {
    version: socket.getProtocol(),
    cipher: socket.getCipher()?.name ?? null,
    hostnameMatched: checkServerIdentity(hostname, peer) === undefined,
    certificates,
  };
}

function validateChainTo(certificates, anchorIndex) {
  const now = Date.now();
  for (let index = 0; index <= anchorIndex; index += 1) {
    const certificate = new X509Certificate(certificates[index].raw);
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) < now)
      return false;
    if (index < anchorIndex) {
      const issuer = new X509Certificate(certificates[index + 1].raw);
      if (!certificate.checkIssued(issuer) || !certificate.verify(issuer.publicKey)) return false;
    }
  }
  return true;
}

function publicTlsEvidence(evidence) {
  return {
    version: evidence.version,
    cipher: evidence.cipher,
    peerNameMatched: evidence.hostnameMatched,
    peerCertificates: evidence.certificates.map((certificate, position) => ({
      position,
      subject: boundCertificateField(certificate.subject, 2048),
      issuer: boundCertificateField(certificate.issuer, 2048),
      serialNumber: boundCertificateField(certificate.serialNumber, 512),
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
      sha256Fingerprint: certificate.sha256Fingerprint,
      spkiSha256: createHash("sha256").update(certificate.spki).digest("hex"),
    })),
    leafExpiresAt: evidence.certificates[0]?.notAfter ?? null,
  };
}

export function boundCertificateField(value, maximumCharacters) {
  return value.slice(0, maximumCharacters);
}

function failedResult(request, startedAt, completedAt, advertised, replyCode, code) {
  const failure = { code, detail: "The SMTP probe could not complete.", retryable: true };
  return {
    version: "smtp-probe.v1",
    requestId: request.requestId,
    target: request.target,
    status: "failed",
    startedAt,
    completedAt,
    starttls: { advertised, negotiated: false, replyCode, failure },
    tls: {
      version: null,
      cipher: null,
      peerNameMatched: null,
      peerCertificates: [],
      leafExpiresAt: null,
    },
    tlsa: {
      status: "not-evaluated",
      dnssecValidated: true,
      matchedRecordIndexes: [],
      detail: failure.detail,
    },
    error: failure,
  };
}

function validRequest(value) {
  return (
    exact(value, ["version", "requestId", "target", "clientHelloName", "tlsaRecords"]) &&
    value.version === "smtp-probe.v1" &&
    /^[0-9a-f-]{36}$/iu.test(value.requestId) &&
    exact(value.target, ["policyDomain", "mxHost", "port"]) &&
    value.target.port === 25 &&
    isHostname(value.target.policyDomain) &&
    isHostname(value.target.mxHost) &&
    isHostname(value.clientHelloName) &&
    Array.isArray(value.tlsaRecords) &&
    value.tlsaRecords.length > 0 &&
    value.tlsaRecords.length <= 32 &&
    value.tlsaRecords.every(
      (record) =>
        exact(record, ["usage", "selector", "matchingType", "associationData"]) &&
        Number.isInteger(record.usage) &&
        record.usage >= 0 &&
        record.usage <= 3 &&
        Number.isInteger(record.selector) &&
        record.selector >= 0 &&
        record.selector <= 1 &&
        Number.isInteger(record.matchingType) &&
        record.matchingType >= 0 &&
        record.matchingType <= 2 &&
        typeof record.associationData === "string" &&
        record.associationData.length <= 16 * 1024 &&
        record.associationData.length % 2 === 0 &&
        /^[0-9a-f]+$/iu.test(record.associationData),
    )
  );
}

function exact(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
function isHostname(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu.test(value)
  );
}
function isIp(value) {
  if (typeof value !== "string") return false;
  const ipv4 = value.split(".");
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
  )
    return true;
  if (!value.includes(":") || !/^[0-9a-f:]+$/iu.test(value)) return false;
  const halves = value.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
  return (
    groups.every((part) => /^[0-9a-f]{1,4}$/iu.test(part)) &&
    (halves.length === 2 ? groups.length < 8 : groups.length === 8)
  );
}

export function createProbeServer() {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/healthz") {
      response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    if (request.method !== "POST" || request.url !== "/probe") {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readBody(request);
      const result = await runProbe(validateContainerInput(JSON.parse(body.toString("utf8"))));
      const encoded = Buffer.from(JSON.stringify(result));
      if (encoded.byteLength > MAX_RESPONSE_BYTES) throw new Error("response too large");
      response
        .writeHead(200, {
          "content-type": "application/json",
          "content-length": encoded.byteLength,
        })
        .end(encoded);
    } catch {
      response
        .writeHead(400, { "content-type": "application/json" })
        .end('{"error":"invalid-request"}');
    }
  });
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.byteLength;
    if (size > MAX_REQUEST_BYTES) throw new Error("request too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createProbeServer().listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
  // Node running as PID 1 ignores SIGTERM unless it installs a handler, and the
  // container runtime stops an idle instance only by sending SIGTERM.
  process.once("SIGTERM", () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
