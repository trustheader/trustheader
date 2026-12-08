import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseJsonc } from "../../scripts/shared/jsonc.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const config = parseJsonc(
  readFileSync(path.join(repositoryRoot, "wrangler.jsonc"), "utf8"),
  "wrangler.jsonc",
);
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

const NATIVE_TRACE_WORKERS = ["relay", "relay_control"];

describe("Worker observability configuration", () => {
  it("keeps native logs on everywhere and native traces only where no in-code exporter runs", () => {
    expect(Object.keys(config.env).sort()).toEqual(workerNames);
    for (const workerName of workerNames) {
      const observability = config.env[workerName].observability;
      expect(observability.logs).toEqual(
        expect.objectContaining({ enabled: true, destinations: ["grafana-logs"] }),
      );
      const exportsInCode = config.env[workerName].vars?.OTLP_EXPORT_ENDPOINT !== undefined;
      // Workers that export in code carry deployment.environment.name there; the
      // relay Workers have no in-code exporter, so they keep the native export.
      expect(exportsInCode, workerName).toBe(!NATIVE_TRACE_WORKERS.includes(workerName));
      expect(observability.traces, workerName).toEqual(
        exportsInCode
          ? expect.objectContaining({ enabled: false })
          : expect.objectContaining({ enabled: true, destinations: ["grafana-traces"] }),
      );
    }
  });
});
