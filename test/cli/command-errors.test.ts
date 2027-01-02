import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewRunCommand, reviewShowCommand, reviewPacketCommand } from "../../src/cli/commands/review.js";
import { curateInspectCommand, curateAcceptCommand, curateMergeCommand, curateResolveContradictionCommand } from "../../src/cli/commands/curate.js";
import { extractRunCommand, extractCandidatesCommand, extractContradictionsCommand, extractExemplarsCommand, extractStatusCommand } from "../../src/cli/commands/extract.js";
import { orgActionsApplyCommand, orgActionsRollbackCommand } from "../../src/cli/commands/org.js";

import { reviseRunCommand } from "../../src/cli/commands/revise.js";
import { repairRunCommand } from "../../src/cli/commands/repair.js";
import { redirectRunCommand } from "../../src/cli/commands/redirect.js";

const stub = vi.hoisted(() => ({
  initialized: vi.fn(), project: vi.fn(), health: vi.fn(), review: vi.fn(), row: vi.fn(),
  alignment: vi.fn(), sources: vi.fn(), latest: vi.fn(), close: vi.fn(),
}));
vi.mock("../../src/cli/config.js", () => ({
  isInitialized: stub.initialized,
  loadConfig: () => ({ dbPath: "sample.db", projectSlug: "demo", provider: {} }),
}));
vi.mock("../../src/db/sqlite.js", () => ({
  openDb: () => ({ prepare: () => ({ get: stub.row }) }), closeDb: stub.close,
}));
vi.mock("../../src/db/migrate.js", () => ({ migrate: vi.fn() }));
vi.mock("../../src/canon/canon-store.js", () => ({ getProject: stub.project, getStatements: () => [] }));
vi.mock("../../src/providers/ollama/ollama-provider.js", () => ({
  OllamaProvider: class { healthCheck = stub.health; },
}));
vi.mock("../../src/artifacts/candidate-artifacts.js", () => ({
  getCandidateArtifacts: () => [{ id: "candidate", title: "Example", artifact_type: "feature_brief" }],
}));
vi.mock("../../src/artifacts/source-artifacts.js", () => ({ getSourceArtifacts: stub.sources }));
vi.mock("../../src/extraction/extraction-store.js", () => ({
  getLatestExtractionRun: stub.latest, getCandidates: () => [], getContradictions: () => [],
}));
vi.mock("../../src/extraction/extract.js", () => ({
  DEFAULT_PASSES: [], CORE_PASSES: [],
  runExtraction: async (_db: unknown, _provider: unknown, opts: any) => {
    opts.onPassComplete({ errors: ["failed pass"] });
    return { totalErrors: 1, consolidation: { total_after: 0, merged_count: 0 }, run: { id: "run" } };
  },
}));
vi.mock("../../src/review/review-engine.js", () => ({ runReview: stub.review }));
vi.mock("../../src/review/review-store.js", () => ({ listReviewRuns: () => [], getAlignmentReview: stub.alignment }));
vi.mock("../../src/revision/revision-engine.js", () => ({
  runRevision: async () => ({ errors: ["step failed"], options: [] }),
}));
vi.mock("../../src/revision/structural-engine.js", () => ({
  runStructuralRepair: async () => ({ errors: ["step failed"], outcomes: [] }),
}));
vi.mock("../../src/redirect/redirect-engine.js", () => ({
  runRedirect: async () => ({ errors: ["step failed"] }),
}));
vi.mock("../../src/org/org-actions.js", () => ({
  createAction: () => ({ id: "action" }), previewAction: () => ({}),
  applyAction: () => ({ success: false, error: "cannot apply" }),
  rollbackAction: () => ({ success: false, error: "cannot roll back" }),
}));

