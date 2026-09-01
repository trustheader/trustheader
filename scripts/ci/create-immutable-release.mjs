import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const DESCENDANT_RECOVERY = Object.freeze({
  mergeSha: "28b8c1f61a62248735ee476eb32e1235d3c90d61",
  version: "0.14.0",
  commits: Object.freeze([
    Object.freeze({
      files: Object.freeze([
        ".github/workflows/ci.yml",
        ".github/workflows/release.yml",
        "scripts/ci/verify-environment-isolation.mjs",
        "scripts/policy/production-deploy.mjs",
        "test/ci/deploy-workflow.test.mjs",
        "test/ci/production-deploy-policy.test.mjs",
        "test/ci/verify-environment-isolation.test.mjs",
      ]),
      sha: "61f4430ffcdcb8901a6ff05d7f467762c47e2f1e",
      subject: "fix: make isolation teardown retries idempotent",
    }),
    Object.freeze({
      files: Object.freeze(["scripts/policy/public-identifiers-baseline.json"]),
      sha: "76724e96322b60a05a347590fa6c225db5ebc4d5",
      subject: "chore: refresh identifier baseline",
    }),
    Object.freeze({
      files: Object.freeze([
        "backlog/tasks/mss-0351 - Automate-production-promotion-so-every-deployment-happens-in-CI-and-none-by-hand.md",
        "scripts/ci/create-immutable-release.mjs",
        "test/ci/immutable-release.test.mjs",
      ]),
      sha: "9d6a85126b5f066c392b275e6af48fac7ea0d61b",
      subject: "fix: recover immutable release at tested descendant",
    }),
    Object.freeze({
      files: Object.freeze(["scripts/policy/public-identifiers-baseline.json"]),
      sha: "7c3f06aa6b668d955c99e9c1d43d71707b5633aa",
      subject: "chore: refresh identifier baseline",
    }),
    Object.freeze({
      files: Object.freeze([
        "backlog/tasks/mss-0360 - Make-operator-timestamp-month-abbreviation-deterministic-across-runtimes.md",
        "src/client/presentation.jsx",
        "test/client/presentation-consistency.test.js",
      ]),
      sha: "309b31d87880d585f844945c60361fc602752c84",
      subject: "fix: stabilize operator timestamp months",
    }),
    Object.freeze({
      files: Object.freeze([
        "scripts/ci/create-immutable-release.mjs",
        "test/ci/immutable-release.test.mjs",
      ]),
      subject: "fix: extend immutable release recovery to green head",
    }),
    Object.freeze({
      files: Object.freeze(["scripts/policy/public-identifiers-baseline.json"]),
      subject: "chore: refresh identifier baseline",
    }),
  ]),
});

function object(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function releaseNotes(changelog, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const heading = new RegExp(`^## \\[${escaped}\\][^\\n]*$`, "mu");
  const match = heading.exec(changelog);
  if (match === null) throw new Error(`CHANGELOG.md has no release heading for ${version}`);
  const start = match.index + match[0].length;
  const remainder = changelog.slice(start);
  const next = /^## \[/mu.exec(remainder);
  const notes = remainder.slice(0, next?.index ?? remainder.length).trim();
  if (notes.length === 0) throw new Error(`CHANGELOG.md has no release notes for ${version}`);
  return notes;
}

async function responseJson(response, label) {
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = body && typeof body.message === "string" ? `: ${body.message}` : "";
    throw new Error(`${label} failed with HTTP ${response.status}${message}`);
  }
  return object(body, label);
}

async function responseArray(response, label) {
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message =
      body !== null && typeof body === "object" && typeof body.message === "string"
        ? `: ${body.message}`
        : "";
    throw new Error(`${label} failed with HTTP ${response.status}${message}`);
  }
  if (!Array.isArray(body)) throw new Error(`${label} must be a JSON array`);
  return body;
}

function apiClient(apiOrigin, repository, token, fetcher) {
  const origin = `${apiOrigin.replace(/\/$/u, "")}/repos/${repository}`;
  const request = async (path, options = {}) =>
    fetcher(`${origin}${path}`, {
      ...options,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...options.headers,
      },
    });
  const optional = async (path, label) => {
    const response = await request(path);
    if (response.status === 404) return undefined;
    return responseJson(response, label);
  };
  return { optional, request };
}

