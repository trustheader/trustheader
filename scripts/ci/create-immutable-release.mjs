import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/u;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const POST_CREATE_READBACK_DELAYS_MS = [250, 500, 1_000, 2_000];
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

function partialReleaseStateError(tagName) {
  return new Error(`${tagName} has partial release state; refusing to repair it`);
}

async function verifyExactReleaseState(api, tagName, expectedSha, { afterCreation = false } = {}) {
  const tag = await api.optional(`/git/ref/tags/${tagName}`, `${tagName} tag readback`);
  const release = await api.optional(`/releases/tags/${tagName}`, `${tagName} release readback`);
  const partial = (tag === undefined) !== (release === undefined);
  if (partial && !afterCreation) throw partialReleaseStateError(tagName);
  if (tag === undefined && release === undefined) return { exists: false };

  const tagSha = tag === undefined ? undefined : await resolveTagSha(api, tagName, tag);
  const releaseTarget = release?.target_commitish;
  if (release !== undefined && !FULL_SHA.test(releaseTarget ?? "")) {
    throw new Error(`${tagName} release target must be a full immutable commit SHA`);
  }
  if (partial) {
    // A 404 is retryable only if the object we can already see points at the tested SHA.
    return { exists: false, retryablePartial: (tagSha ?? releaseTarget) === expectedSha };
  }
  if (tagSha !== releaseTarget) {
    throw new Error(`${tagName} tag and release target disagree`);
  }
  return { exists: true, matchesExpected: tagSha === expectedSha };
}

async function verifyCreatedReleaseState(api, tagName, expectedSha) {
  const read = () => verifyExactReleaseState(api, tagName, expectedSha, { afterCreation: true });
  let state = await read();
  for (const delayMs of POST_CREATE_READBACK_DELAYS_MS) {
    if (!state.retryablePartial) break;
    await delay(delayMs);
    state = await read();
  }
  if (state.retryablePartial) throw partialReleaseStateError(tagName);
  if (!state.exists || !state.matchesExpected) {
    throw new Error(`${tagName} did not resolve to the exact tested SHA after creation`);
  }
}

async function releasePullRequest(api, sha, version) {
  const commit = await responseJson(await api.request(`/commits/${sha}`), `${sha} commit readback`);
  // One parent is a squash merge and two is a merge commit; both are enabled on
  // this repository and both are proved identically by the checks below, which
  // read the merged pull request itself. Requiring two silently stranded a
  // squash-merged release: no tag, no deploy, and a green run with no log line.
  if (
    commit.sha !== sha ||
    !Array.isArray(commit.parents) ||
    commit.parents.length < 1 ||
    commit.parents.length > 2
  ) {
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
  const pullRequest = await releasePullRequest(api, sha, version);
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
    await verifyCreatedReleaseState(api, tagName, sha);
  }
  await reconcileReleasePullRequestLifecycle(api, pullRequest);

  return { releaseAuthorized: true, releaseCreated, sha, tagName };
}

async function main() {
  const result = await createOrVerifyImmutableRelease({
    apiOrigin: process.env.GITHUB_API_URL,
    repository: process.env.GITHUB_REPOSITORY,
    sha: process.env.CI_SHA,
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
