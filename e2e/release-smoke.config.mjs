import { defineConfig } from "@playwright/test";
import process from "node:process";

import { readHarnessEnvironment } from "./harness-environment.mjs";

/** @typedef {{ releaseReadOnly: boolean }} ReleaseOptions */

const { baseURL } = readHarnessEnvironment();
const browserEnv = { ...process.env };
delete browserEnv.CF_ACCESS_CLIENT_ID;
delete browserEnv.CF_ACCESS_CLIENT_SECRET;
delete browserEnv.E2E_LOCAL_ACCESS_ASSERTION;

export default defineConfig(
  /** @type {import('@playwright/test').PlaywrightTestConfig<ReleaseOptions>} */ ({
    testDir: ".",
    forbidOnly: true,
    retries: 0,
    workers: 1,
    timeout: 20_000,
    globalTimeout: 40_000,
    preserveOutput: "never",
    use: {
      baseURL,
      releaseReadOnly: true,
      browserName: "chromium",
      launchOptions: { env: browserEnv },
      headless: true,
      serviceWorkers: "block",
      acceptDownloads: false,
      screenshot: "off",
      trace: "off",
      video: "off",
    },
    projects: [
      {
        name: "root-ready",
        testMatch: "root-ready.spec.mjs",
        grep: / authenticated application root reaches its browser-observed ready state$/u,
      },
      {
        name: "source-offer",
        testMatch: "source-offer.spec.mjs",
        grep: / running application visibly offers its AGPL source$/u,
      },
    ],
  }),
);
