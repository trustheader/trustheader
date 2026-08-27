import { describe, expect, it } from "vitest";

import { handlePublicRequest } from "../../../src/workers/public";

describe("public Worker chat composition", () => {
  it.each(["/integrations/slack", "/integrations/teams"])(
    "keeps %s unreachable while chat configuration is unset",
    async (path) => {
      const response = await handlePublicRequest(
        new Request(`https://public.example.invalid${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );

      expect(response.status).toBe(404);
      await expect(response.text()).resolves.toBe("Not found");
    },
  );
});
