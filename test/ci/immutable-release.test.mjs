import { describe, expect, it, vi } from "vitest";

import { createOrVerifyImmutableRelease } from "../../scripts/ci/create-immutable-release.mjs";

const sha = "0123456789abcdef0123456789abcdef01234567";
const repository = "m7kni/dmarc-reporties";
const files = {
  ".release-please-manifest.json": JSON.stringify({ ".": "1.2.3" }),
  "package.json": JSON.stringify({ version: "1.2.3" }),
  "CHANGELOG.md": `# Changelog

## [1.2.3](https://example.invalid/compare/v1.2.2...v1.2.3) (2026-08-31)

### Bug Fixes

* close the immutable release race

## [1.2.2](https://example.invalid/compare/v1.2.1...v1.2.2) (2026-08-30)
`,
};

function response(status, body = {}, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function releaseState({
  changedFiles = [".release-please-manifest.json", "package.json", "CHANGELOG.md"],
  existing = false,
  parents = [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }],
  pendingDeleteStatus = 200,
  pullRequestLabels = ["autorelease: tagged"],
  pullRequests,
  tagSha = sha,
  targetSha = sha,
} = {}) {
  let created = existing;
  const calls = [];
  const fetcher = vi.fn(async (url, options = {}) => {
    const path = new URL(url).pathname;
    calls.push({ body: options.body, method: options.method ?? "GET", path });
    if (path.endsWith(`/commits/${sha}`)) {
      return response(200, {
        files: changedFiles.map((filename) => ({ filename })),
        parents,
        sha,
      });
    }
    if (path.endsWith(`/commits/${sha}/pulls`)) {
      return response(
        200,
        pullRequests ?? [
          {
            base: { ref: "main" },
            head: { ref: "release-please--branches--main--components--dmarc-reporties" },
            labels: pullRequestLabels.map((name) => ({ name })),
            merge_commit_sha: sha,
            merged_at: "2026-08-31T00:00:00Z",
            number: 26,
            title: "chore(main): release 1.2.3",
          },
        ],
      );
    }
    if (path.endsWith("/git/ref/tags/v1.2.3")) {
      return created
        ? response(200, { object: { sha: tagSha, type: "commit" } })
        : response(404, { message: "Not Found" });
    }
    if (path.endsWith("/releases/tags/v1.2.3")) {
      return created
        ? response(200, { id: 123, tag_name: "v1.2.3", target_commitish: targetSha })
        : response(404, { message: "Not Found" });
    }
    if (path.endsWith(`/repos/${repository}/releases`) && options.method === "POST") {
      created = true;
      return response(201, { id: 123, tag_name: "v1.2.3", target_commitish: sha });
    }
    if (path.endsWith("/issues/26/labels") && options.method === "POST") {
      return response(200, [{ name: "autorelease: pending" }, { name: "autorelease: tagged" }]);
    }
    if (
      path.endsWith("/issues/26/labels/autorelease%3A%20pending") &&
      options.method === "DELETE"
    ) {
      return pendingDeleteStatus === 404
        ? response(404, { message: "Label does not exist" })
        : response(200, [{ name: "autorelease: tagged" }]);
    }
    if (path.endsWith("/pulls/26")) {
      return response(200, { labels: [{ name: "autorelease: tagged" }], number: 26 });
    }
    throw new Error(`unexpected API call: ${options.method ?? "GET"} ${path}`);
  });
  return { calls, fetcher };
}

function options(overrides = {}) {
  return {
    apiOrigin: "https://example.invalid",
    fetcher: releaseState().fetcher,
    files,
    repository,
    sha,
    token: "test-token",
    ...overrides,
  };
}

/**
 * A refusal must be inert. Asserting only the returned flags would still pass if
 * the script created the release or moved a release-pull-request label first.
 */
function expectNoReleaseMutation(state) {
  expect(state.calls.filter((call) => call.method !== "GET")).toEqual([]);
}

