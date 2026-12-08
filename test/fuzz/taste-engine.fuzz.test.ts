import { describe, it, expect, afterEach } from "vitest";
import fc from "fast-check";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import {
  VERDICTS,
  DIMENSION_RATINGS,
  COLLISION_RATINGS,
} from "../../src/core/enums.js";
import {
  ProjectCanonSchema,
  CanonStatementSchema,
  EvidenceRefSchema,
  AlignmentReviewSchema,
  TasteConfigSchema,
  CanonFileSchema,
} from "../../src/core/validate.js";
import {
  LlmPassOutputSchema,
  LlmContradictionOutputSchema,
  LlmExemplarOutputSchema,
} from "../../src/extraction/extraction-validate.js";
import { areSimilar } from "../../src/extraction/consolidation.js";
import {
  synthesizeVerdict,
  extractRatings,
  reconcileVerdict,
  buildVerdictContext,
} from "../../src/review/verdict-synthesis.js";
import { fillPrompt } from "../../src/review/dimension-prompts.js";
import {
  ENFORCEMENT_MODES,
  verdictToGateResult,
  verdictToRepairPath,
  computeOverallResult,
} from "../../src/gate/gate-types.js";
import { shouldSkip, getModeForArtifact } from "../../src/gate/policy.js";
import { DEFAULT_POLICY } from "../../src/gate/policy-types.js";
import { InvalidRepoSlugError, resolveRepoDir } from "../../src/org/repo-path.js";
import { computeDelta } from "../../src/watchtower/watchtower-engine.js";
import { generateOrgAlerts } from "../../src/org/org-alerts.js";
import { restoreBackup } from "../../src/backup/backup-engine.js";

const FUZZ_SEED = 20261208;
const FUZZ_RUNS = 200;

