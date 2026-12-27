// Renders the workerd (Cap'n Proto) configuration for the experimental Docker Compose flavour.
// Variables, limits, queue settings and schedules come from wrangler.jsonc (through the build
// manifest), so the self-hosted services run with the same bounds as the Cloudflare deployment.

export const PORTS = Object.freeze({ app: 8787, public: 8788, intake: 8789 });
export const SERVICES = Object.freeze(["ingest", "processor", "app", "public"]);

/** wrangler.jsonc bindings deliberately left unbound here. The product treats each as absent. */
export const UNBOUND = Object.freeze({
  ingest: ["TELEMETRY_SUBJECT_KEY_SECRET_STORE", "OTLP_EXPORT_AUTHORIZATION_STORE"],
  processor: [
    "EMAIL",
    "PENDING_CHANGE_DETECTOR",
    "SMTP_PROBE",
    "RELEASE_PROOF_STATE",
    "TELEMETRY_SUBJECT_KEY_SECRET_STORE",
    "WEBHOOK_SIGNING_SECRET_STORE",
    "ALERT_CHANNEL_APPROVED_HOSTS_STORE",
    "BLOCKLIST_DQS_KEY_STORE",
    "SMTP_PROBE_SIGNING_IDENTITIES_STORE",
    "OTLP_EXPORT_AUTHORIZATION_STORE",
  ],
  app: [
    "EMAIL",
    "PENDING_CHANGES_WORKFLOW",
    "REPORT_AUTH_DNS",
    "ACCESS_TEAM_DOMAIN_STORE",
    "ACCESS_POLICY_AUD_STORE",
    "WEBHOOK_SIGNING_SECRET_STORE",
    "ALERT_CHANNEL_APPROVED_HOSTS_STORE",
    "OTLP_EXPORT_AUTHORIZATION_STORE",
  ],
  public: [
    "CHAT_PRODUCT",
    "CHAT_THREAD_STATE",
    "RELEASE_PROOF_STATE",
    "OTLP_EXPORT_AUTHORIZATION_STORE",
  ],
});

// Cloudflare deployment values that must never leak into a self-hosted instance.
const DROPPED_VARS = ["OTLP_EXPORT_ENDPOINT", "PUBLIC_HOSTED_ASSET_ORIGIN", "APPLICATION_BASE_URL"];

const DURABLE_OBJECTS = {
  ingest: ["InboundAdmissionState", "PreQueueDurableInbox", "InboundExtractionCounterState"],
  processor: ["TenantCoordinator"],
  app: ["AuthenticatedApiRateLimiter", "MtaStsPublicationCoordinator"],
  public: [],
};

export function capnpText(value) {
  let out = '"';
  for (const byte of new TextEncoder().encode(value)) {
    if (byte === 0x22 || byte === 0x5c) out += `\\${String.fromCharCode(byte)}`;
    else if (byte >= 0x20 && byte < 0x7f) out += String.fromCharCode(byte);
    else out += `\\x${byte.toString(16).padStart(2, "0")}`;
  }
  return `${out}"`;
}

const binding = (name, body) => `(name = ${capnpText(name)}, ${body})`;
const list = (items) => `[${items.join(",\n      ")}]`;
const designator = (service, props, entrypoint) =>
  `(name = ${capnpText(service)}${entrypoint ? `, entrypoint = ${capnpText(entrypoint)}` : ""}${
    props ? `, props = (json = ${capnpText(JSON.stringify(props))})` : ""
  })`;
const disk = (name, path) =>
  `(name = ${capnpText(name)}, disk = (path = ${capnpText(path)}, writable = true))`;

const d1Binding = binding(
  "DB",
  `wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = ${designator("d1", { database: "trustheader" })})])`,
);

function bundledWorker(name, { bindings = [], durableClass, flags = [] } = {}) {
  const storage = durableClass
    ? `, durableObjectNamespaces = [(className = ${capnpText(durableClass)}, uniqueKey = ${capnpText(durableClass)}, enableSql = true)], durableObjectStorage = (localDisk = ${capnpText(`${name}-disk`)})`
    : "";
  return `(name = ${capnpText(name)}, worker = (modules = [(name = "${name}.js", bundled = "/workerd/${name}.js")], compatibilityDate = "2026-01-01", compatibilityFlags = ${list(flags.map(capnpText))}, bindings = ${list(bindings)}${storage}))`;
}

const d1Services = (dataDirectory) => [
  bundledWorker("d1", {
    durableClass: "D1Database",
    bindings: [binding("DATABASE", 'durableObjectNamespace = "D1Database"')],
  }),
  disk("d1-disk", `${dataDirectory}/d1`),
];

