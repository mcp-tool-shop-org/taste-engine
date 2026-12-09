# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [1.0.4] - 2026-12-08

### Security

- **OpenSSF Scorecard & Best Practices hardening.** Added pinned SHA-locked GitHub Actions across CI, Pages, Scorecard, and Release workflows (`persist-credentials: false`, least-privilege permissions), added Dependabot automation, updated `SECURITY.md` with coordinated disclosure SLA and advisory reporting, and added `CONTRIBUTING.md`.
- **Immutable release pipeline & supply-chain provenance.** Upgraded `release.yml` to draft-first immutable release staging with SHA-256 checksums, SLSA build provenance (`actions/attest-build-provenance`), keyless Cosign `.sigstore.json` signatures, and npm OIDC Trusted Publishing on Node 26.14.0.
- **Dependency & path-safety hardening.** Upgraded `zod` (v4), `vitest` (v4), `better-sqlite3` (v12), `express`, and `site` overrides to clear HIGH/CRITICAL lockfile advisories, and tightened path/input validation in `restoreBackup` (rejecting backslash and null-byte traversal cross-platform), `repo-path`, `consolidation`, `policy`, `dimension-prompts`, `verdict-synthesis`, and `watchtower-engine`.

### Added

- **Property-based fuzzing suite.** Added `fast-check` fuzz tests (`test/fuzz/taste-engine.fuzz.test.ts`) covering backup path validation, policy/extraction/verdict synthesis, and core parsing invariants.

## [1.0.3] - 2026-10-15

### Fixed

- **The package manifest is complete for a CI publish.** `package.json` gains `repository`, `homepage` and `bugs`: npm's provenance check requires `repository.url` to match the repository, and refused 1.0.2 without it. The `taste` bin path is written as `dist/cli/index.js`; npm 11 drops a bin entry written as `./dist/cli/index.js`.
- 1.0.2 was tagged but never reached npm. 1.0.3 carries its path-confinement fix.

## [1.0.2] - 2026-10-14

### Security

- **The workbench cannot write outside the portfolio.** The `repo` value in the body of the workbench's org-action routes was joined onto the portfolio directory without a check, so a value such as `../x` made `applyAction` write `gate-policy.json` outside it. A repo name is now one path segment of letters, digits, `.`, `_` or `-`, resolved and checked to lie under the portfolio, in `createAction`, `previewAction`, `applyAction`, `rollbackAction` (which re-checks the name stored in `org-actions.json`) and `importState` (which skips an invalid name in a backup bundle). The routes answer 400. CORS and the server's host binding are unchanged. (CodeQL `js/path-injection`, four alerts.)

### Changed

- **Releases publish from CI.** `release.yml` publishes to npm through Trusted Publishing (OIDC, with provenance) when a GitHub Release is published; 1.0.1 was published by hand.

## [1.0.1] - 2026-03-31

### Added

- `taste extract run --retry <n>` — retry failed passes with exponential backoff (1s/2s/4s)
- Only retries on retryable errors (malformed JSON, Zod validation); network/Ollama errors fail immediately
- Addresses extraction failures on table-heavy READMEs (registry-stats pilot finding)

## [1.0.0] - 2026-03-31

### Added (Phase 5D — Release Hardening)

- `TASTE_PORTFOLIO_DIR` env var — eliminates repetitive `--dir` flags
- `taste status` — one-liner combining org state + alerts + queue + action items
- `taste backup repo/portfolio/restore/export/import` — complete backup/recovery system with dry-run support
- `taste init --check` — auto-runs doctor after init
- Graceful shutdown and port-conflict handling for workbench server
- `TASTE_DEBUG=1` for full stack traces on CLI errors
- RUNBOOK.md — 8-section operator reference
- "No action items. Portfolio is healthy." message in watchtower digest

### Added (Phase 6A — External Pilot + RC)

- External pilot on 3 non-proving repos (CommandUI, Sensor-Humor, Registry-Stats)
- QUICKSTART.md — complete end-to-end walkthrough
- `samples/` — example gate-policy.json, taste.json, portfolio layout
- PILOT-6A.md — success scorecard and RC boundary declaration
- Default model updated from qwen3:14b to qwen2.5:14b

### Fixed

- Default model config now uses `qwen2.5:14b` (was `qwen3:14b` which doesn't exist)

## [1.0.0-pre] - 2026-03-30

### Added

- **Phase 0A–0E: Canon Foundation** — Schema, SQLite persistence, multi-pass extraction (8 passes), human curation loop, artifact review with 4-dimension scoring, calibration feedback engine
- **Phase 0 Proving Run** — 15 role-os artifacts reviewed, verdict calibration fixes applied, multi-claude transfer trial confirmed portability
- **Phase 1A: Revision Mode** — Patch-first repair with re-review pipeline
- **Phase 1B: Structural Repair** — Goal extraction, fault diagnosis, concept replacement for deep drift
- **Phase 2A: Workflow Gate** — Artifact detection, enforcement modes (advisory/warn/required), CI exit codes
- **Phase 2B: Live Rollout** — Gate policy per repo, override receipts with audit trail, promotion doctrine
- **Phase 2C: Goal Redirection** — Briefs for irreparable artifacts with 2-3 canon-compatible directions
- **Phase 3A: Portfolio Onboarding** — Source scanning, policy presets (advisory-starter, docs-heavy, product-copy), guided setup
- **Phase 3B: Portfolio Rollout** — Full adoption path tested on 5 repos (role-os, multi-claude, code-bearings, dogfood-labs, repo-knowledge)
- **Phase 3C: Portfolio Intelligence** — Drift family detection, graduation patterns, preset fit analysis, cross-repo findings
- **Phase 3D: Guided Adoption** — Repo-shape classifier with confidence-aware recommendations
- **Phase 4A: Org Control Plane** — Portfolio matrix, promotion queue, demotion queue, org-wide status
- **Phase 4B: Org Automation** — Alert engine with 7 categories, configurable thresholds, demotion triggers
- **Phase 4C: Org Actions** — Preview/apply/rollback with policy diff and audit receipts
- **Phase 5A: Operator Workbench** — Express API (13 endpoints) + React dark-theme UI at localhost:3200
- **Phase 5B: Scheduled Watchtower** — Snapshot-based change detection, delta engine, digest generation
- 68 CLI commands across init/doctor/ingest/extract/curate/canon/review/calibrate/revise/repair/redirect/gate/onboard/portfolio/org/watchtower/workbench
- 404 tests across 43 test files
- Ollama-first local LLM inference (qwen2.5:14b proven, no paid API)
- Deterministic verdict synthesis with rule-backed verdict ladder
- SQLite + JSON dual persistence