describe("immutable GitHub release creation", () => {
  it("creates the tag and release explicitly at the tested workflow SHA", async () => {
    const state = releaseState();
    const result = await createOrVerifyImmutableRelease(options({ fetcher: state.fetcher }));

    expect(result).toEqual({
      releaseAuthorized: true,
      releaseCreated: true,
      sha,
      tagName: "v1.2.3",
    });
    const creation = state.calls.find((call) => call.method === "POST");
    expect(JSON.parse(creation.body)).toMatchObject({
      body: expect.stringContaining("close the immutable release race"),
      draft: false,
      name: "v1.2.3",
      prerelease: false,
      tag_name: "v1.2.3",
      target_commitish: sha,
    });
    expect(state.calls.slice(-3, -1).map((call) => call.path)).toEqual([
      `/repos/${repository}/git/ref/tags/v1.2.3`,
      `/repos/${repository}/releases/tags/v1.2.3`,
    ]);
  });

  it("releases a squash-merged release pull request, which has one parent", async () => {
    const state = releaseState({ parents: [{ sha: "a".repeat(40) }] });
    const result = await createOrVerifyImmutableRelease(options({ fetcher: state.fetcher }));

    expect(result).toEqual({
      releaseAuthorized: true,
      releaseCreated: true,
      sha,
      tagName: "v1.2.3",
    });
  });

  it("refuses a release commit with no parent, which cannot be a merged pull request", async () => {
    const state = releaseState({ parents: [] });
    const result = await createOrVerifyImmutableRelease(options({ fetcher: state.fetcher }));

    expect(result).toEqual({
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName: "v1.2.3",
    });
    expectNoReleaseMutation(state);
  });

  it("refuses a release commit with three parents, which no merge method produces", async () => {
    const state = releaseState({
      parents: [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }, { sha: "c".repeat(40) }],
    });
    const result = await createOrVerifyImmutableRelease(options({ fetcher: state.fetcher }));

    expect(result).toEqual({
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName: "v1.2.3",
    });
    expectNoReleaseMutation(state);
  });

  it("authorizes an idempotent production retry only at the same exact SHA", async () => {
    const state = releaseState({ existing: true });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toEqual({
      releaseAuthorized: true,
      releaseCreated: false,
      sha,
      tagName: "v1.2.3",
    });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("marks the immutable release pull request tagged before authorizing production", async () => {
    const state = releaseState({ pullRequestLabels: ["autorelease: pending"] });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toMatchObject({ releaseAuthorized: true, releaseCreated: true });
    expect(state.calls.filter((call) => call.path.includes("/issues/26/labels"))).toEqual([
      {
        body: JSON.stringify({ labels: ["autorelease: tagged"] }),
        method: "POST",
        path: `/repos/${repository}/issues/26/labels`,
      },
      {
        body: undefined,
        method: "DELETE",
        path: `/repos/${repository}/issues/26/labels/autorelease%3A%20pending`,
      },
    ]);
  });

  it("accepts a raced pending-label deletion only after exact PR label readback", async () => {
    const state = releaseState({
      existing: true,
      pendingDeleteStatus: 404,
      pullRequestLabels: ["autorelease: pending"],
    });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toMatchObject({ releaseAuthorized: true, releaseCreated: false });
    expect(state.calls.slice(-3, -1)).toEqual([
      {
        body: undefined,
        method: "DELETE",
        path: `/repos/${repository}/issues/26/labels/autorelease%3A%20pending`,
      },
      {
        body: undefined,
        method: "GET",
        path: `/repos/${repository}/pulls/26`,
      },
    ]);
  });

  it("rejects an existing matching release that lacks release-PR identity", async () => {
    const state = releaseState({ existing: true, pullRequests: [] });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).rejects.toThrow("not a proved release pull request");
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("does not authorize production when this version belongs to an earlier exact SHA", async () => {
    const previousSha = "f".repeat(40);
    const state = releaseState({ existing: true, tagSha: previousSha, targetSha: previousSha });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toEqual({
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName: "v1.2.3",
    });
  });

  it("rejects drift between an existing tag and its release target", async () => {
    const state = releaseState({ existing: true, tagSha: "f".repeat(40) });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).rejects.toThrow("disagree");
  });

  it("rejects a mutable branch-name release target", async () => {
    const state = releaseState({ existing: true, targetSha: "main" });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).rejects.toThrow("full immutable commit SHA");
  });

  it("rejects a partial existing tag/release state instead of repairing it", async () => {
    const fetcher = vi.fn(async (url) =>
      new URL(url).pathname.includes("/git/ref/tags/")
        ? response(200, { object: { sha, type: "commit" } })
        : response(404, { message: "Not Found" }),
    );

    await expect(createOrVerifyImmutableRelease(options({ fetcher }))).rejects.toThrow(
      "partial release state",
    );
  });

  it("rejects a manifest/package mismatch before any GitHub mutation", async () => {
    const fetcher = vi.fn();
    const mismatchedFiles = { ...files, "package.json": JSON.stringify({ version: "1.2.4" }) };

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher, files: mismatchedFiles })),
    ).rejects.toThrow("version mismatch");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [{ changedFiles: ["README.md"] }, "version files"],
    [{ pullRequests: [] }, "release pull request"],
  ])("does not release a later same-version commit that lacks %s", async (stateOptions) => {
    const state = releaseState(stateOptions);

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toEqual({
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName: "v1.2.3",
    });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });
});