/** Directories the disk services need before workerd starts. */
export const stateDirectories = (dataDirectory) =>
  ["d1", "do", "kv/blobs", "r2", "queues", "cron"].map((part) => `${dataDirectory}/${part}`);

const OPEN_BOOTSTRAP_VALUES = new Set(["true", "1"]);
const ACCESS_AUTH_VARS = ["ACCESS_TEAM_DOMAIN", "ACCESS_POLICY_AUD"];
const OIDC_REQUIRED_VARS = ["OIDC_ISSUER", "OIDC_AUDIENCE", "OIDC_JWKS_URI"];
const OIDC_AUTH_VARS = [...OIDC_REQUIRED_VARS, "OIDC_JWT_HEADER"];

function hasEnvValue(env, name) {
  return Boolean(env[name]?.trim());
}

function hasConfiguredAdmins(value) {
  return typeof value === "string" && value.split(",").some((identity) => identity.trim() !== "");
}

function isOpenBootstrapEnabled(env) {
  return OPEN_BOOTSTRAP_VALUES.has(env.ALLOW_OPEN_BOOTSTRAP?.trim().toLowerCase() ?? "");
}

export function requireEnvironment(env, { warn = console.warn } = {}) {
  const hasAccess = ACCESS_AUTH_VARS.some((name) => hasEnvValue(env, name));
  const hasOidc = OIDC_AUTH_VARS.some((name) => hasEnvValue(env, name));
  if (hasAccess && hasOidc) {
    throw new Error(
      "Configure either Cloudflare Access (ACCESS_TEAM_DOMAIN, ACCESS_POLICY_AUD) or generic OIDC (OIDC_ISSUER, OIDC_AUDIENCE, OIDC_JWKS_URI), not both.",
    );
  }
  const authVars = hasOidc ? OIDC_REQUIRED_VARS : ACCESS_AUTH_VARS;
  const missing = ["REPORTING_DOMAIN", ...authVars, "INTAKE_TOKEN", "APPLICATION_BASE_URL"].filter(
    (name) => !hasEnvValue(env, name),
  );
  if (missing.length > 0) throw new Error(`Set ${missing.join(", ")} before starting.`);
  // The processor builds alert and export links from this and fails its schedule without HTTPS.
  if (!env.APPLICATION_BASE_URL.trim().startsWith("https://"))
    throw new Error("APPLICATION_BASE_URL must be an https:// origin.");
  if (hasOidc) {
    if (!env.OIDC_ISSUER.trim().startsWith("https://"))
      throw new Error("OIDC_ISSUER must be an https:// URL.");
    if (!env.OIDC_JWKS_URI.trim().startsWith("https://"))
      throw new Error("OIDC_JWKS_URI must be an https:// URL.");
  }
  if (!hasConfiguredAdmins(env.ACCESS_ADMIN_IDENTITIES)) {
    if (!isOpenBootstrapEnabled(env)) {
      throw new Error(
        "Set ACCESS_ADMIN_IDENTITIES to at least one comma-separated Access identity before starting, or set ALLOW_OPEN_BOOTSTRAP=true to start in open bootstrap mode.",
      );
    }
    warn(
      "WARNING: ALLOW_OPEN_BOOTSTRAP is enabled with no ACCESS_ADMIN_IDENTITIES configured; every signed-in Access identity resolves to admin until a role assignment is stored or ACCESS_ADMIN_IDENTITIES is set.",
    );
  }
}

function isSmtpEnabled(env) {
  return OPEN_BOOTSTRAP_VALUES.has(env.SMTP_ENABLED?.trim().toLowerCase() ?? "");
}

function textBindings(manifest, service, env, { allowResolverOverride = false } = {}) {
  const vars = { ...manifest.services[service].vars };
  for (const name of DROPPED_VARS) delete vars[name];
  vars.TELEMETRY_SERVICE_NAME = `trustheader-selfhost-${service}`;
  vars.REPORTING_DOMAIN = env.REPORTING_DOMAIN.trim();
  if ("NOTIFICATION_FROM_ADDRESS" in vars)
    vars.NOTIFICATION_FROM_ADDRESS = `alerts@${vars.REPORTING_DOMAIN}`;
  // The blocklist provider key comes from Secrets Store, which is not bound here.
  if ("BLOCKLIST_ENABLED" in vars) vars.BLOCKLIST_ENABLED = "false";
  if (service === "ingest") {
    if (env.IMAP_HOST?.trim()) vars.MAILBOX_POLLING_ENABLED = "true";
    if (isSmtpEnabled(env)) vars.SMTP_LISTENER_ENABLED = "true";
    if (env.MAX_RAW_REPORT_BYTES?.trim())
      vars.MAX_RAW_REPORT_BYTES = env.MAX_RAW_REPORT_BYTES.trim();
  }
  if (service === "app" || service === "processor") {
    vars.APPLICATION_BASE_URL = env.APPLICATION_BASE_URL.trim();
    // An empty list disables every external alert channel.
    vars.ALERT_CHANNEL_APPROVED_HOSTS = env.ALERT_CHANNEL_APPROVED_HOSTS?.trim() || "[]";
  }
  if (service === "app" && env.PUBLIC_HOSTED_ASSET_ORIGIN?.trim())
    vars.PUBLIC_HOSTED_ASSET_ORIGIN = env.PUBLIC_HOSTED_ASSET_ORIGIN.trim();
  if (allowResolverOverride && service === "app") {
    for (const key of ["DNS_RESOLVER_PRIMARY", "DNS_RESOLVER_SECONDARY"]) {
      const value = env[key]?.trim();
      if (!value) continue;
      if (!value.startsWith("https://")) {
        throw new Error(`${key} must be an https:// endpoint.`);
      }
      vars[key] = value;
    }
  }
  return Object.entries(vars).map(([name, value]) =>
    binding(name, `text = ${capnpText(String(value))}`),
  );
}

