# Maintainer notes

Maintainer-only working notes. This page is excluded from the published documentation site in
`docs.toml`; keep it that way.

## Issues

- Work is tracked in this repository's GitHub issues. The queue is the open issues labelled `ready`.
- Ids such as `MSS-0042` come from a retired private tracker and have nothing to look up. Its design
  documents are kept unchanged under `.github/tracker/history/`.

## Deployment

- A merged release pull request publishes an immutable release and stops there. Production is deployed
  from a private operations repository, which checks out the release tag by exact commit. See
  [deployment](operations/deployment.md).

## Pull requests

- Every change lands by pull request with auto-merge
  (`gh pr merge <n> --auto --squash --match-head-commit <sha>`); the `main` ruleset has no bypass
  actor and requires `ci-success`.
- Release pull requests carry the `Task: none` footer from `release-please-config.json`, and
  Renovate pull requests the one from `renovate.json`; both are needed by the evidence check.
- Editing a pull request body starts no run. Push a commit or re-run the failed job to check the
  edited body.
- CodeQL and the container scan run on pushes to `main`, because a fork's token cannot upload their
  results. A release waits for them through `ci-success`.