describe("taste-engine property-based fuzz suite", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
    delete (Object.prototype as Record<string, unknown>)["polluted"];
  });

  describe("verdict synthesis & extraction", () => {
    const dimRatingArb = fc.constantFrom(...DIMENSION_RATINGS);
    const colRatingArb = fc.constantFrom(...COLLISION_RATINGS);
    const verdictInputArb = fc.record({
      thesis_preservation: dimRatingArb,
      pattern_fidelity: dimRatingArb,
      anti_pattern_collision: colRatingArb,
      voice_naming_fit: dimRatingArb,
    });
    const verdictContextArb = fc.record({
      category_collapse_detected: fc.boolean(),
      naming_only_violation: fc.boolean(),
      core_motion_recoverable: fc.boolean(),
    });

    it("synthesizeVerdict always returns a valid Verdict and respects recoverability cap", () => {
      fc.assert(
        fc.property(verdictInputArb, verdictContextArb, (input, ctx) => {
          const verdict = synthesizeVerdict(input, ctx);
          expect(VERDICTS).toContain(verdict);
          if (ctx.core_motion_recoverable) {
            expect(verdict).not.toBe("contradiction");
          }
          if (ctx.naming_only_violation) {
            expect(verdict).not.toBe("contradiction");
          }
        }),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("extractRatings always produces valid dimension and collision ratings even on malformed evals", () => {
      const evalArb = fc.record({
        id: fc.string(),
        review_run_id: fc.string(),
        dimension: fc.oneof(
          fc.constantFrom(
            "thesis_preservation",
            "pattern_fidelity",
            "anti_pattern_collision",
            "voice_naming_fit",
            "__proto__",
            "constructor",
            "toString",
          ),
          fc.string(),
        ),
        rating: fc.oneof(
          dimRatingArb,
          colRatingArb,
          fc.constantFrom("INVALID", "", "__proto__", "strong ", "NONE"),
          fc.string(),
        ),
        judgment: fc.string(),
        confidence: fc.double(),
        evidence_statement_ids: fc.array(fc.string()),
        notes: fc.array(fc.string()),
      });

      fc.assert(
        fc.property(fc.array(evalArb, { maxLength: 10 }), (evals) => {
          const ratings = extractRatings(evals as never);
          expect(DIMENSION_RATINGS).toContain(ratings.thesis_preservation);
          expect(DIMENSION_RATINGS).toContain(ratings.pattern_fidelity);
          expect(COLLISION_RATINGS).toContain(ratings.anti_pattern_collision);
          expect(DIMENSION_RATINGS).toContain(ratings.voice_naming_fit);
          // Feeding extracted ratings into synthesizeVerdict must always yield a valid verdict
          expect(VERDICTS).toContain(synthesizeVerdict(ratings));
        }),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("reconcileVerdict trusts ruleVerdict regardless of model string", () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...VERDICTS),
          fc.option(
            fc.oneof(
              fc.constantFrom(...VERDICTS),
              fc.constantFrom("__proto__", "constructor", "toString", ""),
              fc.string(),
            ),
            { nil: undefined },
          ),
          (ruleVerdict, modelVerdict) => {
            const res = reconcileVerdict(ruleVerdict, modelVerdict);
            expect(res.verdict).toBe(ruleVerdict);
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("buildVerdictContext handles arbitrary unicode text without throwing", () => {
      fc.assert(
        fc.property(fc.string(), verdictInputArb, (text, ratings) => {
          const ctx = buildVerdictContext(text, ratings);
          expect(typeof ctx.category_collapse_detected).toBe("boolean");
          expect(typeof ctx.naming_only_violation).toBe("boolean");
          expect(typeof ctx.core_motion_recoverable).toBe("boolean");
        }),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });
  });

  describe("fillPrompt template safety", () => {
    it("handles regex metacharacters in keys, $ replacement tokens in values, and cross-key templates", () => {
      const trickyKeyArb = fc.oneof(
        fc.constantFrom("a", "foo_bar", "a[b", "(x", ".*", "$1", "toString", "constructor"),
        fc.string({ minLength: 1, maxLength: 16 }),
      );
      const trickyValueArb = fc.oneof(
        fc.constantFrom("$&", "$$", "$1", "$'", "$`", "{{other}}", "{{a}}"),
        fc.string({ maxLength: 50 }),
      );

      fc.assert(
        fc.property(
          trickyKeyArb,
          trickyValueArb,
          fc.string({ maxLength: 40 }),
          (key, val, suffix) => {
            const template = `prefix {{${key}}} middle {{toString}} {{other}} ${suffix}`;
            const out = fillPrompt(template, { [key]: val, other: "SAFE" });
            expect(typeof out).toBe("string");
            expect(out).toContain(val);
            // Must not pull Object.prototype.toString into output
            expect(out).not.toContain("function toString()");
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("does not cross-substitute {{other}} when {{first}} resolves to literal '{{other}}'", () => {
      const out = fillPrompt("A={{first}} B={{other}}", {
        first: "{{other}}",
        other: "REPLACED",
      });
      expect(out).toBe("A={{other}} B=REPLACED");
    });
  });

  describe("consolidation similarity scoring", () => {
    it("areSimilar is symmetric, reflexive on tokenized text, and safe on NaN/Infinity/out-of-range thresholds", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 120 }),
          fc.string({ maxLength: 120 }),
          fc.oneof(
            fc.double({ min: -10, max: 10, noNaN: false }),
            fc.constantFrom(NaN, Infinity, -Infinity, -0, 0, 0.7, 1),
          ),
          (a, b, threshold) => {
            const ab = areSimilar(a, b, threshold);
            const ba = areSimilar(b, a, threshold);
            expect(typeof ab).toBe("boolean");
            expect(ab).toBe(ba);

            // Any string with at least one alphanumeric word token > 2 chars must match itself
            const hasWordToken = /[a-z0-9_]{3,}/i.test(a);
            if (hasWordToken) {
              expect(areSimilar(a, a, threshold)).toBe(true);
            }
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });
  });

  describe("gate scoring & policy matching", () => {
    it("gate functions never throw and computeOverallResult obeys block > warn > pass", () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              verdict: fc.oneof(fc.constantFrom(...VERDICTS), fc.string()),
              mode: fc.oneof(fc.constantFrom(...ENFORCEMENT_MODES), fc.string()),
            }),
            { maxLength: 15 },
          ),
          (items) => {
            const results = items.map((item, idx) => {
              const gateResult = verdictToGateResult(item.verdict as never, item.mode as never);
              const repairPath = verdictToRepairPath(item.verdict as never);
              expect(["pass", "warn", "block"]).toContain(gateResult);
              expect([null, "patch", "structural", "irreparable"]).toContain(repairPath);
              return {
                artifact: {
                  path: `file-${idx}.md`,
                  title: `file-${idx}`,
                  artifact_type: "readme_section" as const,
                  body: "body",
                },
                verdict: item.verdict as never,
                gate_result: gateResult,
                summary: "ok",
                repair_available: repairPath !== null,
                repair_path: repairPath,
              };
            });

            const overall = computeOverallResult(results);
            if (results.some((r) => r.gate_result === "block")) {
              expect(overall).toBe("block");
            } else if (results.some((r) => r.gate_result === "warn")) {
              expect(overall).toBe("warn");
            } else {
              expect(overall).toBe("pass");
            }
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("shouldSkip ignores empty glob strings and getModeForArtifact always returns valid mode", () => {
      fc.assert(
        fc.property(
          fc.string({ minLength: 1, maxLength: 60 }),
          fc.array(fc.oneof(fc.constant(""), fc.string({ maxLength: 20 })), { maxLength: 5 }),
          (filePath, globs) => {
            const emptyPolicy = { ...DEFAULT_POLICY, skip_globs: [""] };
            expect(shouldSkip(emptyPolicy, filePath)).toBe(false);

            const policy = { ...DEFAULT_POLICY, skip_globs: globs };
            expect(typeof shouldSkip(policy, filePath)).toBe("boolean");

            const mode = getModeForArtifact(policy, {
              path: filePath,
              title: "t",
              artifact_type: "readme_section",
              body: "b",
            });
            expect(ENFORCEMENT_MODES).toContain(mode);
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });
  });

  describe("Zod schema validation & prototype pollution resistance", () => {
    const schemas = [
      ProjectCanonSchema,
      CanonStatementSchema,
      EvidenceRefSchema,
      AlignmentReviewSchema,
      TasteConfigSchema,
      CanonFileSchema,
      LlmPassOutputSchema,
      LlmContradictionOutputSchema,
      LlmExemplarOutputSchema,
    ];

    it("schemas safely reject arbitrary inputs and never pollute Object.prototype", () => {
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');

      fc.assert(
        fc.property(
          fc.oneof(
            fc.anything(),
            fc.jsonValue(),
            fc.constant(protoPayload),
            fc.constant({ confidence: NaN }),
            fc.constant({ confidence: Infinity }),
          ),
          (input) => {
            for (const schema of schemas) {
              const res = schema.safeParse(input);
              expect(typeof res.success).toBe("boolean");
            }
            expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
          },
        ),
        { seed: FUZZ_SEED, numRuns: 100 },
      );
    });
  });

  describe("path confinement & backup restore safety", () => {
    it("resolveRepoDir only accepts single-segment safe slugs inside portfolioDir", () => {
      const base = mkdtempSync(join(tmpdir(), "taste-fuzz-path-"));
      tempDirs.push(base);

      fc.assert(
        fc.property(
          fc.oneof(
            fc.string({ maxLength: 40 }),
            fc.constantFrom("..", ".", "...", "../x", "..\\x", "a/b", "a\0b", "__proto__", "CON"),
            fc.anything(),
          ),
          (slug) => {
            try {
              const resolved = resolveRepoDir(base, slug);
              expect(typeof slug).toBe("string");
              const root = resolve(base);
              const prefix = root.endsWith(sep) ? root : root + sep;
              expect(resolved.startsWith(prefix)).toBe(true);
              expect(/^[A-Za-z0-9._-]+$/.test(slug as string)).toBe(true);
              expect(/^\.+$/.test(slug as string)).toBe(false);
            } catch (err) {
              expect(err).toBeInstanceOf(InvalidRepoSlugError);
            }
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });

    it("resolveRepoDir accepts valid slug even when portfolioDir is a filesystem root", () => {
      const rootDir = resolve(sep);
      const resolved = resolveRepoDir(rootDir, "valid-repo");
      expect(resolved).toBe(join(rootDir, "valid-repo"));
    });

    it("restoreBackup skips path-traversal relative_path entries in manifest", () => {
      const base = mkdtempSync(join(tmpdir(), "taste-fuzz-backup-"));
      tempDirs.push(base);
      const backupDir = join(base, "backup");
      const targetDir = join(base, "target");
      const outsidePayload = join(base, "payload.txt");
      const outsideTarget = join(base, "outside.txt");
      mkdirSync(backupDir, { recursive: true });
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(outsidePayload, "pwned");

      fc.assert(
        fc.property(
          fc.constantFrom(
            "../payload.txt",
            "../../payload.txt",
            "..\\payload.txt",
            outsidePayload,
            "../outside.txt",
          ),
          (badRelPath) => {
            writeFileSync(
              join(backupDir, "backup-manifest.json"),
              JSON.stringify({
                version: "1",
                created_at: new Date().toISOString(),
                source_dir: targetDir,
                contents: [{ relative_path: badRelPath, kind: "config", size_bytes: 5 }],
              }),
            );
            const res = restoreBackup(backupDir, targetDir);
            expect(res.restored).toEqual([]);
            expect(res.skipped.length).toBe(1);
            expect(res.skipped[0]).toContain("unsafe path");
            expect(existsSync(outsideTarget)).toBe(false);
          },
        ),
        { seed: FUZZ_SEED, numRuns: 20 },
      );
    });
  });

  describe("watchtower delta & org alerts", () => {
    it("computeDelta ignores inherited Object.prototype keys in repo surfaces", () => {
      fc.assert(
        fc.property(
          fc.constantFrom("toString", "constructor", "valueOf", "hasOwnProperty", "package_blurb"),
          fc.constantFrom("advisory" as const, "warn" as const, "required" as const),
          (surfaceKey, mode) => {
            const prev = {
              id: "s1",
              timestamp: "2026-01-01T00:00:00+00:00",
              repos: [{
                slug: "repo-a",
                name: "Repo A",
                canon_confidence: "strong" as const,
                canon_version: "v1",
                statement_count: 15,
                gate_ready: true,
                surfaces: {},
                override_count: 0,
                last_review_at: null,
                risk_flags: [],
              }],
              alerts: [],
              total_statements: 15,
              gate_ready_count: 1,
              promotion_ready_count: 0,
              override_total: 0,
            };
            const curr = {
              ...prev,
              id: "s2",
              repos: [{
                ...prev.repos[0],
                surfaces: Object.defineProperty({}, surfaceKey, {
                  value: mode,
                  enumerable: true,
                  configurable: true,
                }),
              }],
            };

            const delta = computeDelta(prev, curr);
            const policyItems = delta.items.filter((i) => i.category === "policy_changed");
            expect(policyItems).toEqual([]);
          },
        ),
        { seed: FUZZ_SEED, numRuns: 50 },
      );
    });

    it("generateOrgAlerts handles arbitrary dates and counts without NaN titles or crashes", () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              slug: fc.string({ minLength: 1, maxLength: 20 }),
              name: fc.string({ maxLength: 20 }),
              canon_confidence: fc.constantFrom("empty", "sparse", "moderate", "strong"),
              canon_version: fc.option(fc.string(), { nil: null }),
              statement_count: fc.integer({ min: 0, max: 500 }),
              gate_ready: fc.boolean(),
              surfaces: fc.dictionary(
                fc.constantFrom("package_blurb", "naming_proposal", "readme_section"),
                fc.constantFrom("advisory", "warn", "required"),
              ),
              override_count: fc.integer({ min: -5, max: 100 }),
              last_review_at: fc.option(
                fc.oneof(
                  fc.constantFrom("not-a-date", "2020-01-01T00:00:00Z", "2099-01-01T00:00:00Z"),
                  fc.string(),
                ),
                { nil: null },
              ),
              risk_flags: fc.array(fc.constantFrom("No voice/naming", "No anti-patterns")),
            }),
            { maxLength: 10 },
          ),
          (statuses) => {
            const alerts = generateOrgAlerts(statuses as never, ".");
            for (const a of alerts) {
              expect(a.title).not.toContain("NaN");
              expect(["critical", "warning", "info"]).toContain(a.severity);
            }
          },
        ),
        { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
      );
    });
  });
});
