import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("requires confirmation before the Grafana provisioning recipe can run", () => {
  const justfile = readFileSync(new URL("../../justfile", import.meta.url), "utf8");
  expect(justfile, "grafana-provision must be declared with [confirm]").toMatch(
    /^\[confirm(?:\([^\n]+\))?\]\n(?:\[[^\n]+\]\n)*grafana-provision:\n/mu,
  );
});
