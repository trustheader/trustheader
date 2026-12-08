import { spawnSync } from "node:child_process";
import process from "node:process";

const environment = { ...process.env };
for (const name of [
  "DEBUG",
  "PWDEBUG",
  "NODE_DEBUG",
  "NODE_DEBUG_NATIVE",
  "E2E_LOCAL_ACCESS_ASSERTION",
]) {
  delete environment[name];
}

for (const surface of ["root-ready", "source-offer"]) {
  // Run separately: if one project selects no tests, it must fail even if the other passes.
  // Never publish raw Playwright output (call logs can contain protected data).
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config=e2e/release-smoke.config.mjs",
      `--project=${surface}`,
      "--reporter=dot",
    ],
    { env: environment, stdio: "ignore", timeout: 50_000 },
  );
  if (result.status !== 0) {
    process.stderr.write(`Release browser smoke failed: ${surface}.\n`);
    process.exit(1);
  }
  process.stdout.write(`Release browser smoke passed: ${surface}.\n`);
}
