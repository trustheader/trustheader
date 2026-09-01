import { describe, expect, it, vi } from "vitest";

import { createOrVerifyImmutableRelease } from "../../scripts/ci/create-immutable-release.mjs";

const sha = "0123456789abcdef0123456789abcdef01234567";
const releaseMergeSha = "28b8c1f61a62248735ee476eb32e1235d3c90d61";
const isolationFixSha = "61f4430ffcdcb8901a6ff05d7f467762c47e2f1e";
const isolationBaselineSha = "76724e96322b60a05a347590fa6c225db5ebc4d5";
const recoveryFixSha = "9d6a85126b5f066c392b275e6af48fac7ea0d61b";
const recoveryBaselineSha = "7c3f06aa6b668d955c99e9c1d43d71707b5633aa";
const presentationFixSha = "309b31d87880d585f844945c60361fc602752c84";
const recoveryExtensionFixSha = "234567890abcdef1234567890abcdef123456789";
const recoveryExtensionBaselineSha = "bcdef0123456789abcdef0123456789abcdef012";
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
        parents: [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }],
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

const recoveryCommits = {
  [recoveryExtensionBaselineSha]: {
    commit: { message: "chore: refresh identifier baseline" },
    files: [{ filename: "scripts/policy/public-identifiers-baseline.json" }],
    parents: [{ sha: recoveryExtensionFixSha }],
    sha: recoveryExtensionBaselineSha,
  },
  [recoveryExtensionFixSha]: {
    commit: { message: "fix: extend immutable release recovery to green head" },
    files: [
      { filename: "scripts/ci/create-immutable-release.mjs" },
      { filename: "test/ci/immutable-release.test.mjs" },
    ],
    parents: [{ sha: presentationFixSha }],
    sha: recoveryExtensionFixSha,
  },
  [presentationFixSha]: {
    commit: { message: "fix: stabilize operator timestamp months" },
    files: [
      {
        filename:
          "backlog/tasks/mss-0360 - Make-operator-timestamp-month-abbreviation-deterministic-across-runtimes.md",
      },
      { filename: "src/client/presentation.jsx" },
      { filename: "test/client/presentation-consistency.test.js" },
    ],
    parents: [{ sha: recoveryBaselineSha }],
    sha: presentationFixSha,
  },
  [recoveryBaselineSha]: {
    commit: { message: "chore: refresh identifier baseline" },
    files: [{ filename: "scripts/policy/public-identifiers-baseline.json" }],
    parents: [{ sha: recoveryFixSha }],
    sha: recoveryBaselineSha,
  },
  [recoveryFixSha]: {
    commit: { message: "fix: recover immutable release at tested descendant" },
    files: [
      {
        filename:
          "backlog/tasks/mss-0351 - Automate-production-promotion-so-every-deployment-happens-in-CI-and-none-by-hand.md",
      },
      { filename: "scripts/ci/create-immutable-release.mjs" },
      { filename: "test/ci/immutable-release.test.mjs" },
    ],
    parents: [{ sha: isolationBaselineSha }],
    sha: recoveryFixSha,
  },
  [isolationBaselineSha]: {
    commit: { message: "chore: refresh identifier baseline" },
    files: [{ filename: "scripts/policy/public-identifiers-baseline.json" }],
    parents: [{ sha: isolationFixSha }],
    sha: isolationBaselineSha,
  },
  [isolationFixSha]: {
    commit: { message: "fix: make isolation teardown retries idempotent" },
    files: [
      { filename: ".github/workflows/ci.yml" },
      { filename: ".github/workflows/release.yml" },
      { filename: "scripts/ci/verify-environment-isolation.mjs" },
      { filename: "scripts/policy/production-deploy.mjs" },
      { filename: "test/ci/deploy-workflow.test.mjs" },
      { filename: "test/ci/production-deploy-policy.test.mjs" },
      { filename: "test/ci/verify-environment-isolation.test.mjs" },
    ],
    parents: [{ sha: releaseMergeSha }],
    sha: isolationFixSha,
  },
  [releaseMergeSha]: {
    commit: { message: "Merge pull request #30" },
    files: [
      { filename: ".release-please-manifest.json" },
      { filename: "CHANGELOG.md" },
      { filename: "package-lock.json" },
      { filename: "package.json" },
    ],
    parents: [{ sha: "a".repeat(40) }, { sha: "b".repeat(40) }],
    sha: releaseMergeSha,
  },
};

