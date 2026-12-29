/** @type {{path:string,label:string,load:()=>Promise<{default:import("react").ComponentType<{domain:string,pathname:string,search:string}>}>}[]} */
export const DOMAIN_SECTIONS = [
  { path: "journey", label: "Setup journey", load: () => import("./domain-journey.jsx") },
  { path: "spf-activity", label: "SPF activity", load: () => import("./domain-spf-activity.jsx") },
  { path: "dkim-keys", label: "DKIM keys", load: () => import("./domain-dkim-keys.jsx") },
  { path: "subdomains", label: "Subdomains", load: () => import("./domain-subdomains.jsx") },
  { path: "reporters", label: "Reporters", load: () => import("./domain-reporters.jsx") },
  { path: "dependencies", label: "Dependencies", load: () => import("./domain-dependencies.jsx") },
  { path: "lockdown", label: "Non-sending lockdown", load: () => import("./domain-lockdown.jsx") },
  {
    path: "tls-policy",
    label: "MTA-STS effectiveness",
    load: () => import("./domain-tls-policy.jsx"),
  },
  { path: "lookalikes", label: "Lookalikes", load: () => import("./domain-lookalikes.jsx") },
  { path: "bimi", label: "Hosted BIMI", load: () => import("./domain-bimi.jsx") },
  {
    path: "managed-records",
    label: "Managed records and rollback",
    load: () => import("./domain-managed-records.jsx"),
  },
  { path: "hosted-spf", label: "Hosted SPF", load: () => import("./domain-hosted-spf.jsx") },
  { path: "probe", label: "Authentication probe", load: () => import("./domain-probe.jsx") },
];

export const DOMAIN_SECTION_PATHS = new Set(DOMAIN_SECTIONS.map(({ path }) => path));

export const MTASTS_PROMOTION_CONTROL_ID = "mtasts-promote";

export function domainAddHref(domain) {
  return `/domains/new?domain=${encodeURIComponent(domain)}`;
}

export function domainSectionHref(domain, section = "") {
  const base = `/domains/${encodeURIComponent(domain)}`;
  return section === "" ? base : `${base}/${section}`;
}
