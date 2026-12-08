/* global console, Response */

import assert from "node:assert/strict";

const apiUrl =
  "https://api.cloudflare.com/client/v4/accounts/00000000000000000000000000000000/d1/database/00000000-0000-4000-8000-000000000001/query";
const publicUrl = "https://proof.example.invalid/v1/tls?release-proof=v1";
const emptyD1Result = { success: true, result: [{ success: true, results: [] }] };
let now = Date.UTC(2026, 0, 1);
let issued;
let accepted = false;

// Preload only in a test child. Unexpected destinations fail without opening a connection.
Date.now = () => now;
globalThis.fetch = async (url, init) => {
  assert.equal(init.method, "POST");
  if (url === publicUrl) {
    assert.ok(issued && !accepted);
    assert.equal(JSON.parse(new TextDecoder().decode(init.body))["report-id"], issued[0]);
    assert.match(init.headers["x-release-proof"], /^[a-f0-9-]+\.[a-f0-9]{64}$/u);
    assert.equal(init.headers["x-release-proof"].split(".")[0], issued[0]);
    assert.equal(init.headers.authorization, undefined);
    accepted = true;
    console.log("Synthetic fixture: public POST accepted (201)");
    return new Response(null, { status: 201 });
  }
  assert.equal(url, apiUrl, "Unexpected network destination in synthetic fixture");
  assert.equal(init.headers.authorization, "Bearer synthetic-fixture-token");
  const { sql, params } = JSON.parse(init.body);
  if (sql.startsWith("INSERT INTO release_ingest_proof")) {
    assert.equal(issued, undefined);
    assert.equal(params.length, 6);
    issued = params;
  } else {
    assert.match(sql, /^SELECT processed_at, .*parsed_report_id/u);
    assert.ok(issued && accepted);
    assert.deepEqual(params, [...issued.slice(0, 4), issued[5]]);
    // The CLI observed the empty lookup for this attempt. Exhaust its time budget without sleeping.
    now = Number(issued[5]) + 1;
    console.log("Synthetic fixture: receipt lookup returned no rows after acceptance");
  }
  return Response.json(emptyD1Result);
};