function descendantRecoveryState({
  associatedPullRequestHeaders = {},
  commits = recoveryCommits,
  existing = false,
  finalPullRequestLabels = ["autorelease: tagged"],
  pullRequestLabels = ["autorelease: pending"],
  pullRequests,
  workflowSha = recoveryExtensionBaselineSha,
} = {}) {
  let created = existing;
  const calls = [];
  const fetcher = vi.fn(async (url, requestOptions = {}) => {
    const path = new URL(url).pathname;
    calls.push({ body: requestOptions.body, method: requestOptions.method ?? "GET", path });
    const commitMatch = path.match(/\/commits\/([0-9a-f]{40})$/u);
    if (commitMatch !== null) {
      const commit = commits[commitMatch[1]];
      return commit === undefined ? response(404, { message: "Not Found" }) : response(200, commit);
    }
    if (path.endsWith(`/commits/${releaseMergeSha}/pulls`)) {
      return response(
        200,
        pullRequests ?? [
          {
            base: { ref: "main" },
            head: { ref: "release-please--branches--main--components--dmarc-reporties" },
            labels: pullRequestLabels.map((name) => ({ name })),
            merge_commit_sha: releaseMergeSha,
            merged_at: "2026-08-31T19:03:16Z",
            number: 30,
            title: "chore(main): release 0.14.0",
          },
        ],
        associatedPullRequestHeaders,
      );
    }
    if (path.endsWith("/git/ref/tags/v0.14.0")) {
      return created
        ? response(200, { object: { sha: workflowSha, type: "commit" } })
        : response(404, { message: "Not Found" });
    }
    if (path.endsWith("/releases/tags/v0.14.0")) {
      return created
        ? response(200, { id: 140, tag_name: "v0.14.0", target_commitish: workflowSha })
        : response(404, { message: "Not Found" });
    }
    if (path.endsWith(`/repos/${repository}/releases`) && requestOptions.method === "POST") {
      created = true;
      return response(201, { id: 140, tag_name: "v0.14.0", target_commitish: workflowSha });
    }
    if (path.endsWith("/issues/30/labels") && requestOptions.method === "POST") {
      return response(200, [{ name: "autorelease: pending" }, { name: "autorelease: tagged" }]);
    }
    if (
      path.endsWith("/issues/30/labels/autorelease%3A%20pending") &&
      requestOptions.method === "DELETE"
    ) {
      return response(200, [{ name: "autorelease: tagged" }]);
    }
    if (path.endsWith("/pulls/30")) {
      return response(200, {
        labels: finalPullRequestLabels.map((name) => ({ name })),
        number: 30,
      });
    }
    throw new Error(`unexpected API call: ${requestOptions.method ?? "GET"} ${path}`);
  });
  return { calls, fetcher };
}

