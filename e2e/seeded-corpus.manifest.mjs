export const seededCorpusMarkers = Object.freeze([
  Object.freeze({
    consumers: Object.freeze(["MSS-0253"]),
    path: "/api/v1/sources/192.0.2.53",
    markers: Object.freeze(["SEED-ARC-EVIDENCE", "192.0.2.53"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0254"]),
    path: "/api/v1/source-entities",
    markers: Object.freeze(["Microsoft 365", "192.0.2.54"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0255"]),
    path: "/api/v1/spf-activity?policyDomain=example.invalid&rangeDays=30",
    markers: Object.freeze([
      "include:_spf.used.example.invalid",
      "include:_spf.unused.example.invalid",
    ]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0256"]),
    path: "/api/v1/rollout",
    markers: Object.freeze(["source-entity-decision", "reject"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0259"]),
    path: "/api/v1/lockdown?policyDomain=archive.example.invalid",
    markers: Object.freeze(["archive.example.invalid", "locked", "mx-null"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0262"]),
    path: "/api/v1/setup-journey?policyDomain=example.invalid",
    markers: Object.freeze(["complete"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0262"]),
    path: "/api/v1/setup-journey?policyDomain=inactive.example.invalid",
    markers: Object.freeze(["action-needed"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0262"]),
    path: "/api/v1/setup-journey?policyDomain=waiting.example.invalid",
    markers: Object.freeze(["waiting"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0262"]),
    path: "/api/v1/setup-journey?policyDomain=unavailable.example.invalid",
    markers: Object.freeze(["unavailable"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0266"]),
    path: "/api/v1/dkim-keys?policyDomain=example.invalid",
    markers: Object.freeze(["seed-rotate", "selector.provider.example.invalid"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0290"]),
    path: "/api/v1/subdomains?policyDomain=example.invalid",
    markers: Object.freeze(["billing.example.invalid", "certificate-transparency"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0290"]),
    path: "/api/v1/subdomains?policyDomain=uncovered.invalid",
    markers: Object.freeze(["orphan.uncovered.invalid", "uncovered"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0292"]),
    path: "/api/v1/reporter-coverage?policyDomain=example.invalid",
    markers: Object.freeze(["Stopped Fictional Receiver", "stopped-reporting"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0265"]),
    path: "/api/v1/tls-policy-effectiveness?policyDomain=example.invalid",
    markers: Object.freeze(["SeedTestingB", "sts-policy-fetch-error"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0311"]),
    path: "/api/v1/incidents",
    markers: Object.freeze(["seed-spoof-burst", "192.0.2.56"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0308"]),
    path: "/api/v1/registration",
    markers: Object.freeze(["archive.example.invalid", "noObservedMail"]),
  }),
  Object.freeze({
    consumers: Object.freeze(["MSS-0321"]),
    path: "/api/v1/dependencies?policyDomain=example.invalid",
    markers: Object.freeze(["SEED-DEPENDENCY-HARD-FAILURE", "hard-failure"]),
  }),
]);