/** Secrets are read from the process environment, so they never reach the rendered file. */
function secretBindings(env, names) {
  return names
    .filter((name) => env[name]?.trim())
    .map((name) => binding(name, `fromEnvironment = ${capnpText(name)}`));
}

export function serviceBindings(manifest, service, env, options = {}) {
  const config = manifest.services[service];
  const r2 = config.r2Buckets.map(({ binding: name, bucket }) =>
    binding(name, `r2Bucket = ${designator("r2", { bucket })}`),
  );
  const queues = config.queueProducers.map(({ binding: name, queue }) =>
    binding(name, `queue = ${designator("queues", { queue })}`),
  );
  const limits = config.rateLimits.map(({ name, namespace, simple }) =>
    binding(name, `service = ${designator("ratelimit", { namespace, ...simple }, "RateLimit")}`),
  );
  const objects = (entries) =>
    entries.map(([name, className, owner]) =>
      binding(
        name,
        `durableObjectNamespace = (className = ${capnpText(className)}${owner ? `, serviceName = ${capnpText(owner)}` : ""})`,
      ),
    );
  const common = [
    d1Binding,
    ...r2,
    ...queues,
    ...limits,
    ...textBindings(manifest, service, env, options),
  ];
  const cache = binding("CACHE", `kvNamespace = ${designator("kv", { namespace: "cache" })}`);
  const analytics = binding("ANALYTICS", 'analyticsEngine = "analytics-sink"');
  switch (service) {
    case "ingest":
      return [
        ...common,
        ...objects([
          ["INBOUND_ADMISSION_STATE", "InboundAdmissionState"],
          ["DURABLE_INBOX", "PreQueueDurableInbox"],
          ["INBOUND_EXTRACTION_COUNTER", "InboundExtractionCounterState"],
        ]),
        ...secretBindings(env, ["INTAKE_TOKEN", "TELEMETRY_SUBJECT_KEY_SECRET"]),
      ];
    case "processor":
      return [
        ...common,
        cache,
        analytics,
        ...objects([["TENANT_COORDINATOR", "TenantCoordinator"]]),
        ...secretBindings(env, ["TELEMETRY_SUBJECT_KEY_SECRET", "WEBHOOK_SIGNING_SECRET"]),
      ];
    case "app":
      return [
        ...common,
        cache,
        analytics,
        binding("ASSETS", `service = ${designator("app-assets", null, "AssetWorker")}`),
        ...objects([
          ["TENANT_COORDINATOR", "TenantCoordinator", "processor"],
          ["AUTHENTICATED_API_RATE_LIMITER", "AuthenticatedApiRateLimiter"],
          ["MTA_STS_PUBLICATION_COORDINATOR", "MtaStsPublicationCoordinator"],
        ]),
        ...secretBindings(env, [
          "ACCESS_TEAM_DOMAIN",
          "ACCESS_POLICY_AUD",
          "OIDC_ISSUER",
          "OIDC_AUDIENCE",
          "OIDC_JWKS_URI",
          "OIDC_JWT_HEADER",
          ...(hasConfiguredAdmins(env.ACCESS_ADMIN_IDENTITIES) ? ["ACCESS_ADMIN_IDENTITIES"] : []),
          "WEBHOOK_SIGNING_SECRET",
        ]),
      ];
    case "public":
      return common;
    default:
      throw new Error(`Unknown service ${service}`);
  }
}

