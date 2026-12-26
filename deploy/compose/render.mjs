// Container start: create the state directories and write the workerd configuration.
import { lookup } from "node:dns/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renderMigrateConfig, renderServeConfig, stateDirectories } from "./config.mjs";

const [mode] = process.argv.slice(2);
const bundle = process.env.BUNDLE_DIRECTORY ?? "/app/bundle";
const dataDirectory = process.env.DATA_DIRECTORY ?? "/data";
for (const directory of stateDirectories(dataDirectory)) mkdirSync(directory, { recursive: true });

let rendered;
if (mode === "migrate") {
  rendered = renderMigrateConfig({ dataDirectory });
} else if (mode === "serve") {
  const manifest = JSON.parse(readFileSync(path.join(bundle, "manifest.json"), "utf8"));
  manifest.assets.directory = path.join(bundle, "client");
  const caFile = process.env.ACCESS_CA_FILE?.trim();
  // Only the acceptance overlay has a local Access issuer. Pin its one container address.
  const issuerAddress =
    caFile &&
    process.env.ACCESS_TEAM_DOMAIN === "https://trustheader-acceptance.cloudflareaccess.com"
      ? (await lookup("issuer", { family: 4 })).address
      : undefined;
  rendered = renderServeConfig(manifest, process.env, {
    dataDirectory,
    issuerAddress,
    ...(caFile ? { accessCa: readFileSync(caFile, "utf8") } : {}),
  });
} else {
  throw new Error("Usage: render.mjs migrate|serve");
}
writeFileSync(path.join(bundle, `${mode}.capnp`), rendered);
