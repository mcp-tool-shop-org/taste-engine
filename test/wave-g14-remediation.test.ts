import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  TasteConfigSchema,
  isSafeRelativeRepoPath,
  isLocalOllamaUrl,
  assertLocalOllamaUrl,
} from "../src/core/validate.js";
import {
  resolveContainedRepoPath,
  loadConfig,
  saveConfig,
  defaultConfig,
  dbPath,
} from "../src/cli/config.js";
import { OllamaProvider } from "../src/providers/ollama/ollama-provider.js";
import { checkOllamaHealth } from "../src/providers/ollama/ollama-health.js";
import {
  backupRepo,
  backupPortfolio,
  restoreBackup,
  exportState,
  importState,
  type StateExport,
} from "../src/backup/backup-engine.js";
import { openDb, closeDb } from "../src/db/sqlite.js";
import { migrate } from "../src/db/migrate.js";
import { createProject, insertStatement } from "../src/canon/canon-store.js";
import { buildRepoStatus } from "../src/org/org-engine.js";
import { discoverRepos, detectDriftFamilies } from "../src/portfolio/portfolio-engine.js";
import { createApi } from "../src/workbench/api.js";
import { getActions } from "../src/org/org-actions.js";
import { savePolicy } from "../src/gate/policy.js";
import { DEFAULT_POLICY } from "../src/gate/policy-types.js";
import { writeJson } from "../src/util/json.js";

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";
const MIGRATIONS_DIR = resolve(process.cwd(), "migrations");

function makeTmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedPortfolioRepo(
  portfolioDir: string,
  dirName: string,
  slug: string,
  antiPatternText: string,
) {
  const repoDir = join(portfolioDir, dirName);
  const tasteDir = join(repoDir, ".taste");
  mkdirSync(tasteDir, { recursive: true });
  saveConfig(repoDir, defaultConfig(slug));
  savePolicy(tasteDir, {
    ...DEFAULT_POLICY,
    surfaces: [{ artifact_type: "package_blurb", mode: "warn", globs: [] }],
  });

  const db = openDb(join(tasteDir, "taste.db"));
  migrate(db, MIGRATIONS_DIR);
  const project = createProject(db, slug, `${slug} Name`, "Test project");
  insertStatement(db, {
    project_id: project.id,
    canon_version: null,
    text: antiPatternText,
    statement_type: "anti_pattern",
    lifecycle: "accepted",
    hardness: "hard",
    scope: ["product"],
    artifact_types: ["readme_section"],
    tags: [],
    rationale: "test",
    confidence: 0.9,
    replacement_statement_id: null,
  });
  closeDb();
  return repoDir;
}

