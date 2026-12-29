import { chromium } from "@playwright/test";
import { build } from "esbuild";
import { expect, it } from "vitest";

const DOMAIN = "monitored.example.invalid";
const GENERAL_SENTENCE = "Choose the alert severity and where to send notifications.";

// Written out here, not imported, so that a wrong entry in the product's own list fails this test.
const oneDomain = [
  "no-report",
  "lookalike",
  "bimi-expiry",
  "registration-change",
  "dependency-failure",
  "lockdown-drift",
  "dkim-selector-health",
  "mx-tls-expiry",
  "spf-budget-exhausted",
  "inbound-spoof-observed",
];
const chosenDomains = [
  "new-sender",
  "compliance-posture-regression",
  "dns-drift-policy-downgrade",
  "failure-spike-delivery-health",
];
const wholeTenant = [
  "ingest-pipeline-health",
  "ingest-pipeline-quiet",
  "correspondent-posture-regression",
  "lookalike-correspondent-observed",
  "first-contact-surge",
  "reply-to-mismatch",
];

it("explains every rule and offers a domain choice only where the rule uses it", async () => {
  const rules = [...oneDomain, ...chosenDomains, ...wholeTenant].map((ruleType, index) => ({
    ruleId: index + 1,
    ruleType,
    subjectDomain: oneDomain.includes(ruleType) ? DOMAIN : null,
    enabled: false,
    severity: "warn",
    // A tenant-wide rule ignores a stored domain list, so the page must not show one.
    config: {
      delivery: "digest",
      scope: [DOMAIN],
      channelIds: [],
      threshold: 1,
      parameters: { severity: "warn" },
    },
  }));
  const bundle = await editorBundle(rules);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle });
    await page.getByRole("region", { name: "Rules grouped by type" }).waitFor();

    const seen = {};
    for (const { ruleType } of rules) {
      const row = page.locator(`li[data-rule-type="${ruleType}"]`);
      const listed = await row.innerText();
      await row.getByRole("button", { name: /^Edit /u }).click();
      const editor = page.getByRole("dialog");
      const description = await editor.locator("#alert-rule-editor-description").innerText();
      const text = await editor.innerText();
      seen[ruleType] = {
        explained: description !== "" && description !== GENERAL_SENTENCE,
        listsDomain: listed.includes(DOMAIN),
        scope: text.includes("This rule always applies tenant-wide.")
          ? "tenant"
          : text.includes("This rule is tied to its monitored domain.")
            ? "one domain"
            : (await editor.getByLabel("Apply to").count()) === 1
              ? "chosen domains"
              : "unknown",
      };
      await editor.getByRole("button", { name: "Cancel" }).click();
      await editor.waitFor({ state: "detached" });
    }

    const expected = (ruleTypes, scope, listsDomain) =>
      ruleTypes.map((ruleType) => [ruleType, { explained: true, listsDomain, scope }]);
    expect(seen).toEqual(
      Object.fromEntries([
        ...expected(oneDomain, "one domain", true),
        ...expected(chosenDomains, "chosen domains", true),
        ...expected(wholeTenant, "tenant", false),
      ]),
    );
  } finally {
    await browser.close();
  }
}, 180_000);

it("edits an alert cooldown and replaces a saved suppression window", async () => {
  const bundle = await editorBundle([
    {
      ruleId: 23,
      ruleType: "new-sender",
      enabled: true,
      severity: "warn",
      config: {
        delivery: "digest",
        scope: "all",
        channelIds: [],
        threshold: 1,
        dedupeWindowSeconds: 120,
        suppressions: [
          { startsAt: "2026-08-19T15:00:00.000Z", endsAt: "2026-08-19T15:30:00.000Z" },
        ],
        parameters: { severity: "warn" },
      },
    },
  ]);
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ timezoneId: "America/New_York" });
    page.setDefaultTimeout(5_000);
    await page.clock.setFixedTime(new Date("2026-08-19T15:15:00.000Z"));
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle });
    await page.getByRole("button", { name: /^Edit rule:/u }).click();
    const editor = page.getByRole("dialog");
    const cooldown = editor.getByLabel("Repeat cooldown (seconds)", { exact: true });
    expect(await cooldown.inputValue()).toBe("120");
    await cooldown.fill("90");
    const existing = editor.getByRole("group", { name: "Window 1" });
    await existing.getByText("Active in saved rule", { exact: true }).waitFor();
    await editor.getByRole("button", { name: "Add suppression window" }).click();
    const added = editor.getByRole("group", { name: "Window 2" });
    await added.getByLabel("Start (UTC)").fill("2026-08-19T16:00");
    await added.getByLabel("End (UTC)").fill("2026-08-19T16:40");
    await added.getByLabel("Suppress for").selectOption("selected");
    await added.getByRole("checkbox", { name: DOMAIN, exact: true }).check();
    await existing.getByRole("button", { name: "Remove window" }).click();
    await editor.getByRole("button", { name: "Save rule" }).click();
    await editor.waitFor({ state: "detached" });

    expect(await page.evaluate(() => window.savedRule)).toMatchObject({
      ruleId: 23,
      patch: {
        dedupeWindowSeconds: 90,
        suppressions: [
          {
            startsAt: "2026-08-19T16:00:00.000Z",
            endsAt: "2026-08-19T16:40:00.000Z",
            domains: [DOMAIN],
          },
        ],
      },
    });
  } finally {
    await browser.close();
  }
}, 30_000);

async function editorBundle(rules) {
  const result = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import { AlertsDashboard } from './src/client/alerts.jsx';
        createRoot(document.getElementById('root')).render(
          <AlertsDashboard rules={${JSON.stringify(rules)}} channels={[]} events={[]} digests={[]}
            loadDomains={async () => [${JSON.stringify(DOMAIN)}]}
            onSaveRule={(ruleId, patch) => { window.savedRule = { ruleId, patch }; }} />);`,
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  return result.outputFiles[0].text;
}