async function resolveTagSha(api, tagName, tag) {
  const tagObject = object(tag.object, `${tagName} tag object`);
  if (!FULL_SHA.test(tagObject.sha)) throw new Error(`${tagName} tag has a malformed SHA`);
  if (tagObject.type === "commit") return tagObject.sha;
  if (tagObject.type !== "tag") throw new Error(`${tagName} tag has unsupported object type`);
  const annotated = await responseJson(
    await api.request(`/git/tags/${tagObject.sha}`),
    `${tagName} annotated tag readback`,
  );
  const target = object(annotated.object, `${tagName} annotated tag target`);
  if (target.type !== "commit" || !FULL_SHA.test(target.sha)) {
    throw new Error(`${tagName} annotated tag does not resolve to a full commit SHA`);
  }
  return target.sha;
}

async function verifyExactReleaseState(api, tagName, expectedSha) {
  const tag = await api.optional(`/git/ref/tags/${tagName}`, `${tagName} tag readback`);
  const release = await api.optional(`/releases/tags/${tagName}`, `${tagName} release readback`);
  if ((tag === undefined) !== (release === undefined)) {
    throw new Error(`${tagName} has partial release state; refusing to repair it`);
  }
  if (tag === undefined) return { exists: false };

  const tagSha = await resolveTagSha(api, tagName, tag);
  const releaseTarget = release.target_commitish;
  if (!FULL_SHA.test(releaseTarget ?? "")) {
    throw new Error(`${tagName} release target must be a full immutable commit SHA`);
  }
  if (tagSha !== releaseTarget) {
    throw new Error(`${tagName} tag and release target disagree`);
  }
  return { exists: true, matchesExpected: tagSha === expectedSha };
}

async function releasePullRequest(api, sha, version) {
  const commit = await responseJson(await api.request(`/commits/${sha}`), `${sha} commit readback`);
  if (commit.sha !== sha || !Array.isArray(commit.parents) || commit.parents.length !== 2) {
    return undefined;
  }
  const changedFiles = new Set(
    Array.isArray(commit.files) ? commit.files.map((file) => file?.filename) : [],
  );
  if (
    ![".release-please-manifest.json", "package.json", "CHANGELOG.md"].every((file) =>
      changedFiles.has(file),
    )
  ) {
    return undefined;
  }

  const pullRequestResponse = await api.request(`/commits/${sha}/pulls?per_page=100`);
  if (/rel="next"/u.test(pullRequestResponse.headers.get("link") ?? "")) {
    throw new Error(`${sha} associated pull requests exceed one API page`);
  }
  const pullRequests = await responseArray(pullRequestResponse, `${sha} associated pull requests`);
  const title = `chore(main): release ${version}`;
  const matchingPullRequests = pullRequests.filter(
    (pullRequest) =>
      pullRequest !== null &&
      typeof pullRequest === "object" &&
      pullRequest.base?.ref === "main" &&
      typeof pullRequest.head?.ref === "string" &&
      pullRequest.head.ref.startsWith("release-please--branches--main--components--") &&
      pullRequest.merge_commit_sha === sha &&
      typeof pullRequest.merged_at === "string" &&
      pullRequest.title === title,
  );
  if (matchingPullRequests.length !== 1) return undefined;
  const [pullRequest] = matchingPullRequests;
  if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number <= 0) {
    throw new Error(`${sha} release pull request has a malformed number`);
  }
  if (!Array.isArray(pullRequest.labels)) {
    throw new Error(`${sha} release pull request has malformed labels`);
  }
  return pullRequest;
}

function pullRequestLabelNames(pullRequest) {
  const labelNames = new Set();
  for (const label of pullRequest.labels) {
    if (label === null || typeof label !== "object" || typeof label.name !== "string") {
      throw new Error(`release pull request ${pullRequest.number} has malformed labels`);
    }
    labelNames.add(label.name);
  }
  return labelNames;
}

function exactFiles(commit, expectedFiles) {
  if (!Array.isArray(commit.files)) return false;
  const actual = commit.files.map((file) => file?.filename);
  return (
    actual.every((file) => typeof file === "string") &&
    actual.length === expectedFiles.length &&
    new Set(actual).size === actual.length &&
    expectedFiles.every((file) => actual.includes(file))
  );
}

