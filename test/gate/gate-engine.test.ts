import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateRunCommand } from "../../src/cli/commands/gate.js";
import { defaultConfig, saveConfig } from "../../src/cli/config.js";
import { migrate } from "../../src/db/migrate.js";
import { createProject, insertStatement } from "../../src/canon/canon-store.js";
import { createCanonVersion, freezeCanonVersion } from "../../src/canon/canon-version.js";
import { runGate, gateResultToJson } from "../../src/gate/gate-engine.js";
import type { DetectedArtifact } from "../../src/gate/gate-types.js";
import type { LlmProvider, HealthResult, CompletionInput, CompletionResult } from "../../src/providers/provider.js";

const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");

vi.mock("../../src/providers/ollama/ollama-provider.js", () => ({
  OllamaProvider: class {
    name() { return "mock"; }
    async healthCheck() { return { ok: true }; }
    async completeJson() { return { ok: false, error: "private payload", model: "mock", elapsed_ms: 0 }; }
  },
}));

class MockGateProvider implements LlmProvider {
  private responses: Map<string, unknown> = new Map();
  name() { return "mock"; }
  async healthCheck(): Promise<HealthResult> { return { ok: true, provider: "mock" }; }
  setResponse(task: string, data: unknown) { this.responses.set(task, data); }
  async completeJson<T>(input: CompletionInput): Promise<CompletionResult<T>> {
    const data = this.responses.get(input.task);
    if (data instanceof Error) throw data;
    if (data === null) return { ok: false, error: "private payload", model: "mock", elapsed_ms: 0 };
    if (!data) return { ok: false, error: `No mock for ${input.task}`, model: "mock", elapsed_ms: 0 };
    return { ok: true, data: data as T, model: "mock", elapsed_ms: 5 };
  }
}

function setupCanon(db: Database.Database, projectId: string) {
  createCanonVersion(db, projectId, "v1");
  insertStatement(db, { project_id: projectId, canon_version: "v1", text: "OS thesis", statement_type: "thesis", lifecycle: "accepted", hardness: "hard", scope: ["product"], artifact_types: [], tags: [], rationale: "core", confidence: 0.95, replacement_statement_id: null });
  freezeCanonVersion(db, projectId, "v1");
}

