/* global process */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createBaseline,
  identifierFingerprint,
  scanDecodedContent,
  scanRepository,
} from "../../scripts/policy/public-identifiers.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const identifierCheck = path.join(repositoryRoot, "scripts/policy/public-identifiers.mjs");
const temporaryRoots = [];

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function createRepository() {
  const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-identifiers-"));
  temporaryRoots.push(root);
  git(root, ["init", "--initial-branch=main"]);
  git(root, ["config", "user.email", "policy@example.invalid"]);
  git(root, ["config", "user.name", "Policy test"]);
  writeFileSync(
    path.join(root, "tracked.json"),
    JSON.stringify({
      report: "mailto:history@sweep-synthetic-customer.invalid",
    }),
  );
  writeFileSync(path.join(root, "identifier.json"), JSON.stringify({ account_id: "a".repeat(32) }));
  git(root, ["add", "tracked.json", "identifier.json"]);
  git(root, ["commit", "-m", "domain: sweep-synthetic-customer.invalid"]);
  return root;
}

function emptyBaseline() {
  return {
    schemaVersion: 2,
    history: [],
    historyRejects: [],
    commits: [],
    current: [],
    packageLockHistory: [],
  };
}

function writePackageLock(
  root,
  { version, dependencyVersion = "1.0.0", identifier = "approved.release-history.invalid" },
) {
  writeFileSync(
    path.join(root, "package-lock.json"),
    `${JSON.stringify(
      {
        name: "policy-test",
        version,
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "policy-test", version },
          "node_modules/policy-dependency": {
            version: dependencyVersion,
            funding: { url: `https://${identifier}/support` },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

function commitAll(root, message) {
  git(root, ["add", "."]);
  git(root, ["commit", "-m", message]);
}

async function packageLockBaseline(root) {
  writePackageLock(root, { version: "1.0.0" });
  commitAll(root, "add generated lockfile");
  return createBaseline(
    (
      await scanRepository(root, {
        baseline: emptyBaseline(),
        includeFictional: true,
      })
    ).proposed,
  );
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("public identifier policy", () => {
  it("finds identifiers after JSON decoding without returning their value", () => {
    const findings = scanDecodedContent(
      Buffer.from('{"report":"mailto:escaped@sweep\\u002dsynthetic\\u002dcustomer.invalid"}'),
      { includeFictional: true },
    );

    expect(findings).toContainEqual({
      identifierClass: "report-address",
      fingerprint: identifierFingerprint(
        "report-address",
        "escaped@sweep-synthetic-customer.invalid",
      ),
    });
    expect(JSON.stringify(findings)).not.toContain("escaped@sweep-synthetic-customer.invalid");
  });

  it.each(["example.com", "example.net", "example.org"])(
    "exempts documentation apex and descendants of %s",
    (apex) => {
      for (const hostname of [apex, `mail.${apex}`, `deep.mail.${apex}`.toUpperCase()]) {
        expect(
          scanDecodedContent(Buffer.from(`hostname = ${hostname}.\nmailto:reports@${hostname}`)),
        ).toEqual([]);
      }
    },
  );

  it.each([
    ["notexample.com"],
    ["notexample.net"],
    ["notexample.org"],
    ["example.com.policy-sweep.invalid", true],
    ["example.net.policy-sweep.invalid", true],
    ["example.org.policy-sweep.invalid", true],
    ["mail.example.edu"],
    ["mail.policy-sweep.com"],
  ])("still reports non-reserved controls: %s", (hostname, includeFictional = false) => {
    expect(
      scanDecodedContent(Buffer.from(`hostname = ${hostname}`), { includeFictional }),
    ).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("exempts reserved descendants in current files and historical CLI scans", () => {
    const root = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-reserved-identifiers-"));
    temporaryRoots.push(root);
    git(root, ["init", "--initial-branch=main"]);
    git(root, ["config", "user.email", "policy@example.invalid"]);
    git(root, ["config", "user.name", "Policy test"]);
    writeFileSync(
      path.join(root, "tracked.json"),
      JSON.stringify({
        hostname: "historical.mail.example.org",
        report: "reports@mail.example.net",
      }),
    );
    commitAll(root, "reserved hostname mail.example.com");
    writeFileSync(
      path.join(root, "tracked.json"),
      JSON.stringify({ hostname: "current.mail.example.com" }),
    );
    commitAll(root, "current reserved documentation");
    writeFileSync(path.join(root, "baseline.json"), JSON.stringify(emptyBaseline()));
    expect(
      execFileSync(
        process.execPath,
        [identifierCheck, "--root", root, "--baseline", "baseline.json"],
        { encoding: "utf8", timeout: 30_000 },
      ),
    ).toContain("Public identifier check passed");
  });

  it("accepts a reviewed public name exactly, and nothing beneath or beside it", () => {
    const at = String.fromCharCode(64);
    const scan = (text) =>
      scanDecodedContent(Buffer.from(text)).map((finding) => finding.identifierClass);
    expect(scan("hostname = crt.sh\ndomain = snapshot.domain")).toEqual([]);
    expect(scan(`hostname = ${["private", "crt", "sh"].join(".")}`)).toEqual([
      "domain-or-hostname",
    ]);
    expect(scan(`hostname = ${["snapshot.domain", "policy-sweep", "com"].join(".")}`)).toEqual([
      "domain-or-hostname",
    ]);
    expect(scan(`mailto:ops${at}crt.sh`)).toEqual(["report-address"]);
    expect(scan(`account_id${" = "}00000000-0000-4000-8000-000000000002`)).toEqual(["account-id"]);
  });

  it("needs no baseline file, but fails on a named one that is missing", () => {
    const root = createRepository();
    const run = (...args) =>
      spawnSync(process.execPath, [identifierCheck, "--root", root, ...args], { encoding: "utf8" });
    const withoutBaseline = run();
    expect(withoutBaseline.status).toBe(1);
    expect(withoutBaseline.stderr).toContain("identifier.json: account-id");
    expect(run("--baseline", "missing.json").stderr).toContain("ENOENT");
    git(root, ["checkout", "--orphan", "clean"]);
    git(root, ["rm", "-rfq", "."]);
    writeFileSync(path.join(root, "clean.json"), JSON.stringify({ hostname: "mail.example.org" }));
    commitAll(root, "clean history");
    expect(run()).toMatchObject({ status: 0 });
  });

  it("ignores non-deliverable mailboxes that can never be a report address", () => {
    const findings = scanDecodedContent(
      Buffer.from(
        "Co-Authored-By: Someone <noreply@sweep-synthetic-vendor.invalid>\n" +
          "Author: Someone <12484127+someone@users.noreply.sweep-synthetic-forge.invalid>\n",
      ),
      { includeFictional: true },
    );

    expect(findings).toEqual([]);
  });

  it("does not report a source member access as a hostname", () => {
    const dotted = (...parts) => parts["join"](String.fromCharCode(46));
    const findings = scanDecodedContent(
      Buffer.from(
        [
          `${dotted("current_version", "domain")} = ${dotted("p", "domain")}`,
          `domain: ${dotted("uncoveredMx", "join")}(",")`,
          `domain: ${dotted("normalized", "startsWith")}("prefix")`,
          `domain: ${dotted("value", "trim")}(),`,
          ["domain = config", "mail", "host"].join("."),
        ].join("\n"),
      ),
      { includeFictional: true, sourceCode: true },
    );

    expect(findings).toEqual([]);
  });

  it("does not report an RFC 8601 ptype.property name as a hostname", () => {
    const findings = scanDecodedContent(
      Buffer.from(
        [
          "a submission server adds `<host> smtp.user=<hidden>; auth=pass`",
          "<recipient> header.from = sender",
          "<host>policy.dmarc=reject",
          "<mail> body.hash=x",
        ].join("\n"),
      ),
      { includeFictional: true },
    );

    expect(findings).toEqual([]);
  });

  it("still reports smtp-labelled hostnames that are not a property assignment", () => {
    const findings = scanDecodedContent(
      Buffer.from(
        [
          "<host> smtp.invalid",
          "<host> smtp.policy-sweep.invalid=1",
          "<hostname>header.policy-sweep.invalid",
        ].join("\n"),
      ),
      { includeFictional: true },
    );

    expect(findings).toEqual(
      expect.arrayContaining(
        ["smtp.invalid", "smtp.policy-sweep.invalid", "header.policy-sweep.invalid"].map(
          (hostname) => ({
            identifierClass: "domain-or-hostname",
            fingerprint: identifierFingerprint("domain-or-hostname", hostname),
          }),
        ),
      ),
    );
  });

  it("reports a quoted hostname in a source sensitive assignment", () => {
    const hostname = "quoted.policy-sweep.invalid";
    const findings = scanDecodedContent(Buffer.from(`hostname = "${hostname}"`), {
      includeFictional: true,
      sourceCode: true,
    });

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("reports a hostname in a source line comment", () => {
    const hostname = "comment.policy-sweep.invalid";
    const findings = scanDecodedContent(Buffer.from(`// hostname = ${hostname}`), {
      includeFictional: true,
      sourceCode: true,
    });

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("does not report a dotted source member access", () => {
    const findings = scanDecodedContent(Buffer.from("hostname = config.policy.invalid"), {
      includeFictional: true,
      sourceCode: true,
    });

    expect(findings).toEqual([]);
  });

  it("does not synthesize a hostname from quoted source join fragments", () => {
    const findings = scanDecodedContent(
      Buffer.from('hostname = ["mail", "policy-sweep", "invalid"].join(".")'),
      { includeFictional: true, sourceCode: true },
    );

    expect(findings).toEqual([]);
  });

  it("reports a hostname in source template text", () => {
    const hostname = "template.policy-sweep.invalid";
    const findings = scanDecodedContent(Buffer.from("hostname = `" + hostname + "`"), {
      includeFictional: true,
      sourceCode: true,
    });

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("keeps nested template interpolation code excluded and escaped text reportable", () => {
    const hostname = "escaped.policy-sweep.invalid";
    const findings = scanDecodedContent(
      Buffer.from("hostname = `\\${escaped.policy-sweep.invalid} ${`${config.policy.invalid}`}`"),
      { includeFictional: true, sourceCode: true },
    );

    expect(findings).toEqual([
      {
        identifierClass: "domain-or-hostname",
        fingerprint: identifierFingerprint("domain-or-hostname", hostname),
      },
    ]);
  });

  it("reports a hostname inside a regex literal with escapes and a character class", () => {
    const hostname = "regex.policysweep.invalid";
    const findings = scanDecodedContent(
      Buffer.from("hostnamePattern = /regex.policysweep.invalid\\/[a-z/]+/u"),
      { includeFictional: true, sourceCode: true },
    );

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("keeps member access after postfix division classified as code", () => {
    const findings = scanDecodedContent(
      Buffer.from("hostname = count++/config.policy.invalid/total"),
      { includeFictional: true, sourceCode: true },
    );

    expect(findings).toEqual([]);
  });

  it("scans deeply nested templates without recursive stack exhaustion", () => {
    const nested = "`${".repeat(6_000) + "value" + "}`".repeat(6_000);

    expect(() =>
      scanDecodedContent(Buffer.from(nested), {
        includeFictional: true,
        sourceCode: true,
      }),
    ).not.toThrow();
  });

  it("reports a literal hostname in a sensitive assignment", () => {
    const hostname = "mail.policy-sweep.invalid";
    const findings = scanDecodedContent(Buffer.from(`hostname = ${hostname}`), {
      includeFictional: true,
    });

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
  });

  it("reports hostname-like bare values at EOF and before a newline", () => {
    const hostname = "mail.policy-sweep.invalid";
    const findings = scanDecodedContent(
      Buffer.from(
        `hostname = ${hostname}\ndomain = ${hostname}\nhost = ${["production", "host"].join(".")}`,
      ),
      { includeFictional: true },
    );

    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", hostname),
    });
    expect(findings).toContainEqual({
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", ["production", "host"].join(".")),
    });
  });

  it("covers reachable history, commit messages, and the current working overlay", async () => {
    const root = createRepository();
    writeFileSync(
      path.join(root, "overlay.json"),
      JSON.stringify({ hostname: "overlay-sweep-synthetic-customer.invalid" }),
    );

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(result.coverage.historyBlobs).toBeGreaterThanOrEqual(1);
    expect(result.coverage.commitMessages).toBeGreaterThanOrEqual(1);
    expect(result.coverage.headPaths).toBeGreaterThanOrEqual(1);
    expect(result.coverage.currentPaths).toBeGreaterThanOrEqual(2);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "history",
          identifierClass: "report-address",
        }),
        expect.objectContaining({
          scope: "commit",
          identifierClass: "domain-or-hostname",
        }),
        expect.objectContaining({ scope: "current", path: "overlay.json" }),
      ]),
    );
  });

  it("ignores machine-local artifacts and unrelated refs in scans and baselines", async () => {
    const root = createRepository();
    writeFileSync(path.join(root, ".gitignore"), "codex/\n");
    commitAll(root, "ignore local artifacts");
    const options = { baseline: emptyBaseline(), includeFictional: true };
    const before = await scanRepository(root, options);
    git(root, ["checkout", "-b", "local-only"]);
    writePackageLock(root, {
      version: "1.0.0",
      identifier: "local-only.example.invalid",
    });
    commitAll(root, "hostname: local-only.example.invalid");
    git(root, ["update-ref", "refs/remotes/origin/local-only", "HEAD"]);
    git(root, ["tag", "local-only-tag"]);
    git(root, ["checkout", "main"]);
    mkdirSync(path.join(root, "codex"));
    writeFileSync(
      path.join(root, "codex", "artifact.json"),
      '{"account_id":"' + "b".repeat(32) + '"}',
    );
    const after = await scanRepository(root, options);
    expect(after).toEqual(before);
    expect(createBaseline(after.proposed)).toEqual(createBaseline(before.proposed));
  });

  it("checks dirty and untracked content without approving it in the baseline", async () => {
    const root = createRepository();
    const options = { baseline: emptyBaseline(), includeFictional: true };
    const before = await scanRepository(root, options);
    writeFileSync(
      path.join(root, "identifier.json"),
      JSON.stringify({ account_id: "c".repeat(32) }),
    );
    writeFileSync(
      path.join(root, "untracked.json"),
      JSON.stringify({ account_id: "d".repeat(32) }),
    );
    const after = await scanRepository(root, options);
    expect(after.findings).toContainEqual(
      expect.objectContaining({ scope: "current", path: "untracked.json" }),
    );
    expect(createBaseline(after.proposed)).toEqual(createBaseline(before.proposed));
  });

  it("omits tracked paths deleted from the working overlay", async () => {
    const root = createRepository();
    git(root, ["rm", "identifier.json"]);

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(result.coverage.currentPaths).toBe(1);
    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "current", path: "identifier.json" }),
    );
  });

  it("scans a symbolic link to a directory as its link text instead of failing", async () => {
    const root = createRepository();
    mkdirSync(path.join(root, "skills", "example"), { recursive: true });
    writeFileSync(path.join(root, "skills", "example", "SKILL.md"), "A skill.\n");
    mkdirSync(path.join(root, "links"));
    symlinkSync("../skills/example", path.join(root, "links", "example"));
    git(root, ["add", "skills/example/SKILL.md", "links/example"]);
    git(root, ["commit", "-m", "link"]);

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(result.coverage.currentPaths).toBe(4);
    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "current", path: "links/example" }),
    );
  });

  it("reports an untracked directory link's text and scans the target file at its own path", async () => {
    const root = createRepository();
    const directory = "link-target@policy-sweep.invalid";
    const targetFile = `${directory}/report.txt`;
    const targetAddress = "target-content@policy-sweep.invalid";
    mkdirSync(path.join(root, directory));
    writeFileSync(path.join(root, targetFile), `mailto:${targetAddress}\n`);
    symlinkSync(directory, path.join(root, "directory-link"));

    const { findings } = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(findings.filter(({ path }) => path === "directory-link")).toEqual([
      {
        scope: "current",
        path: "directory-link",
        identifierClass: "report-address",
        fingerprint: identifierFingerprint("report-address", directory),
      },
    ]);
    const targetFingerprint = identifierFingerprint("report-address", targetAddress);
    expect(findings.filter(({ fingerprint }) => fingerprint === targetFingerprint)).toEqual([
      {
        scope: "current",
        path: targetFile,
        identifierClass: "report-address",
        fingerprint: targetFingerprint,
      },
    ]);
  });

  it("reports an untracked dangling link's text", async () => {
    const root = createRepository();
    const missingTarget = "missing-target@policy-sweep.invalid";
    symlinkSync(missingTarget, path.join(root, "dangling-link"));

    const { findings } = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    expect(findings.filter(({ path }) => path === "dangling-link")).toEqual([
      {
        scope: "current",
        path: "dangling-link",
        identifierClass: "report-address",
        fingerprint: identifierFingerprint("report-address", missingTarget),
      },
    ]);
  });

  it("allows only the exact historical objects and fails an overlay reintroduction", async () => {
    const root = createRepository();
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = createBaseline(firstPass.proposed);
    writeFileSync(path.join(root, "baseline.json"), `${JSON.stringify(baseline)}\n`);

    expect((await scanRepository(root, { baseline, includeFictional: true })).findings).toEqual([]);
    writeFileSync(
      path.join(root, "reintroduced.txt"),
      "mailto:history@sweep-synthetic-customer.invalid\n",
    );
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });
    const output = JSON.stringify(result.findings);

    expect(result.findings).toContainEqual(
      expect.objectContaining({ scope: "current", path: "reintroduced.txt" }),
    );
    expect(output).not.toContain("history@sweep-synthetic-customer.invalid");
  });

  it("inherits an approved historical fingerprint across a new blob at the same path", async () => {
    const root = createRepository();
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = createBaseline(firstPass.proposed);

    git(root, ["rm", "tracked.json"]);
    commitAll(root, "delete reviewed identifier carrier");
    writeFileSync(
      path.join(root, "tracked.json"),
      JSON.stringify({
        report: "mailto:history@sweep-synthetic-customer.invalid",
        reviewed: true,
      }),
    );
    commitAll(root, "restore reviewed identifier carrier");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "history", path: "tracked.json" }),
    );
  });

  it("does not inherit an approved historical fingerprint at a different path", async () => {
    const root = createRepository();
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = createBaseline(firstPass.proposed);

    git(root, ["mv", "tracked.json", "historical-copy.json"]);
    writeFileSync(
      path.join(root, "historical-copy.json"),
      JSON.stringify({
        report: "mailto:history@sweep-synthetic-customer.invalid",
        copied: true,
      }),
    );
    commitAll(root, "move approved identifier to another historical path");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        scope: "history",
        path: "historical-copy.json",
      }),
    );
  });

  it("rejects a new historical fingerprint at an approved path", async () => {
    const root = createRepository();
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = createBaseline(firstPass.proposed);
    const identifier = "fresh@sweep-synthetic-second.invalid";

    writeFileSync(
      path.join(root, "tracked.json"),
      JSON.stringify({ report: `mailto:${identifier}` }),
    );
    commitAll(root, "change reviewed identifier");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        scope: "history",
        path: "tracked.json",
        fingerprint: identifierFingerprint("report-address", identifier),
      }),
    );
  });

  it("inherits approved package-lock history across only root version changes", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);

    writePackageLock(root, { version: "1.0.1" });
    commitAll(root, "release 1.0.1");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "history", path: "package-lock.json" }),
    );
  });

  it("inherits approved package-lock history in a depth-one release checkout", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);

    git(root, ["checkout", "-b", "release"]);
    writePackageLock(root, { version: "1.0.1" });
    commitAll(root, "release 1.0.1");

    const shallowRoot = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-identifiers-shallow-"));
    temporaryRoots.push(shallowRoot);
    rmSync(shallowRoot, { recursive: true });
    execFileSync(
      "git",
      ["clone", "--depth", "1", "--branch", "release", `file://${root}`, shallowRoot],
      { encoding: "utf8" },
    );
    const result = await scanRepository(shallowRoot, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ scope: "history", path: "package-lock.json" }),
    );
  });

  it("rejects a new package-lock identifier without returning its value", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);
    const identifier = "new.release-history.invalid";

    writePackageLock(root, { version: "1.0.1", identifier });
    commitAll(root, "release with changed dependency metadata");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });
    const output = JSON.stringify(result.findings);

    expect(result.findings).toContainEqual(
      expect.objectContaining({
        scope: "history",
        path: "package-lock.json",
        fingerprint: identifierFingerprint("domain-or-hostname", identifier),
      }),
    );
    expect(output).not.toContain(identifier);
  });

  it("does not inherit package-lock history after a dependency change", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);

    writePackageLock(root, { version: "1.0.1", dependencyVersion: "1.0.1" });
    commitAll(root, "change dependency content");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({ scope: "history", path: "package-lock.json" }),
    );
  });

  it("does not extend package-lock approval to another current path", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);

    writeFileSync(
      path.join(root, "copied-lock.json"),
      execFileSync("git", ["show", "HEAD:package-lock.json"], { cwd: root }),
    );
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({ scope: "current", path: "copied-lock.json" }),
    );
  });

  it("does not canonicalise a lockfile blob reachable at another historical path", async () => {
    const root = createRepository();
    const baseline = await packageLockBaseline(root);

    writePackageLock(root, { version: "1.0.1" });
    writeFileSync(
      path.join(root, "z-historical-lock-copy.json"),
      readFileSync(path.join(root, "package-lock.json")),
    );
    commitAll(root, "reuse changed lockfile blob at another path");
    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toContainEqual(
      expect.objectContaining({ scope: "history", path: "package-lock.json" }),
    );
  });

  it("exempts public registry, source, and funding hostnames in package-lock.json across dependency updates", async () => {
    const root = createRepository();
    const publicRegistry = "registry.npmjs.org";
    const publicFunding = [
      "opencollective.com",
      "github.com",
      "polar.sh",
      "paypal.me",
      "tidelift.com",
      "eslint.org",
    ];
    const writePublicLock = (version, dependencyVersion) => {
      writeFileSync(
        path.join(root, "package-lock.json"),
        `${JSON.stringify(
          {
            name: "policy-test",
            version,
            lockfileVersion: 3,
            requires: true,
            packages: {
              "": { name: "policy-test", version },
              "node_modules/lodash.merge": {
                version: dependencyVersion,
                resolved: `https://${publicRegistry}/lodash.merge/-/lodash.merge-${dependencyVersion}.tgz`,
                funding: publicFunding.map((provider) => ({
                  type: "individual",
                  url: `https://${provider}/sponsors/policy-dependency`,
                })),
              },
              "node_modules/shorthand-funding-dependency": {
                version: dependencyVersion,
                resolved: `git+https://${publicFunding[1]}/policy-org/policy-repo.git#deadbeef`,
                funding: `https://${publicFunding[0]}/policy-dependency`,
              },
            },
          },
          null,
          2,
        )}\n`,
      );
    };

    writePublicLock("1.0.0", "1.0.0");
    commitAll(root, "add lockfile with public package metadata");
    const baseline = createBaseline(
      (await scanRepository(root, { baseline: emptyBaseline(), includeFictional: true })).proposed,
    );

    writePublicLock("1.0.0", "1.1.0");
    commitAll(root, "update dependency version in lockfile");

    const updatedResult = await scanRepository(root, { baseline, includeFictional: true });
    expect(updatedResult.findings).toEqual([]);

    const unbaselinedResult = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: false,
    });
    expect(
      unbaselinedResult.findings.filter((finding) => finding.path === "package-lock.json"),
    ).toEqual([]);
  });

  it("recognises public funding in the spec lockfile but still reports private hosts", async () => {
    const root = createRepository();
    const publicFunding = "opencollective.com";
    const privateRegistry = "registry.private-corp.invalid";
    const lockPath = "spec/package-lock.json";
    mkdirSync(path.join(root, "spec"));
    writeFileSync(
      path.join(root, lockPath),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "node_modules/example": {
            funding: { url: `https://${publicFunding}/example` },
            resolved: `https://${privateRegistry}/example.tgz`,
          },
        },
      }),
    );
    commitAll(root, "add spec dependency metadata");
    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    for (const scope of ["current", "history"]) {
      expect(result.findings.filter((f) => f.path === lockPath && f.scope === scope)).toEqual([
        expect.objectContaining({
          identifierClass: "domain-or-hostname",
          fingerprint: identifierFingerprint("domain-or-hostname", privateRegistry),
        }),
      ]);
    }
  });

  it("still rejects private hostnames in package-lock.json and public hostnames in other files", async () => {
    const root = createRepository();
    const privateRegistry = "registry.private-corp.invalid";
    const escapedPrivateRegistry = "escaped-registry.private-corp.invalid";
    const privateFunding = "funding.private-corp.invalid";
    const spoofedPublic = "github.com.private-corp.invalid";
    const publicForge = "github.com";
    const deliverableOnForge = `ops@${publicForge}`;

    const lockText = JSON.stringify(
      {
        name: "policy-test",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "policy-test", version: "1.0.0" },
          "node_modules/private-registry-pkg": {
            version: "1.0.0",
            resolved: `https://${privateRegistry}/private-registry-pkg/-/private-registry-pkg-1.0.0.tgz`,
            funding: `https://${privateFunding}/support`,
          },
          "node_modules/escaped-registry-pkg": {
            version: "1.0.0",
            resolved: "PLACEHOLDER_ESCAPED_REGISTRY",
          },
          "node_modules/spoofed-funding-pkg": {
            version: "1.0.0",
            funding: { url: `https://${spoofedPublic}/sponsors/pkg` },
            author: deliverableOnForge,
          },
        },
      },
      null,
      2,
    ).replace(
      "PLACEHOLDER_ESCAPED_REGISTRY",
      "https://escaped\\u002dregistry.private-corp.invalid/escaped-pkg/-/escaped-pkg-1.0.0.tgz",
    );

    writeFileSync(path.join(root, "package-lock.json"), `${lockText}\n`);
    writeFileSync(
      path.join(root, "other.json"),
      JSON.stringify({
        hostname: "other.private-corp.invalid",
        url: `https://${publicForge}/org/repo`,
      }),
    );
    commitAll(root, "add private lockfile entries and other file entries");

    const result = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });

    for (const candidate of [
      privateRegistry,
      escapedPrivateRegistry,
      privateFunding,
      spoofedPublic,
    ]) {
      expect(result.findings).toContainEqual({
        scope: "current",
        path: "package-lock.json",
        identifierClass: "domain-or-hostname",
        fingerprint: identifierFingerprint("domain-or-hostname", candidate),
      });
      expect(result.findings).toContainEqual({
        scope: "history",
        path: "package-lock.json",
        identifierClass: "domain-or-hostname",
        fingerprint: identifierFingerprint("domain-or-hostname", candidate),
        historyStatus: "origin-unknown",
      });
    }
    expect(result.findings).toContainEqual({
      scope: "current",
      path: "package-lock.json",
      identifierClass: "report-address",
      fingerprint: identifierFingerprint("report-address", deliverableOnForge),
    });
    expect(result.findings).toContainEqual({
      scope: "current",
      path: "other.json",
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", "other.private-corp.invalid"),
    });
    expect(result.findings).toContainEqual({
      scope: "current",
      path: "other.json",
      identifierClass: "domain-or-hostname",
      fingerprint: identifierFingerprint("domain-or-hostname", publicForge),
    });
  });

  function checkHistoryDiagnostics(root) {
    writeFileSync(path.join(root, "baseline.json"), JSON.stringify(emptyBaseline()));
    const result = spawnSync(
      process.execPath,
      [identifierCheck, "--root", root, "--baseline", "baseline.json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("a".repeat(32));
    expect(result.stderr).not.toContain("b".repeat(32));
    return result.stderr
      .split("\n")
      .filter((line) => line.startsWith("- [history") && line.endsWith(": account-id"))
      .sort();
  }

  it("separates pre-existing and new fingerprints at the same historical path", () => {
    const root = createRepository();
    git(root, ["mv", "identifier.json", "old-identifier.json"]);
    commitAll(root, "move the first synthetic identifier within the accepted tree");
    git(root, ["rm", "old-identifier.json"]);
    commitAll(root, "remove the first synthetic identifier from the accepted tree");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    writeFileSync(
      path.join(root, "identifier.json"),
      JSON.stringify({ account_id: "b".repeat(32) }),
    );
    commitAll(root, "add another synthetic identifier");
    git(root, ["mv", "identifier.json", "new-identifier.json"]);
    commitAll(root, "move the second synthetic identifier");
    git(root, ["rm", "new-identifier.json"]);
    commitAll(root, "remove the second synthetic identifier from the checkout");

    expect(checkHistoryDiagnostics(root)).toEqual([
      "- [history: new fingerprint] identifier.json: account-id",
      "- [history: new fingerprint] new-identifier.json: account-id",
      "- [history: pre-existing unbaselined fingerprint] identifier.json: account-id",
      "- [history: pre-existing unbaselined fingerprint] old-identifier.json: account-id",
    ]);
  });

  it("keeps a history finding unknown and failing without an accepted ref", () => {
    expect(checkHistoryDiagnostics(createRepository())).toEqual([
      "- [history: fingerprint origin unknown] identifier.json: account-id",
    ]);
  });

  it("keeps a history finding unknown and failing with a shallow accepted ref", () => {
    const root = createRepository();
    git(root, ["rm", "identifier.json"]);
    commitAll(root, "remove the first synthetic identifier from the accepted tree");
    writeFileSync(
      path.join(root, "identifier.json"),
      JSON.stringify({ account_id: "a".repeat(32) }),
    );
    commitAll(root, "restore the first synthetic identifier");

    const shallowRoot = mkdtempSync(path.join(tmpdir(), "dmarc-reporties-identifiers-shallow-"));
    temporaryRoots.push(shallowRoot);
    git(root, ["clone", "--depth", "2", `file://${root}`, shallowRoot]);
    git(shallowRoot, ["update-ref", "refs/remotes/origin/main", "HEAD^"]);

    expect(checkHistoryDiagnostics(shallowRoot)).toEqual([
      "- [history: fingerprint origin unknown] identifier.json: account-id",
    ]);
  });

  it("keeps CLI failures shape-only", () => {
    const root = createRepository();
    writeFileSync(path.join(root, "baseline.json"), JSON.stringify(emptyBaseline()));
    let output = "";
    try {
      execFileSync(
        process.execPath,
        [identifierCheck, "--root", root, "--baseline", "baseline.json"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      output = error.stderr;
    }

    expect(output).toContain("account-id");
    expect(output).not.toContain("a".repeat(32));
  });

  it("rejects schema version 1 and malformed baselines via CLI and scanRepository", async () => {
    const root = createRepository();
    const invalidBaselines = [
      {
        name: "schemaVersion 1",
        raw: JSON.stringify({
          schemaVersion: 1,
          history: [],
          commits: [],
          current: [],
          packageLockHistory: [],
        }),
        expectedError: "identifier baseline schemaVersion must be 2",
      },
      {
        name: "unsupported schemaVersion",
        raw: JSON.stringify({ ...emptyBaseline(), schemaVersion: 3 }),
        expectedError: "identifier baseline schemaVersion must be 2",
      },
      {
        name: "null root",
        raw: "null",
        expectedError: "identifier baseline schemaVersion must be 2",
      },
      {
        name: "missing historyRejects",
        raw: JSON.stringify({
          schemaVersion: 2,
          history: [],
          commits: [],
          current: [],
          packageLockHistory: [],
        }),
        expectedError: "identifier baseline historyRejects must be an array",
      },
      {
        name: "non-array packageLockHistory",
        raw: JSON.stringify({ ...emptyBaseline(), packageLockHistory: {} }),
        expectedError: "identifier baseline packageLockHistory must be an array",
      },
      {
        name: "malformed history entry",
        raw: JSON.stringify({
          ...emptyBaseline(),
          history: [{ path: "tracked.json", identifierClass: "report-address" }],
        }),
        expectedError: "identifier baseline history entries must be valid records",
      },
      {
        name: "corrupt JSON",
        raw: "{not-json",
        expectedError: "JSON",
      },
    ];

    for (const { raw, expectedError } of invalidBaselines) {
      writeFileSync(path.join(root, "invalid-baseline.json"), raw);
      const cli = spawnSync(
        process.execPath,
        [identifierCheck, "--root", root, "--baseline", "invalid-baseline.json"],
        { encoding: "utf8" },
      );
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain(expectedError);
    }

    await expect(
      scanRepository(root, {
        baseline: {
          schemaVersion: 1,
          history: [],
          commits: [],
          current: [],
        },
        includeFictional: true,
      }),
    ).rejects.toThrow("identifier baseline schemaVersion must be 2");
  });

  it("honours schema v2 historyRejects for a rejected object at an approved path", async () => {
    const root = createRepository();
    const rejectedObject = git(root, ["rev-parse", "HEAD:tracked.json"]).trim();
    writeFileSync(
      path.join(root, "tracked.json"),
      JSON.stringify({
        report: "mailto:history@sweep-synthetic-customer.invalid",
        reviewed: true,
      }),
    );
    commitAll(root, "approve identifier at its existing path");
    const firstPass = await scanRepository(root, {
      baseline: emptyBaseline(),
      includeFictional: true,
    });
    const baseline = {
      ...createBaseline(firstPass.proposed),
      historyRejects: [
        {
          object: rejectedObject,
          identifierClass: "report-address",
          fingerprint: identifierFingerprint(
            "report-address",
            "history@sweep-synthetic-customer.invalid",
          ),
        },
      ],
    };

    const result = await scanRepository(root, {
      baseline,
      includeFictional: true,
    });

    expect(result.findings).toEqual([
      expect.objectContaining({
        scope: "history",
        path: "tracked.json",
        identifierClass: "report-address",
        fingerprint: identifierFingerprint(
          "report-address",
          "history@sweep-synthetic-customer.invalid",
        ),
      }),
    ]);
  });
});
