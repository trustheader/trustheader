import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript-compiler-api";
import { describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const config = ts.parseConfigFileTextToJson(
  path.join(repositoryRoot, "wrangler.jsonc"),
  readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
).config;
const workerNames = [
  "app",
  "ingest",
  "mcp",
  "processor",
  "public",
  "relay",
  "relay_control",
  "report_auth_dns",
  "smtp_probe",
];

describe("Worker observability configuration", () => {
  it("keeps logs and traces enabled with both OTLP destinations for all nine environments", () => {
    expect(Object.keys(config.env).sort()).toEqual(workerNames);
    for (const workerName of workerNames) {
      const observability = config.env[workerName].observability;
      expect(observability.logs).toEqual(
        expect.objectContaining({ enabled: true, destinations: ["grafana-logs"] }),
      );
      expect(observability.traces).toEqual(
        expect.objectContaining({ enabled: true, destinations: ["grafana-traces"] }),
      );
    }
  });
});