function applicationWorker(manifest, service, env, outbound, options = {}) {
  const classes = DURABLE_OBJECTS[service];
  const storage =
    classes.length === 0
      ? ""
      : `, durableObjectNamespaces = ${list(
          classes.map(
            (name) =>
              `(className = ${capnpText(name)}, uniqueKey = ${capnpText(`${service}-${name}`)}, enableSql = true)`,
          ),
        )}, durableObjectStorage = (localDisk = "do-disk")`;
  return `(name = "${service}", worker = (modules = [(name = "${service}.js", esModule = embed "${service}.js")],
    compatibilityDate = ${capnpText(manifest.compatibilityDate)},
    compatibilityFlags = ${list(manifest.compatibilityFlags.map(capnpText))},
    bindings = ${list(serviceBindings(manifest, service, env, options))}${storage}${outbound ? `, globalOutbound = ${capnpText(outbound)}` : ""}))`;
}

/** Queue runtime services shared between serve rendering and the queue-retry acceptance probe. */
export function queuesServices(consumers, dataDirectory, consumerService = "processor") {
  return [
    bundledWorker("queues", {
      durableClass: "QueueShard",
      flags: ["service_binding_extra_handlers"],
      bindings: [
        binding("SHARD", 'durableObjectNamespace = "QueueShard"'),
        binding("CONSUMERS", `json = ${capnpText(JSON.stringify(consumers))}`),
        binding(consumerService, `service = ${capnpText(consumerService)}`),
      ],
    }),
    disk("queues-disk", `${dataDirectory}/queues`),
  ];
}

const header =
  'using Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = (\n';

export function renderServeConfig(
  manifest,
  env,
  { dataDirectory, accessCa, issuerAddress, warn } = {},
) {
  requireEnvironment(env, { warn });
  const consumers = Object.fromEntries(
    manifest.consumers.map(({ queue, ...settings }) => [
      queue,
      { consumer: "processor", ...settings },
    ]),
  );
  const processor = binding("processor", 'service = "processor"');
  const services = [
    ...SERVICES.map((service) =>
      applicationWorker(manifest, service, env, service === "app" && accessCa && "app-outbound", {
        allowResolverOverride: Boolean(accessCa),
      }),
    ),
    `(name = "app-assets", assets = (path = ${capnpText(manifest.assets.directory)}, userWorker = "app", config = ${capnpText(JSON.stringify(manifest.assets.config))}))`,
    '(name = "analytics-sink", worker = (modules = [(name = "analytics-sink.js", esModule = embed "analytics-sink.js")], compatibilityDate = "2026-01-01"))',
    ...d1Services(dataDirectory),
    disk("do-disk", `${dataDirectory}/do`),
    bundledWorker("kv", {
      durableClass: "KVNamespace",
      bindings: [
        binding("SHARD", 'durableObjectNamespace = "KVNamespace"'),
        binding("BLOBS", 'service = "kv-blobs"'),
      ],
    }),
    disk("kv-disk", `${dataDirectory}/kv`),
    disk("kv-blobs", `${dataDirectory}/kv/blobs`),
    bundledWorker("r2", { bindings: [binding("BLOBS", 'service = "r2-blobs"')] }),
    '(name = "r2-blobs", bucket = (path = "r2", localDisk = "r2-disk"))',
    disk("r2-disk", dataDirectory),
    ...queuesServices(consumers, dataDirectory, "processor"),
    bundledWorker("cron", {
      durableClass: "Schedule",
      flags: ["service_binding_extra_handlers"],
      bindings: [
        binding("SCHEDULE", 'durableObjectNamespace = "Schedule"'),
        binding("CRONS", `json = ${capnpText(JSON.stringify({ processor: manifest.crons }))}`),
        processor,
      ],
    }),
    disk("cron-disk", `${dataDirectory}/cron`),
    bundledWorker("ratelimit"),
  ];
  // Only the app fetches the Access signing keys, so only it is given the extra trust.
  if (accessCa) {
    const allow = issuerAddress ? `["public", ${capnpText(`${issuerAddress}/32`)}]` : '["public"]';
    services.push(
      `(name = "app-outbound", network = (allow = ${allow}, tlsOptions = (trustBrowserCas = true, trustedCertificates = [${capnpText(accessCa)}])))`,
    );
  }
  const socket = (name, service) =>
    `(name = "${name}", address = "*:${PORTS[name]}", http = (), service = "${service}")`;
  return `${header}  services = ${list(services)},
  sockets = ${list([socket("app", "app-assets"), socket("public", "public"), socket("intake", "ingest")])}
);
`;
}

export function renderMigrateConfig({ dataDirectory }) {
  const services = [
    `(name = "migrate", worker = (modules = [(name = "migrate.js", esModule = embed "migrate.js")], compatibilityDate = "2026-01-01", bindings = ${list([d1Binding, binding("MIGRATIONS", 'json = embed "migrations.json"')])}))`,
    ...d1Services(dataDirectory),
  ];
  return `${header}  services = ${list(services)}
);
`;
}
