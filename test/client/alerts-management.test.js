import { existsSync } from "node:fs";
import { chromium, expect as browserExpect } from "@playwright/test";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("edits alert settings with structured controls and guards channel actions", async () => {
  const result = await build({
    stdin: {
      // The entry point mounts the shell that feeds URL changes back to the alerts page.
      contents: 'import "./src/client/main.jsx";',
      resolveDir: process.cwd(),
      loader: "jsx",
    },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  // The focused hosted check has system Chrome, but does not install Playwright browsers.
  const browser = await chromium.launch({
    headless: true,
    channel: existsSync(chromium.executablePath()) ? undefined : "chrome",
  });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(5_000);
    let rule = {
      ruleId: 1,
      ruleType: "compliance-posture-regression",
      subjectDomain: null,
      enabled: true,
      severity: "warn",
      config: {
        delivery: "digest",
        scope: ["first.example.invalid", "unlisted.example.invalid"],
        channelIds: ["primary"],
        threshold: 5,
        parameters: { minimumComparedMessages: 100, oldSwitch: true },
      },
    };
    const destination = "https://alerts.example.invalid/private-path";
    const rawResponse = "Synthetic private response body";
    const failureDetail = "The endpoint is temporarily unavailable.";
    const channel = {
      channelId: "primary",
      kind: "webhook",
      enabled: true,
      targetPreview: "https://alerts.example.invalid/••••••••",
    };
    const attempts = [
      { outcome: "retryable-failure", statusCode: 503, detail: failureDetail },
      { outcome: "delivered", statusCode: 204, detail: null },
    ];
    const mutations = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "http://fixture.invalid") return route.abort();
      const ok = (data) => route.fulfill({ json: { status: "ok", data } });
      if (request.method() !== "GET") {
        mutations.push(`${request.method()} ${url.pathname}`);
        if (request.method() === "PATCH" && url.pathname === "/api/v1/alerts/rules/1") {
          const patch = request.postDataJSON();
          rule = { ...rule, config: { ...rule.config, ...patch } };
          return ok({ rule });
        }
        if (
          request.method() === "POST" &&
          url.pathname === "/api/v1/alerts/channels/primary/test"
        ) {
          const attempt = attempts.shift();
          if (attempt !== undefined) {
            return ok({
              attempt: { ...attempt, channelId: channel.channelId, destination, rawResponse },
            });
          }
        }
        return route.abort();
      }
      switch (url.pathname) {
        case "/alerts":
          return route.fulfill({
            contentType: "text/html",
            body: '<div id="root"></div><script src="/fixture.js"></script>',
          });
        case "/fixture.js":
          return route.fulfill({
            contentType: "application/javascript",
            body: result.outputFiles[0].text,
          });
        case "/api/v1/overview":
          return ok({ viewer: { identity: "operator@example.invalid", role: "operator" } });
        case "/api/v1/alerts/rules":
          return ok({ rules: [rule] });
        case "/api/v1/alerts/channels":
          return ok({ channels: [channel] });
        case "/api/v1/alerts/history":
          return ok({ events: [] });
        case "/api/v1/alerts/digests":
          return ok({ digests: [] });
        case "/api/v1/channel-deliveries":
          return ok({ channels: [] });
        case "/api/v1/domains":
          return ok({
            domains: ["first.example.invalid", "second.example.invalid"].map((domain) => ({
              domain,
            })),
          });
        default:
          return route.abort();
      }
    });

    await page.goto("http://fixture.invalid/alerts");
    await page.getByRole("heading", { name: "Alerts & notifications" }).waitFor();
    const channelTab = page.getByRole("tab", { name: "Delivery channels", exact: true });
    const channelForm = page.getByRole("form", { name: "Add a delivery channel" });
    await browserExpect(channelTab).toHaveAttribute("aria-selected", "false");
    await browserExpect(channelForm).toHaveCount(0);
    const groups = page.getByRole("region", { name: "Rules grouped by type" });
    expect(await groups.count(), "the loaded rules are grouped by type").toBe(1);
    await groups.getByRole("button", { name: /^Edit Compliance regression for /u }).click();
    const editor = page.getByRole("dialog", { name: "Edit Compliance regression" });
    await editor.getByRole("checkbox", { name: "second.example.invalid", exact: true }).check();
    await editor.getByRole("checkbox", { name: "first.example.invalid", exact: true }).uncheck();
    await browserExpect(
      editor.getByRole("checkbox", { name: /unlisted\.example\.invalid/u }),
    ).toBeChecked();
    const minimum = editor.getByRole("spinbutton", { name: "Minimum compared messages" });
    const save = editor.getByRole("button", { name: "Save rule" });
    await minimum.fill("-1");
    await save.click();
    await browserExpect(minimum).toHaveAccessibleDescription("Enter a whole number of 0 or more.");
    expect(mutations).toEqual([]);
    await minimum.fill("240");
    await save.click();
    await browserExpect(page.getByText("Alert rule updated.", { exact: true })).toBeVisible();
    expect(rule.config.scope).toEqual(["unlisted.example.invalid", "second.example.invalid"]);
    expect(rule.config.parameters).toEqual({ minimumComparedMessages: 240, oldSwitch: true });

    await channelTab.click();
    await browserExpect(page).toHaveURL("http://fixture.invalid/alerts?tab=channels");
    await browserExpect(channelTab).toHaveAttribute("aria-selected", "true");
    await browserExpect(channelForm).toBeVisible();
    await channelForm.getByLabel("Delivery channel name").fill("  Primary!! ");
    await browserExpect(channelForm.getByLabel("Channel ID")).toHaveValue("primary");
    await channelForm.getByRole("button", { name: "Add delivery channel" }).click();
    await browserExpect(
      channelForm.getByLabel("Delivery channel name"),
    ).toHaveAccessibleDescription(
      "That delivery channel ID is already in use. Choose a different name.",
    );
    await browserExpect(channelForm.getByLabel("Target", { exact: true })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    const test = page.getByRole("button", { name: "Test", exact: true });
    await test.click();
    const confirmation = page.getByRole("alertdialog", { name: "Send a test notification?" });
    const cancel = confirmation.getByRole("button", { name: "Cancel" });
    await browserExpect(cancel).toBeFocused();
    await cancel.click();
    await browserExpect(test).toBeFocused();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await browserExpect(
      page.getByRole("alertdialog", { name: "Remove delivery channel?" }),
    ).toContainText("This detaches the delivery channel from its rules.");
    await page.keyboard.press("Escape");
    expect(mutations).toEqual(["PATCH /api/v1/alerts/rules/1"]);

    const card = page.locator("section").filter({
      has: page.getByRole("heading", { name: channel.channelId, exact: true }),
    });
    const testStatus = card.getByRole("status");
    await test.click();
    await confirmation.getByRole("button", { name: "Send test", exact: true }).click();
    await browserExpect(confirmation).toBeHidden();
    await browserExpect(
      testStatus,
      "The delivery channel should show the returned test failure",
    ).toHaveText(
      /^Test notification failed \(HTTP 503\)\. The endpoint is temporarily unavailable\.$/u,
    );
    await browserExpect(card).not.toContainText(destination);
    await browserExpect(card).not.toContainText(rawResponse);

    await test.click();
    await confirmation.getByRole("button", { name: "Send test", exact: true }).click();
    await browserExpect(confirmation).toBeHidden();
    await browserExpect(testStatus).toHaveText(/^Test notification delivered \(HTTP 204\)\.$/u);
    await browserExpect(card).not.toContainText(destination);
    await browserExpect(card).not.toContainText(rawResponse);
    expect(mutations).toEqual([
      "PATCH /api/v1/alerts/rules/1",
      "POST /api/v1/alerts/channels/primary/test",
      "POST /api/v1/alerts/channels/primary/test",
    ]);
  } finally {
    await browser.close();
  }
}, 30_000);
