#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { routeInventory, routeKey } from "./route-inventory.mjs";

const evidencePath = process.argv[2];
if (evidencePath === undefined) {
  throw new Error("Usage: node verify-evidence.mjs <evidence.json>");
}

const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
assert.match(evidence.runPrefix, /^wave17-d2-[0-9]{14}$/u);
assert.notEqual(evidence.tenants?.a, evidence.tenants?.b);
assert.equal(evidence.productionBindingsUsed, false);

assert.equal(
  evidence.routes.length,
  routeInventory.length,
  "evidence must contain every route exactly once",
);
const results = new Map(evidence.routes.map((result) => [result.key, result]));
assert.equal(results.size, routeInventory.length, "evidence must contain every route exactly once");

for (const route of routeInventory) {
  const key = routeKey(route);
  const result = results.get(key);
  assert.ok(result, `missing route evidence: ${key}`);
  if (route.probe === "blocked-contract") {
    assert.equal(result.outcome, "parked", `${key} must remain parked at its frozen boundary`);
    assert.equal(result.reason, route.blockedReason, `${key} parked reason drifted`);
    continue;
  }
  assert.equal(result.outcome, "executed", `${key} was not executed`);
  assert.ok(
    route.expectedStatuses.includes(result.status),
    `${key} returned unexpected HTTP ${result.status}`,
  );
  assert.deepEqual(result.disclosedForeignMarkers, [], `${key} disclosed a tenant-B marker`);
  if (route.probe === "tenant-collection") {
    assert.equal(result.foreignMarkerCount, 0, `${key} included a tenant-B marker`);
  }
}

for (const surface of ["d1", "r2", "queue", "businessDurableObjects"]) {
  assert.equal(
    evidence.snapshots?.before?.[surface],
    evidence.snapshots?.after?.[surface],
    `${surface} changed during foreign mutation probes`,
  );
}

for (const kind of ["workers", "d1", "r2", "queues", "durableObjectScripts"]) {
  assert.deepEqual(evidence.teardown?.remaining?.[kind], [], `${kind} teardown is incomplete`);
}

console.log(
  JSON.stringify({
    runPrefix: evidence.runPrefix,
    routeCount: routeInventory.length,
    executed: evidence.routes.filter((result) => result.outcome === "executed").length,
    parked: evidence.routes.filter((result) => result.outcome === "parked").length,
    teardown: "verified-absent",
  }),
);
