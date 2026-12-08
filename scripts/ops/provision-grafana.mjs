import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

// Load the same TypeScript definitions as the Workers without a build or a copy.
const modulePath = fileURLToPath(new URL("./grafana-provisioning.mjs", import.meta.url));
try {
  const { module } = await runnerImport(modulePath);
  try {
    console.log(JSON.stringify(await module.provisionGrafana(process.env)));
  } catch (error) {
    console.error(
      error instanceof module.GrafanaProvisioningError
        ? error.message
        : "Grafana provisioning failed",
    );
    process.exitCode = 1;
  }
} catch {
  console.error("Could not load Grafana provisioning definitions; run just setup first");
  process.exitCode = 1;
}