const initialExit = process.exitCode;
const input = { type: "feature_brief", purpose: "example", artifact: "candidate" };
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = 0;
  stub.initialized.mockReturnValue(true);
  stub.project.mockReturnValue({ id: "demo", current_version: "frozen" });
  stub.health.mockResolvedValue({ ok: true });
  stub.review.mockResolvedValue({ alignmentReview: { id: "review" }, errors: [] });
  stub.sources.mockReturnValue([{}]);
  stub.latest.mockReturnValue({ id: "run" });
});
afterEach(() => {
  process.exitCode = initialExit;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

async function fails(command: () => Promise<void>, text: string) {
  process.exitCode = 0;
  vi.mocked(console.error).mockClear();
  await command();
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(text));
}

it("uses the frozen version for omitted and empty flags and preserves explicit versions", async () => {
  for (const canonVersion of [undefined, "", "older"]) {
    await reviewRunCommand({ ...input, canonVersion });
    expect(console.log).toHaveBeenCalledWith("Candidate ID: candidate");
    expect(stub.review.mock.lastCall?.[2].canonVersion).toBe(canonVersion || "frozen");
  }
  expect(process.exitCode).toBe(0);
  expect(console.error).not.toHaveBeenCalled();
});

it("reports setup errors on stderr with nonzero status", async () => {
  for (const command of [() => reviewRunCommand(input), () => curateInspectCommand("x", {}), () => extractRunCommand({})]) {
    stub.initialized.mockReturnValueOnce(false);
    await fails(() => command(), "Not initialized");
    stub.project.mockReturnValueOnce(null);
    await fails(() => command(), "not found");
  }
  expect(console.log).not.toHaveBeenCalled();
});

it("rejects missing review inputs and records without contacting a provider", async () => {
  stub.project.mockReturnValueOnce({ id: "demo", current_version: null });
  await fails(() => reviewRunCommand(input), "No canon version");
  await fails(() => reviewRunCommand({ ...input, file: "nonexistent-file.fixture" }), "File not found");
  await fails(() => reviewRunCommand({ ...input, artifact: "missing" }), "Candidate artifact not found");
  await fails(() => reviewRunCommand({ ...input, artifact: undefined }), "--file or --artifact");
  await fails(() => reviewShowCommand("missing", {}), "Review not found");
  await fails(() => reviewPacketCommand("missing", {}), "Review run not found");
  expect(stub.health).not.toHaveBeenCalled();
  expect(console.log).not.toHaveBeenCalled();
});

it("signals provider and partial review failures", async () => {
  stub.health.mockResolvedValueOnce({ ok: false, detail: "offline" });
  await fails(() => reviewRunCommand(input), "offline");
  stub.review.mockResolvedValueOnce({ alignmentReview: { id: "review" }, errors: ["failed dimension"] });
  await fails(() => reviewRunCommand(input), "failed dimension");
});

it("distinguishes missing curation targets from empty lists", async () => {
  const resolve = () => curateResolveContradictionCommand("x", { action: "resolve", note: "test" });
  stub.latest.mockReturnValueOnce(null).mockReturnValueOnce(null);
  await fails(() => curateInspectCommand("x", {}), "No extraction");
  await fails(() => resolve(), "No extraction");
  await fails(() => resolve(), "Contradiction not found");
  await fails(() => curateInspectCommand("x", {}), "Candidate not found");
  await fails(() => curateAcceptCommand("x", {}), "Candidate not found");
  stub.row.mockReturnValueOnce({ suggested_scope: "[]", suggested_artifact_types: "[]", tags: "[]", evidence_refs: "[]" });
  await fails(() => curateMergeCommand("x", { into: "missing" }), "Target statement not found");
});

it("reports extraction lookup, configuration and provider errors", async () => {
  for (const command of [extractStatusCommand, extractCandidatesCommand, extractContradictionsCommand, extractExemplarsCommand]) {
    stub.project.mockReturnValueOnce(null);
    await fails(() => command({}), "Project not found");
  }
  stub.sources.mockReturnValueOnce([]);
  await fails(() => extractRunCommand({}), "No source artifacts");
  await fails(() => extractRunCommand({ passes: "unknown" }), "Invalid passes");
  stub.health.mockResolvedValueOnce({ ok: false, detail: "offline" });
  await fails(() => extractRunCommand({}), "offline");
  await fails(() => extractRunCommand({}), "failed pass");
});

it("keeps failed org actions off stdout", async () => {
  await fails(() => orgActionsApplyCommand({ dir: ".", repo: "demo", surface: "cli_help", to: "warn", reason: "test" }), "cannot apply");
  await fails(() => orgActionsRollbackCommand({ dir: ".", id: "missing", reason: "test" }), "cannot roll back");
  expect(console.log).not.toHaveBeenCalled();
});

it.each([reviseRunCommand, repairRunCommand, redirectRunCommand])("signals prerequisite and engine failures in %s", async command => {
  stub.initialized.mockReturnValueOnce(false);
  await fails(() => command(input), "Not initialized");
  stub.project.mockReturnValueOnce(null).mockReturnValueOnce({ id: "demo", current_version: null });
  await fails(() => command(input), "Project not found");
  await fails(() => command(input), "No canon version");
  await fails(() => command({ artifact: "missing" }), "Candidate not found");
  await fails(() => command(input), "No review found");
  stub.alignment.mockReturnValue({ id: "review", verdict: "hard_drift" });
  stub.health.mockResolvedValueOnce({ ok: false, detail: "offline" });
  await fails(() => command(input), "offline");
  await fails(() => command(input), "step failed");
});
