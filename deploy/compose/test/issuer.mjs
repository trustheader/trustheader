// Stands in for Cloudflare Access's signing-key endpoint and a deterministic DoH resolver during
// the acceptance run only. Never shipped in the production image.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:https";

const read = (name) => readFileSync(`/issuer/${name}`);

function dnsJsonResponse(url) {
  const rawName = (url.searchParams.get("name") ?? "").trim().toLowerCase().replace(/\.$/u, "");
  const rawType = (url.searchParams.get("type") ?? "").trim().toUpperCase();
  if (rawName === "example.com" && (rawType === "MX" || rawType === "15")) {
    return {
      Status: 0,
      Question: [{ name: "example.com.", type: 15 }],
      Answer: [{ name: "example.com.", type: 15, TTL: 300, data: "10 mail.example.com." }],
    };
  }
  if (rawName === "_mta-sts.example.com" && (rawType === "TXT" || rawType === "16")) {
    const file = "/issuer/mta-sts-txt.txt";
    const value = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
    if (value !== "") {
      return {
        Status: 0,
        Question: [{ name: "_mta-sts.example.com.", type: 16 }],
        Answer: [{ name: "_mta-sts.example.com.", type: 16, TTL: 300, data: value }],
      };
    }
  }
  return { Status: 3, Question: [{ name: `${rawName}.`, type: rawType === "MX" ? 15 : 16 }] };
}

const server = createServer(
  { key: read("server.key"), cert: read("server.crt") },
  (request, response) => {
    const url = new URL(request.url ?? "/", "https://trustheader-acceptance.cloudflareaccess.com");
    if (url.pathname === "/cdn-cgi/access/certs") {
      response.writeHead(200, { "content-type": "application/json" }).end(read("jwks.json"));
      return;
    }
    if (url.pathname === "/dns-query") {
      response
        .writeHead(200, { "content-type": "application/dns-json" })
        .end(JSON.stringify(dnsJsonResponse(url)));
      return;
    }
    response.writeHead(404).end();
  },
);

server.on("error", (error) => {
  console.error("issuer server error:", error);
  process.exit(1);
});

server.listen(443, "0.0.0.0", () => {
  console.log("issuer listening on https://0.0.0.0:443");
});

const shutdown = () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
