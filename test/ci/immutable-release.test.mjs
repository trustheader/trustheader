import { describe, expect, it, vi } from "vitest";

import { createOrVerifyImmutableRelease } from "../../scripts/ci/create-immutable-release.mjs";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const sha = "0123456789abcdef0123456789abcdef01234567";
const repository = "trustheader/trustheader";
const tagPath = `/repos/${repository}/git/ref/tags/v1.2.3`;
const releasePath = `/repos/${repository}/releases/tags/v1.2.3`;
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
  postCreateStatuses = {},
  pullRequestLabels = ["autorelease: tagged"],
  pullRequests,
  tagSha = sha,
  targetSha = sha,
} = {}) {
  let created = false;
  const readIndex = { tag: 0, release: 0 };
  const readStatus = (kind) => {
    if (!created) return existing ? 200 : 404;
    const index = readIndex[kind]++;
    return postCreateStatuses[kind]?.[index] ?? 200;
  };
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
    if (path === tagPath) {
      return response(readStatus("tag"), { object: { sha: tagSha, type: "commit" } });
    }
    if (path === releasePath) {
      return response(readStatus("release"), {
        id: 123,
        tag_name: "v1.2.3",
        target_commitish: targetSha,
      });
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

  function postCreateCalls(state) {
    const post = state.calls.findIndex(({ method }) => method === "POST");
    return state.calls.slice(post).map(({ method, path }) => `${method} ${path}`);
  }

  const createCall = `POST /repos/${repository}/releases`;
  const tagRead = `GET ${tagPath}`;
  const releaseRead = `GET ${releasePath}`;

  it.each(["tag", "release"])("retries a transient post-create %s 404", async (missing) => {
    const state = releaseState({
      postCreateStatuses: { [missing]: [404, 404] },
      pullRequestLabels: ["autorelease: pending"],
    });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).resolves.toEqual({ releaseAuthorized: true, releaseCreated: true, sha, tagName: "v1.2.3" });
    expect(postCreateCalls(state)).toEqual([
      createCall,
      tagRead,
      releaseRead,
      tagRead,
      releaseRead,
      tagRead,
      releaseRead,
      `POST /repos/${repository}/issues/26/labels`,
      `DELETE /repos/${repository}/issues/26/labels/autorelease%3A%20pending`,
      `GET /repos/${repository}/pulls/26`,
    ]);
  });

  it("fails closed when the post-create 404 mismatch outlasts the retry window", async () => {
    const state = releaseState({ postCreateStatuses: { tag: Array(5).fill(404) } });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).rejects.toThrow("partial release state; refusing to repair it");
    expect(postCreateCalls(state)).toEqual([
      createCall,
      ...Array.from({ length: 5 }, () => [tagRead, releaseRead]).flat(),
    ]);
  });

  const otherSha = "f".repeat(40);
  it.each([
    [{ postCreateStatuses: { tag: [404], release: [404] } }, "exact tested SHA"],
    [{ postCreateStatuses: { release: [503] } }, "release readback failed with HTTP 503"],
    [{ tagSha: otherSha, targetSha: otherSha }, "exact tested SHA"],
    [{ tagSha: otherSha }, "tag and release target disagree"],
    [{ tagSha: otherSha, postCreateStatuses: { release: [404] } }, "exact tested SHA"],
    [{ targetSha: otherSha, postCreateStatuses: { tag: [404] } }, "exact tested SHA"],
    [
      { targetSha: "main", postCreateStatuses: { tag: [404] } },
      "release target must be a full immutable commit SHA",
    ],
  ])("does not retry other post-create states (%j)", async (stateOptions, error) => {
    const state = releaseState({ ...stateOptions, pullRequestLabels: ["autorelease: pending"] });

    await expect(
      createOrVerifyImmutableRelease(options({ fetcher: state.fetcher })),
    ).rejects.toThrow(error);
    expect(postCreateCalls(state)).toEqual([createCall, tagRead, releaseRead]);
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

  it.each([tagPath, releasePath])(
    "rejects a partial existing state immediately (%s)",
    async (missing) => {
      const state = releaseState({ existing: true });
      const fetcher = vi.fn(async (url, request) => {
        if (new URL(url).pathname === missing && fetcher.mock.calls.length <= 2) {
          return response(404, { message: "Not Found" });
        }
        return state.fetcher(url, request);
      });

      await expect(createOrVerifyImmutableRelease(options({ fetcher }))).rejects.toThrow(
        "partial release state",
      );
      expect(
        fetcher.mock.calls.map(([url, request]) => [new URL(url).pathname, request.method]),
      ).toEqual([
        [tagPath, undefined],
        [releasePath, undefined],
      ]);
    },
  );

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
