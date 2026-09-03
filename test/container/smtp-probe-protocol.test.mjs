import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  evaluateTlsaRecords,
  parseSmtpReply,
  smtpCommandSequence,
} from "../../container/smtp-probe/protocol.mjs";

test("the fixed SMTP transcript contains only EHLO and STARTTLS", () => {
  assert.deepEqual(smtpCommandSequence("probe.example.invalid"), [
    "EHLO probe.example.invalid\r\n",
    "STARTTLS\r\n",
  ]);
});

test("bounded SMTP reply parsing accepts multiline replies and rejects excess", () => {
  assert.deepEqual(parseSmtpReply(["250-mx.example", "250 STARTTLS"]), {
    code: 250,
    lines: ["mx.example", "STARTTLS"],
  });
  assert.throws(() => parseSmtpReply([`250 ${"x".repeat(4097)}`]), /too large/);
  assert.throws(() => parseSmtpReply(Array.from({ length: 65 }, () => "250-more")), /too many/);
});

test("DANE-EE matches only the leaf and ignores hostname validity", () => {
  const leaf = certificate("leaf", "leaf-spki");
  const issuer = certificate("issuer", "issuer-spki");
  const records = [
    record(3, 1, 1, digest("sha256", leaf.spki)),
    record(3, 0, 1, digest("sha256", issuer.raw)),
  ];
  assert.deepEqual(evaluateTlsaRecords(records, [leaf, issuer], false), {
    status: "matched",
    matchedRecordIndexes: [0],
  });
});

test("DANE-TA requires reference-name validation and a presented matching anchor", () => {
  const leaf = certificate("leaf", "leaf-spki");
  const issuer = certificate("issuer", "issuer-spki");
  const records = [record(2, 0, 1, digest("sha256", issuer.raw))];
  assert.deepEqual(evaluateTlsaRecords(records, [leaf, issuer], false), {
    status: "not-matched",
    matchedRecordIndexes: [],
  });
  assert.deepEqual(evaluateTlsaRecords(records, [leaf, issuer], true), {
    status: "matched",
    matchedRecordIndexes: [0],
  });
  assert.deepEqual(
    evaluateTlsaRecords(records, [leaf, { ...issuer, chainToHereValidated: false }], true),
    { status: "not-matched", matchedRecordIndexes: [] },
  );
});

test("PKIX usages 0 and 1 never produce an inferred DANE match", () => {
  const leaf = certificate("leaf", "leaf-spki");
  const associationData = digest("sha256", leaf.spki);
  assert.deepEqual(
    evaluateTlsaRecords(
      [record(0, 1, 1, associationData), record(1, 1, 1, associationData)],
      [leaf],
      true,
    ),
    { status: "not-evaluated", matchedRecordIndexes: [] },
  );
});

function certificate(raw, spki) {
  return { raw: Buffer.from(raw), spki: Buffer.from(spki), chainToHereValidated: true };
}

function record(usage, selector, matchingType, associationData) {
  return { usage, selector, matchingType, associationData };
}

function digest(algorithm, value) {
  return createHash(algorithm).update(value).digest("hex");
}
