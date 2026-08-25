import processor, { TenantCoordinator } from "../../src/workers/processor";
import { localSeedResolverResponse } from "./local-seed-resolver";

export { TenantCoordinator };

const platformFetch = globalThis.fetch.bind(globalThis);

// The local processor uses reserved synthetic endpoints so scheduled proof does
// not depend on public RDAP or DNS availability. Every other request keeps the
// platform fetch path unchanged.
globalThis.fetch = (input, init) => {
  const url = requestUrl(input);
  if (url !== null) {
    const resolver = localResolverResponse(url);
    if (resolver !== null) return Promise.resolve(resolver);
    const rdap = localRdapResponse(url);
    if (rdap !== null) return Promise.resolve(rdap);
  }
  return platformFetch(input, init);
};

function requestUrl(input: RequestInfo | URL): URL | null {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return new URL(input.href);
    return new URL(input.url);
  } catch {
    return null;
  }
}

function localResolverResponse(url: URL): Response | null {
  if (
    url.pathname !== "/dns-query" ||
    !["resolver-primary.invalid", "resolver-secondary.invalid"].includes(url.hostname)
  ) {
    return null;
  }
  const localUrl = new URL("http://localhost:8791/dns-query");
  localUrl.search = url.search;
  const name = (url.searchParams.get("name") ?? "").toLowerCase().replace(/\.$/u, "");
  if (name === "_spf.unused.example.invalid" && url.searchParams.get("type") === "TXT") {
    return Response.json(
      {
        Status: 3,
        Question: [{ name, type: 16 }],
      },
      { headers: { "cache-control": "no-store", "content-type": "application/dns-json" } },
    );
  }
  return localSeedResolverResponse(localUrl);
}

function localRdapResponse(url: URL): Response | null {
  if (url.hostname === "data.iana.org" && url.pathname === "/rdap/dns.json") {
    return Response.json({
      services: [[["invalid"], ["https://rdap.example.invalid/"]]],
    });
  }
  if (url.hostname !== "rdap.example.invalid" || !url.pathname.startsWith("/domain/")) {
    return null;
  }
  return Response.json({
    objectClassName: "domain",
    status: ["client transfer prohibited", "server update prohibited"],
    events: [{ eventAction: "expiration", eventDate: "2027-01-01T00:00:00Z" }],
    nameservers: [{ ldhName: "ns1.example.invalid" }, { ldhName: "ns2.example.invalid" }],
    entities: [{ handle: "synthetic-registrant", roles: ["registrant"] }],
    secureDNS: { delegationSigned: true },
  });
}

export default processor;
