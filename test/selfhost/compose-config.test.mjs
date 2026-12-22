import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  capnpText,
  renderServeConfig,
  SERVICES,
  serviceBindings,
  UNBOUND,
} from "../../deploy/compose/config.mjs";
import { parseJsonc } from "../../scripts/shared/jsonc.mjs";

const wrangler = parseJsonc(
  await readFile(fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url)), "utf8"),
);
// The build imports esbuild; keep this test to the shape the renderer reads.
const manifest = {
  compatibilityDate: wrangler.compatibility_date,
  compatibilityFlags: wrangler.compatibility_flags,
  services: Object.fromEntries(
    SERVICES.map((name) => {
      const env = wrangler.env[name];
      return [
        name,
        {
          vars: env.vars ?? {},
          r2Buckets: (env.r2_buckets ?? []).map((b) => ({
            binding: b.binding,
            bucket: b.bucket_name,
          })),
          queueProducers: env.queues?.producers ?? [],
          rateLimits: (env.ratelimits ?? []).map((r) => ({
            name: r.name,
            namespace: r.namespace_id,
            simple: r.simple,
          })),
        },
      ];
    }),
  ),
  consumers: [],
  crons: wrangler.env.processor.triggers.crons,
  assets: { directory: "/app/bundle/client", config: {} },
};
const environment = {
  REPORTING_DOMAIN: "reports.example.net",
  // Passed through by name only; the Worker validates it at run time.
  ACCESS_TEAM_DOMAIN: "https://team.example.com",
  ACCESS_POLICY_AUD: "a".repeat(64),
  INTAKE_TOKEN: "synthetic-intake-token",
  APPLICATION_BASE_URL: "https://app.example.com",
};

const bindingLists = [
  "d1_databases",
  "r2_buckets",
  "kv_namespaces",
  "secrets_store_secrets",
  "services",
  "workflows",
  "analytics_engine_datasets",
];
const declared = (env) => [
  ...Object.keys(env.vars ?? {}),
  ...bindingLists.flatMap((key) => (env[key] ?? []).map((b) => b.binding)),
  ...["ratelimits", "send_email"].flatMap((key) => (env[key] ?? []).map((b) => b.name)),
  ...(env.queues?.producers ?? []).map((b) => b.binding),
  ...(env.durable_objects?.bindings ?? []).map((b) => b.name),
  ...(env.assets ? [env.assets.binding] : []),
];
// Dropped or replaced on purpose; see config.mjs.
const replacedVars = ["OTLP_EXPORT_ENDPOINT", "PUBLIC_HOSTED_ASSET_ORIGIN"];

describe("self-hosted workerd configuration", () => {
  it.each(SERVICES)("binds or names as unbound every %s declaration", (service) => {
    const rendered = serviceBindings(manifest, service, environment).join("\n");
    const missing = declared(wrangler.env[service]).filter(
      (name) =>
        !rendered.includes(`(name = "${name}",`) &&
        !UNBOUND[service].includes(name) &&
        !replacedVars.includes(name),
    );

    expect(missing).toEqual([]);
  });

  it("exports no telemetry and writes no secret value into the file", () => {
    const config = renderServeConfig(manifest, environment, { dataDirectory: "/data" });

    expect(config).not.toContain("grafana");
    expect(config).not.toContain(environment.INTAKE_TOKEN);
    expect(config).not.toContain("app-outbound");
    expect(config).toContain('fromEnvironment = "INTAKE_TOKEN"');
  });

  it("gives each surface its own port and service", () => {
    const config = renderServeConfig(manifest, environment, { dataDirectory: "/data" });

    for (const [name, port, service] of [
      ["app", 8787, "app-assets"],
      ["public", 8788, "public"],
      ["intake", 8789, "ingest"],
    ])
      expect(config).toContain(
        `(name = "${name}", address = "*:${port}", http = (), service = "${service}")`,
      );
  });

  it.each([
    [{ ...environment, ACCESS_POLICY_AUD: "" }, "ACCESS_POLICY_AUD"],
    [{ ...environment, APPLICATION_BASE_URL: "http://localhost:8787" }, "https://"],
  ])("refuses to start without safe settings", (env, message) => {
    expect(() => renderServeConfig(manifest, env, { dataDirectory: "/data" })).toThrow(message);
  });

  it("cannot be broken out of a text literal", () => {
    expect(capnpText('a"b\\c\nd')).toBe('"a\\"b\\\\c\\x0ad"');
  });
});
