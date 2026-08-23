import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import PostalMime from "../src/postal-mime.js";

const require = createRequire(import.meta.url);
const PostalMimeCjs = require("../dist/postal-mime.cjs");

class AllocationLimitError extends Error {
  constructor(dimension, attempted) {
    super(`${dimension} allocation ${attempted} rejected`);
    this.dimension = dimension;
    this.attempted = attempted;
  }
}

function limitedGuard(maximums) {
  const counts = new Map();
  const events = [];
  const guard = (dimension) => {
    const attempted = (counts.get(dimension) || 0) + 1;
    counts.set(dimension, attempted);
    events.push({ dimension, attempted });
    if (attempted > (maximums[dimension] ?? Number.POSITIVE_INFINITY)) {
      throw new AllocationLimitError(dimension, attempted);
    }
  };
  return { guard, counts, events };
}

function multipart(parts) {
  const body = parts
    .map(
      (_, index) =>
        `--boundary\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="${index}.bin"\r\n\r\n${index}\r\n`,
    )
    .join("");
  return `Content-Type: multipart/mixed; boundary=boundary\r\n\r\n${body}--boundary--\r\n`;
}

function countNodes(node) {
  return 1 + node.childNodes.reduce((sum, child) => sum + countNodes(child), 0);
}

test("mimeParts allows N and rejects N+1 before constructing the rejected node", async () => {
  const acceptedBudget = limitedGuard({ mimeParts: 3 });
  const accepted = new PostalMime({ allocationGuard: acceptedBudget.guard });
  await accepted.parse(multipart([0, 1]));
  assert.equal(countNodes(accepted.root), 3);
  assert.equal(acceptedBudget.counts.get("mimeParts"), 3);

  const rejectedBudget = limitedGuard({ mimeParts: 3 });
  const rejected = new PostalMime({ allocationGuard: rejectedBudget.guard });
  await assert.rejects(rejected.parse(multipart([0, 1, 2])), {
    name: "Error",
    dimension: "mimeParts",
    attempted: 4,
  });
  assert.equal(countNodes(rejected.root), 3);
});

test("mimeHeaders allows N and rejects N+1 before decoding or retaining the rejected header", async () => {
  const acceptedBudget = limitedGuard({ mimeHeaders: 2 });
  const accepted = new PostalMime({ allocationGuard: acceptedBudget.guard });
  await accepted.parse("From: sender@example.test\r\nSubject: accepted\r\n\r\nbody");
  assert.equal(accepted.root.headerLines.length, 2);
  assert.equal(acceptedBudget.counts.get("mimeHeaders"), 2);

  const rejectedBudget = limitedGuard({ mimeHeaders: 2 });
  const rejected = new PostalMime({ allocationGuard: rejectedBudget.guard });
  await assert.rejects(
    rejected.parse("From: sender@example.test\r\nSubject: accepted\r\nX-Rejected: no\r\n\r\nbody"),
    { name: "Error", dimension: "mimeHeaders", attempted: 3 },
  );
  assert.deepEqual(rejected.root.headerLines, ["From: sender@example.test", "Subject: accepted"]);
});

test("mimeAttachments allows N and rejects N+1 before constructing or pushing the rejected result", async () => {
  const acceptedBudget = limitedGuard({ mimeAttachments: 2 });
  const accepted = new PostalMime({ allocationGuard: acceptedBudget.guard });
  await accepted.parse(multipart([0, 1]));
  assert.equal(accepted.attachments.length, 2);
  assert.equal(acceptedBudget.counts.get("mimeAttachments"), 2);

  const rejectedBudget = limitedGuard({ mimeAttachments: 2 });
  const rejected = new PostalMime({ allocationGuard: rejectedBudget.guard });
  await assert.rejects(rejected.parse(multipart([0, 1, 2])), {
    name: "Error",
    dimension: "mimeAttachments",
    attempted: 3,
  });
  assert.equal(rejected.attachments.length, 2);
});

test("nested message/rfc822 parsers synchronously share the parent allocation guard", async () => {
  const budget = limitedGuard({ mimeParts: 1 });
  const parser = new PostalMime({ allocationGuard: budget.guard });
  const nested = [
    "Content-Type: message/rfc822",
    "",
    "Content-Type: text/plain",
    "",
    "nested body",
  ].join("\r\n");

  await assert.rejects(parser.parse(nested), {
    name: "Error",
    dimension: "mimeParts",
    attempted: 2,
  });
  assert.equal(countNodes(parser.root), 1);
  assert.deepEqual(
    budget.events.filter((event) => event.dimension === "mimeParts"),
    [
      { dimension: "mimeParts", attempted: 1 },
      { dimension: "mimeParts", attempted: 2 },
    ],
  );
});

test("parsing without an allocation guard preserves the existing API", async () => {
  const message = await PostalMime.parse("Subject: unchanged\r\n\r\nbody");
  assert.equal(message.subject, "unchanged");
  assert.equal(message.text, "body\n");
  assert.deepEqual(message.attachments, []);
});

test("the CommonJS export carries the same pre-allocation guard API", async () => {
  const budget = limitedGuard({ mimeHeaders: 1 });
  const parser = new PostalMimeCjs({ allocationGuard: budget.guard });
  await assert.rejects(parser.parse("Subject: accepted\r\nX-Rejected: no\r\n\r\nbody"), {
    name: "Error",
    dimension: "mimeHeaders",
    attempted: 2,
  });
  assert.deepEqual(parser.root.headerLines, ["Subject: accepted"]);

  const message = await PostalMimeCjs.parse("Subject: unchanged\r\n\r\nbody");
  assert.equal(message.subject, "unchanged");
});
