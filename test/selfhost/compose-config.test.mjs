import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capnpText,
  renderServeConfig,
  requireEnvironment,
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
  ACCESS_ADMIN_IDENTITIES: "admin@example.com",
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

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
    expect(config).not.toContain(environment.ACCESS_ADMIN_IDENTITIES);
    expect(config).not.toContain("app-outbound");
    expect(config).toContain('fromEnvironment = "INTAKE_TOKEN"');
    expect(config).toContain('fromEnvironment = "ACCESS_ADMIN_IDENTITIES"');
  });

  it("scopes the extra Access CA to the app with a single optional issuer address", () => {
    for (const [issuerAddress, allow] of [
      [undefined, '["public"]'],
      ["192.0.2.5", '["public", "192.0.2.5/32"]'],
    ]) {
      const config = renderServeConfig(manifest, environment, {
        dataDirectory: "/data",
        accessCa: "fixture",
        issuerAddress,
      });
      expect(config.match(/globalOutbound = "app-outbound"/g)).toHaveLength(1);
      expect(config).toContain(`name = "app-outbound", network = (allow = ${allow}, tlsOptions`);
    }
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
    [{ ...environment, ACCESS_ADMIN_IDENTITIES: undefined }, "ACCESS_ADMIN_IDENTITIES"],
    [{ ...environment, ACCESS_ADMIN_IDENTITIES: "" }, "ACCESS_ADMIN_IDENTITIES"],
    [{ ...environment, ACCESS_ADMIN_IDENTITIES: "   " }, "ACCESS_ADMIN_IDENTITIES"],
    [{ ...environment, ACCESS_ADMIN_IDENTITIES: " , , " }, "ACCESS_ADMIN_IDENTITIES"],
    [
      { ...environment, ACCESS_ADMIN_IDENTITIES: "", ALLOW_OPEN_BOOTSTRAP: "false" },
      "ACCESS_ADMIN_IDENTITIES",
    ],
    [
      { ...environment, ACCESS_ADMIN_IDENTITIES: "", ALLOW_OPEN_BOOTSTRAP: "0" },
      "ACCESS_ADMIN_IDENTITIES",
    ],
    [
      { ...environment, ACCESS_ADMIN_IDENTITIES: "", ALLOW_OPEN_BOOTSTRAP: "yes" },
      "ACCESS_ADMIN_IDENTITIES",
    ],
  ])("refuses to start without safe settings", (env, message) => {
    expect(() => requireEnvironment(env)).toThrow(message);
    expect(() => renderServeConfig(manifest, env, { dataDirectory: "/data" })).toThrow(message);
  });

  it.each([
    { ...environment, ACCESS_ADMIN_IDENTITIES: " , admin@example.com , " },
    { ...environment, ACCESS_ADMIN_IDENTITIES: "admin@example.com", ALLOW_OPEN_BOOTSTRAP: "true" },
  ])("allows startup with configured admin identities without warning", (env) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const config = renderServeConfig(manifest, env, { dataDirectory: "/data" });

    expect(config).toContain('fromEnvironment = "ACCESS_ADMIN_IDENTITIES"');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { ...environment, ACCESS_ADMIN_IDENTITIES: undefined, ALLOW_OPEN_BOOTSTRAP: "true" },
    { ...environment, ACCESS_ADMIN_IDENTITIES: "", ALLOW_OPEN_BOOTSTRAP: "1" },
    { ...environment, ACCESS_ADMIN_IDENTITIES: " , , ", ALLOW_OPEN_BOOTSTRAP: " TRUE " },
  ])("allows startup in open bootstrap mode with explicit opt-in and emits a warning", (env) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const config = renderServeConfig(manifest, env, { dataDirectory: "/data" });

    expect(config).not.toContain('fromEnvironment = "ACCESS_ADMIN_IDENTITIES"');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("ALLOW_OPEN_BOOTSTRAP");
    expect(warn.mock.calls[0]?.[0]).toContain("ACCESS_ADMIN_IDENTITIES");
  });

  it("cannot be broken out of a text literal", () => {
    expect(capnpText('a"b\\c\nd')).toBe('"a\\"b\\\\c\\x0ad"');
  });

  it("renders workerd bindings for generic OIDC without Cloudflare Access variables", () => {
    const oidcEnvironment = {
      REPORTING_DOMAIN: "reports.example.net",
      OIDC_ISSUER: "https://idp.example.com/realms/main",
      OIDC_AUDIENCE: "trustheader-app",
      OIDC_JWKS_URI: "https://idp.example.com/realms/main/protocol/openid-connect/certs",
      OIDC_JWT_HEADER: "X-Forwarded-Access-Token",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_POLICY_AUD: "",
      ACCESS_ADMIN_IDENTITIES: "admin@example.com",
      INTAKE_TOKEN: "synthetic-intake-token",
      APPLICATION_BASE_URL: "https://app.example.com",
    };

    const config = renderServeConfig(manifest, oidcEnvironment, { dataDirectory: "/data" });

    expect(config).toContain('fromEnvironment = "OIDC_ISSUER"');
    expect(config).toContain('fromEnvironment = "OIDC_AUDIENCE"');
    expect(config).toContain('fromEnvironment = "OIDC_JWKS_URI"');
    expect(config).toContain('fromEnvironment = "OIDC_JWT_HEADER"');
    expect(config).not.toContain('fromEnvironment = "ACCESS_TEAM_DOMAIN"');
    expect(config).not.toContain('fromEnvironment = "ACCESS_POLICY_AUD"');
    expect(config).not.toContain(oidcEnvironment.OIDC_ISSUER);
    expect(config).not.toContain(oidcEnvironment.OIDC_AUDIENCE);
    expect(config).not.toContain(oidcEnvironment.OIDC_JWKS_URI);
  });

  it("omits OIDC_JWT_HEADER binding when left unset in generic OIDC mode", () => {
    const oidcEnvironment = {
      REPORTING_DOMAIN: "reports.example.net",
      OIDC_ISSUER: "https://idp.example.com",
      OIDC_AUDIENCE: "trustheader-app",
      OIDC_JWKS_URI: "https://idp.example.com/.well-known/jwks.json",
      ACCESS_ADMIN_IDENTITIES: "admin@example.com",
      INTAKE_TOKEN: "synthetic-intake-token",
      APPLICATION_BASE_URL: "https://app.example.com",
    };

    const config = renderServeConfig(manifest, oidcEnvironment, { dataDirectory: "/data" });

    expect(config).toContain('fromEnvironment = "OIDC_ISSUER"');
    expect(config).toContain('fromEnvironment = "OIDC_AUDIENCE"');
    expect(config).toContain('fromEnvironment = "OIDC_JWKS_URI"');
    expect(config).not.toContain('fromEnvironment = "OIDC_JWT_HEADER"');
  });

  it.each([
    [
      {
        REPORTING_DOMAIN: "reports.example.net",
        OIDC_ISSUER: "https://idp.example.com",
        OIDC_AUDIENCE: "trustheader-app",
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
        INTAKE_TOKEN: "synthetic-intake-token",
        APPLICATION_BASE_URL: "https://app.example.com",
      },
      "OIDC_JWKS_URI",
    ],
    [
      {
        REPORTING_DOMAIN: "reports.example.net",
        OIDC_ISSUER: "http://idp.example.com",
        OIDC_AUDIENCE: "trustheader-app",
        OIDC_JWKS_URI: "https://idp.example.com/.well-known/jwks.json",
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
        INTAKE_TOKEN: "synthetic-intake-token",
        APPLICATION_BASE_URL: "https://app.example.com",
      },
      "OIDC_ISSUER",
    ],
    [
      {
        REPORTING_DOMAIN: "reports.example.net",
        OIDC_ISSUER: "https://idp.example.com",
        OIDC_AUDIENCE: "trustheader-app",
        OIDC_JWKS_URI: "http://idp.example.com/.well-known/jwks.json",
        ACCESS_ADMIN_IDENTITIES: "admin@example.com",
        INTAKE_TOKEN: "synthetic-intake-token",
        APPLICATION_BASE_URL: "https://app.example.com",
      },
      "OIDC_JWKS_URI",
    ],
    [
      {
        ...environment,
        OIDC_ISSUER: "https://idp.example.com",
        OIDC_AUDIENCE: "trustheader-app",
        OIDC_JWKS_URI: "https://idp.example.com/.well-known/jwks.json",
      },
      "not both",
    ],
  ])("refuses invalid or ambiguous OIDC startup settings", (env, message) => {
    expect(() => requireEnvironment(env)).toThrow(message);
    expect(() => renderServeConfig(manifest, env, { dataDirectory: "/data" })).toThrow(message);
  });

  it("pins workerd directly in package.json, separate from miniflare, and holds it off automerge", async () => {
    const pkg = JSON.parse(
      await readFile(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"),
    );
    const dockerfile = await readFile(
      fileURLToPath(new URL("../../deploy/compose/Dockerfile", import.meta.url)),
      "utf8",
    );
    const buildScript = await readFile(
      fileURLToPath(new URL("../../deploy/compose/build.mjs", import.meta.url)),
      "utf8",
    );
    const renovate = JSON.parse(
      await readFile(fileURLToPath(new URL("../../renovate.json", import.meta.url)), "utf8"),
    );

    expect(pkg.devDependencies.workerd).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(dockerfile).not.toContain("fromMiniflare");
    expect(dockerfile).toContain("deploy/compose/build.mjs /out/bundle /out/workerd");
    expect(buildScript).toContain('fromRoot("workerd/package.json")');
    expect(buildScript).toContain("devDependencies?.workerd");
    expect(buildScript).not.toContain('resolve("miniflare")');
    expect(buildScript).not.toContain("fromMiniflare");
    expect(
      renovate.packageRules.some(
        (rule) =>
          Array.isArray(rule.matchPackageNames) &&
          rule.matchPackageNames.includes("workerd") &&
          rule.automerge === false,
      ),
    ).toBe(true);
  });

  it("allows custom HTTPS resolver endpoints only with an acceptance CA and rejects HTTP", () => {
    const resolverEnv = {
      ...environment,
      DNS_RESOLVER_PRIMARY: "https://resolver.example.com/dns-query",
      DNS_RESOLVER_SECONDARY: "https://resolver.example.com/dns-query",
    };
    const withoutCa = renderServeConfig(manifest, resolverEnv, { dataDirectory: "/data" });
    expect(withoutCa).not.toContain("https://resolver.example.com/dns-query");

    const withCa = renderServeConfig(manifest, resolverEnv, {
      dataDirectory: "/data",
      accessCa: "fixture",
    });
    expect(withCa).toContain('text = "https://resolver.example.com/dns-query"');

    expect(() =>
      renderServeConfig(
        manifest,
        { ...environment, DNS_RESOLVER_PRIMARY: "http://127.0.0.1/dns-query" },
        { dataDirectory: "/data", accessCa: "fixture" },
      ),
    ).toThrow("https://");
  });
});