const recoveryFiles = {
  ".release-please-manifest.json": JSON.stringify({ ".": "0.14.0" }),
  "package.json": JSON.stringify({ version: "0.14.0" }),
  "CHANGELOG.md": `# Changelog

## [0.14.0](https://example.invalid/compare/v0.13.3...v0.14.0) (2026-08-31)

### Bug Fixes

* remove the temporary isolation proof surface
`,
};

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

  it("recovers the one proved untagged release merge only at its terminal-green descendant", async () => {
    const state = descendantRecoveryState();

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).resolves.toEqual({
      releaseAuthorized: true,
      releaseCreated: true,
      sha: recoveryExtensionBaselineSha,
      tagName: "v0.14.0",
    });
    expect(
      JSON.parse(
        state.calls.find((call) => call.method === "POST" && call.path.endsWith("/releases")).body,
      ),
    ).toMatchObject({ target_commitish: recoveryExtensionBaselineSha });
    expect(state.calls.slice(-3, -1).map((call) => call.path)).toEqual([
      `/repos/${repository}/issues/30/labels`,
      `/repos/${repository}/issues/30/labels/autorelease%3A%20pending`,
    ]);
  });

  it("authorizes an idempotent retry of the recovered release only after tagged lifecycle readback", async () => {
    const state = descendantRecoveryState({
      existing: true,
      pullRequestLabels: ["autorelease: tagged"],
    });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).resolves.toEqual({
      releaseAuthorized: true,
      releaseCreated: false,
      sha: recoveryExtensionBaselineSha,
      tagName: "v0.14.0",
    });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
    expect(state.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it.each([
    ["release creation before lifecycle mutation", ["autorelease: pending"]],
    [
      "tagged-label addition before pending-label deletion",
      ["autorelease: pending", "autorelease: tagged"],
    ],
  ])(
    "recovers an exact existing release interrupted after %s",
    async (_label, pullRequestLabels) => {
      const state = descendantRecoveryState({ existing: true, pullRequestLabels });

      await expect(
        createOrVerifyImmutableRelease(
          options({
            fetcher: state.fetcher,
            files: recoveryFiles,
            sha: recoveryExtensionBaselineSha,
          }),
        ),
      ).resolves.toEqual({
        releaseAuthorized: true,
        releaseCreated: false,
        sha: recoveryExtensionBaselineSha,
        tagName: "v0.14.0",
      });
      expect(state.calls.at(-1).path).toBe(`/repos/${repository}/pulls/30`);
    },
  );

  it.each([
    [
      "an intervening merge",
      {
        [recoveryFixSha]: {
          ...recoveryCommits[recoveryFixSha],
          parents: [{ sha: isolationBaselineSha }, { sha: "c".repeat(40) }],
        },
      },
    ],
    [
      "an unrelated file",
      {
        [recoveryFixSha]: {
          ...recoveryCommits[recoveryFixSha],
          files: [...recoveryCommits[recoveryFixSha].files, { filename: "src/index.ts" }],
        },
      },
    ],
    [
      "release-artifact drift",
      {
        [recoveryFixSha]: {
          ...recoveryCommits[recoveryFixSha],
          files: [...recoveryCommits[recoveryFixSha].files, { filename: "CHANGELOG.md" }],
        },
      },
    ],
    [
      "another release merge",
      {
        [recoveryFixSha]: {
          ...recoveryCommits[recoveryFixSha],
          commit: { message: "chore(main): release 0.14.1" },
        },
      },
    ],
  ])("refuses descendant recovery with %s", async (_label, replacements) => {
    const state = descendantRecoveryState({ commits: { ...recoveryCommits, ...replacements } });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).resolves.toMatchObject({ releaseAuthorized: false, releaseCreated: false });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it.each([
    ["missing pending label", []],
    ["conflicting tagged label", ["autorelease: pending", "autorelease: tagged"]],
  ])("refuses descendant recovery with %s", async (_label, pullRequestLabels) => {
    const state = descendantRecoveryState({ pullRequestLabels });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).resolves.toMatchObject({ releaseAuthorized: false, releaseCreated: false });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("refuses descendant recovery when multiple release pull requests claim the merge", async () => {
    const duplicate = {
      base: { ref: "main" },
      head: { ref: "release-please--branches--main--components--duplicate" },
      labels: [{ name: "autorelease: pending" }],
      merge_commit_sha: releaseMergeSha,
      merged_at: "2026-08-31T19:03:17Z",
      number: 31,
      title: "chore(main): release 0.14.0",
    };
    const state = descendantRecoveryState({
      pullRequests: [
        {
          ...duplicate,
          head: { ref: "release-please--branches--main--components--dmarc-reporties" },
          merged_at: "2026-08-31T19:03:16Z",
          number: 30,
        },
        duplicate,
      ],
    });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).resolves.toMatchObject({ releaseAuthorized: false, releaseCreated: false });
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("fails closed when associated release pull requests exceed one API page", async () => {
    const state = descendantRecoveryState({
      associatedPullRequestHeaders: {
        link: '<https://example.invalid/pulls?page=2>; rel="next"',
      },
    });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).rejects.toThrow("exceed one API page");
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
  });

  it.each([
    ["tagged is missing", ["autorelease: pending"]],
    ["pending remains", ["autorelease: pending", "autorelease: tagged"]],
  ])("refuses authorization when final lifecycle readback shows %s", async (_label, labels) => {
    const state = descendantRecoveryState({
      existing: true,
      finalPullRequestLabels: labels,
      pullRequestLabels: ["autorelease: tagged"],
    });

    await expect(
      createOrVerifyImmutableRelease(
        options({
          fetcher: state.fetcher,
          files: recoveryFiles,
          sha: recoveryExtensionBaselineSha,
        }),
      ),
    ).rejects.toThrow("did not reconcile to tagged-only");
    expect(state.calls.some((call) => call.method === "POST")).toBe(false);
    expect(state.calls.some((call) => call.method === "DELETE")).toBe(false);
  });
});
