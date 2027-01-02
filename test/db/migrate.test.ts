import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, currentVersion } from "../../src/db/migrate.js";

const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");

describe("migrations", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
  });

  afterEach(() => {
    db.close();
  });

  it("applies migrations cleanly", () => {
    const count = migrate(db, MIGRATIONS_DIR);
    expect(count).toBeGreaterThanOrEqual(1);
    expect(currentVersion(db)).toBeGreaterThanOrEqual(1);
  });

  it("is idempotent", () => {
    migrate(db, MIGRATIONS_DIR);
    const count = migrate(db, MIGRATIONS_DIR);
    expect(count).toBe(0);
    expect(currentVersion(db)).toBeGreaterThanOrEqual(1);
  });

  it("creates all expected tables", () => {
    migrate(db, MIGRATIONS_DIR);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);

    expect(tables).toContain("projects");
    expect(tables).toContain("canon_versions");
    expect(tables).toContain("canon_statements");
    expect(tables).toContain("source_artifacts");
    expect(tables).toContain("evidence_refs");
    expect(tables).toContain("candidate_artifacts");
    expect(tables).toContain("alignment_reviews");
    expect(tables).toContain("review_observations");
    expect(tables).toContain("revision_suggestions");
    expect(tables).toContain("canon_snapshot_statements");
    expect(tables).toContain("canon_snapshot_tensions");
    expect(tables).toContain("_migrations");
  });

  it("currentVersion returns 0 for fresh db", () => {
    expect(currentVersion(db)).toBe(0);
  });

  it("migration 007 backfills legacy snapshots cumulatively without drafts", () => {
    for (const file of [
      "001_init.sql",
      "002_extraction.sql",
      "003_curation.sql",
      "004_review.sql",
      "005_calibration.sql",
      "006_override_receipts.sql",
    ]) {
      db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
    }

    db.prepare(
      `INSERT INTO projects (id, project_slug, name, summary, current_version, created_at, updated_at)
       VALUES ('p1', 'legacy', 'Legacy', 'Legacy', 'v2', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO canon_version_snapshots (id, project_id, label, notes, extraction_run_ids, statement_count, statement_counts_by_type, exemplar_count, tension_count, unresolved_contradiction_count, created_at)
       VALUES ('snap1', 'p1', 'v1', NULL, '[]', 1, '{}', 0, 1, 0, '2026-01-01T00:00:00Z'),
              ('snap2', 'p1', 'v2', NULL, '[]', 2, '{}', 0, 2, 0, '2026-01-02T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO canon_statements (id, project_id, canon_version, text, statement_type, lifecycle, hardness, scope, artifact_types, tags, rationale, confidence, replacement_statement_id, created_at, updated_at)
       VALUES ('s1', 'p1', 'v1', 'V1 rule', 'thesis', 'accepted', 'hard', '["product"]', '[]', '[]', NULL, 1, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
              ('s2', 'p1', 'v2', 'V2 rule', 'thesis', 'accepted', 'hard', '["product"]', '[]', '[]', NULL, 1, NULL, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
              ('s3', 'p1', NULL, 'Draft rule', 'thesis', 'accepted', 'hard', '["product"]', '[]', '[]', NULL, 1, NULL, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO accepted_tensions (id, project_id, canon_version, title, description, related_statement_ids, evidence_refs, resolution_note, severity, created_at)
       VALUES ('t1', 'p1', 'v1', 'T1', 'd', '[]', '[]', 'r', 'high', '2026-01-01T00:00:00Z'),
              ('t2', 'p1', 'v2', 'T2', 'd', '[]', '[]', 'r', 'medium', '2026-01-02T00:00:00Z'),
              ('t3', 'p1', 'pending', 'T3', 'd', '[]', '[]', 'r', 'low', '2026-01-03T00:00:00Z')`,
    ).run();

    const applied = migrate(db, MIGRATIONS_DIR);
    expect(applied).toBe(1);
    expect(currentVersion(db)).toBe(7);

    const snap1Stmts = (db.prepare("SELECT statement_id FROM canon_snapshot_statements WHERE snapshot_id = 'snap1' ORDER BY statement_id").all() as { statement_id: string }[]).map((r) => r.statement_id);
    const snap2Stmts = (db.prepare("SELECT statement_id FROM canon_snapshot_statements WHERE snapshot_id = 'snap2' ORDER BY statement_id").all() as { statement_id: string }[]).map((r) => r.statement_id);
    expect(snap1Stmts).toEqual(["s1"]);
    expect(snap2Stmts).toEqual(["s1", "s2"]);

    const snap1Tensions = (db.prepare("SELECT tension_id FROM canon_snapshot_tensions WHERE snapshot_id = 'snap1' ORDER BY tension_id").all() as { tension_id: string }[]).map((r) => r.tension_id);
    const snap2Tensions = (db.prepare("SELECT tension_id FROM canon_snapshot_tensions WHERE snapshot_id = 'snap2' ORDER BY tension_id").all() as { tension_id: string }[]).map((r) => r.tension_id);
    expect(snap1Tensions).toEqual(["t1"]);
    expect(snap2Tensions).toEqual(["t1", "t2"]);
  });
});