function exactCommit(commit, sha, expected) {
  if (
    commit.sha !== sha ||
    !Array.isArray(commit.parents) ||
    commit.parents.length !== 1 ||
    !FULL_SHA.test(commit.parents[0]?.sha ?? "") ||
    typeof commit.commit?.message !== "string"
  ) {
    return false;
  }
  const subject = commit.commit.message.split("\n", 1)[0];
  return (
    subject === expected.subject &&
    (expected.sha === undefined || expected.sha === sha) &&
    exactFiles(commit, expected.files)
  );
}

async function descendantRecoveryPullRequest(api, sha, version, releaseExists) {
  if (version !== DESCENDANT_RECOVERY.version || sha === DESCENDANT_RECOVERY.mergeSha) {
    return undefined;
  }

  const observed = [];
  let cursor = sha;
  for (let index = 0; index < DESCENDANT_RECOVERY.commits.length; index += 1) {
    const commit = await responseJson(
      await api.request(`/commits/${cursor}`),
      `${cursor} descendant recovery commit readback`,
    );
    observed.unshift({ commit, sha: cursor });
    const parent = commit.parents?.[0]?.sha;
    if (!FULL_SHA.test(parent ?? "")) return undefined;
    cursor = parent;
  }
  if (cursor !== DESCENDANT_RECOVERY.mergeSha) return undefined;
  if (
    !observed.every(({ commit, sha: commitSha }, index) =>
      exactCommit(commit, commitSha, DESCENDANT_RECOVERY.commits[index]),
    )
  ) {
    return undefined;
  }

  const mergeCommit = await responseJson(
    await api.request(`/commits/${DESCENDANT_RECOVERY.mergeSha}`),
    `${DESCENDANT_RECOVERY.mergeSha} recovery release merge readback`,
  );
  if (
    mergeCommit.sha !== DESCENDANT_RECOVERY.mergeSha ||
    !Array.isArray(mergeCommit.parents) ||
    mergeCommit.parents.length !== 2 ||
    !mergeCommit.parents.every((parent) => FULL_SHA.test(parent?.sha ?? "")) ||
    !exactFiles(mergeCommit, [
      ".release-please-manifest.json",
      "CHANGELOG.md",
      "package-lock.json",
      "package.json",
    ])
  ) {
    return undefined;
  }

  const pullRequest = await releasePullRequest(api, DESCENDANT_RECOVERY.mergeSha, version);
  if (pullRequest === undefined) return undefined;
  const labels = pullRequestLabelNames(pullRequest);
  const expectedLifecycle = releaseExists
    ? labels.has("autorelease: tagged") || labels.has("autorelease: pending")
    : labels.has("autorelease: pending") && !labels.has("autorelease: tagged");
  return expectedLifecycle ? pullRequest : undefined;
}

async function reconcileReleasePullRequestLifecycle(api, pullRequest) {
  const labelNames = pullRequestLabelNames(pullRequest);
  if (!labelNames.has("autorelease: tagged")) {
    await responseArray(
      await api.request(`/issues/${pullRequest.number}/labels`, {
        body: JSON.stringify({ labels: ["autorelease: tagged"] }),
        method: "POST",
      }),
      `release pull request ${pullRequest.number} tagged-label addition`,
    );
  }
  if (labelNames.has("autorelease: pending")) {
    const removal = await api.request(
      `/issues/${pullRequest.number}/labels/${encodeURIComponent("autorelease: pending")}`,
      { method: "DELETE" },
    );
    if (removal.status === 404) {
      const readback = await responseJson(
        await api.request(`/pulls/${pullRequest.number}`),
        `release pull request ${pullRequest.number} label readback`,
      );
      if (
        readback.number !== pullRequest.number ||
        pullRequestLabelNames(readback).has("autorelease: pending")
      ) {
        throw new Error(
          `release pull request ${pullRequest.number} pending label remains after deletion`,
        );
      }
    } else {
      await responseArray(
        removal,
        `release pull request ${pullRequest.number} pending-label removal`,
      );
    }
  }

  const readback = await responseJson(
    await api.request(`/pulls/${pullRequest.number}`),
    `release pull request ${pullRequest.number} final lifecycle readback`,
  );
  if (readback.number !== pullRequest.number) {
    throw new Error(
      `release pull request ${pullRequest.number} lifecycle readback changed identity`,
    );
  }
  const finalLabels = pullRequestLabelNames(readback);
  if (!finalLabels.has("autorelease: tagged") || finalLabels.has("autorelease: pending")) {
    throw new Error(
      `release pull request ${pullRequest.number} lifecycle did not reconcile to tagged-only`,
    );
  }
}

