# Maintenance notes

Context that is otherwise rediscovered by archaeology every few months.
Audience: maintainers and contributors (and maintainer-assistants six months
from now). Everything here is already public or generic practice — machine
-local configuration stays out of the repo by design, including out of this
file.

## Relationship to upstream

This repository is a companion to
[`amosblomqvist/pi-observational-memory`](https://github.com/amosblomqvist/pi-observational-memory)
("Memory system for pi"). All of the original author's commits are preserved
here with identical messages, dates, and author identity; this fork adds its
own work on top (Phases A/B evolution covered by the observation, eviction and
consolidation topics in the README).

**The git histories do not share SHAs.** During a full-history hygiene rewrite
(November 2026), machine-local files and machine-specific strings were removed
from the published history, which re-issued the SHA of every commit — the
original ones included. Consequence: there is no common merge base, so
`git merge upstream` will never resolve, and cherry-picks referencing upstream
SHAs will not apply directly.

Checking upstream for changes, and applying them if any:

```sh
# fetch without touching remotes config
git fetch https://github.com/amosblomqvist/pi-observational-memory.git \
  +refs/heads/*:refs/remotes/upstream/*

# what's new since the snapshot we carry (his commits and ours share messages,
# so compare content, not SHAs)
git log --oneline upstream/main
git diff --stat HEAD upstream/main

# to adopt changes: content-level transfer across unrelated histories
git format-patch upstream/main --stdout > /tmp/new-upstream.patch   # port
# ...then reapply the relevant hunks and commit them here
```

As of this note's writing the upstream has been quiet since 2026-08-25
("updated readme + default config, added license"), which is exactly the point
this fork's inherited history ends at — nothing was missed.

## SonarQube scanning

- A scan runs automatically after every commit (`.git/hooks/post-commit`:
  test coverage, then the scanner). It needs a scanner token in the local,
  uncommitted `.env`; that token is deliberately minimal-permission, so
  analysis-side tooling can push reports but not read `api/measures/*` beyond
  the basics.
- `sonar-project.properties` is intentionally **not** tracked. See the README
  on bring-your-own configuration; the local copy holds the private instance's
  coordinates.

### Coverage accounting: `sonar.tests` is not optional

Without `sonar.tests=tests`, Sonar treats every `.ts` file — test files
included — as source that must be covered. Test files produce no coverage
report of their own, so Sonar scores them 0%:

- overall coverage was reported at ~48% while the actual report showed ~86%
  line coverage;
- new-code coverage was reported at ~2% whenever a commit window was dominated
  by test-file lines — which reads as a scan malfunction but is pure config.

The fix (already in the local template):

```properties
sonar.tests=tests
sonar.test.inclusions=tests/**/*.test.ts
```

With that, only `src/` and `agent/` land in the coverage denominator. If a
future re-scan still shows < 80% new-code coverage, it reflects real gaps in
source coverage — not accounting noise.

### Reading scan results after a fresh scan

Issue dashboards/caches may take a moment to catch up after a scan completes;
verify against the raw issues API (filter by project) before concluding that a
fix didn't close anything.

## History-audit hygiene

The standing rule of this repo in one line: **every committed file is
information**, which is a different audit question from "does it contain a
credential?" — configuration comments, planning prose, dependency manifests
and scratch excludes each tell a stranger something.

Practical rules for contributing here:

- Don't re-introduce machine-local files into the tree. They exist untracked
  on disk and are hidden through the local-only exclude list
  (`.git/info/exclude`), which is why `git status` stays clean while some
  config files are present on a clone.
- Keep private infrastructure references (hosts, internal tool names, local
  doc paths, other project names) out of committed files *and commit
  messages* alike — the earlier rewrite scrubbed both.
- If a public-facing doc or comment needs to name private coordinates, name
  the *kind* of thing instead ("a private SonarQube instance", "a local
  pipeline") rather than the value.
