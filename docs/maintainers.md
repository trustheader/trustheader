# Maintainer notes

Maintainer-only working notes. This page is excluded from the published documentation site in
`docs.toml`; keep it that way.

## Tracker

- Work is tracked in this repository's GitHub issues and the m7kni GitHub Project (number 2).
  `just tracker <command>` wraps the tracker tool with this repository's settings; only the
  maintainer or the loop root writes issues and the Project.
- `just tracker queue` lists open issues at Status `Ready`. `just tracker claim <n> --lane main`
  claims one, and `just tracker close <n> --pr <pr>` closes it once its pull request merged with
  passing acceptance evidence.
- `just issue MSS-0042` prints the issue a board id from before the move became. The committed map
  is `.github/tracker/id-map.json`.
- The Backlog.md board is removed. Its documents live under `.github/tracker/history/`, byte for
  byte, and the `backlog-freeze` job in `ci.yml` refuses any added or changed file under `backlog/`.
- Issues that were In progress on the old board imported with Status In progress; reset a stale one
  to Ready before queueing it.

## Pull requests

- Every change lands by pull request with auto-merge
  (`gh pr merge <n> --auto --squash --match-head-commit <sha>`); the `main` ruleset has no bypass
  actor and requires `ci-success`.
- Release pull requests carry the `Task: none` footer from `release-please-config.json`, and
  Renovate pull requests the one from `renovate.json`; both are needed by the evidence check.
- The `edited` pull request trigger re-runs CI when a body changes, which re-runs the evidence
  check against the edited body.
