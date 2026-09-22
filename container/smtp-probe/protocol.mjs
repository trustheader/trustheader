import { createHash, timingSafeEqual } from "node:crypto";

const MAX_REPLY_BYTES = 4096;
const MAX_REPLY_LINES = 64;

export function smtpCommandSequence(clientHelloName) {
  if (!isHostname(clientHelloName)) throw new Error("SMTP client hello name is invalid");
  return [`EHLO ${clientHelloName}\r\n`, "STARTTLS\r\n"];
}

export function parseSmtpReply(rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) throw new Error("SMTP reply is empty");
  if (rawLines.length > MAX_REPLY_LINES) throw new Error("SMTP reply has too many lines");
  const size = rawLines.reduce((total, line) => total + Buffer.byteLength(line) + 2, 0);
  if (size > MAX_REPLY_BYTES) throw new Error("SMTP reply is too large");
  let code;
  const lines = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const match = /^(\d{3})([ -])(.*)$/u.exec(rawLines[index]);
    if (match === null) throw new Error("SMTP reply is malformed");
    const currentCode = Number(match[1]);
    if (code === undefined) code = currentCode;
    if (currentCode !== code) throw new Error("SMTP reply code changed within a response");
    const final = index === rawLines.length - 1;
    if ((final && match[2] !== " ") || (!final && match[2] !== "-")) {
      throw new Error("SMTP multiline reply framing is malformed");
    }
    lines.push(match[3]);
  }
  return { code, lines };
}

export function evaluateTlsaRecords(records, certificates, hostnameMatched) {
  const applicable = records
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => record.usage === 2 || record.usage === 3);
  if (applicable.length === 0) return { status: "not-evaluated", matchedRecordIndexes: [] };
  const matchedRecordIndexes = [];
  for (const { record, index } of applicable) {
    if (record.usage === 2 && hostnameMatched !== true) continue;
    const candidates = record.usage === 3 ? certificates.slice(0, 1) : certificates;
    if (
      candidates.some(
        (certificate) =>
          (record.usage !== 2 || certificate.chainToHereValidated === true) &&
          matches(record, certificate),
      )
    )
      matchedRecordIndexes.push(index);
  }
  return {
    status: matchedRecordIndexes.length > 0 ? "matched" : "not-matched",
    matchedRecordIndexes,
  };
}

function matches(record, certificate) {
  const selected = record.selector === 0 ? certificate.raw : certificate.spki;
  if (!Buffer.isBuffer(selected)) return false;
  let candidate;
  if (record.matchingType === 0) candidate = selected;
  else if (record.matchingType === 1) candidate = createHash("sha256").update(selected).digest();
  else if (record.matchingType === 2) candidate = createHash("sha512").update(selected).digest();
  else return false;
  const expected = Buffer.from(record.associationData, "hex");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function isHostname(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu.test(value)
  );
}
