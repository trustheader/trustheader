import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  validateProtectedConfigLogging,
  validateProtectedConfigWorkflowSource,
} from "../../scripts/policy/protected-config-logging.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

describe("protected configuration workflow logging policy", () => {
  it.each([
    [
      "env",
      `jobs:
  deploy:
    steps:
      - env:
          DEPLOYMENT_PROTECTED_CONFIG: \${{ vars.DEPLOYMENT_PROTECTED_CONFIG }}
        run: consume-config
`,
    ],
    [
      "with",
      `jobs:
  deploy:
    steps:
      - uses: example/action@immutable
        with:
          protected-config: \${{ vars.RELEASE_PROTECTED_CONFIG_JSON }}
`,
    ],
    [
      "run",
      `jobs:
  deploy:
    steps:
      - run: consume-config '\${{ vars.PROTECTED_CONFIG }}'
`,
    ],
  ])("rejects a protected configuration variable in step %s", (field, source) => {
    expect(validateProtectedConfigWorkflowSource(".github/workflows/example.yml", source)).toEqual([
      expect.stringContaining(`step ${field}`),
    ]);
  });

  it("rejects bracket notation and inherited job environment values", () => {
    const source = `jobs:
  deploy:
    env:
      DEPLOYMENT_PROTECTED_CONFIG: \${{ vars['DEPLOYMENT_PROTECTED_CONFIG'] }}
    steps:
      - run: consume-config
`;

    expect(validateProtectedConfigWorkflowSource(".github/workflows/example.yaml", source)).toEqual(
      [expect.stringContaining("step env")],
    );
  });

  it("accepts secret-backed consumers and ignores commented examples", () => {
    const source = `jobs:
  deploy:
    steps:
      - env:
          DEPLOYMENT_PROTECTED_CONFIG: \${{ secrets.DEPLOYMENT_PROTECTED_CONFIG }}
          # UNSAFE_EXAMPLE: \${{ vars.DEPLOYMENT_PROTECTED_CONFIG }}
        run: consume-config
`;

    expect(validateProtectedConfigWorkflowSource(".github/workflows/example.yml", source)).toEqual(
      [],
    );
  });

  it("accepts every checked-in workflow consumer", async () => {
    await expect(validateProtectedConfigLogging(repositoryRoot)).resolves.toEqual([]);
  });
});
