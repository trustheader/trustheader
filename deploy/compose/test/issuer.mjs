// Stands in for Cloudflare Access's signing-key endpoint during the acceptance run only. It serves a
// locally generated public key set; the Workers verify tokens with their unmodified production code.
import { readFileSync } from "node:fs";
import { createServer } from "node:https";

const read = (name) => readFileSync(`/issuer/${name}`);
createServer({ key: read("server.key"), cert: read("server.crt") }, (request, response) => {
  if (request.url !== "/cdn-cgi/access/certs") return void response.writeHead(404).end();
  response.writeHead(200, { "content-type": "application/json" }).end(read("jwks.json"));
}).listen(443);
