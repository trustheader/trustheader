// Names the public identifier policy may find in this repository, each readable here so
// that a reviewer can judge it. Every entry is an exact match: a subdomain, or an address
// at one of these hosts, is still reported. Never add a name that belongs to a person, a
// deployment or a monitored domain. Replace that value instead.

/** Public services, standards bodies, documentation sites and data sources. */
const PUBLIC_HOSTNAMES = [
  "api.certspotter.com",
  "api.cloudflare.com",
  "cloudflare-email.net",
  "cloudflareaccess.com",
  "creativecommons.org",
  "crt.sh",
  "data.iana.org",
  "dns.google",
  "docs.aws.amazon.com",
  "docs.trustheader.app",
  "documentation.mailgun.com",
  "eur-lex.europa.eu",
  "github.com",
  "graph.microsoft.com",
  "help.brevo.com",
  "hooks.slack.com",
  "iptoasn.com",
  "knowledge.workspace.google.com",
  "learn.microsoft.com",
  "login.botframework.com",
  "login.microsoftonline.com",
  "mailchimp.com",
  "opendatacommons.org",
  "opentelemetry.io",
  "postmarkapp.com",
  "publicsuffix.org",
  "rdap.identitydigital.services",
  "senders.yahooinc.com",
  "spamcheck.postmarkapp.com",
  "support.google.com",
  "techcommunity.microsoft.com",
  "unpkg.com",
  "workers.dev",
  "www.fastmail.help",
  "www.gnu.org",
  "www.mailerlite.com",
  "www.mozilla.org",
  "www.pcisecuritystandards.org",
  "www.spamhaus.org",
  "www.twilio.com",
  "zen.dq.spamhaus.net",
];

/** Invented names in fixtures and design mock-ups that no reserved suffix covers. */
const FIXTURE_HOSTNAMES = [
  "division.example.co.uk",
  "example-team.cloudflareaccess.com",
  "example.co.uk",
  // RFC 7208 conformance vectors.
  ...Array.from({ length: 9 }, (_, index) => `example${index + 1}.com`),
  "mail.example1.com",
  "local.cloudflareaccess.com",
  "northbeam.co.uk",
  "synthetic-team.cloudflareaccess.com",
  "team.cloudflareaccess.com",
];

/** Property reads in SQL, prose and older sources whose last label is also a real TLD. */
const PROPERTY_READS = [
  "config.name",
  "detail.health",
  "domain.health",
  "old.id",
  "r.id",
  "report.id",
  "state.data",
];

/** Published contacts of the RFC 7208 test suite, a public report sender, and upstream comments. */
const PUBLIC_ADDRESSES = [
  "julian@mehnle.net",
  "noreply-dmarc-support@google.com",
  "northbeamgroup.com@rpt.northbeam.co.uk",
  "not@found.com",
  "private-sender@example.invalid.eml",
  "scott@kitterman.com",
  "stuart@bmsi.com",
  "xxx@xxx.com",
];

// None of these is a delegated top-level domain
// (https://data.iana.org/TLD/tlds-alpha-by-domain.txt, version 2026122200), so a dotted
// name that ends in one is a property read or a file name and cannot be a public hostname.
const UNDELEGATED_LABELS = new Set([
  "access",
  "address",
  "concat",
  "detail",
  "domain",
  "eml",
  "env",
  "exec",
  "filter",
  "find",
  "from",
  "getelementbyid",
  "git",
  "gz",
  "isarray",
  "join",
  "kind",
  "length",
  "originalkey",
  "pem",
  "policydomain",
  "purgedreportids",
  "recommendation",
  "reporttype",
  "scheme",
  "splice",
  "startswith",
  "subdomain",
  "title",
  "tofixed",
  "tolowercase",
  "trim",
  "value",
  "worker",
]);

const PUBLIC_NAMES = new Map([
  ["domain-or-hostname", new Set([...PUBLIC_HOSTNAMES, ...FIXTURE_HOSTNAMES, ...PROPERTY_READS])],
  ["report-address", new Set(PUBLIC_ADDRESSES)],
  // The example address in the DNS documentation.
  ["runner-hostname", new Set(["ip-10-0-0-1"])],
  // The template placeholder, which configuration resolution refuses to deploy.
  ["tenant-id", new Set(["00000000-0000-4000-8000-000000000002"])],
]);

export function isPublicName(identifierClass, normalizedValue) {
  if (PUBLIC_NAMES.get(identifierClass)?.has(normalizedValue)) return true;
  return (
    identifierClass === "domain-or-hostname" &&
    UNDELEGATED_LABELS.has(normalizedValue.slice(normalizedValue.lastIndexOf(".") + 1))
  );
}
