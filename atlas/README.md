# taste-engine: how it works

Mapped at 2027-01-02 from commit 925f549 by Atlas 1.28.0.

## What this is

11 parts, mostly TypeScript (148 files), shell (7), JavaScript (3), CSS (2), Astro (1) and HTML (1). Work enters through 5 doors; CI and Release each reach 2 parts, and CI is followed because a pull request goes through it. It publishes to npm. It deploys a site to GitHub Pages. People run taste.

## What changed since 2026-12-05 (4bef1b0)

- CI's push trigger now also names `.github/workflows/**` and no longer names `.github/workflows/ci.yml`.
- Release now also starts when a tag matching `v*` is pushed.
- Release no longer starts when a release is published.
- And 1 more change to a door.
- CHANGELOG.md is now read by .github/workflows/release.yml.
- QUICKSTART.md is now read by test/cli/optional-flags.test.ts.
- README.md is now also read by test/cli/optional-flags.test.ts and test/gate/cli-policy.test.ts.
- And 7 more new writers and readers of places.
- 9 files added and 53 changed content, across 7 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main touching 12 paths; or by hand. Runs test/; builds src/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs test/; builds src/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`37 13 * * 3`), Wednesday at 13:37 UTC; or by hand. Runs no file this map can see.
5. **taste** (a command people run). Runs src/cli/index.ts.

## What happens through CI

1. The workflow runs test/ in test; it builds src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs test/, builds src/, uploads dist-tarballs/* and files named at run time to the release, and publishes to npm and creates a GitHub release (on a run by hand, only with dry_run false).

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**taste** (a command people run) runs src/cli/index.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (test), and sits on the path of 3 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since the window holds fewer than 30 qualifying commits.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, canon/, docs/, migrations/, proving/, the repository root and site/. Nothing in this repository writes to them. The data in .claude/ and samples/ is written by no code this map names.

## Where to start

.github/workflows/ci.yml → src/cli/index.ts → src/gate/gate-types.ts → src/core/enums.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 7 reads use paths built at run time and are not named here.
- 15 writes and 73 reads go to a path their caller passes, not to this repository.
- 4 writes and 13 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 1 command is built at run time and not followed.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