export async function createOrVerifyImmutableRelease({
  apiOrigin,
  fetcher = globalThis.fetch,
  files,
  repository,
  sha,
  token,
}) {
  if (!FULL_SHA.test(sha ?? "")) throw new Error("workflow SHA must be a full commit ID");
  if (!/^[^/\s]+\/[^/\s]+$/u.test(repository ?? "")) {
    throw new Error("GITHUB_REPOSITORY must be owner/repository");
  }
  if (typeof token !== "string" || token.length === 0) throw new Error("GH_TOKEN is required");
  if (typeof apiOrigin !== "string" || !/^https:\/\/[^/]+$/u.test(apiOrigin)) {
    throw new Error("GITHUB_API_URL must be an HTTPS origin");
  }
  if (typeof fetcher !== "function") throw new Error("fetch implementation is required");

  const read = async (name) => files?.[name] ?? readFile(name, "utf8");
  const [manifestText, packageText, changelog] = await Promise.all([
    read(".release-please-manifest.json"),
    read("package.json"),
    read("CHANGELOG.md"),
  ]);
  const manifest = object(JSON.parse(manifestText), ".release-please-manifest.json");
  const packageJson = object(JSON.parse(packageText), "package.json");
  const version = manifest["."];
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new Error("release manifest version is invalid");
  }
  if (packageJson.version !== version) {
    throw new Error("release manifest and package.json version mismatch");
  }

  const tagName = `v${version}`;
  const notes = releaseNotes(changelog, version);
  const api = apiClient(apiOrigin, repository, token, fetcher);
  const initial = await verifyExactReleaseState(api, tagName, sha);
  if (initial.exists && !initial.matchesExpected) {
    return {
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName,
    };
  }
  const directPullRequest = await releasePullRequest(api, sha, version);
  const pullRequest =
    directPullRequest ?? (await descendantRecoveryPullRequest(api, sha, version, initial.exists));
  if (initial.exists && pullRequest === undefined) {
    throw new Error(`${tagName} matches the tested SHA but is not a proved release pull request`);
  }
  if (!initial.exists && pullRequest === undefined) {
    return {
      releaseAuthorized: false,
      releaseCreated: false,
      sha,
      tagName,
    };
  }
  let releaseCreated = false;
  if (!initial.exists) {
    await responseJson(
      await api.request("/releases", {
        body: JSON.stringify({
          body: notes,
          draft: false,
          name: tagName,
          prerelease: false,
          tag_name: tagName,
          target_commitish: sha,
        }),
        method: "POST",
      }),
      `${tagName} release creation`,
    );
    releaseCreated = true;

    // This readback is deliberately inside the creation operation. No release
    // output is authorized until both GitHub objects resolve to the immutable
    // workflow_run SHA that was checked out and tested.
    const created = await verifyExactReleaseState(api, tagName, sha);
    if (!created.exists || !created.matchesExpected) {
      throw new Error(`${tagName} did not resolve to the exact tested SHA after creation`);
    }
  }
  await reconcileReleasePullRequestLifecycle(api, pullRequest);

  return { releaseAuthorized: true, releaseCreated, sha, tagName };
}

async function main() {
  const result = await createOrVerifyImmutableRelease({
    apiOrigin: process.env.GITHUB_API_URL,
    repository: process.env.GITHUB_REPOSITORY,
    sha: process.env.STAGING_SHA,
    token: process.env.GH_TOKEN,
  });
  const output = process.env.GITHUB_OUTPUT;
  if (typeof output !== "string" || output.length === 0)
    throw new Error("GITHUB_OUTPUT is required");
  await appendFile(
    output,
    [
      `release_authorized=${result.releaseAuthorized}`,
      `release_created=${result.releaseCreated}`,
      `sha=${result.sha}`,
      `tag_name=${result.tagName}`,
      "",
    ].join("\n"),
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
