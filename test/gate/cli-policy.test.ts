import { it, expect, vi } from "vitest";
import { startWorkbench } from "../../src/workbench/server.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { defaultConfig, saveConfig, tasteDir } from "../../src/cli/config.js";
import { migrate } from "../../src/db/migrate.js";
import { createProject, insertStatement } from "../../src/canon/canon-store.js";
import { insertSourceArtifact } from "../../src/artifacts/source-artifacts.js";
import { insertEvidence } from "../../src/artifacts/evidence.js";
import { readCanonFile } from "../../src/canon/canon-files.js";
import { canonFreezeCommand } from "../../src/cli/commands/curate.js";
import { gateRunCommand } from "../../src/cli/commands/gate.js";
import { savePolicy } from "../../src/gate/policy.js";
import { DEFAULT_POLICY } from "../../src/gate/policy-types.js";
import { freezeCanon } from "../../src/curation/curation-store.js";

it("freezes provenance atomically and enforces policy in JSON mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "taste-cli-"));
  const original = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let requests = 0;
  let active = 0;
  let peak = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "fixture" }] }));
    const response = ++requests === 5
      ? { verdict: "contradiction", summary: "Conflict", preserved: [], drift_points: [],
          conflicts: [{ text: "Conflict", evidence_ids: [] }], uncertainties: [], suggestions: [] }
      : { rating: "weak", judgment: "Weak", confidence: 0.8, evidence_statement_ids: [], notes: [] };
    peak = Math.max(peak, ++active);
    setTimeout(() => {
      active--;
      res.end(JSON.stringify({ response: JSON.stringify(response), model: "fixture", done: true }));
    }, 60);
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const config = defaultConfig("fixture");
    config.provider = { kind: "ollama", baseUrl: `http://127.0.0.1:${port}`, model: "fixture" };
    saveConfig(root, config);
    const db = new Database(join(root, config.dbPath));
    migrate(db, join(__dirname, "../../migrations"));
    const project = createProject(db, "fixture", "Fixture", "Fixture");
    const source = insertSourceArtifact(db, project.id, "README", "readme", "Thesis");
    for (const text of ["Core thesis", "Detail"]) {
      const statement = insertStatement(db, { project_id: project.id, canon_version: null, text,
        statement_type: "thesis", lifecycle: "accepted", hardness: "hard", scope: ["product"],
        artifact_types: [], tags: [], rationale: "core", confidence: 0.95, replacement_statement_id: null });
      insertEvidence(db, { statement_id: statement.id, source_artifact_id: source.id,
        locator: { kind: "heading", value: "Thesis" }, note: "body", extraction_method: "human", confidence: 1 });
    }
    db.prepare("INSERT INTO accepted_tensions VALUES (?, ?, 'pending', 'Title', 'Description', '[]', '[]', 'Keep', 'low', ?)")
      .run("tension", project.id, new Date().toISOString());
    db.exec("CREATE TRIGGER fail BEFORE INSERT ON canon_version_snapshots BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect(() => freezeCanon(db, project.id, "v1")).toThrow("fixture");
    expect(db.prepare("SELECT * FROM canon_versions").all()).toHaveLength(0);
    db.exec("DROP TRIGGER fail");
    db.close();
    await canonFreezeCommand({ root, label: "v1", force: true });
    const file = readCanonFile(join(root, config.canonDir), "fixture", "v1")!;
    expect(file.metadata.source_count).toBe(1);
    expect(file.evidence).toHaveLength(2);
    expect(file.tensions?.[0].canon_version).toBe("v1");
    savePolicy(tasteDir(root), { ...DEFAULT_POLICY, canon_version: "v1", require_override_receipts: true,
      surfaces: [{ artifact_type: "readme_section", mode: "required", globs: ["**/README.md"] }],
      skip_globs: ["**/release*.md"] });
    writeFileSync(join(root, "README.md"), "A sufficiently long description of this project.");
    writeFileSync(join(root, "release.md"), "Release");
    async function run(files: string[], mode?: string) {
      log.mockClear();
      process.exitCode = 0;
      await gateRunCommand({ root, files, mode, json: true });
      expect(log).toHaveBeenCalledTimes(1);
      return JSON.parse(log.mock.calls[0][0]);
    }
    expect((await run(["release.md"])).summary.checked).toBe(0);
    expect((await run(["README.md"], "advisory")).errors[0]).toContain("receipt");
    expect(process.exitCode).toBe(1);
    const result = await run(["README.md", "release.md"]);
    expect(result.errors).toEqual([]);
    expect(result.mode).toBe("required");
    expect(result.artifacts[0].mode).toBe("required");
    expect(result.summary.blocked).toBe(1);
    expect(result.artifacts[0].verdict).toBe("hard_drift");
    expect(peak).toBe(4);
    expect(process.exitCode).toBe(1);
  } finally {
    log.mockRestore();
    process.exitCode = original;
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("serves the workbench on loopback and permits local JSON previews", async () => {
  const root = mkdtempSync(join(tmpdir(), "taste-ui-"));
  const server = startWorkbench(root, 0)!;
  try {
    await once(server, "listening");
    const address = server.address() as { address: string; port: number };
    expect(address.address).toBe("127.0.0.1");
    const origin = `http://127.0.0.1:${address.port}`;
    const matrix = await fetch(origin + "/api/org/matrix");
    expect(matrix.ok).toBe(true);
    expect(matrix.headers.has("access-control-allow-origin")).toBe(false);
    const url = origin + "/api/org/actions/preview";
    const body = JSON.stringify({ repo: "fixture", surface: "package_blurb", to: "warn" });
    const response = await fetch(url, { method: "POST", headers: { origin, "content-type": "application/json" }, body });
    expect(response.ok).toBe(true);
    expect((await fetch(url, { method: "POST", body })).status).toBe(403);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