describe("Wave G14 remediation", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeTmp("taste-g14-");
  });

  afterEach(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("Ollama loopback validation and config path containment", () => {
    it("accepts loopback URLs and rejects remote, credentialed, or non-HTTP URLs", () => {
      expect(isLocalOllamaUrl("http://127.0.0.1:11434")).toBe(true);
      expect(isLocalOllamaUrl("http://localhost:11434/")).toBe(true);
      expect(isLocalOllamaUrl("http://[::1]:11434")).toBe(true);
      expect(isLocalOllamaUrl("https://127.0.0.2:11434")).toBe(true);
      expect(assertLocalOllamaUrl("http://127.0.0.1:11434///")).toBe("http://127.0.0.1:11434");

      for (const bad of [
        "not-a-url",
        "ftp://127.0.0.1:11434",
        "http://user:pass@127.0.0.1:11434",
        "http://example.com:11434",
        "http://169.254.169.254/latest/meta-data",
        "http://192.0.2.1:11434",
      ]) {
        expect(isLocalOllamaUrl(bad)).toBe(false);
        expect(() => assertLocalOllamaUrl(bad)).toThrow(/loopback/i);
        expect(() => new OllamaProvider({ baseUrl: bad, model: "m" })).toThrow(/loopback/i);
      }
    });

    it("rejects non-loopback baseUrl in checkOllamaHealth without network egress", async () => {
      const res = await checkOllamaHealth("http://example.com:11434", "qwen2.5:14b");
      expect(res.ok).toBe(false);
      expect(res.detail).toMatch(/loopback/i);
    });

    it("blocks redirects on local Ollama endpoints and succeeds on valid loopback server", async () => {
      const server = createServer((req, res) => {
        if (req.url === "/redirect/api/tags" || req.url === "/redirect/api/generate") {
          res.writeHead(302, { Location: "http://example.com/evil" });
          res.end();
          return;
        }
        if (req.url === "/api/tags") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ models: [{ name: "test-model:latest" }] }));
          return;
        }
        if (req.url === "/api/generate") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ model: "test-model", response: '{"ok":true}' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address() as AddressInfo;
      try {
        const redirectHealth = await checkOllamaHealth(
          `http://127.0.0.1:${port}/redirect`,
          "test-model",
        );
        expect(redirectHealth.ok).toBe(false);

        const okHealth = await checkOllamaHealth(`http://127.0.0.1:${port}`, "test-model");
        expect(okHealth.ok).toBe(true);

        const provider = new OllamaProvider({
          baseUrl: `http://127.0.0.1:${port}`,
          model: "test-model",
        });
        const gen = await provider.completeJson<{ ok: boolean }>({
          task: "test",
          system: "sys",
          prompt: "p",
          schemaName: "S",
        });
        expect(gen.ok).toBe(true);
        if (gen.ok) expect(gen.data.ok).toBe(true);

        const redirectProvider = new OllamaProvider({
          baseUrl: `http://127.0.0.1:${port}/redirect`,
          model: "test-model",
        });
        const redirGen = await redirectProvider.completeJson({
          task: "test",
          system: "sys",
          prompt: "p",
          schemaName: "S",
        });
        expect(redirGen.ok).toBe(false);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("rejects traversal, absolute, and symlinked dbPath/canonDir values", () => {
      expect(isSafeRelativeRepoPath(".taste/taste.db")).toBe(true);
      expect(isSafeRelativeRepoPath("canon")).toBe(true);
      for (const bad of ["", "a\0b", "../outside.db", "a/../../b", "/etc/passwd", "\\share\\a", "C:\\evil.db"]) {
        expect(isSafeRelativeRepoPath(bad)).toBe(false);
        expect(() => resolveContainedRepoPath(tempDir, bad, "dbPath")).toThrow(/Invalid dbPath/);
      }

      const badSchema = TasteConfigSchema.safeParse({
        projectSlug: "demo",
        dbPath: "../escape.db",
        canonDir: "canon",
        provider: { kind: "ollama", baseUrl: "http://127.0.0.1:11434", model: "q" },
      });
      expect(badSchema.success).toBe(false);

      const repoDir = join(tempDir, "repo");
      const outsideDir = join(tempDir, "outside");
      mkdirSync(join(repoDir, ".taste"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      symlinkSync(outsideDir, join(repoDir, "canon"), DIR_LINK_TYPE);

      writeJson(join(repoDir, ".taste", "taste.json"), defaultConfig("demo"));
      expect(() => loadConfig(repoDir)).toThrow(/symlinks are not allowed/i);

      const cleanRepo = join(tempDir, "clean-repo");
      saveConfig(cleanRepo, defaultConfig("clean"));
      expect(dbPath(cleanRepo)).toBe(resolve(cleanRepo, ".taste/taste.db"));
    });
  });

  describe("Backup and restore symlink containment", () => {
    it("refuses symlinked directories in backupRepo and backupPortfolio", () => {
      const outsideDir = join(tempDir, "outside-secret");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "secret.json"), '{"secret":true}');

      const repoDir = join(tempDir, "repo");
      mkdirSync(join(repoDir, ".taste"), { recursive: true });
      writeFileSync(join(repoDir, ".taste", "taste.json"), "{}");
      symlinkSync(outsideDir, join(repoDir, "canon"), DIR_LINK_TYPE);

      expect(() => backupRepo(repoDir, join(tempDir, "out"))).toThrow(/Refusing symlink/i);

      // Portfolio backup skips symlinked repo directories and refuses symlinked canon inside a repo
      const portfolioDir = join(tempDir, "portfolio");
      mkdirSync(portfolioDir, { recursive: true });
      symlinkSync(outsideDir, join(portfolioDir, "linked-repo"), DIR_LINK_TYPE);
      const validRepo = join(portfolioDir, "real-repo");
      mkdirSync(join(validRepo, ".taste"), { recursive: true });
      writeFileSync(join(validRepo, ".taste", "taste.json"), "{}");
      const { manifest } = backupPortfolio(portfolioDir, join(tempDir, "portfolio-out"));
      expect(manifest.contents.some((c) => c.relative_path.startsWith("linked-repo/"))).toBe(false);
      expect(manifest.contents.some((c) => c.relative_path === "real-repo/.taste/taste.json")).toBe(true);

      symlinkSync(outsideDir, join(validRepo, "canon"), DIR_LINK_TYPE);
      expect(() => backupPortfolio(portfolioDir, join(tempDir, "portfolio-out-2"))).toThrow(
        /Refusing symlink/i,
      );
    });

    it("blocks symlink escapes during restoreBackup and exportState/importState", () => {
      const outsideDir = join(tempDir, "outside-target");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "taste.json"), '{"sentinel":"untouched"}');

      const srcRepo = join(tempDir, "src-repo");
      mkdirSync(join(srcRepo, ".taste"), { recursive: true });
      writeFileSync(join(srcRepo, ".taste", "taste.json"), '{"overwritten":true}');
      const { backupDir } = backupRepo(srcRepo, join(tempDir, "backups"));

      // Target has .taste symlinked outside
      const targetRepo = join(tempDir, "target-repo");
      mkdirSync(targetRepo, { recursive: true });
      symlinkSync(outsideDir, join(targetRepo, ".taste"), DIR_LINK_TYPE);

      const { restored, skipped } = restoreBackup(backupDir, targetRepo);
      expect(restored).toHaveLength(0);
      expect(skipped.some((s) => s.includes("unsafe symlink"))).toBe(true);
      expect(readFileSync(join(outsideDir, "taste.json"), "utf-8")).toBe('{"sentinel":"untouched"}');

      // Crafted manifest with unsafe paths, missing files, and directory entry
      const craftedBackup = join(tempDir, "crafted-backup");
      mkdirSync(join(craftedBackup, "dir-entry"), { recursive: true });
      writeJson(join(craftedBackup, "backup-manifest.json"), {
        version: "1",
        created_at: new Date().toISOString(),
        source_dir: srcRepo,
        contents: [
          { relative_path: "../escape.json", kind: "config", size_bytes: 1 },
          { relative_path: "a\\b.json", kind: "config", size_bytes: 1 },
          { relative_path: "missing.json", kind: "config", size_bytes: 1 },
          { relative_path: "dir-entry", kind: "config", size_bytes: 0 },
        ],
      });
      const craftedRes = restoreBackup(craftedBackup, join(tempDir, "clean-target"));
      expect(craftedRes.restored).toHaveLength(0);
      expect(craftedRes.skipped).toHaveLength(4);

      // exportState skips symlinked repo dirs, importState skips symlinked .taste
      const portfolioDir = join(tempDir, "state-portfolio");
      mkdirSync(portfolioDir, { recursive: true });
      symlinkSync(outsideDir, join(portfolioDir, "linked"), DIR_LINK_TYPE);
      const repoWithLink = join(portfolioDir, "repo-link");
      mkdirSync(repoWithLink, { recursive: true });
      symlinkSync(outsideDir, join(repoWithLink, ".taste"), DIR_LINK_TYPE);

      const exported = exportState(portfolioDir);
      expect(exported.policies).toHaveLength(0);

      const bundle: StateExport = {
        version: "1",
        exported_at: new Date().toISOString(),
        source_dir: portfolioDir,
        policies: [
          { repo_slug: "repo-link", policy: DEFAULT_POLICY },
          { repo_slug: "../bad", policy: DEFAULT_POLICY },
        ],
        actions: [],
        snapshots: [],
      };
      const imported = importState(portfolioDir, bundle);
      expect(imported.applied).toHaveLength(0);
      expect(imported.skipped.some((s) => s.includes("unsafe symlink"))).toBe(true);
      expect(imported.skipped.some((s) => s.includes("invalid repo slug"))).toBe(true);
    });
  });

  describe("Single-repo status, cached drift detection, and workbench API validation", () => {
    it("reads single-repo status directly and reuses anti_patterns in detectDriftFamilies", () => {
      const portfolioDir = join(tempDir, "portfolio");
      seedPortfolioRepo(portfolioDir, "alpha", "alpha", "Never present as a generic assistant");
      seedPortfolioRepo(portfolioDir, "folder-b", "beta-slug", "Avoid generic helper framing");

      expect(buildRepoStatus(join(tempDir, "missing"), "alpha")).toBeNull();
      expect(buildRepoStatus(portfolioDir, "../bad")).toBeNull();
      expect(buildRepoStatus(portfolioDir, "nonexistent")).toBeNull();

      const alpha = buildRepoStatus(portfolioDir, "alpha");
      expect(alpha?.slug).toBe("alpha");
      expect(alpha?.statement_count).toBe(1);

      // Fallback match when directory name differs from projectSlug
      const beta = buildRepoStatus(portfolioDir, "beta-slug");
      expect(beta?.slug).toBe("beta-slug");

      // discoverRepos collects anti_patterns so detectDriftFamilies needs 0 extra DB opens
      const repos = discoverRepos(portfolioDir);
      expect(repos).toHaveLength(2);
      const detachedRepos = repos.map((r) => ({ ...r, db_path: join(tempDir, "deleted.db") }));
      const families = detectDriftFamilies(detachedRepos);
      expect(families.some((f) => f.name === "Generic framing drift")).toBe(true);

      // Fallback path when synthetic PortfolioRepo omits anti_patterns
      const legacyRepos = repos.map(({ anti_patterns: _omit, ...rest }) => rest);
      const legacyFamilies = detectDriftFamilies(legacyRepos);
      expect(legacyFamilies.some((f) => f.name === "Generic framing drift")).toBe(true);
    });

    it("validates workbench action requests without leaving stuck proposed actions", async () => {
      const portfolioDir = join(tempDir, "wb-portfolio");
      seedPortfolioRepo(portfolioDir, "alpha", "alpha", "Never use generic helper prose");

      const { app } = createApi(portfolioDir);
      const server: Server = await new Promise((res) => {
        const s = app.listen(0, "127.0.0.1", () => res(s));
      });
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      const jsonHeaders = {
        "Content-Type": "application/json",
        Origin: base,
      };

      try {
        // Matrix includes alert_counts in a single pass
        const matrixRes = await fetch(`${base}/api/org/matrix`);
        expect(matrixRes.status).toBe(200);
        const matrixBody = (await matrixRes.json()) as any;
        expect(matrixBody.summary.total).toBe(1);
        expect(matrixBody.alert_counts).toBeDefined();

        // Single-repo detail: valid, invalid slug, missing
        const detailOk = await fetch(`${base}/api/org/repo/alpha`);
        expect(detailOk.status).toBe(200);
        const detailBad = await fetch(`${base}/api/org/repo/..`);
        expect([400, 404]).toContain(detailBad.status);
        const detailMissing = await fetch(`${base}/api/org/repo/does-not-exist`);
        expect(detailMissing.status).toBe(404);

        // Preview rejects missing fields, invalid slug, invalid surface, invalid mode
        for (const payload of [
          { repo: "alpha" },
          { repo: "../bad", surface: "package_blurb", to: "required" },
          { repo: "alpha", surface: "not_a_surface", to: "required" },
          { repo: "alpha", surface: "package_blurb", to: "bogus_mode" },
        ]) {
          const r = await fetch(`${base}/api/org/actions/preview`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify(payload),
          });
          expect(r.status).toBe(400);
        }

        // Apply rejects invalid surface/mode/blank reason and writes ZERO stuck actions
        for (const payload of [
          { repo: "alpha", surface: "package_blurb", to: "required", reason: "   " },
          { repo: "alpha", surface: "bogus_surface", to: "required", reason: "valid" },
          { repo: "alpha", surface: "package_blurb", to: "bogus_mode", reason: "valid" },
        ]) {
          const r = await fetch(`${base}/api/org/actions/apply`, {
            method: "POST",
            headers: jsonHeaders,
            body: JSON.stringify(payload),
          });
          expect(r.status).toBe(400);
        }
        expect(getActions(portfolioDir)).toHaveLength(0);

        // Valid preview, apply, and rollback succeed
        const prevOk = await fetch(`${base}/api/org/actions/preview`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ repo: "alpha", surface: "package_blurb", to: "required" }),
        });
        expect(prevOk.status).toBe(200);

        const applyOk = await fetch(`${base}/api/org/actions/apply`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({
            repo: "alpha",
            surface: "package_blurb",
            to: "required",
            reason: "Ready for required gate",
          }),
        });
        expect(applyOk.status).toBe(200);
        const applied = (await applyOk.json()) as any;
        expect(applied.action.id).toBeTruthy();

        const rbBad = await fetch(`${base}/api/org/actions/rollback`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ id: applied.action.id, reason: "   " }),
        });
        expect(rbBad.status).toBe(400);

        const rbOk = await fetch(`${base}/api/org/actions/rollback`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ id: applied.action.id, reason: "Reverting test" }),
        });
        expect(rbOk.status).toBe(200);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it("enforces workbench UI contrast, landmarks, modal labels, and dynamic CLI version", () => {
      const html = readFileSync(resolve(process.cwd(), "src/workbench/ui/index.html"), "utf-8");
      const js = readFileSync(resolve(process.cwd(), "src/workbench/ui/app.js"), "utf-8");
      const cli = readFileSync(resolve(process.cwd(), "src/cli/index.ts"), "utf-8");

      expect(html).not.toContain(".empty { color: #484f58");
      expect(html).toContain(".empty { color: #8b949e");
      expect(html).toContain("border: 1px solid #6e7681");
      expect(html).toContain(".action-btn:disabled");
      expect(html).toContain(":focus-visible");
      expect(html).toContain(".sr-only");

      expect(js).toContain("h('header'");
      expect(js).toContain("h('main'");
      expect(js).toContain("'aria-current'");
      expect(js).toContain("role: 'status'");
      expect(js).toContain("'aria-live': 'polite'");
      expect(js).toContain("h('th', { scope: 'col' }, 'Actions')");
      expect(js).toContain("h('label', { htmlFor: 'confirmation-reason' }, 'Reason')");
      expect(js).toContain("opener.isConnected");
      expect(js).not.toContain("get('/org/alerts')");

      expect(cli).not.toContain('.version("1.0.0")');
      expect(cli).toContain("../../package.json");
    });
  });
});