function mockAligned(provider: MockGateProvider) {
  provider.setResponse("review_thesis_preservation", { rating: "strong", judgment: "Good", confidence: 0.9, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_pattern_fidelity", { rating: "strong", judgment: "Good", confidence: 0.85, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_anti_pattern_collision", { rating: "none", judgment: "None", confidence: 0.9, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_voice_naming_fit", { rating: "strong", judgment: "Good", confidence: 0.85, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_synthesis", { verdict: "aligned", summary: "Aligned.", preserved: [], drift_points: [], conflicts: [], uncertainties: [], suggestions: [] });
}

function mockDrift(provider: MockGateProvider) {
  provider.setResponse("review_thesis_preservation", { rating: "weak", judgment: "Lost", confidence: 0.8, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_pattern_fidelity", { rating: "weak", judgment: "Generic", confidence: 0.7, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_anti_pattern_collision", { rating: "major", judgment: "Major", confidence: 0.9, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_voice_naming_fit", { rating: "weak", judgment: "Wrong", confidence: 0.7, evidence_statement_ids: [], notes: [] });
  provider.setResponse("review_synthesis", { verdict: "contradiction", summary: "Contradiction.", preserved: [], drift_points: [{ text: "Thesis broken", evidence_ids: [] }], conflicts: [{ text: "Major collision", evidence_ids: [] }], uncertainties: [], suggestions: [] });
}

describe("gate engine", () => {
  let db: Database.Database;
  let projectId: string;
  let provider: MockGateProvider;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db, MIGRATIONS_DIR);
    projectId = createProject(db, "test", "Test", "Test").id;
    setupCanon(db, projectId);
    provider = new MockGateProvider();
  });

  afterEach(() => { db.close(); });

  const artifact: DetectedArtifact = {
    path: "README.md", title: "README", artifact_type: "readme_section", body: "# Good content",
  };

  it.each(["advisory", "warn", "required"] as const)("never passes an unavailable provider in %s", async mode => {
    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts: [artifact], mode });
    const expected = mode === "required" ? "block" : "warn";
    expect(result.overall).toBe(expected);
    expect(result.artifacts_passed).toBe(0);
    expect(result.errors).toHaveLength(5);
    expect(result.errors.every(error => error.startsWith("README.md: "))).toBe(true);
    expect(result.results[0]).toMatchObject({ gate_result: expected, repair_available: false });
    expect(gateResultToJson(result)).not.toContain("No mock for");
  });

  it.each([
    ["review_pattern_fidelity", null, "pattern_fidelity: provider request failed"],
    ["review_pattern_fidelity", { rating: "private payload" }, "pattern_fidelity: invalid output"],
    ["review_synthesis", new Error("private payload"), "Synthesis failed: provider request failed"],
    ["review_synthesis", { verdict: "private payload" }, "Synthesis parse error: invalid output"],
  ] as const)("reports partial failure in %s (%s)", async (task, response, diagnostic) => {
    mockAligned(provider);
    provider.setResponse(task, response);
    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts: [artifact], mode: "warn" });
    expect(result.overall).toBe("warn");
    expect(result.errors).toEqual([`README.md: ${diagnostic}`]);
    expect(result.results[0].summary).toContain("Review incomplete");
    expect(gateResultToJson(result)).not.toContain("private payload");
  });

  it("keeps a blocking verdict when synthesis fails in warn mode", async () => {
    mockDrift(provider);
    provider.setResponse("review_synthesis", null);
    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts: [artifact], mode: "warn" });
    expect(result.overall).toBe("block");
    expect(result.errors).toEqual(["README.md: Synthesis failed: provider request failed"]);
  });

  it("uses each artifact's effective mode and keeps clean results independent", async () => {
    const artifacts = ["first.md", "second.md", "clean.md"].map(path => ({ ...artifact, path }));
    const result = await runGate(db, provider, {
      projectId, canonVersion: "v1", artifacts, mode: "warn",
      modeFor: a => a.path === "first.md" ? "required" : "advisory",
      callbacks: { onArtifactStart: (_, i) => {
        mockAligned(provider);
        if (i < 2) provider.setResponse("review_synthesis", null);
      } },
    });
    const json = JSON.parse(gateResultToJson(result));
    expect(json.overall).toBe("block");
    expect(json.summary).toEqual({ checked: 3, passed: 1, warned: 1, blocked: 1 });
    expect(result.results.map(r => r.gate_result)).toEqual(["block", "warn", "pass"]);
    expect(json.errors).toEqual(["first.md", "second.md"].map(path => `${path}: Synthesis failed: provider request failed`));
  });

  it.each(["advisory", "warn"])("exits nonzero with JSON diagnostics for a %s gate outage", async mode => {
    const root = mkdtempSync(join(tmpdir(), "taste-gate-"));
    const original = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const config = defaultConfig("test");
      saveConfig(root, config);
      await db.backup(join(root, config.dbPath));
      writeFileSync(join(root, artifact.path), artifact.body);
      process.exitCode = 0;
      await gateRunCommand({ root, files: [artifact.path], canonVersion: "v1", mode, json: true });
      expect(process.exitCode).toBe(1);
      expect(log).toHaveBeenCalledTimes(1);
      const output = log.mock.calls[0][0];
      const json = JSON.parse(output);
      expect(json.overall).toBe("warn");
      expect(json.summary).toEqual({ checked: 1, passed: 0, warned: 1, blocked: 0 });
      expect(json.errors).toHaveLength(5);
      expect(output).not.toContain("private payload");
    } finally {
      log.mockRestore();
      process.exitCode = original;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes aligned artifacts", async () => {
    mockAligned(provider);
    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Good content" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "required" });
    expect(result.overall).toBe("pass");
    expect(result.artifacts_passed).toBe(1);
  });

  it("blocks contradiction in required mode", async () => {
    mockDrift(provider);
    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Bad content" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "required" });
    expect(result.overall).toBe("block");
    expect(result.artifacts_blocked).toBe(1);
    expect(result.results[0].repair_path).toBe("irreparable");
  });

  it("warns on contradiction in advisory mode", async () => {
    mockDrift(provider);
    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Bad content" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "advisory" });
    expect(result.overall).toBe("warn");
    expect(result.artifacts_warned).toBe(1);
  });

  it("handles mixed results across multiple artifacts", async () => {
    // First call aligned, second call drifted
    let callCount = 0;
    const origComplete = provider.completeJson.bind(provider);
    provider.completeJson = async function<T>(input: CompletionInput): Promise<CompletionResult<T>> {
      // Switch responses based on call count
      if (input.task === "review_thesis_preservation") callCount++;
      if (callCount <= 1) {
        mockAligned(provider);
      } else {
        mockDrift(provider);
      }
      return origComplete(input);
    };

    mockAligned(provider); // Start with aligned

    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Good" },
      { path: "/test/CHANGELOG.md", title: "CHANGELOG", artifact_type: "release_note", body: "# Bad" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "warn" });
    expect(result.artifacts_checked).toBe(2);
  });

  it("produces valid JSON output", async () => {
    mockAligned(provider);
    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Content" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "advisory" });
    const json = gateResultToJson(result);
    const parsed = JSON.parse(json);

    expect(parsed.overall).toBe("pass");
    expect(parsed.summary.checked).toBe(1);
    expect(parsed.artifacts).toHaveLength(1);
    expect(parsed.artifacts[0].verdict).toBe("aligned");
    expect(parsed.artifacts[0].gate).toBe("pass");
  });

  it("includes repair path in results", async () => {
    // Mock salvageable
    provider.setResponse("review_thesis_preservation", { rating: "mixed", judgment: "Partial", confidence: 0.7, evidence_statement_ids: [], notes: [] });
    provider.setResponse("review_pattern_fidelity", { rating: "weak", judgment: "Weak", confidence: 0.6, evidence_statement_ids: [], notes: [] });
    provider.setResponse("review_anti_pattern_collision", { rating: "minor", judgment: "Minor", confidence: 0.7, evidence_statement_ids: [], notes: [] });
    provider.setResponse("review_voice_naming_fit", { rating: "mixed", judgment: "Mixed", confidence: 0.6, evidence_statement_ids: [], notes: [] });
    provider.setResponse("review_synthesis", { verdict: "salvageable_drift", summary: "Salvageable.", preserved: [], drift_points: [{ text: "Drift", evidence_ids: [] }], conflicts: [], uncertainties: [], suggestions: [] });

    const artifacts: DetectedArtifact[] = [
      { path: "/test/README.md", title: "README", artifact_type: "readme_section", body: "# Drifted" },
    ];

    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts, mode: "required" });
    expect(result.results[0].repair_path).toBe("patch");
    expect(result.results[0].repair_available).toBe(true);
  });

  it("handles empty artifact list", async () => {
    const result = await runGate(db, provider, { projectId, canonVersion: "v1", artifacts: [], mode: "advisory" });
    expect(result.overall).toBe("pass");
    expect(result.artifacts_checked).toBe(0);
  });
});
